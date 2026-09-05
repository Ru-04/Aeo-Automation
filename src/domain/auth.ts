import type { PrincipalScope } from "./principal.js";

/**
 * Production OAuth resource-server configuration.
 *
 * This server is an OAuth 2.1 *resource server* and nothing else: it validates
 * tokens somebody else issued. Every field below therefore describes a trust
 * relationship with an external authorization server, and none of it has a safe
 * default -- an absent issuer cannot resolve to "any issuer", and an absent
 * audience cannot resolve to "any audience". The loader refuses a partial
 * section rather than filling gaps.
 *
 * See `docs/AUTH_DECISION_RECORD.md`.
 */
export interface McpOAuthConfig {
  /**
   * The authorization server's issuer identifier, compared to the token's `iss`
   * by exact string comparison.
   *
   * No normalisation is applied -- not case folding, not default-port elision,
   * not a trailing slash. Two issuer strings that differ are two issuers.
   */
  readonly issuer: string;
  /**
   * Additional issuers advertised in Protected Resource Metadata.
   *
   * `issuer` is always first, because Claude "uses the first entry and does not
   * fall back to later entries". Tokens are only ever accepted from `issuer`.
   */
  readonly additionalAuthorizationServers: readonly string[];
  /** HTTPS URL of the provider's JWKS. Keys are fetched and cached by `jose`. */
  readonly jwksUri: string;
  /**
   * The audience value the provider stamps into tokens for this server.
   *
   * Normally identical to the canonical public resource URI. A token whose `aud`
   * does not contain this value was issued for some other service and is
   * rejected -- the spec's "MUST only accept tokens specifically intended for
   * themselves".
   */
  readonly audience: string;
  /** Signature algorithms accepted. Asymmetric only; `HS*` and `none` are refused. */
  readonly allowedAlgorithms: readonly string[];
  /** Seconds of clock skew tolerated on `exp`, `nbf` and `iat`. */
  readonly clockToleranceSeconds: number;
  /** How long a fetched JWKS may be reused before it is refreshed, in ms. */
  readonly jwksCacheMaxAgeMs: number;
  /** Ceiling on a single JWKS fetch, in ms. A hung provider must not hang a request. */
  readonly jwksTimeoutMs: number;
  /**
   * The claim carrying granted scopes.
   *
   * Providers disagree: the OAuth-registered claim is `scope` (space-delimited),
   * but several emit `scp` (space-delimited or an array). Both shapes are read,
   * from whichever claim is named here.
   */
  readonly scopeClaim: string;
  /** Human-readable resource name published in Protected Resource Metadata. */
  readonly resourceName: string;
}

/**
 * Shared-secret production configuration for a private, trusted deployment.
 *
 * One strong server-generated token authenticates one shared Principal. There is
 * no login page, no identity provider and no per-user identity: every holder of
 * the token is the same principal, which is a deliberate simplification for a
 * deployment with a handful of trusted operators and is documented as such.
 *
 * **The raw token never appears here.** Only its SHA-256 digest does, and the
 * digest itself arrives through the protected-secret mechanism rather than
 * living in a committed file. There is intentionally no field a raw token could
 * occupy, so a configuration that carried one would fail to validate rather than
 * quietly work.
 */
export interface McpStaticBearerConfig {
  /**
   * Lowercase hex SHA-256 of the accepted token.
   *
   * A digest rather than the token because this value is read by a running
   * process, written to a file and quoted in a preflight: every one of those is
   * a place a raw token would eventually be seen. A digest is useless to an
   * attacker who obtains it, since presenting it does not authenticate.
   */
  readonly tokenDigest: string;
  /**
   * Monotonic rotation identifier.
   *
   * Recorded in the audit trail so a run can be attributed to the token
   * generation in force at the time. It is not a secret and is safe to log.
   */
  readonly tokenVersion: number;
  /**
   * The digest of the token being retired, during a bounded rotation overlap.
   *
   * Absent means a rotation invalidates the old token immediately, which is the
   * default and the safe reading. An overlap exists only when the operator asks
   * for one, and it always expires.
   */
  readonly previousTokenDigest?: string;
  /**
   * When the previous token stops being accepted. Required with a previous
   * digest: an overlap without an end is not an overlap, it is two live tokens.
   */
  readonly previousTokenExpiresAt?: string;
  /** The one Principal every authenticated request resolves to. */
  readonly principalId: string;
  readonly clientId: string;
  readonly workspaceId: string;
  readonly scopes: readonly PrincipalScope[];
}

/**
 * The authentication mode a configuration selects.
 *
 * Exactly one is ever active. The loader refuses a configuration that selects
 * none or more than one, because the safe reading and the dangerous reading of
 * an ambiguous configuration are equally available and choosing between them
 * would be a guess.
 */
export type McpAuthMode = "DEVELOPMENT_LOCAL" | "STATIC_BEARER" | "OAUTH";

/**
 * How the process is reached from outside, stated rather than inferred.
 *
 * The canonical public resource URI and the bind address are separate values on
 * purpose. The process may listen on loopback behind a tunnel while its identity
 * to the world is an HTTPS URL, and every security decision -- the metadata
 * `resource`, the discovery URLs, the audience comparison -- is derived from the
 * configured identity, never from an attacker-controlled `Host` header.
 */
export interface McpPublicEndpointConfig {
  /**
   * The exact HTTPS URL a user types into Claude, including any path.
   *
   * Claude requires the Protected Resource Metadata `resource` field to match
   * this "exactly as the user enters it in Claude". It must be https, must carry
   * no query and no fragment (RFC 8707 section 2 forbids a fragment), and must
   * end with the MCP endpoint path this server serves.
   */
  readonly resourceUri: string;
  /**
   * Hostnames accepted in the `Host` header.
   *
   * Hardening only. A host allowlist is not authentication and is never treated
   * as such: it runs alongside token validation, never instead of it.
   */
  readonly allowedHosts: readonly string[];
  /** Trusted proxy behaviour. Absent means no forwarded header is ever read. */
  readonly trustedProxy?: McpTrustedProxyConfig;
}

/**
 * Explicit configuration for operation behind exactly one trusted proxy.
 *
 * Default is to trust nothing. `X-Forwarded-*` headers are attacker-controlled
 * unless something in front strips and rewrites them, and the number of proxies
 * has to be known for the hop-counting to mean anything -- so it is stated, not
 * guessed.
 */
export interface McpTrustedProxyConfig {
  /**
   * Whether a forwarded client address may be read at all.
   *
   * Even when true it affects only the address recorded for rate-limit
   * attribution and logging. No forwarded header ever changes the resource URI,
   * the advertised issuer, the audience check or an authorization decision.
   */
  readonly trustForwardedFor: boolean;
  /**
   * How many proxies sit in front. The client address is taken this many hops
   * from the right of `X-Forwarded-For`, so a client-supplied prefix cannot
   * shift the value that is read.
   */
  readonly hopCount: number;
  /**
   * Socket addresses permitted to present forwarded headers.
   *
   * A forwarded header arriving from any other peer is ignored entirely, which
   * is what stops a direct connection from spoofing one.
   */
  readonly trustedProxyAddresses: readonly string[];
}

/**
 * Production request, rate and resource ceilings.
 *
 * Rate limiting is keyed on the authenticated principal rather than the source
 * address. Requests from Claude originate from shared Anthropic infrastructure
 * (`160.79.104.0/21`), so an address is neither a tenant nor a user, and an
 * address-only limiter would either throttle every user together or not throttle
 * at all.
 */
export interface McpRateLimitConfig {
  /** Authenticated requests per principal per minute. */
  readonly requestsPerMinutePerPrincipal: number;
  /** Status reads per principal per minute; polling is the cheap loop to abuse. */
  readonly statusPollsPerMinutePerPrincipal: number;
  /**
   * Unauthenticated requests per minute, counted globally.
   *
   * Global rather than per-address because the pre-auth surface is exactly where
   * the caller's address is least trustworthy.
   */
  readonly unauthenticatedRequestsPerMinute: number;
  /** Non-terminal jobs one principal may hold at once. */
  readonly queuedJobsPerPrincipal: number;
  /** Non-terminal jobs the whole installation may hold at once. */
  readonly queuedJobsGlobal: number;
  /** Ceiling on an uploaded workbook, in bytes. */
  readonly maximumWorkbookBytes: number;
  /** How long a request may take to arrive and be answered, in ms. */
  readonly requestTimeoutMs: number;
  /** How long in-flight work may finish during shutdown, in ms. */
  readonly shutdownGraceMs: number;
}

/**
 * A durable mapping from an external identity to an application principal.
 *
 * Stores no credential of any kind: no password, no authorization code, no
 * refresh token, no access token, no platform or Claude credential. The subject
 * is the provider's opaque `sub`, and it is never used as a filesystem path or
 * storage key -- `principalId` is chosen locally for that.
 */
export interface AuthPrincipalMapping {
  readonly issuer: string;
  readonly subject: string;
  readonly principalId: string;
  readonly clientId: string;
  readonly workspaceId: string;
  readonly grantedScopes: readonly PrincipalScope[];
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Operator-supplied note. Sanitized on write; never an email address. */
  readonly note?: string;
}

export type AuthorizationFailureReason =
  | "MISSING_CREDENTIAL"
  | "MALFORMED_CREDENTIAL"
  | "TOKEN_IN_QUERY_STRING"
  | "INVALID_TOKEN"
  | "EXPIRED_TOKEN"
  | "NOT_YET_VALID"
  | "UNTRUSTED_ISSUER"
  | "WRONG_AUDIENCE"
  | "NO_EXPIRY"
  | "UNKNOWN_SUBJECT"
  | "SUBJECT_DISABLED"
  | "INSUFFICIENT_SCOPE";

export class AuthorizationError extends Error {
  public constructor(
    public readonly reason: AuthorizationFailureReason,
    message: string,
    /** Scopes that would satisfy the request, for an `insufficient_scope` challenge. */
    public readonly requiredScopes: readonly string[] = [],
  ) {
    super(message);
    this.name = "AuthorizationError";
  }
}

/**
 * HTTP status for a failure.
 *
 * 401 for "we do not know who you are"; 403 for "we know, and no". The split
 * matters to a client: a 401 starts an authorization flow, a 403 must not,
 * because retrying it forever is what a broken client does.
 */
export function authorizationHttpStatus(reason: AuthorizationFailureReason): 400 | 401 | 403 {
  switch (reason) {
    case "TOKEN_IN_QUERY_STRING":
      return 400;
    case "UNKNOWN_SUBJECT":
    case "SUBJECT_DISABLED":
    case "INSUFFICIENT_SCOPE":
      return 403;
    default:
      return 401;
  }
}
