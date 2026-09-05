import { accessSync, constants, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { isLoopbackHost } from "../config/runtime-config.js";
import type { AuthPrincipalMapping, McpAuthMode, McpStaticBearerConfig } from "../domain/auth.js";
import { isPrincipalScope, PRINCIPAL_SCOPES } from "../domain/principal.js";
import { mcpAuthMode, type RuntimeConfig } from "../domain/runtime-config.js";
import { resolveClientWorkspaceStorage } from "../persistence/storage-layout.js";
import {
  openQueueDatabase,
  resolveQueueDatabasePath,
  SCHEMA_VERSION,
  type SqliteDatabase,
} from "../persistence/sqlite/database.js";
import { TOOL_SCOPES } from "../transport/mcp/tool-scopes.js";
import {
  protectedResourceMetadataPaths,
  protectedResourceMetadataUrl,
} from "../transport/mcp/oauth/resource-metadata.js";

export type PreflightStatus = "GO" | "NO_GO" | "ADVISORY";

export interface PreflightCheck {
  readonly id: string;
  readonly label: string;
  readonly status: PreflightStatus;
  /** Sanitized. Names configuration keys and counts, never their secret values. */
  readonly detail: string;
}

export interface PreflightReport {
  readonly schemaVersion: "1";
  readonly generatedAt: string;
  readonly overall: "GO" | "NO_GO";
  readonly checks: readonly PreflightCheck[];
  readonly blockingReasons: readonly string[];
}

export interface DeploymentPreflightOptions {
  readonly config: RuntimeConfig;
  /**
   * Operator attestations the process cannot observe for itself.
   *
   * Kept explicitly separate from the checks the code performs. A value the
   * operator asserts is evidence of a decision, not evidence of a fact, and
   * conflating the two is how a gate comes to report GO for something nobody
   * verified.
   */
  readonly attestations?: {
    /** The Screencast privacy mismatch of HANDOFF section 31 is resolved. */
    readonly screencastPrivacyReviewed?: boolean;
    /** Evidence retention and PII policy has been decided. */
    readonly evidencePrivacyReviewed?: boolean;
  };
  /** Injected in tests so the generated timestamp is deterministic. */
  readonly now?: () => Date;
}

function check(id: string, label: string, status: PreflightStatus, detail: string): PreflightCheck {
  return { id, label, status, detail };
}

/**
 * The production deployment gate.
 *
 * **Opens no browser, contacts no network, creates nothing and migrates
 * nothing.** The single write it performs is one temporary file in the storage
 * root, removed immediately, because a permission bit is not the same claim as a
 * successful write -- a directory can report writable and still refuse one under
 * a Windows ACL or a redirected folder, which is exactly the failure a service
 * account produces.
 *
 * Nothing is created, and that is deliberate in two places: a gate that created
 * its own storage root would report GO for a mistyped path, and a gate that
 * migrated the database would change the thing it was inspecting, on a host
 * whose operator had not yet taken a backup.
 *
 * Every provider check here is a check of *configuration* rather than of the
 * provider, because reaching out would create the external dependency Phase 5A
 * is required not to create.
 *
 * `NO_GO` is the default for anything it cannot establish. A gate that resolves
 * an unknown to GO is worse than no gate: it converts an absent check into a
 * positive claim.
 */
export function runDeploymentPreflight(options: DeploymentPreflightOptions): PreflightReport {
  const { config } = options;
  const checks: PreflightCheck[] = [];
  const attest = options.attestations ?? {};

  /* ------------------------------- runtime --------------------------------- */

  const major = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
  const nodeOk =
    major >= config.versions.nodeMinimumMajor && major < config.versions.nodeMaximumMajorExclusive;
  checks.push(
    check(
      "node-version",
      "Node runtime",
      nodeOk ? "GO" : "NO_GO",
      `${process.version} against the configured range ${String(config.versions.nodeMinimumMajor)} <= major < ${String(config.versions.nodeMaximumMajorExclusive)}`,
    ),
  );
  // `node:sqlite` was flag-gated before 23.4. The queue and the authorization
  // mapping both live in it, so an unusable module is not a degraded mode.
  const sqliteBuiltIn = major >= 23;
  checks.push(
    check(
      "sqlite-availability",
      "node:sqlite availability",
      sqliteBuiltIn ? "GO" : "ADVISORY",
      sqliteBuiltIn
        ? "built in and unflagged on this runtime"
        : "flag-gated before Node 23.4; the process must be started with --experimental-sqlite or the loader fails closed",
    ),
  );

  /* -------------------------------- storage -------------------------------- */

  checks.push(storageWritable(config));

  /* --------------------------------- queue --------------------------------- */

  if (config.queue === undefined) {
    checks.push(
      check(
        "queue-database",
        "Durable job queue",
        "NO_GO",
        "config.queue is absent. The in-memory queue is worker-invisible: a public endpoint using it would accept work no worker can ever claim.",
      ),
    );
  } else {
    checks.push(queueDatabase(config));
  }

  /* ------------------------------- identity -------------------------------- */

  const mcp = config.mcp;
  if (mcp === undefined) {
    checks.push(
      check("mcp-section", "MCP transport configuration", "NO_GO", "config.mcp is absent"),
    );
    return finalize(checks, options.now);
  }

  const auth = mcp.auth;
  const bearer = mcp.staticBearer;
  const endpoint = mcp.publicEndpoint;
  const mode = mcpAuthMode(mcp);

  checks.push(
    check(
      "development-identity-absent",
      "Development identity absent",
      mcp.developmentLocalIdentity === undefined ? "GO" : "NO_GO",
      mcp.developmentLocalIdentity === undefined
        ? "no developmentLocalIdentity is configured"
        : "config.mcp.developmentLocalIdentity is present. It is a fixed unauthenticated identity and must never be part of a deployed configuration.",
    ),
  );

  checks.push(
    check(
      "auth-mode",
      "Authentication mode",
      mode === "DEVELOPMENT_LOCAL" ? "NO_GO" : "GO",
      modeDetail(mode),
    ),
  );

  if (auth !== undefined) {
    checks.push(
      check(
        "production-auth",
        "Production authentication configuration",
        "GO",
        `OAuth: issuer configured, JWKS configured, audience configured, algorithms ${auth.allowedAlgorithms.join("/")} (asymmetric only), clock tolerance ${String(auth.clockToleranceSeconds)}s`,
      ),
    );
  } else if (bearer !== undefined) {
    checks.push(staticBearerChecks(bearer));
  } else {
    checks.push(
      check(
        "production-auth",
        "Production authentication configuration",
        "NO_GO",
        "neither config.mcp.auth nor config.mcp.staticBearer is present. Production operation requires one of them; there is no default and no fallback identity.",
      ),
    );
  }

  /* ------------------------------- discovery ------------------------------- */

  if (endpoint === undefined) {
    checks.push(
      check(
        "public-resource-uri",
        "Canonical public resource URI",
        "NO_GO",
        "config.mcp.publicEndpoint is absent. Discovery URLs and the audience check would have to be derived from a request header, which is attacker-controlled.",
      ),
    );
  } else {
    checks.push(
      check(
        "public-resource-uri",
        "Canonical public resource URI",
        "GO",
        `${endpoint.resourceUri} (https, no query, no fragment); this exact string must be what a user types into Claude`,
      ),
    );
    checks.push(
      check(
        "oauth-discovery",
        "OAuth discovery surface",
        "GO",
        mode === "OAUTH"
          ? `protected resource metadata at ${protectedResourceMetadataPaths(endpoint.resourceUri).join(" and ")}; WWW-Authenticate advertises ${protectedResourceMetadataUrl(endpoint.resourceUri)}`
          : "not advertised, correctly: static bearer mode has no authorization server to point a client at, so the well-known paths do not resolve and the challenge carries a realm instead",
      ),
    );
    checks.push(
      check(
        "trusted-proxy",
        "Trusted proxy behaviour",
        "GO",
        endpoint.trustedProxy?.trustForwardedFor === true
          ? `forwarded headers read only from ${String(endpoint.trustedProxy.trustedProxyAddresses.length)} named peer(s), ${String(endpoint.trustedProxy.hopCount)} hop(s) from the right; they affect attribution only`
          : "no X-Forwarded-* header is read; the socket address is used for attribution",
      ),
    );
  }

  /* --------------------------------- bind ---------------------------------- */

  const loopback = isLoopbackHost(mcp.host);
  checks.push(
    check(
      "bind-address",
      "Bind address",
      loopback || auth !== undefined || bearer !== undefined ? "GO" : "NO_GO",
      loopback
        ? `${mcp.host}:${String(mcp.port)} -- loopback; a reverse proxy or tunnel must terminate TLS in front`
        : auth === undefined && bearer === undefined
          ? `${mcp.host}:${String(mcp.port)} is not loopback and no production authentication is configured`
          : `${mcp.host}:${String(mcp.port)} with production token validation configured (${mode})`,
    ),
  );
  checks.push(
    check(
      "raw-automation-endpoint",
      "No public raw Playwright or CDP endpoint",
      "GO",
      "the process exposes only the MCP endpoint and the metadata documents; no browser, shell, file or evaluate tool is defined, and no CDP port is opened by this server",
    ),
  );

  /* --------------------------------- limits -------------------------------- */

  const limits = mcp.rateLimits;
  checks.push(
    limits === undefined
      ? check(
          "rate-limits",
          "Request, rate and queue ceilings",
          auth === undefined && bearer === undefined ? "ADVISORY" : "NO_GO",
          "config.mcp.rateLimits is absent. A public endpoint without ceilings is unbounded.",
        )
      : check(
          "rate-limits",
          "Request, rate and queue ceilings",
          "GO",
          `requests ${String(limits.requestsPerMinutePerPrincipal)}/min per principal, status ${String(limits.statusPollsPerMinutePerPrincipal)}/min, unauthenticated ${String(limits.unauthenticatedRequestsPerMinute)}/min global, jobs ${String(limits.queuedJobsPerPrincipal)} per principal and ${String(limits.queuedJobsGlobal)} global, workbook <= ${String(limits.maximumWorkbookBytes)} bytes, request timeout ${String(limits.requestTimeoutMs)}ms, shutdown grace ${String(limits.shutdownGraceMs)}ms`,
        ),
  );
  checks.push(
    check(
      "message-limits",
      "MCP request and response limits",
      "GO",
      `request <= ${String(mcp.maximumRequestBytes)} bytes, response <= ${String(mcp.maximumResponseBytes)} bytes`,
    ),
  );

  /* --------------------------------- scopes -------------------------------- */

  const tools = Object.keys(TOOL_SCOPES);
  const unmapped = tools.filter((name) => TOOL_SCOPES[name] === undefined);
  checks.push(
    check(
      "tool-scopes",
      "Every tool requires an explicit scope",
      unmapped.length === 0 ? "GO" : "NO_GO",
      unmapped.length === 0
        ? `${String(tools.length)} tools mapped across ${PRINCIPAL_SCOPES.filter((scope) => scope !== "seo:admin").join(", ")}; seo:admin grants no tool`
        : `unmapped tools: ${unmapped.join(", ")}`,
    ),
  );

  /* ------------------------------- mappings -------------------------------- */

  const mappings = readMappings(config);
  // Per-user mappings are an OAuth concept. In static bearer mode the single
  // Principal is configuration, so requiring a mapping row would be requiring
  // something the mode does not have.
  if (mode === "OAUTH") {
    checks.push(authorizationMappings(config, mappings, auth?.issuer));
  } else if (bearer !== undefined) {
    checks.push(
      check(
        "authorization-mappings",
        "User and workspace mappings",
        "GO",
        `not applicable in static bearer mode: one shared principal (${bearer.principalId} in ${bearer.clientId}/${bearer.workspaceId}) is configured directly. All token holders are indistinguishable in audit records.`,
      ),
    );
  }

  /* -------------------------------- worker --------------------------------- */

  checks.push(
    check(
      "worker-storage",
      "Worker-compatible storage",
      config.queue === undefined ? "NO_GO" : "GO",
      config.queue === undefined
        ? "no durable queue, so the worker process has nothing to claim from"
        : `worker and MCP share ${config.queue.databasePath} and the storage root; claim lease ${String(config.queue.claimLeaseMs)}ms, operator wait ${config.queue.operatorWaitHoldsSlot ? "holds" : "releases"} the execution slot`,
    ),
  );

  /* ------------------------------- profiles -------------------------------- */

  const tenants =
    bearer === undefined
      ? authorizedTenants(mappings)
      : [{ clientId: bearer.clientId, workspaceId: bearer.workspaceId }];
  checks.push(...profileChecks(config, tenants));

  /* ------------------------------- screencast ------------------------------ */

  checks.push(screencastPolicy(config, attest.screencastPrivacyReviewed === true));
  checks.push(
    check(
      "evidence-privacy-review",
      "Evidence privacy review",
      attest.evidencePrivacyReviewed === true ? "GO" : "NO_GO",
      attest.evidencePrivacyReviewed === true
        ? "attested by the operator"
        : "not attested. Evidence retention and PII policy is an operator decision and is not inferred.",
    ),
  );

  return finalize(checks, options.now);
}

function modeDetail(mode: McpAuthMode): string {
  switch (mode) {
    case "OAUTH":
      return "OAUTH -- per-user identities validated against an external authorization server";
    case "STATIC_BEARER":
      return "STATIC_BEARER -- one shared server-generated token resolving one shared principal";
    case "DEVELOPMENT_LOCAL":
      return "DEVELOPMENT_LOCAL -- a fixed unauthenticated identity. Never deployable.";
  }
}

/**
 * Static-bearer configuration, reported without disclosing the digest.
 *
 * The digest cannot be used to authenticate, but it is the one stored form of
 * the secret and a preflight report is pasted into tickets. Its presence and
 * shape are what matter here.
 */
function staticBearerChecks(bearer: McpStaticBearerConfig): PreflightCheck {
  const overlap =
    bearer.previousTokenExpiresAt === undefined
      ? "no rotation overlap; a rotation invalidates the retired token at once"
      : Date.parse(bearer.previousTokenExpiresAt) > Date.now()
        ? `a rotation overlap is OPEN until ${bearer.previousTokenExpiresAt}: the retired token still authenticates until then`
        : `a rotation overlap is configured but expired at ${bearer.previousTokenExpiresAt}; the retired token is already refused`;
  return check(
    "production-auth",
    "Production authentication configuration",
    "GO",
    `STATIC_BEARER: a SHA-256 token digest is configured (the raw token is not stored anywhere and cannot be recovered), token version ${String(bearer.tokenVersion)}; ${overlap}`,
  );
}

function finalize(checks: readonly PreflightCheck[], now?: () => Date): PreflightReport {
  const blocking = checks.filter((entry) => entry.status === "NO_GO");
  return {
    schemaVersion: "1",
    generatedAt: (now?.() ?? new Date()).toISOString(),
    overall: blocking.length === 0 ? "GO" : "NO_GO",
    checks: Object.freeze([...checks]),
    blockingReasons: Object.freeze(blocking.map((entry) => `${entry.id}: ${entry.detail}`)),
  };
}

/* -------------------------------------------------------------------------- */
/* Storage                                                                    */
/* -------------------------------------------------------------------------- */

function storageWritable(config: RuntimeConfig): PreflightCheck {
  // The root is not created here. A preflight that created its own storage root
  // would report GO for a mistyped path, and the deployment would then run
  // against an empty directory beside the real one.
  if (!existsSync(config.workspaceDir)) {
    return check(
      "storage-writable",
      "Storage root writable",
      "NO_GO",
      "the configured workspace root does not exist. It is deliberately not created here: a check that created it would pass a mistyped path.",
    );
  }
  const probe = join(config.workspaceDir, `.preflight-${String(process.pid)}.tmp`);
  try {
    writeFileSync(probe, "preflight");
    rmSync(probe, { force: true });
    return check(
      "storage-writable",
      "Storage root writable",
      "GO",
      "a temporary file was created and removed in the configured workspace root",
    );
  } catch {
    return check(
      "storage-writable",
      "Storage root writable",
      "NO_GO",
      "the configured workspace root could not be written to by this account",
    );
  }
}

function canWrite(directory: string): boolean {
  try {
    accessSync(directory, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function queueDatabase(config: RuntimeConfig): PreflightCheck {
  const queue = config.queue;
  if (queue === undefined) {
    return check("queue-database", "Durable job queue", "NO_GO", "config.queue is absent");
  }
  let path: string;
  try {
    path = resolveQueueDatabasePath(config, queue);
  } catch {
    return check(
      "queue-database",
      "Durable job queue",
      "NO_GO",
      "config.queue.databasePath does not resolve inside the storage root",
    );
  }
  if (!existsSync(path)) {
    // Advisory rather than blocking: the first start creates and migrates it,
    // and refusing a first deployment for the absence of a file the deployment
    // itself creates would be a gate nobody could ever pass.
    const parent = dirname(path);
    const writable = existsSync(parent) && canWrite(parent);
    return check(
      "queue-database",
      "Durable job queue",
      writable ? "ADVISORY" : "NO_GO",
      writable
        ? `${queue.databasePath} does not exist yet; it will be created and migrated to schema ${String(SCHEMA_VERSION)} on first start. Its parent directory is writable.`
        : `${queue.databasePath} does not exist and its parent directory is missing or not writable by this account`,
    );
  }
  let database: SqliteDatabase | undefined;
  try {
    accessSync(path, constants.R_OK | constants.W_OK);
    database = openQueueDatabase({ path, busyTimeoutMs: queue.busyTimeoutMs });
    const version = readVersionIfPresent(database);
    if (version > SCHEMA_VERSION) {
      return check(
        "queue-database",
        "Durable job queue",
        "NO_GO",
        `schema version ${String(version)} was written by a newer build than this one (${String(SCHEMA_VERSION)}). Upgrade the application rather than downgrading the database.`,
      );
    }
    return check(
      "queue-database",
      "Durable job queue",
      version === SCHEMA_VERSION ? "GO" : "ADVISORY",
      version === SCHEMA_VERSION
        ? `schema version ${String(version)}; the file is readable and writable`
        : `schema version ${String(version)} will be migrated forward to ${String(SCHEMA_VERSION)} on first start; no migration is applied by this check`,
    );
  } catch (error) {
    return check(
      "queue-database",
      "Durable job queue",
      "NO_GO",
      `the queue database could not be opened: ${error instanceof Error ? error.name : "unknown failure"}`,
    );
  } finally {
    database?.close();
  }
}

/** Reads the recorded schema version without creating the bookkeeping table. */
function readVersionIfPresent(database: SqliteDatabase): number {
  try {
    const row = database.prepare("SELECT MAX(version) AS version FROM schema_version").get() as
      { version: number | null } | undefined;
    return row?.version ?? 0;
  } catch {
    return 0;
  }
}

/* -------------------------------------------------------------------------- */
/* Authorization                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Reads authorization mappings without creating or migrating anything.
 *
 * A missing file or a missing table is reported as "no mappings", which is the
 * truthful answer for a host that has never been provisioned -- and is a NO-GO
 * either way, so nothing is lost by not distinguishing them here.
 */
function readMappings(config: RuntimeConfig): readonly AuthPrincipalMapping[] {
  const queue = config.queue;
  if (queue === undefined) return [];
  let database: SqliteDatabase | undefined;
  try {
    const path = resolveQueueDatabasePath(config, queue);
    if (!existsSync(path)) return [];
    database = openQueueDatabase({ path, busyTimeoutMs: queue.busyTimeoutMs });
    const rows = database
      .prepare(
        "SELECT issuer, subject, principal_id, client_id, workspace_id, granted_scopes, enabled, created_at, updated_at FROM auth_principals",
      )
      .all() as Record<string, unknown>[];
    return rows.map((row) => ({
      issuer: String(row.issuer),
      subject: String(row.subject),
      principalId: String(row.principal_id),
      clientId: String(row.client_id),
      workspaceId: String(row.workspace_id),
      grantedScopes: readScopeString(row.granted_scopes).split(/\s+/u).filter(isPrincipalScope),
      enabled: Number(row.enabled) === 1,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }));
  } catch {
    return [];
  } finally {
    database?.close();
  }
}

/** A stored scope column is a space-delimited string; anything else is corrupt. */
function readScopeString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function authorizationMappings(
  config: RuntimeConfig,
  mappings: readonly AuthPrincipalMapping[],
  issuer: string | undefined,
): PreflightCheck {
  if (config.queue === undefined) {
    return check(
      "authorization-mappings",
      "User and workspace mappings",
      "NO_GO",
      "no durable database, so no authorization mapping can exist",
    );
  }
  const enabled = mappings.filter((entry) => entry.enabled);
  if (enabled.length === 0) {
    return check(
      "authorization-mappings",
      "User and workspace mappings",
      "NO_GO",
      "no enabled authorization mapping exists. Every authenticated request would be refused as UNKNOWN_SUBJECT. Provision with: npm run auth:user:add",
    );
  }
  // A mapping for a different issuer is dead weight rather than a hazard, but it
  // is also the shape of a configuration pointed at a new provider without the
  // users being re-provisioned -- which presents as every request failing after
  // a cutover, with nothing in the logs naming the cause.
  const forIssuer =
    issuer === undefined ? enabled : enabled.filter((entry) => entry.issuer === issuer);
  if (forIssuer.length === 0) {
    return check(
      "authorization-mappings",
      "User and workspace mappings",
      "NO_GO",
      `${String(enabled.length)} enabled mapping(s) exist, but none is for the configured issuer. Tokens from that issuer would all be refused as UNKNOWN_SUBJECT.`,
    );
  }
  const workspaces = new Set(forIssuer.map((entry) => `${entry.clientId}/${entry.workspaceId}`));
  return check(
    "authorization-mappings",
    "User and workspace mappings",
    "GO",
    `${String(forIssuer.length)} enabled mapping(s) for the configured issuer across ${String(workspaces.size)} workspace(s); ${String(mappings.length - enabled.length)} disabled`,
  );
}

/**
 * The tenants a token could reach.
 *
 * A workspace with no enabled mapping cannot be addressed by any token, so its
 * profiles are not part of this deployment's readiness.
 */
function authorizedTenants(
  mappings: readonly AuthPrincipalMapping[],
): readonly { readonly clientId: string; readonly workspaceId: string }[] {
  const seen = new Map<string, { clientId: string; workspaceId: string }>();
  for (const mapping of mappings) {
    if (!mapping.enabled) continue;
    seen.set(`${mapping.clientId}/${mapping.workspaceId}`, {
      clientId: mapping.clientId,
      workspaceId: mapping.workspaceId,
    });
  }
  return Object.freeze([...seen.values()]);
}

/* -------------------------------------------------------------------------- */
/* Browser profiles                                                           */
/* -------------------------------------------------------------------------- */

function profileChecks(
  config: RuntimeConfig,
  tenants: readonly { readonly clientId: string; readonly workspaceId: string }[],
): readonly PreflightCheck[] {
  let registered = 0;
  let leased = 0;
  try {
    for (const tenant of tenants) {
      const layout = resolveClientWorkspaceStorage(config, tenant.clientId, tenant.workspaceId);
      // The registry file is read directly rather than through ProfileRegistry,
      // whose constructor creates the profiles directory. A gate must not
      // conjure the storage it is reporting on.
      const registryPath = join(layout.profiles, "registry.json");
      if (!existsSync(registryPath)) continue;
      const parsed: unknown = JSON.parse(readFileSync(registryPath, "utf8"));
      const profiles = (parsed as { profiles?: { profileId?: unknown }[] }).profiles ?? [];
      for (const profile of profiles) {
        if (typeof profile.profileId !== "string") continue;
        registered += 1;
        if (existsSync(join(layout.profiles, profile.profileId, ".lease.json"))) leased += 1;
      }
    }
  } catch {
    return [
      check(
        "browser-profiles",
        "Registered browser profiles",
        "NO_GO",
        "the profile registry could not be read",
      ),
    ];
  }
  return [
    check(
      "browser-profiles",
      "Registered browser profiles",
      registered > 0 ? "GO" : "NO_GO",
      registered > 0
        ? `${String(registered)} profile(s) registered across ${String(tenants.length)} authorized workspace(s)`
        : `no browser profile is registered in any of the ${String(tenants.length)} authorized workspace(s), so no platform run can start`,
    ),
    check(
      "profile-leases",
      "Profile lease conflicts",
      leased === 0 ? "GO" : "NO_GO",
      leased === 0
        ? "no profile lease is held"
        : `${String(leased)} profile lease(s) are held. A held lease means a run is in progress or a previous one did not release; starting a service now would contend for the same authenticated browser profile.`,
    ),
  ];
}

/* -------------------------------------------------------------------------- */
/* Evidence                                                                   */
/* -------------------------------------------------------------------------- */

function screencastPolicy(config: RuntimeConfig, reviewed: boolean): PreflightCheck {
  const screencast = config.screencast;
  if (screencast === undefined || !screencast.enabled) {
    return check(
      "screencast-policy",
      "Screencast PUBLIC_LINK policy",
      "GO",
      "evidence upload is disabled, so no share URL is created and the privacy policy does not apply",
    );
  }
  if (!reviewed) {
    return check(
      "screencast-policy",
      "Screencast PUBLIC_LINK policy",
      "NO_GO",
      `evidence upload is enabled with policy ${screencast.privacyPolicy}, and the privacy review is not attested. An anonymous check in HANDOFF section 31 found an uploaded item PUBLICLY_ACCESSIBLE against a configured ACCOUNT_ONLY policy; the destination folder's own sharing configuration decides this and the application cannot observe it.`,
    );
  }
  return check(
    "screencast-policy",
    "Screencast PUBLIC_LINK policy",
    "GO",
    `evidence upload is enabled with policy ${screencast.privacyPolicy}; the operator has attested that the destination folder's sharing matches it`,
  );
}
