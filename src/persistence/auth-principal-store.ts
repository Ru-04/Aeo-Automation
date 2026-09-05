import type { AuthPrincipalMapping } from "../domain/auth.js";
import { isPrincipalScope, type PrincipalScope } from "../domain/principal.js";
import { migrateQueueDatabase, openQueueDatabase, type SqliteDatabase } from "./sqlite/database.js";

export class AuthPrincipalStoreError extends Error {
  public constructor(
    public readonly code:
      | "UNKNOWN_MAPPING"
      | "DUPLICATE_PRINCIPAL_ID"
      | "INVALID_IDENTIFIER"
      | "INVALID_SCOPE"
      | "CORRUPT_ROW",
    message: string,
  ) {
    super(message);
    this.name = "AuthPrincipalStoreError";
  }
}

/**
 * Identifier shape for values that address storage.
 *
 * `principalId`, `clientId` and `workspaceId` become directory names under the
 * storage root, so they are constrained to a conservative character set here
 * rather than sanitized at every use. The subject is *not* constrained this way
 * and is never a path component -- it is the provider's opaque value and may
 * legitimately contain anything.
 */
const SAFE_IDENTIFIER = /^[a-z0-9][a-z0-9._-]{0,62}$/u;

function assertSafeIdentifier(name: string, value: string): void {
  if (!SAFE_IDENTIFIER.test(value)) {
    throw new AuthPrincipalStoreError(
      "INVALID_IDENTIFIER",
      `${name} must be 1-63 characters of lowercase letters, digits, dot, underscore or hyphen and must start with a letter or digit. It names a storage namespace, so it cannot be free text.`,
    );
  }
}

/**
 * An email address in any field that reaches storage or a log.
 *
 * The brief is explicit that a Claude account email must never become a
 * filesystem path or database identifier, and the project has twice shipped a
 * diagnostic that wrote an operator's address into an artifact (HANDOFF section
 * 14 item 2, section 15 item 5). Refusing the shape at the boundary is cheaper
 * than auditing every sink.
 */
const EMAIL_SHAPE = /[^\s@]+@[^\s@]+\.[^\s@]+/u;

export interface UpsertMappingInput {
  readonly issuer: string;
  readonly subject: string;
  readonly principalId: string;
  readonly clientId: string;
  readonly workspaceId: string;
  readonly grantedScopes: readonly string[];
  readonly enabled?: boolean;
  readonly note?: string;
}

/**
 * The durable authorization mapping.
 *
 * Lookup is by `(issuer, subject)` because a subject is only unique within its
 * issuer -- `sub: "1"` from two providers is two different people, and a store
 * keyed on the subject alone would conflate them the first time a second issuer
 * was ever configured.
 */
export class AuthPrincipalStore {
  private readonly database: SqliteDatabase;

  public constructor(options: { readonly databasePath: string; readonly busyTimeoutMs: number }) {
    this.database = openQueueDatabase({
      path: options.databasePath,
      busyTimeoutMs: options.busyTimeoutMs,
    });
    migrateQueueDatabase(this.database);
  }

  /** Test seam: an already-open, already-migrated database. */
  public static withDatabase(database: SqliteDatabase): AuthPrincipalStore {
    return Object.create(AuthPrincipalStore.prototype, {
      database: { value: database, enumerable: false },
    }) as AuthPrincipalStore;
  }

  /**
   * Creates or replaces one mapping.
   *
   * Replacing rather than merging is deliberate: a partial update of an
   * authorization record invites a change that grants more than the operator
   * typed, because whatever they did not mention keeps its old value.
   */
  public upsert(input: UpsertMappingInput): AuthPrincipalMapping {
    assertSafeIdentifier("principalId", input.principalId);
    assertSafeIdentifier("clientId", input.clientId);
    assertSafeIdentifier("workspaceId", input.workspaceId);
    if (input.subject.trim() === "") {
      throw new AuthPrincipalStoreError("INVALID_IDENTIFIER", "subject must not be empty");
    }
    for (const [field, value] of Object.entries({
      principalId: input.principalId,
      clientId: input.clientId,
      workspaceId: input.workspaceId,
      note: input.note ?? "",
    })) {
      if (EMAIL_SHAPE.test(value)) {
        throw new AuthPrincipalStoreError(
          "INVALID_IDENTIFIER",
          `${field} looks like an email address. An account email is never an application identifier or an audit value; use an opaque local identifier instead.`,
        );
      }
    }

    const scopes = normaliseScopes(input.grantedScopes);
    const now = new Date().toISOString();

    // A principal id addresses a storage namespace, so letting a second subject
    // claim one would merge two people's workbooks, runs and outputs. Checked
    // explicitly to produce an actionable error rather than a constraint name.
    const clash = this.database
      .prepare(
        "SELECT issuer, subject FROM auth_principals WHERE principal_id = ? AND NOT (issuer = ? AND subject = ?)",
      )
      .get(input.principalId, input.issuer, input.subject) as
      { issuer: string; subject: string } | undefined;
    if (clash !== undefined) {
      throw new AuthPrincipalStoreError(
        "DUPLICATE_PRINCIPAL_ID",
        `principalId ${input.principalId} is already mapped to a different subject. A principal id names a storage namespace and cannot be shared.`,
      );
    }

    const existing = this.find(input.issuer, input.subject);
    this.database
      .prepare(
        `INSERT INTO auth_principals
           (issuer, subject, principal_id, client_id, workspace_id, granted_scopes, enabled, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (issuer, subject) DO UPDATE SET
           principal_id = excluded.principal_id,
           client_id = excluded.client_id,
           workspace_id = excluded.workspace_id,
           granted_scopes = excluded.granted_scopes,
           enabled = excluded.enabled,
           note = excluded.note,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.issuer,
        input.subject,
        input.principalId,
        input.clientId,
        input.workspaceId,
        scopes.join(" "),
        input.enabled === false ? 0 : 1,
        input.note ?? null,
        existing?.createdAt ?? now,
        now,
      );
    return this.require(input.issuer, input.subject);
  }

  /** Enables or disables a mapping. Disabling is this server's revocation. */
  public setEnabled(issuer: string, subject: string, enabled: boolean): AuthPrincipalMapping {
    const result = this.database
      .prepare(
        "UPDATE auth_principals SET enabled = ?, updated_at = ? WHERE issuer = ? AND subject = ?",
      )
      .run(enabled ? 1 : 0, new Date().toISOString(), issuer, subject);
    if (Number(result.changes) === 0) {
      throw new AuthPrincipalStoreError(
        "UNKNOWN_MAPPING",
        "No authorization mapping exists for that issuer and subject",
      );
    }
    return this.require(issuer, subject);
  }

  public find(issuer: string, subject: string): AuthPrincipalMapping | undefined {
    const row = this.database
      .prepare("SELECT * FROM auth_principals WHERE issuer = ? AND subject = ?")
      .get(issuer, subject);
    return row === undefined || row === null ? undefined : toMapping(row);
  }

  public require(issuer: string, subject: string): AuthPrincipalMapping {
    const found = this.find(issuer, subject);
    if (found === undefined) {
      throw new AuthPrincipalStoreError(
        "UNKNOWN_MAPPING",
        "No authorization mapping exists for that issuer and subject",
      );
    }
    return found;
  }

  /** Every mapping, oldest first. Used by the administrative CLI and preflight. */
  public list(): readonly AuthPrincipalMapping[] {
    return this.database
      .prepare("SELECT * FROM auth_principals ORDER BY created_at ASC, subject ASC")
      .all()
      .map(toMapping);
  }

  public close(): void {
    this.database.close();
  }
}

/**
 * Parses and validates a stored scope string.
 *
 * An unrecognised scope is dropped rather than carried: this vocabulary is the
 * authorization boundary, and a value that no `requireScope` will ever match is
 * either a typo or a scope from a build that is not this one. Dropping is safe;
 * carrying it forward to some future build that *does* understand it is not.
 */
function normaliseScopes(values: readonly string[]): readonly PrincipalScope[] {
  const seen = new Set<PrincipalScope>();
  for (const raw of values) {
    for (const candidate of raw.split(/\s+/u)) {
      if (candidate === "") continue;
      if (!isPrincipalScope(candidate)) {
        throw new AuthPrincipalStoreError(
          "INVALID_SCOPE",
          `Unknown scope: ${candidate}. Granting a scope this build does not understand would record an authorization decision nothing enforces.`,
        );
      }
      seen.add(candidate);
    }
  }
  if (seen.size === 0) {
    throw new AuthPrincipalStoreError(
      "INVALID_SCOPE",
      "At least one scope must be granted. A mapping with no scopes authorizes nothing and is better expressed by not creating it.",
    );
  }
  return Object.freeze([...seen]);
}

/** A stored scope column is a space-delimited string; anything else is corrupt. */
function readScopeString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function toMapping(row: unknown): AuthPrincipalMapping {
  const record = row as Record<string, unknown>;
  const scopes = readScopeString(record.granted_scopes).split(/\s+/u).filter(isPrincipalScope);
  if (typeof record.issuer !== "string" || typeof record.subject !== "string") {
    throw new AuthPrincipalStoreError(
      "CORRUPT_ROW",
      "An authorization row is missing its identity",
    );
  }
  const note = record.note;
  return Object.freeze({
    issuer: record.issuer,
    subject: record.subject,
    principalId: String(record.principal_id),
    clientId: String(record.client_id),
    workspaceId: String(record.workspace_id),
    grantedScopes: Object.freeze(scopes),
    enabled: Number(record.enabled) === 1,
    createdAt: String(record.created_at),
    updatedAt: String(record.updated_at),
    ...(typeof note === "string" && note !== "" ? { note } : {}),
  });
}
