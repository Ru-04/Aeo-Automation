import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { defaultRuntimeConfig, validateRuntimeConfig } from "../src/config/runtime-config.js";
import type { RuntimeConfig } from "../src/domain/runtime-config.js";
import {
  AuthPrincipalStore,
  AuthPrincipalStoreError,
} from "../src/persistence/auth-principal-store.js";
import {
  migrateQueueDatabase,
  openQueueDatabase,
  SCHEMA_VERSION,
} from "../src/persistence/sqlite/database.js";
import {
  executeAuthUserCommand,
  formatAuthUserResult,
  parseAuthUserArgs,
  sanitizeMapping,
} from "../src/cli/auth-user-command.js";

const ISSUER = "https://auth.test.invalid/";

interface Fixture {
  readonly root: string;
  readonly config: RuntimeConfig;
  cleanup(): void;
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "seo-auth-"));
  const base = defaultRuntimeConfig(root);
  const config = validateRuntimeConfig({
    ...base,
    queue: {
      databasePath: "runs/queue.db",
      claimLeaseMs: 60_000,
      busyTimeoutMs: 5_000,
      operatorWaitHoldsSlot: false,
    },
  });
  return {
    root,
    config,
    cleanup(): void {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

function memoryStore(): AuthPrincipalStore {
  const database = openQueueDatabase({ path: ":memory:", busyTimeoutMs: 1_000 });
  migrateQueueDatabase(database);
  return AuthPrincipalStore.withDatabase(database);
}

/* -------------------------------------------------------------------------- */
/* Persistence                                                                */
/* -------------------------------------------------------------------------- */

test("a mapping persists across a reopen of the same database file", () => {
  const files = fixture();
  const path = join(files.root, "runs", "queue.db");
  try {
    const first = new AuthPrincipalStore({ databasePath: path, busyTimeoutMs: 5_000 });
    first.upsert({
      issuer: ISSUER,
      subject: "provider-subject-0001",
      principalId: "operator-one",
      clientId: "client-one",
      workspaceId: "workspace-one",
      grantedScopes: ["seo:inspect", "seo:status"],
      note: "primary operator",
    });
    first.close();

    const second = new AuthPrincipalStore({ databasePath: path, busyTimeoutMs: 5_000 });
    try {
      const found = second.require(ISSUER, "provider-subject-0001");
      assert.equal(found.principalId, "operator-one");
      assert.equal(found.workspaceId, "workspace-one");
      assert.deepEqual([...found.grantedScopes], ["seo:inspect", "seo:status"]);
      assert.equal(found.enabled, true);
    } finally {
      second.close();
    }
  } finally {
    files.cleanup();
  }
});

test("the authorization table is created by the schema-2 migration and nothing else", () => {
  const database = openQueueDatabase({ path: ":memory:", busyTimeoutMs: 1_000 });
  try {
    const applied = migrateQueueDatabase(database);
    assert.equal(applied.toVersion, SCHEMA_VERSION);
    assert.ok(applied.applied.includes(2), "the authorization mapping arrives in version 2");
    // The store shares the queue's database so that one storage root and one
    // backup covers both, and the CLI cannot disagree with the server about
    // where the mapping lives.
    const rows = database.prepare("SELECT COUNT(*) AS total FROM auth_principals").get() as {
      total: number;
    };
    assert.equal(Number(rows.total), 0);
  } finally {
    database.close();
  }
});

test("a subject keyed to one issuer does not collide with the same subject at another", () => {
  const store = memoryStore();
  try {
    store.upsert({
      issuer: ISSUER,
      subject: "1",
      principalId: "operator-one",
      clientId: "client-one",
      workspaceId: "workspace-one",
      grantedScopes: ["seo:status"],
    });
    store.upsert({
      issuer: "https://other.test.invalid/",
      subject: "1",
      principalId: "operator-two",
      clientId: "client-two",
      workspaceId: "workspace-two",
      grantedScopes: ["seo:status"],
    });
    assert.equal(store.require(ISSUER, "1").principalId, "operator-one");
    assert.equal(store.require("https://other.test.invalid/", "1").principalId, "operator-two");
  } finally {
    store.close();
  }
});

test("two subjects cannot share one principalId, because it names a storage namespace", () => {
  const store = memoryStore();
  try {
    store.upsert({
      issuer: ISSUER,
      subject: "subject-a",
      principalId: "operator-one",
      clientId: "client-one",
      workspaceId: "workspace-one",
      grantedScopes: ["seo:status"],
    });
    assert.throws(
      () =>
        store.upsert({
          issuer: ISSUER,
          subject: "subject-b",
          principalId: "operator-one",
          clientId: "client-one",
          workspaceId: "workspace-one",
          grantedScopes: ["seo:status"],
        }),
      (error: unknown) =>
        error instanceof AuthPrincipalStoreError && error.code === "DUPLICATE_PRINCIPAL_ID",
    );
  } finally {
    store.close();
  }
});

test("an email address is refused wherever it would become an identifier or a note", () => {
  const store = memoryStore();
  try {
    // Every address here is deliberately synthetic. A test that asserts real
    // addresses are refused has no reason to contain one, and a fixture is a
    // file like any other -- it gets committed, searched and copied.
    for (const invalid of [
      { principalId: "operator@example.invalid" },
      { clientId: "a@b.co" },
      { workspaceId: "a@b.co" },
      { note: "contact a@b.co about this" },
    ]) {
      assert.throws(
        () =>
          store.upsert({
            issuer: ISSUER,
            subject: "subject-a",
            principalId: "operator-one",
            clientId: "client-one",
            workspaceId: "workspace-one",
            grantedScopes: ["seo:status"],
            ...invalid,
          }),
        (error: unknown) =>
          error instanceof AuthPrincipalStoreError && error.code === "INVALID_IDENTIFIER",
        JSON.stringify(invalid),
      );
    }
    // The provider's opaque subject is exempt: it is never a path component,
    // and constraining it would break providers whose subjects are addresses.
    assert.doesNotThrow(() =>
      store.upsert({
        issuer: ISSUER,
        subject: "auth0|person@example.com",
        principalId: "operator-one",
        clientId: "client-one",
        workspaceId: "workspace-one",
        grantedScopes: ["seo:status"],
      }),
    );
  } finally {
    store.close();
  }
});

test("an unknown scope is refused rather than stored as an unenforceable grant", () => {
  const store = memoryStore();
  try {
    assert.throws(
      () =>
        store.upsert({
          issuer: ISSUER,
          subject: "subject-a",
          principalId: "operator-one",
          clientId: "client-one",
          workspaceId: "workspace-one",
          grantedScopes: ["seo:status", "seo:everything"],
        }),
      (error: unknown) =>
        error instanceof AuthPrincipalStoreError && error.code === "INVALID_SCOPE",
    );
    assert.throws(
      () =>
        store.upsert({
          issuer: ISSUER,
          subject: "subject-a",
          principalId: "operator-one",
          clientId: "client-one",
          workspaceId: "workspace-one",
          grantedScopes: [],
        }),
      (error: unknown) =>
        error instanceof AuthPrincipalStoreError && error.code === "INVALID_SCOPE",
    );
  } finally {
    store.close();
  }
});

test("an update replaces the record rather than merging into it", () => {
  const store = memoryStore();
  try {
    const created = store.upsert({
      issuer: ISSUER,
      subject: "subject-a",
      principalId: "operator-one",
      clientId: "client-one",
      workspaceId: "workspace-one",
      grantedScopes: ["seo:inspect", "seo:status", "seo:execute"],
      note: "first",
    });
    const replaced = store.upsert({
      issuer: ISSUER,
      subject: "subject-a",
      principalId: "operator-one",
      clientId: "client-one",
      workspaceId: "workspace-one",
      grantedScopes: ["seo:status"],
    });
    // A partial update would have kept seo:execute, granting more than the
    // operator typed.
    assert.deepEqual([...replaced.grantedScopes], ["seo:status"]);
    assert.equal(replaced.note, undefined);
    assert.equal(replaced.createdAt, created.createdAt, "creation time survives a replace");
  } finally {
    store.close();
  }
});

/* -------------------------------------------------------------------------- */
/* The administrative CLI                                                     */
/* -------------------------------------------------------------------------- */

test("auth:user:add requires every authorization decision to be stated", () => {
  assert.throws(
    () => parseAuthUserArgs(["add", "--issuer", ISSUER, "--subject", "s"]),
    /requires --principal, --client, --workspace and --scopes/u,
  );
  assert.throws(() => parseAuthUserArgs(["disable"]), /--issuer and --subject are required/u);
  assert.throws(() => parseAuthUserArgs(["grant-everything"]), /Usage/u);

  const parsed = parseAuthUserArgs([
    "add",
    "--issuer",
    ISSUER,
    "--subject",
    "provider-subject-0001",
    "--principal",
    "operator-one",
    "--client",
    "client-one",
    "--workspace",
    "workspace-one",
    "--scopes",
    "seo:inspect seo:status",
  ]);
  assert.equal(parsed.action, "add");
  assert.deepEqual([...(parsed.scopes ?? [])], ["seo:inspect", "seo:status"]);
});

test("the CLI provisions, lists, disables and re-enables an identity", () => {
  const files = fixture();
  try {
    const add = executeAuthUserCommand(
      files.config,
      parseAuthUserArgs([
        "add",
        "--issuer",
        ISSUER,
        "--subject",
        "provider-subject-0001",
        "--principal",
        "operator-one",
        "--client",
        "client-one",
        "--workspace",
        "workspace-one",
        "--scopes",
        "seo:inspect,seo:status",
      ]),
    );
    assert.equal(add.mappings[0]?.principalId, "operator-one");
    assert.equal(add.mappings[0]?.enabled, true);

    const listed = executeAuthUserCommand(files.config, parseAuthUserArgs(["list"]));
    assert.equal(listed.mappings.length, 1);

    const disabled = executeAuthUserCommand(
      files.config,
      parseAuthUserArgs(["disable", "--issuer", ISSUER, "--subject", "provider-subject-0001"]),
    );
    assert.equal(disabled.mappings[0]?.enabled, false);

    const enabled = executeAuthUserCommand(
      files.config,
      parseAuthUserArgs(["enable", "--issuer", ISSUER, "--subject", "provider-subject-0001"]),
    );
    assert.equal(enabled.mappings[0]?.enabled, true);
  } finally {
    files.cleanup();
  }
});

test("command output is sanitized: no full subject, no note, no token", () => {
  const sanitized = sanitizeMapping({
    issuer: ISSUER,
    subject: "auth0|68f3c1d2e4b09a77c0114455",
    principalId: "operator-one",
    clientId: "client-one",
    workspaceId: "workspace-one",
    grantedScopes: ["seo:inspect"],
    enabled: true,
    createdAt: "2026-09-04T00:00:00.000Z",
    updatedAt: "2026-09-04T00:00:00.000Z",
    note: "Arushi, primary operator",
  });

  const asJson = JSON.stringify(sanitized);
  assert.ok(!asJson.includes("auth0|68f3c1d2e4b09a77c0114455"), asJson);
  assert.ok(!asJson.includes("Arushi"), "the operator note is never emitted");
  assert.ok(!Object.prototype.hasOwnProperty.call(sanitized, "note"));
  assert.ok(sanitized.subjectPreview.endsWith("…"), sanitized.subjectPreview);

  const text = formatAuthUserResult({ action: "list", mappings: [sanitized] });
  assert.ok(!text.includes("auth0|68f3c1d2e4b09a77c0114455"), text);
  assert.ok(!text.includes("Arushi"), text);
  assert.ok(text.includes("operator-one"), text);
});

test("an empty listing says plainly that every request would be refused", () => {
  const text = formatAuthUserResult({ action: "list", mappings: [] });
  assert.ok(text.includes("UNKNOWN_SUBJECT"), text);
});
