import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";

import { resolveSafeChild } from "../../config/path-safety.js";
import { ConfigurationError } from "../../domain/runtime-config.js";
import type { QueueRuntimeConfig, RuntimeConfig } from "../../domain/runtime-config.js";

/**
 * The embedded database surface this project uses.
 *
 * Declared structurally rather than importing Node's types directly so a test
 * can substitute a double, and so the one place that depends on `node:sqlite`
 * is the loader below.
 */
export interface SqliteStatement {
  run(...parameters: readonly unknown[]): { changes: number | bigint };
  get(...parameters: readonly unknown[]): unknown;
  all(...parameters: readonly unknown[]): unknown[];
}

export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

/**
 * The schema this build understands.
 *
 * Forward-only: a database at a LOWER version is migrated up, and one at a
 * HIGHER version is refused. Refusing is the important half -- a newer worker
 * may have added columns this build would silently ignore, and a queue is
 * exactly the wrong place to guess.
 */
export const SCHEMA_VERSION = 2;

export class QueueDatabaseError extends Error {
  public constructor(
    public readonly code:
      "SQLITE_UNAVAILABLE" | "SCHEMA_TOO_NEW" | "SCHEMA_CORRUPT" | "MIGRATION_FAILED",
    message: string,
  ) {
    super(message);
    this.name = "QueueDatabaseError";
  }
}

/**
 * Opens `node:sqlite`, or explains precisely why it is unavailable.
 *
 * The module is built into Node but was gated behind `--experimental-sqlite`
 * before Node 23.4. This project's engine range starts at 22, so an operator on
 * Node 22 gets an actionable message rather than a module-not-found stack.
 */
function loadSqlite(): { DatabaseSync: new (path: string) => SqliteDatabase } {
  try {
    // `createRequire` rather than a dynamic import: this package is ESM, and the
    // callers of `openQueueDatabase` are synchronous, so an awaited import would
    // force every repository above it to become async for one built-in module.
    const load = createRequire(import.meta.url);
    const sqlite = load("node:sqlite") as {
      DatabaseSync: new (path: string) => SqliteDatabase;
    };
    if (typeof sqlite.DatabaseSync !== "function") {
      throw new Error("DatabaseSync is not available");
    }
    return sqlite;
  } catch (error) {
    throw new QueueDatabaseError(
      "SQLITE_UNAVAILABLE",
      `The built-in node:sqlite module is unavailable on this runtime (${process.version}). Use Node 23.4 or newer, or start Node with --experimental-sqlite. Original: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Resolves the queue database path inside the trusted storage root.
 *
 * The path is server configuration only. `resolveSafeChild` refuses traversal
 * and symlinked segments, so a misconfiguration cannot place the queue outside
 * the approved storage root.
 */
export function resolveQueueDatabasePath(config: RuntimeConfig, queue: QueueRuntimeConfig): string {
  const resolved = resolveSafeChild(config.workspaceDir, queue.databasePath);
  if (resolved === config.workspaceDir) {
    throw new ConfigurationError("config.queue.databasePath must name a file");
  }
  return resolved;
}

export interface OpenQueueDatabaseOptions {
  readonly path: string;
  readonly busyTimeoutMs: number;
  /** Injected in tests; production loads `node:sqlite`. */
  readonly open?: (path: string) => SqliteDatabase;
}

/**
 * Opens the queue database with the settings two cooperating processes need.
 *
 * WAL lets the MCP process read while the worker writes, and `busy_timeout`
 * makes a contended write wait rather than fail -- without it, two processes
 * touching the same file turn ordinary contention into errors.
 */
export function openQueueDatabase(options: OpenQueueDatabaseOptions): SqliteDatabase {
  mkdirSync(dirname(options.path), { recursive: true });
  const open = options.open ?? ((path: string) => new (loadSqlite().DatabaseSync)(path));
  const database = open(options.path);
  // An in-memory database cannot use WAL; a file one should.
  database.exec("PRAGMA journal_mode = WAL");
  database.exec(`PRAGMA busy_timeout = ${String(options.busyTimeoutMs)}`);
  database.exec("PRAGMA foreign_keys = ON");
  // Durability over speed: a queue that loses an acknowledged enqueue on power
  // loss is worse than a slow one.
  database.exec("PRAGMA synchronous = FULL");
  return database;
}

/** Reads the recorded schema version, or 0 for a fresh database. */
export function readSchemaVersion(database: SqliteDatabase): number {
  database.exec(
    "CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL, applied_at TEXT NOT NULL)",
  );
  const row = database.prepare("SELECT MAX(version) AS version FROM schema_version").get() as
    { version: number | null } | undefined;
  return row?.version ?? 0;
}

interface Migration {
  readonly version: number;
  readonly statements: readonly string[];
}

/**
 * Forward-only migrations.
 *
 * Each runs inside one transaction, so a failure leaves the database at its
 * previous version rather than half-migrated -- the rollback is SQLite's, not
 * a compensating script that could itself fail.
 */
const MIGRATIONS: readonly Migration[] = Object.freeze([
  {
    version: 1,
    statements: Object.freeze([
      `CREATE TABLE jobs (
         job_id TEXT PRIMARY KEY,
         client_id TEXT NOT NULL,
         workspace_id TEXT NOT NULL,
         kind TEXT NOT NULL,
         state TEXT NOT NULL,
         plan_id TEXT NOT NULL,
         revision INTEGER NOT NULL,
         plan_hash TEXT NOT NULL,
         workbook_id TEXT NOT NULL,
         workbook_fingerprint TEXT NOT NULL,
         profile_ids TEXT NOT NULL,
         execution_keys TEXT NOT NULL,
         idempotency_key TEXT NOT NULL,
         created_by TEXT NOT NULL,
         created_at TEXT NOT NULL,
         updated_at TEXT NOT NULL,
         started_at TEXT,
         finished_at TEXT,
         resumes_job_id TEXT,
         state_reason TEXT,
         cancellation_requested INTEGER NOT NULL DEFAULT 0,
         cancellation_requested_at TEXT,
         recovery_reason TEXT,
         recovery_count INTEGER NOT NULL DEFAULT 0,
         claim_owner TEXT,
         claim_expires_at TEXT,
         total_executions INTEGER NOT NULL DEFAULT 0,
         completed_executions INTEGER NOT NULL DEFAULT 0,
         review_executions INTEGER NOT NULL DEFAULT 0,
         failed_executions INTEGER NOT NULL DEFAULT 0,
         current_row INTEGER,
         current_platform TEXT,
         current_stage TEXT
       )`,
      // Idempotency is scoped to the tenant and the key, and additionally
      // records the plan hash so a key reused for different approved work is a
      // conflict rather than a silent match.
      `CREATE UNIQUE INDEX idx_jobs_idempotency
         ON jobs (client_id, workspace_id, idempotency_key)`,
      `CREATE INDEX idx_jobs_state ON jobs (state)`,
      `CREATE INDEX idx_jobs_tenant ON jobs (client_id, workspace_id)`,
      // Append-only history. No UPDATE or DELETE is ever issued against it.
      `CREATE TABLE job_events (
         event_id INTEGER PRIMARY KEY AUTOINCREMENT,
         job_id TEXT NOT NULL REFERENCES jobs (job_id),
         occurred_at TEXT NOT NULL,
         from_state TEXT,
         to_state TEXT NOT NULL,
         reason TEXT,
         actor TEXT NOT NULL
       )`,
      `CREATE INDEX idx_job_events_job ON job_events (job_id, event_id)`,
    ]),
  },
  {
    version: 2,
    statements: Object.freeze([
      // The authorization mapping from an external identity to an application
      // principal.
      //
      // It stores no credential of any kind: no password, no authorization code,
      // no refresh token, no access token, no platform or Claude credential.
      // What it holds is the operator's decision about who a verified subject is
      // allowed to be, which is exactly the part an identity provider cannot
      // answer for this application.
      //
      // It lives in the same database as the queue so that one storage root and
      // one backup covers both, and so the MCP process and the administrative
      // CLI cannot disagree about where the mapping is.
      `CREATE TABLE auth_principals (
         issuer TEXT NOT NULL,
         subject TEXT NOT NULL,
         principal_id TEXT NOT NULL,
         client_id TEXT NOT NULL,
         workspace_id TEXT NOT NULL,
         granted_scopes TEXT NOT NULL,
         enabled INTEGER NOT NULL DEFAULT 1,
         note TEXT,
         created_at TEXT NOT NULL,
         updated_at TEXT NOT NULL,
         PRIMARY KEY (issuer, subject)
       )`,
      // A principal id addresses storage, so two external subjects sharing one
      // would silently merge two people's runs and outputs.
      `CREATE UNIQUE INDEX idx_auth_principals_principal ON auth_principals (principal_id)`,
      `CREATE INDEX idx_auth_principals_tenant ON auth_principals (client_id, workspace_id)`,
    ]),
  },
]);

export interface MigrationResult {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly applied: readonly number[];
}

/**
 * Brings a database up to `SCHEMA_VERSION`, or refuses to touch it.
 *
 * A database written by a newer build is refused rather than downgraded: this
 * process cannot know what the newer schema means, and a queue silently ignoring
 * columns it does not understand would lose work.
 */
export function migrateQueueDatabase(database: SqliteDatabase): MigrationResult {
  const current = readSchemaVersion(database);
  if (current > SCHEMA_VERSION) {
    throw new QueueDatabaseError(
      "SCHEMA_TOO_NEW",
      `The queue database is at schema version ${String(current)}, but this build understands ${String(SCHEMA_VERSION)}. Upgrade the application rather than downgrading the database.`,
    );
  }

  const applied: number[] = [];
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    database.exec("BEGIN IMMEDIATE");
    try {
      for (const statement of migration.statements) database.exec(statement);
      database
        .prepare("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)")
        .run(migration.version, new Date().toISOString());
      database.exec("COMMIT");
      applied.push(migration.version);
    } catch (error) {
      // SQLite unwinds the whole migration; the version stays where it was.
      database.exec("ROLLBACK");
      throw new QueueDatabaseError(
        "MIGRATION_FAILED",
        `Migration to version ${String(migration.version)} failed and was rolled back: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { fromVersion: current, toVersion: SCHEMA_VERSION, applied: Object.freeze(applied) };
}
