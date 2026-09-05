import type {
  McpAuthMode,
  McpOAuthConfig,
  McpPublicEndpointConfig,
  McpRateLimitConfig,
  McpStaticBearerConfig,
} from "./auth.js";

export interface RuntimeConfig {
  readonly schemaVersion: "1";
  readonly workspaceDir: string;
  readonly directories: {
    readonly input: string;
    readonly output: string;
    readonly runs: string;
    readonly artifacts: string;
    readonly profiles: string;
  };
  readonly profile: {
    readonly probeProfileId: string;
  };
  readonly browser: {
    readonly headed: true;
    readonly launchTimeoutMs: number;
  };
  readonly python: {
    readonly command: string;
    readonly args: readonly string[];
    readonly timeoutMs: number;
  };
  /**
   * Evidence hosting. Absent means disabled, which is the safe resolution: a run
   * whose approved scope does not upload evidence must not be blocked by
   * configuration it never needed.
   */
  readonly screencast?: ScreencastRuntimeConfig;
  /** Local MCP transport. Absent means the server refuses to start. */
  readonly mcp?: McpRuntimeConfig;
  /** Durable job queue. Absent means only the non-durable dev queue is available. */
  readonly queue?: QueueRuntimeConfig;
  readonly versions: {
    readonly nodeMinimumMajor: number;
    readonly nodeMaximumMajorExclusive: number;
    readonly playwright: string;
    readonly typescript: string;
  };
}

/**
 * Trusted operator configuration for evidence hosting.
 *
 * Every value here decides where evidence goes and which account it goes
 * through, so none of it may originate from a remote caller. The MCP transport
 * has no path to any of these fields.
 */
export interface ScreencastRuntimeConfig {
  /** False disables evidence upload entirely; scopes needing it then fail readiness. */
  readonly enabled: boolean;
  /** Registered profile holding the operator's Screencast session. */
  readonly profileId: string;
  /** A page a signed-OUT visitor cannot reach. A landing page is not one. */
  readonly verificationUrl: string;
  /** Absolute URL of the approved destination folder. */
  readonly folderUrl: string;
  /** Human-readable identity of that folder, recorded on every upload receipt. */
  readonly folderName: string;
  /** Hostnames a share URL may use. Any other host is refused. */
  readonly allowedHosts: readonly string[];
  /** Recorded with each upload so the intended access is auditable. */
  readonly privacyPolicy: ScreencastPrivacyPolicy;
  readonly uploadTimeoutMs: number;
  readonly maximumArtifactBytes: number;
}

/**
 * The access an uploaded item is expected to carry.
 *
 * Recorded rather than enforced by the adapter: Screencast applies the folder's
 * own setting, and claiming to have set something this code did not set would be
 * worse than recording what was expected.
 */
export type ScreencastPrivacyPolicy = "PUBLIC_LINK" | "ACCOUNT_ONLY";

/**
 * MCP transport configuration.
 *
 * Three mutually exclusive identity modes live here, and the loader's job is to
 * refuse every combination that is not exactly one of them:
 *
 * - **development local** -- `developmentLocalIdentity` present, loopback bind
 *   only. A fixed unauthenticated identity.
 * - **static bearer** -- `staticBearer` and `publicEndpoint` present. One
 *   server-generated token, one shared Principal, no identity provider.
 * - **OAuth** -- `auth` and `publicEndpoint` present. Per-user identities
 *   validated against an external authorization server.
 *
 * More than one present is a contradiction and is refused; none present is
 * refused; and a development identity on a non-loopback host is refused,
 * because the one combination that must never exist -- a fixed unauthenticated
 * identity reachable from the network -- is otherwise a single typo away.
 */
export interface McpRuntimeConfig {
  /** Must be a loopback address while `developmentLocalIdentity` is present. */
  readonly host: string;
  readonly port: number;
  /** Ceiling on a single JSON-RPC request body, in bytes. */
  readonly maximumRequestBytes: number;
  /** Ceiling on a base64 payload returned to the caller, in bytes. */
  readonly maximumResponseBytes: number;
  /**
   * DEVELOPMENT ONLY. A fixed principal for a loopback server with no
   * authentication. Mutually exclusive with `auth`, and must never be present in
   * a configuration used for any public deployment.
   */
  readonly developmentLocalIdentity?: DevelopmentLocalIdentity;
  /**
   * Production OAuth resource-server configuration.
   *
   * Present means every request must carry a validated JWT issued by the
   * configured authorization server. Mutually exclusive with `staticBearer`.
   */
  readonly auth?: McpOAuthConfig;
  /**
   * Production shared-secret configuration.
   *
   * Present means every request must carry the one configured bearer token, and
   * every authenticated request resolves the same Principal. Mutually exclusive
   * with `auth`: a configuration carrying both does not say which the operator
   * meant, and one of the two readings is always weaker than intended.
   */
  readonly staticBearer?: McpStaticBearerConfig;
  /** Canonical public identity and trusted-proxy behaviour. Required with `auth`. */
  readonly publicEndpoint?: McpPublicEndpointConfig;
  /** Production rate and resource ceilings. Required with `auth`. */
  readonly rateLimits?: McpRateLimitConfig;
}

/**
 * The durable queue shared by the MCP process and the worker.
 *
 * The database path is workspace-relative and resolved inside the trusted
 * storage root, so no remote caller can name a location and no absolute path
 * appears in configuration that might be echoed.
 */
export interface QueueRuntimeConfig {
  /** Workspace-relative path, e.g. "runs/queue.db". Never absolute. */
  readonly databasePath: string;
  /** How long a claim may go un-renewed before another worker may recover it. */
  readonly claimLeaseMs: number;
  /** SQLite busy timeout, so two processes wait rather than fail on contention. */
  readonly busyTimeoutMs: number;
  /**
   * Whether a job stopped for a human holds the single global execution slot.
   *
   * False releases the slot: an operator-blocked job may wait indefinitely, and
   * holding the only slot would stall every other run behind it.
   */
  readonly operatorWaitHoldsSlot: boolean;
}

export interface DevelopmentLocalIdentity {
  readonly principalId: string;
  readonly clientId: string;
  readonly workspaceId: string;
  /** Capability scopes granted to the local development principal. */
  readonly scopes: readonly string[];
}

/**
 * The authentication mode a validated configuration selects.
 *
 * Total by construction: the loader has already refused every configuration
 * that selects none or more than one, so this never has to guess.
 */
export function mcpAuthMode(mcp: McpRuntimeConfig): McpAuthMode {
  if (mcp.auth !== undefined) return "OAUTH";
  if (mcp.staticBearer !== undefined) return "STATIC_BEARER";
  return "DEVELOPMENT_LOCAL";
}

/** True when this configuration describes a production deployment of either kind. */
export function isProductionAuthConfig(mcp: McpRuntimeConfig): boolean {
  return mcp.auth !== undefined || mcp.staticBearer !== undefined;
}

export class ConfigurationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ConfigurationError";
  }
}
