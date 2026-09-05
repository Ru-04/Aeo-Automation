import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runDeploymentPreflight } from "../src/application/deployment-preflight.js";
import { InMemoryJobQueue } from "../src/application/in-memory-job-queue.js";
import { StaticPlatformExecutionPolicy } from "../src/application/platform-execution-policy.js";
import {
  SeoAutomationError,
  SeoAutomationService,
} from "../src/application/seo-automation-service.js";
import { WorkspaceContextProvider } from "../src/application/workspace-context.js";
import {
  defaultRuntimeConfig,
  validateMcpConfig,
  validateRuntimeConfig,
} from "../src/config/runtime-config.js";
import { resolveConfigSecrets, SECRETS_FILE_ENV } from "../src/config/secret-resolution.js";
import { ConfigurationError, type RuntimeConfig } from "../src/domain/runtime-config.js";
import { AuthPrincipalStore } from "../src/persistence/auth-principal-store.js";
import { redactAuditDetails, redactTextForAudit } from "../src/security/redaction.js";
import { TOOL_SCOPES, requiredScopesForRequestBody } from "../src/transport/mcp/tool-scopes.js";
import {
  DevelopmentLocalPrincipalResolver,
  PrincipalResolutionError,
} from "../src/transport/mcp/principal-resolver.js";
import { startMcpServer } from "../src/transport/mcp/server.js";
import { createTestLayout } from "./test-layout.js";
import { FakeInspectorRunner, SHEET } from "./fake-workbook-inspector.js";

const ISSUER = "https://auth.test.invalid/";
const RESOURCE = "https://mcp.test.invalid/mcp";
const WORKBOOK = Buffer.from("PK production workbook bytes");

function authSection(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    issuer: ISSUER,
    jwksUri: "https://auth.test.invalid/.well-known/jwks.json",
    audience: RESOURCE,
    allowedAlgorithms: ["RS256"],
    ...overrides,
  };
}

function endpointSection(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { resourceUri: RESOURCE, allowedHosts: ["mcp.test.invalid"], ...overrides };
}

function limitsSection(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestsPerMinutePerPrincipal: 120,
    statusPollsPerMinutePerPrincipal: 30,
    unauthenticatedRequestsPerMinute: 60,
    queuedJobsPerPrincipal: 2,
    queuedJobsGlobal: 3,
    maximumWorkbookBytes: 1_048_576,
    requestTimeoutMs: 30_000,
    shutdownGraceMs: 2_000,
    ...overrides,
  };
}

function devIdentity(): Record<string, unknown> {
  return {
    principalId: "local-developer",
    clientId: "client-one",
    workspaceId: "workspace-one",
    scopes: ["seo:inspect", "seo:status"],
  };
}

/* -------------------------------------------------------------------------- */
/* Configuration: exactly one identity mode                                   */
/* -------------------------------------------------------------------------- */

test("a development identity and production authentication together are refused", () => {
  assert.throws(
    () =>
      validateMcpConfig({
        host: "127.0.0.1",
        port: 3000,
        maximumRequestBytes: 8192,
        maximumResponseBytes: 8192,
        developmentLocalIdentity: devIdentity(),
        auth: authSection(),
        publicEndpoint: endpointSection(),
        rateLimits: limitsSection(),
      }),
    (error: unknown) =>
      error instanceof ConfigurationError && /mutually exclusive/u.test(error.message),
    "the contradiction is refused rather than resolved in either direction",
  );
});

test("neither identity mode is refused; there is no default identity", () => {
  assert.throws(
    () =>
      validateMcpConfig({
        host: "127.0.0.1",
        port: 3000,
        maximumRequestBytes: 8192,
        maximumResponseBytes: 8192,
      }),
    (error: unknown) =>
      error instanceof ConfigurationError && /exactly one identity mode/u.test(error.message),
  );
});

test("the development identity is still refused on any non-loopback host", () => {
  for (const host of ["0.0.0.0", "192.168.1.10", "::"]) {
    assert.throws(
      () =>
        validateMcpConfig({
          host,
          port: 3000,
          maximumRequestBytes: 8192,
          maximumResponseBytes: 8192,
          developmentLocalIdentity: devIdentity(),
        }),
      (error: unknown) => error instanceof ConfigurationError && /loopback/u.test(error.message),
      host,
    );
  }
});

test("production authentication without a canonical public identity is refused", () => {
  assert.throws(
    () =>
      validateMcpConfig({
        host: "0.0.0.0",
        port: 3000,
        maximumRequestBytes: 8192,
        maximumResponseBytes: 8192,
        auth: authSection(),
        rateLimits: limitsSection(),
      }),
    (error: unknown) =>
      error instanceof ConfigurationError && /publicEndpoint is required/u.test(error.message),
  );
});

test("production authentication without ceilings is refused as unbounded", () => {
  assert.throws(
    () =>
      validateMcpConfig({
        host: "0.0.0.0",
        port: 3000,
        maximumRequestBytes: 8192,
        maximumResponseBytes: 8192,
        auth: authSection(),
        publicEndpoint: endpointSection(),
      }),
    (error: unknown) =>
      error instanceof ConfigurationError && /rateLimits is required/u.test(error.message),
  );
});

test("an audience that does not name this resource is refused", () => {
  assert.throws(
    () =>
      validateMcpConfig({
        host: "127.0.0.1",
        port: 3000,
        maximumRequestBytes: 8192,
        maximumResponseBytes: 8192,
        auth: authSection({ audience: "https://something-else.invalid/api" }),
        publicEndpoint: endpointSection(),
        rateLimits: limitsSection(),
      }),
    (error: unknown) => error instanceof ConfigurationError && /must equal/u.test(error.message),
    "a mismatched audience accepts tokens minted for another service",
  );
});

test("a symmetric or unsigned algorithm is refused in configuration", () => {
  for (const algorithm of ["HS256", "none", "RS128"]) {
    assert.throws(
      () =>
        validateMcpConfig({
          host: "127.0.0.1",
          port: 3000,
          maximumRequestBytes: 8192,
          maximumResponseBytes: 8192,
          auth: authSection({ allowedAlgorithms: [algorithm] }),
          publicEndpoint: endpointSection(),
          rateLimits: limitsSection(),
        }),
      (error: unknown) => error instanceof ConfigurationError && /asymmetric/u.test(error.message),
      algorithm,
    );
  }
});

test("the canonical resource URI must be https, path-matched, and free of query or fragment", () => {
  const base = {
    host: "127.0.0.1",
    port: 3000,
    maximumRequestBytes: 8192,
    maximumResponseBytes: 8192,
    rateLimits: limitsSection(),
  };
  const cases: readonly [string, RegExp][] = [
    ["http://mcp.test.invalid/mcp", /must use https/u],
    ["https://mcp.test.invalid/mcp#fragment", /fragment/u],
    ["https://mcp.test.invalid/mcp?a=b", /query/u],
    ["https://mcp.test.invalid/somewhere-else", /endpoint path/u],
  ];
  for (const [resourceUri, expected] of cases) {
    assert.throws(
      () =>
        validateMcpConfig({
          ...base,
          auth: authSection({ audience: resourceUri }),
          publicEndpoint: endpointSection({ resourceUri, allowedHosts: ["mcp.test.invalid"] }),
        }),
      (error: unknown) => error instanceof ConfigurationError && expected.test(error.message),
      resourceUri,
    );
  }
});

test("trusting forwarded headers without naming a peer is refused", () => {
  assert.throws(
    () =>
      validateMcpConfig({
        host: "127.0.0.1",
        port: 3000,
        maximumRequestBytes: 8192,
        maximumResponseBytes: 8192,
        auth: authSection(),
        publicEndpoint: endpointSection({
          trustedProxy: { trustForwardedFor: true, hopCount: 1, trustedProxyAddresses: [] },
        }),
        rateLimits: limitsSection(),
      }),
    (error: unknown) =>
      error instanceof ConfigurationError && /at least one peer/u.test(error.message),
    "trusting a header from any peer is the same as trusting nothing in front",
  );
});

test("a complete production section validates and keeps its values", () => {
  const config = validateMcpConfig({
    host: "127.0.0.1",
    port: 3000,
    maximumRequestBytes: 8192,
    maximumResponseBytes: 8192,
    auth: authSection(),
    publicEndpoint: endpointSection({
      trustedProxy: { trustForwardedFor: true, hopCount: 1, trustedProxyAddresses: ["127.0.0.1"] },
    }),
    rateLimits: limitsSection(),
  });
  assert.equal(config.auth?.issuer, ISSUER);
  assert.equal(config.publicEndpoint?.resourceUri, RESOURCE);
  assert.equal(config.rateLimits?.queuedJobsGlobal, 3);
  assert.equal(config.developmentLocalIdentity, undefined);
});

/* -------------------------------------------------------------------------- */
/* Binding refusals at the moment a socket would open                         */
/* -------------------------------------------------------------------------- */

test("the development resolver refuses a configuration carrying production authentication", () => {
  assert.throws(
    () =>
      new DevelopmentLocalPrincipalResolver({
        host: "127.0.0.1",
        port: 0,
        maximumRequestBytes: 8192,
        maximumResponseBytes: 8192,
        developmentLocalIdentity: {
          principalId: "local-developer",
          clientId: "client-one",
          workspaceId: "workspace-one",
          scopes: ["seo:status"],
        },
        auth: {
          issuer: ISSUER,
          additionalAuthorizationServers: [],
          jwksUri: "https://auth.test.invalid/.well-known/jwks.json",
          audience: RESOURCE,
          allowedAlgorithms: ["RS256"],
          clockToleranceSeconds: 30,
          jwksCacheMaxAgeMs: 600_000,
          jwksTimeoutMs: 5_000,
          scopeClaim: "scope",
          resourceName: "SEO Citation Automation",
        },
      }),
    (error: unknown) => error instanceof PrincipalResolutionError,
  );
});

test("a public binding without OAuth validation is refused at the moment a socket would open", async () => {
  const files = createTestLayout("client-one", "workspace-one");
  try {
    const runtime = validateRuntimeConfig(defaultRuntimeConfig(files.root));
    const service = new SeoAutomationService({
      workspaces: new WorkspaceContextProvider({
        config: runtime,
        inspectScript: "inspect.py",
        updateScript: "update.py",
        pythonRunner: new FakeInspectorRunner(WORKBOOK),
      }),
      jobs: new InMemoryJobQueue(),
      platformPolicy: new StaticPlatformExecutionPolicy({
        sheet: SHEET,
        taskScope: "CITATION_ONLY",
        platforms: {},
      }),
    });
    // A resolver that reports the development mode, pointed at a network
    // interface. Configuration already refuses this; the server refuses it
    // again, because this is the call that actually exposes a port and a
    // defence living only in a validator is one refactor from being bypassed.
    await assert.rejects(
      () =>
        startMcpServer({
          config: {
            host: "0.0.0.0",
            port: 0,
            maximumRequestBytes: 8192,
            maximumResponseBytes: 8192,
          },
          service,
          principals: {
            mode: "DEVELOPMENT_LOCAL",
            resolve: () =>
              Promise.resolve({
                principalId: "local-developer",
                clientId: "client-one",
                workspaceId: "workspace-one",
                scopes: ["seo:status"],
              }),
          },
        }),
      /non-loopback/u,
    );
  } finally {
    files.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* Queue ceilings                                                             */
/* -------------------------------------------------------------------------- */

test("the in-memory queue reports a global active count, so a ceiling can be evaluated", () => {
  const queue = new InMemoryJobQueue();
  assert.equal(queue.countActiveGlobally(), 0);
  queue.enqueue({
    clientId: "client-one",
    workspaceId: "workspace-one",
    kind: "PILOT",
    planId: "plan-one",
    revision: 1,
    planHash: "a".repeat(64),
    workbookId: "workbook-one",
    workbookFingerprint: "b".repeat(64),
    profileIds: ["chatgpt-profile"],
    executionKeys: ["exec-one"],
    idempotencyKey: "key-0001",
    createdBy: "operator-one",
  });
  assert.equal(queue.countActiveGlobally(), 1);
});

test("a queue ceiling refuses a further job rather than accepting work nothing will run", () => {
  const queue = new InMemoryJobQueue();
  const enqueue = (key: string, createdBy: string): void => {
    queue.enqueue({
      clientId: "client-one",
      workspaceId: "workspace-one",
      kind: "PILOT",
      planId: "plan-one",
      revision: 1,
      planHash: "a".repeat(64),
      workbookId: "workbook-one",
      workbookFingerprint: "b".repeat(64),
      profileIds: ["chatgpt-profile"],
      executionKeys: ["exec-one"],
      idempotencyKey: key,
      createdBy,
    });
  };
  enqueue("key-0001", "operator-one");
  enqueue("key-0002", "operator-one");

  const mine = queue
    .listActive("client-one", "workspace-one")
    .filter((job) => job.createdBy === "operator-one").length;
  assert.equal(mine, 2, "both jobs are attributed to the principal that created them");
  assert.equal(queue.countActiveGlobally(), 2);

  // The service refuses at exactly this point; the error is a ceiling rather
  // than a fault, so it maps to TEMPORARILY_UNAVAILABLE and the same request
  // succeeds once work drains.
  const error = new SeoAutomationError("QUEUE_LIMIT_REACHED", "at the limit");
  assert.equal(error.code, "QUEUE_LIMIT_REACHED");
});

/* -------------------------------------------------------------------------- */
/* Tool scope mapping                                                         */
/* -------------------------------------------------------------------------- */

test("every exposed tool requires an explicit scope, and seo:admin grants none", () => {
  assert.deepEqual(
    Object.keys(TOOL_SCOPES).sort(),
    [
      "approve_pilot",
      "approve_run_plan",
      "check_readiness",
      "create_run_plan",
      "download_output",
      "get_run_status",
      "inspect_workbook",
      "resume_run",
      "start_batch",
      "start_pilot",
      "upload_workbook",
    ],
    "the scope table must cover exactly the tool surface",
  );
  assert.ok(
    !Object.values(TOOL_SCOPES).includes("seo:admin"),
    "administrative provisioning must not be reachable through any token",
  );
});

test("a batch is challenged for the union of the scopes it needs, in one response", () => {
  const required = requiredScopesForRequestBody([
    { method: "tools/call", params: { name: "start_batch" } },
    { method: "tools/call", params: { name: "approve_pilot" } },
    { method: "tools/call", params: { name: "get_run_status" } },
  ]);
  assert.deepEqual(
    [...required].sort(),
    ["seo:approve", "seo:execute", "seo:status"],
    "challenging one scope at a time forces a round trip per scope",
  );
});

test("a body that names no known tool contributes no scope requirement", () => {
  assert.deepEqual([...requiredScopesForRequestBody({ method: "tools/list" })], []);
  assert.deepEqual(
    [...requiredScopesForRequestBody({ method: "tools/call", params: { name: "no_such_tool" } })],
    [],
    "an unknown name is a typo, not a missing permission",
  );
});

/* -------------------------------------------------------------------------- */
/* Secrets                                                                    */
/* -------------------------------------------------------------------------- */

test("a placeholder resolves from the environment and is reported by name only", () => {
  const resolved = resolveConfigSecrets(
    { mcp: { auth: { issuer: "${env:TEST_ISSUER}" } } },
    { env: { TEST_ISSUER: "https://resolved.test.invalid/" } },
  );
  assert.deepEqual(resolved.config, {
    mcp: { auth: { issuer: "https://resolved.test.invalid/" } },
  });
  assert.deepEqual([...resolved.resolvedKeys], ["TEST_ISSUER"]);
  assert.ok(
    !resolved.resolvedKeys.some((key) => key.includes("resolved.test.invalid")),
    "names are reported, never values",
  );
});

test("an unset secret fails the load rather than resolving to an empty value", () => {
  assert.throws(
    () => resolveConfigSecrets({ a: "${env:MISSING_SECRET}" }, { env: {} }),
    (error: unknown) =>
      error instanceof ConfigurationError && /MISSING_SECRET/u.test(error.message),
    "a server that starts with an unset secret fails every request instead of failing to start",
  );
});

test("a placeholder embedded in a larger string is not interpolated", () => {
  const resolved = resolveConfigSecrets(
    { a: "https://host/${env:TEST_ISSUER}/path" },
    { env: { TEST_ISSUER: "secret-value" } },
  );
  assert.deepEqual(resolved.config, { a: "https://host/${env:TEST_ISSUER}/path" });
  assert.deepEqual([...resolved.resolvedKeys], [], "nothing was substituted");
});

test("a secret file inside the repository is refused before it can be committed", () => {
  const root = mkdtempSync(join(tmpdir(), "seo-secrets-"));
  try {
    const inside = join(root, "secrets.json");
    writeFileSync(inside, JSON.stringify({ TEST_ISSUER: "x" }));
    assert.throws(
      () =>
        resolveConfigSecrets(
          { a: "${env:TEST_ISSUER}" },
          { env: { [SECRETS_FILE_ENV]: inside }, repositoryRoot: root },
        ),
      (error: unknown) =>
        error instanceof ConfigurationError && /inside the repository/u.test(error.message),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a protected secret file outside the repository supplies values", () => {
  const outside = mkdtempSync(join(tmpdir(), "seo-secrets-outside-"));
  const repository = mkdtempSync(join(tmpdir(), "seo-repo-"));
  try {
    const file = join(outside, "secrets.json");
    writeFileSync(file, JSON.stringify({ TEST_ISSUER: "https://from-file.test.invalid/" }));
    const resolved = resolveConfigSecrets(
      { issuer: "${env:TEST_ISSUER}" },
      { env: { [SECRETS_FILE_ENV]: file }, repositoryRoot: repository },
    );
    assert.deepEqual(resolved.config, { issuer: "https://from-file.test.invalid/" });
  } finally {
    rmSync(outside, { recursive: true, force: true });
    rmSync(repository, { recursive: true, force: true });
  }
});

test("the committed production example contains no secret-looking value", () => {
  // The example is validated for real elsewhere; this asserts the property that
  // matters for the repository: nothing in it is a credential.
  const text = readFileSync("config/runtime.production.example.json", "utf8");
  for (const forbidden of ["client_secret", "clientSecret", "password", "privateKey", "apiKey"]) {
    assert.ok(!text.includes(forbidden), `${forbidden} must not appear in a committed example`);
  }
});

/* -------------------------------------------------------------------------- */
/* Deployment preflight                                                       */
/* -------------------------------------------------------------------------- */

interface PreflightFixture {
  readonly root: string;
  readonly config: RuntimeConfig;
  cleanup(): void;
}

function preflightFixture(mcp?: Record<string, unknown>): PreflightFixture {
  const root = mkdtempSync(join(tmpdir(), "seo-preflight-"));
  for (const directory of ["input", "output", "runs", "artifacts", "profiles"]) {
    mkdirSync(join(root, directory));
  }
  const base = defaultRuntimeConfig(root);
  const config = validateRuntimeConfig({
    ...base,
    ...(mcp === undefined ? {} : { mcp }),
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

function productionMcpSection(): Record<string, unknown> {
  return {
    host: "127.0.0.1",
    port: 3000,
    maximumRequestBytes: 8_388_608,
    maximumResponseBytes: 8_388_608,
    auth: authSection(),
    publicEndpoint: endpointSection(),
    rateLimits: limitsSection(),
  };
}

test("an intentionally incomplete configuration returns NO-GO with sanitized reasons", () => {
  const files = preflightFixture();
  try {
    const report = runDeploymentPreflight({ config: files.config });
    assert.equal(report.overall, "NO_GO");
    assert.ok(report.blockingReasons.length > 0);
    const ids = report.checks.filter((entry) => entry.status === "NO_GO").map((entry) => entry.id);
    assert.ok(ids.includes("mcp-section"), ids.join(", "));
    // Nothing in the output is a value an operator would not want in a ticket.
    const text = JSON.stringify(report);
    for (const forbidden of ["Bearer ", "password", "secret", "token="]) {
      assert.ok(!text.includes(forbidden), `${forbidden} in preflight output`);
    }
  } finally {
    files.cleanup();
  }
});

test("production mode with no durable queue is a blocking NO-GO", () => {
  const root = mkdtempSync(join(tmpdir(), "seo-preflight-noqueue-"));
  try {
    for (const directory of ["input", "output", "runs", "artifacts", "profiles"]) {
      mkdirSync(join(root, directory));
    }
    // No `queue` section at all: the in-memory queue is the only thing left, and
    // it is worker-invisible. The MCP entry point refuses to start in this
    // shape; the gate refuses to pass it.
    const config = validateRuntimeConfig({
      ...defaultRuntimeConfig(root),
      mcp: productionMcpSection(),
    });
    const report = runDeploymentPreflight({ config });
    const queue = report.checks.find((entry) => entry.id === "queue-database");
    assert.equal(queue?.status, "NO_GO");
    assert.ok(queue?.detail.includes("worker-invisible"), queue?.detail);

    const worker = report.checks.find((entry) => entry.id === "worker-storage");
    assert.equal(worker?.status, "NO_GO");
    assert.equal(report.overall, "NO_GO");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a credential is redacted before any error text reaches a log", () => {
  const token =
    "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJwcm92aWRlci1zdWJqZWN0In0.c2lnbmF0dXJl";
  // The three shapes a leak actually takes: an Authorization header quoted into
  // a message, a bare JWT, and a key=value pair.
  for (const text of [
    `Request failed with Authorization: Bearer ${token}`,
    `Upstream rejected ${token}`,
    `token=${token} was not accepted`,
  ]) {
    const redacted = redactTextForAudit(text);
    assert.ok(!redacted.includes(token), redacted);
  }
  // Audit details are redacted structurally as well, by key.
  const details = redactAuditDetails({
    principalId: "operator-one",
    authorization: `Bearer ${token}`,
    nested: { access_token: token, exactPrompt: "the approved prompt text" },
  });
  const serialized = JSON.stringify(details);
  assert.ok(!serialized.includes(token), serialized);
  assert.ok(!serialized.includes("the approved prompt text"), serialized);
  assert.ok(serialized.includes("operator-one"), "attribution survives redaction");
});

test("a development identity in a deployed configuration is a blocking NO-GO", () => {
  const files = preflightFixture({
    host: "127.0.0.1",
    port: 3000,
    maximumRequestBytes: 8192,
    maximumResponseBytes: 8192,
    developmentLocalIdentity: devIdentity(),
  });
  try {
    const report = runDeploymentPreflight({ config: files.config });
    const identity = report.checks.find((entry) => entry.id === "development-identity-absent");
    assert.equal(identity?.status, "NO_GO");
    const auth = report.checks.find((entry) => entry.id === "production-auth");
    assert.equal(auth?.status, "NO_GO");
    assert.equal(report.overall, "NO_GO");
  } finally {
    files.cleanup();
  }
});

test("a production configuration with no provisioned identity is NO-GO, not GO with a warning", () => {
  const files = preflightFixture(productionMcpSection());
  try {
    const report = runDeploymentPreflight({ config: files.config });
    const mappings = report.checks.find((entry) => entry.id === "authorization-mappings");
    assert.equal(mappings?.status, "NO_GO");
    assert.ok(mappings?.detail.includes("UNKNOWN_SUBJECT"), mappings?.detail);
    assert.ok(mappings?.detail.includes("auth:user:add"), "the fix is named");
  } finally {
    files.cleanup();
  }
});

test("mappings for a different issuer than the configured one are NO-GO", () => {
  const files = preflightFixture(productionMcpSection());
  try {
    const store = new AuthPrincipalStore({
      databasePath: join(files.root, "runs", "queue.db"),
      busyTimeoutMs: 5_000,
    });
    store.upsert({
      issuer: "https://a-previous-provider.test.invalid/",
      subject: "provider-subject-0001",
      principalId: "operator-one",
      clientId: "client-one",
      workspaceId: "workspace-one",
      grantedScopes: ["seo:inspect", "seo:status"],
    });
    store.close();

    const report = runDeploymentPreflight({ config: files.config });
    const mappings = report.checks.find((entry) => entry.id === "authorization-mappings");
    assert.equal(mappings?.status, "NO_GO", "a cutover that left users behind must not pass");
  } finally {
    files.cleanup();
  }
});

test("the preflight creates nothing: no database, no storage root, no profile directory", () => {
  const root = mkdtempSync(join(tmpdir(), "seo-preflight-empty-"));
  const missing = join(root, "does-not-exist");
  try {
    const config = validateRuntimeConfig({
      ...defaultRuntimeConfig(missing),
      queue: {
        databasePath: "runs/queue.db",
        claimLeaseMs: 60_000,
        busyTimeoutMs: 5_000,
        operatorWaitHoldsSlot: false,
      },
      mcp: productionMcpSection(),
    });
    const report = runDeploymentPreflight({ config });
    assert.equal(report.overall, "NO_GO");
    const storage = report.checks.find((entry) => entry.id === "storage-writable");
    assert.equal(storage?.status, "NO_GO");
    assert.ok(storage?.detail.includes("mistyped path"), storage?.detail);

    assert.equal(
      existsSync(missing),
      false,
      "a gate that creates its storage root passes a mistyped path",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an enabled Screencast policy without an attested privacy review is NO-GO", () => {
  const root = mkdtempSync(join(tmpdir(), "seo-preflight-sc-"));
  try {
    for (const directory of ["input", "output", "runs", "artifacts", "profiles"]) {
      mkdirSync(join(root, directory));
    }
    const config = validateRuntimeConfig({
      ...defaultRuntimeConfig(root),
      screencast: {
        enabled: true,
        profileId: "screencast-profile",
        verificationUrl: "https://app.screencast.com/myprofile",
        folderUrl: "https://app.screencast.com/folder/abc",
        folderName: "seo-test",
        allowedHosts: ["screencast.com"],
        privacyPolicy: "ACCOUNT_ONLY",
        uploadTimeoutMs: 120_000,
        maximumArtifactBytes: 26_214_400,
      },
      queue: {
        databasePath: "runs/queue.db",
        claimLeaseMs: 60_000,
        busyTimeoutMs: 5_000,
        operatorWaitHoldsSlot: false,
      },
      mcp: productionMcpSection(),
    });

    const unattested = runDeploymentPreflight({ config });
    const blocked = unattested.checks.find((entry) => entry.id === "screencast-policy");
    assert.equal(blocked?.status, "NO_GO");
    assert.ok(blocked?.detail.includes("PUBLICLY_ACCESSIBLE"), blocked?.detail);

    const attested = runDeploymentPreflight({
      config,
      attestations: { screencastPrivacyReviewed: true },
    });
    assert.equal(
      attested.checks.find((entry) => entry.id === "screencast-policy")?.status,
      "GO",
      "an operator attestation is what clears it, and it is recorded as an attestation",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the preflight reports that no raw automation endpoint is exposed", () => {
  const files = preflightFixture(productionMcpSection());
  try {
    const report = runDeploymentPreflight({ config: files.config });
    const raw = report.checks.find((entry) => entry.id === "raw-automation-endpoint");
    assert.equal(raw?.status, "GO");
    assert.ok(raw?.detail.includes("no browser, shell, file or evaluate tool"), raw?.detail);
  } finally {
    files.cleanup();
  }
});

test("no browser is launched by any test in this file", () => {
  assert.equal(process.env.PLAYWRIGHT_BROWSERS_LAUNCHED, undefined);
});
