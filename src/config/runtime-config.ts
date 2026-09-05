import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import { assertSafeProfileId, resolveSafeChild } from "./path-safety.js";
import { resolveConfigSecrets } from "./secret-resolution.js";
import {
  ConfigurationError,
  type DevelopmentLocalIdentity,
  type McpRuntimeConfig,
  type QueueRuntimeConfig,
  type RuntimeConfig,
  type ScreencastRuntimeConfig,
} from "../domain/runtime-config.js";
import type {
  McpOAuthConfig,
  McpPublicEndpointConfig,
  McpRateLimitConfig,
  McpStaticBearerConfig,
  McpTrustedProxyConfig,
} from "../domain/auth.js";
import { PRINCIPAL_SCOPES, type PrincipalScope } from "../domain/principal.js";
import { assertSafeId } from "../domain/identifiers.js";

type JsonObject = Record<string, unknown>;

function object(value: unknown, path: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigurationError(`${path} must be an object`);
  }
  return value as JsonObject;
}

function string(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigurationError(`${path} must be a non-empty string`);
  }
  return value;
}

function integer(value: unknown, path: string, minimum: number): number {
  if (!Number.isInteger(value) || (value as number) < minimum) {
    throw new ConfigurationError(`${path} must be an integer >= ${String(minimum)}`);
  }
  return value as number;
}

function stringArray(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new ConfigurationError(`${path} must be an array of strings`);
  }
  return [...value];
}

function rejectUnknownKeys(value: JsonObject, allowed: readonly string[], path: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new ConfigurationError(`${path} contains unknown keys: ${unknown.join(", ")}`);
  }
}

/** Hostname shape, so a value like "https://x" or "*.example" cannot be an allowed host. */
const HOSTNAME_PATTERN = /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/u;

function httpsUrl(value: unknown, path: string, allowedHosts: readonly string[]): string {
  const raw = string(value, path);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigurationError(`${path} must be an absolute URL`);
  }
  // http, file and data URLs are refused outright: evidence addresses and the
  // authentication check must not be downgradeable.
  if (url.protocol !== "https:") {
    throw new ConfigurationError(`${path} must use https`);
  }
  const host = url.hostname.replace(/^www\./u, "").toLowerCase();
  if (!allowedHosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))) {
    throw new ConfigurationError(`${path} host is not in config.screencast.allowedHosts`);
  }
  return url.toString();
}

/**
 * Validates evidence-hosting configuration.
 *
 * Every field is required when the section is present, including when it is
 * disabled: a half-configured section is how a run ends up uploading somewhere
 * nobody approved. Disabling is expressed by `enabled: false`, not by omission
 * of the values.
 */
export function validateScreencastConfig(value: unknown): ScreencastRuntimeConfig {
  const root = object(value, "config.screencast");
  rejectUnknownKeys(
    root,
    [
      "enabled",
      "profileId",
      "verificationUrl",
      "folderUrl",
      "folderName",
      "allowedHosts",
      "privacyPolicy",
      "uploadTimeoutMs",
      "maximumArtifactBytes",
    ],
    "config.screencast",
  );
  if (typeof root.enabled !== "boolean") {
    throw new ConfigurationError("config.screencast.enabled must be a boolean");
  }
  const profileId = string(root.profileId, "config.screencast.profileId");
  assertSafeProfileId(profileId);

  const allowedHosts = stringArray(root.allowedHosts, "config.screencast.allowedHosts").map(
    (host) => host.trim().toLowerCase(),
  );
  if (allowedHosts.length === 0) {
    throw new ConfigurationError("config.screencast.allowedHosts must not be empty");
  }
  for (const host of allowedHosts) {
    if (!HOSTNAME_PATTERN.test(host)) {
      throw new ConfigurationError(
        `config.screencast.allowedHosts contains a non-hostname: ${host}`,
      );
    }
  }

  const privacyPolicy = string(root.privacyPolicy, "config.screencast.privacyPolicy");
  if (privacyPolicy !== "PUBLIC_LINK" && privacyPolicy !== "ACCOUNT_ONLY") {
    throw new ConfigurationError(
      "config.screencast.privacyPolicy must be PUBLIC_LINK or ACCOUNT_ONLY",
    );
  }

  const folderName = string(root.folderName, "config.screencast.folderName");

  return {
    enabled: root.enabled,
    profileId,
    verificationUrl: httpsUrl(
      root.verificationUrl,
      "config.screencast.verificationUrl",
      allowedHosts,
    ),
    folderUrl: httpsUrl(root.folderUrl, "config.screencast.folderUrl", allowedHosts),
    folderName,
    allowedHosts: Object.freeze(allowedHosts),
    privacyPolicy,
    uploadTimeoutMs: integer(root.uploadTimeoutMs, "config.screencast.uploadTimeoutMs", 1_000),
    maximumArtifactBytes: integer(
      root.maximumArtifactBytes,
      "config.screencast.maximumArtifactBytes",
      1_024,
    ),
  };
}

/**
 * Addresses that reach only this machine.
 *
 * Kept as an explicit list rather than a "not 0.0.0.0" test: a deny-list would
 * accept a LAN address, which is precisely the binding the development identity
 * must never be reachable on.
 */
const LOOPBACK_HOSTS = Object.freeze(["127.0.0.1", "::1", "localhost"]);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.includes(host.trim().toLowerCase());
}

/** The one scope vocabulary, shared with the domain so the two cannot drift. */
const APPROVED_SCOPES: readonly string[] = PRINCIPAL_SCOPES;

function validateDevelopmentIdentity(value: unknown): DevelopmentLocalIdentity {
  const root = object(value, "config.mcp.developmentLocalIdentity");
  rejectUnknownKeys(
    root,
    ["principalId", "clientId", "workspaceId", "scopes"],
    "config.mcp.developmentLocalIdentity",
  );
  const scopes = stringArray(root.scopes, "config.mcp.developmentLocalIdentity.scopes");
  if (scopes.length === 0) {
    throw new ConfigurationError("config.mcp.developmentLocalIdentity.scopes must not be empty");
  }
  for (const scope of scopes) {
    if (!APPROVED_SCOPES.includes(scope)) {
      throw new ConfigurationError(
        `config.mcp.developmentLocalIdentity.scopes contains an unknown scope: ${scope}`,
      );
    }
  }
  return {
    principalId: string(root.principalId, "config.mcp.developmentLocalIdentity.principalId"),
    clientId: string(root.clientId, "config.mcp.developmentLocalIdentity.clientId"),
    workspaceId: string(root.workspaceId, "config.mcp.developmentLocalIdentity.workspaceId"),
    scopes: Object.freeze(scopes),
  };
}

/**
 * Signature algorithms an access token may be signed with.
 *
 * Asymmetric only. `HS*` is absent deliberately: a verifier that accepts an HMAC
 * algorithm alongside a JWKS can be fed a token signed with the provider's own
 * *public* key as the shared secret, and `none` needs no explanation. Restricting
 * the list is the standard mitigation and it belongs in configuration validation
 * rather than in a comment.
 */
const SUPPORTED_TOKEN_ALGORITHMS = Object.freeze([
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
]);

/**
 * An https URL with no query and no fragment.
 *
 * RFC 8707 section 2 forbids a fragment in a resource identifier, and an issuer
 * carrying a query cannot produce a valid discovery URL. Both are refused here
 * rather than trimmed, because silently rewriting an operator's identifier is
 * how a resource ends up advertising something nobody configured.
 */
function absoluteHttpsUrl(value: unknown, path: string): string {
  const raw = string(value, path);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigurationError(`${path} must be an absolute URL`);
  }
  if (url.protocol !== "https:") {
    throw new ConfigurationError(`${path} must use https`);
  }
  if (url.search !== "") {
    throw new ConfigurationError(`${path} must not contain a query component`);
  }
  if (url.hash !== "") {
    throw new ConfigurationError(`${path} must not contain a fragment component`);
  }
  return raw.trim();
}

/**
 * Validates the production OAuth resource-server section.
 *
 * No field has a default. An absent issuer cannot mean "any issuer" and an
 * absent audience cannot mean "any audience", so a partial section is refused
 * whole rather than completed.
 */
export function validateOAuthConfig(value: unknown): McpOAuthConfig {
  const root = object(value, "config.mcp.auth");
  rejectUnknownKeys(
    root,
    [
      "issuer",
      "additionalAuthorizationServers",
      "jwksUri",
      "audience",
      "allowedAlgorithms",
      "clockToleranceSeconds",
      "jwksCacheMaxAgeMs",
      "jwksTimeoutMs",
      "scopeClaim",
      "resourceName",
    ],
    "config.mcp.auth",
  );

  const issuer = absoluteHttpsUrl(root.issuer, "config.mcp.auth.issuer");
  const jwksUri = absoluteHttpsUrl(root.jwksUri, "config.mcp.auth.jwksUri");
  const audience = string(root.audience, "config.mcp.auth.audience").trim();

  const additional =
    root.additionalAuthorizationServers === undefined
      ? []
      : stringArray(
          root.additionalAuthorizationServers,
          "config.mcp.auth.additionalAuthorizationServers",
        ).map((entry, index) =>
          absoluteHttpsUrl(
            entry,
            `config.mcp.auth.additionalAuthorizationServers[${String(index)}]`,
          ),
        );
  if (additional.includes(issuer)) {
    throw new ConfigurationError(
      "config.mcp.auth.additionalAuthorizationServers must not repeat config.mcp.auth.issuer, which is always advertised first",
    );
  }

  const algorithms =
    root.allowedAlgorithms === undefined
      ? ["RS256", "ES256"]
      : stringArray(root.allowedAlgorithms, "config.mcp.auth.allowedAlgorithms");
  if (algorithms.length === 0) {
    throw new ConfigurationError("config.mcp.auth.allowedAlgorithms must not be empty");
  }
  for (const algorithm of algorithms) {
    if (!SUPPORTED_TOKEN_ALGORITHMS.includes(algorithm)) {
      throw new ConfigurationError(
        `config.mcp.auth.allowedAlgorithms contains an algorithm that is not an approved asymmetric algorithm: ${algorithm}. Symmetric (HS*) and unsigned (none) tokens are refused.`,
      );
    }
  }

  return {
    issuer,
    additionalAuthorizationServers: Object.freeze(additional),
    jwksUri,
    audience,
    allowedAlgorithms: Object.freeze(algorithms),
    clockToleranceSeconds:
      root.clockToleranceSeconds === undefined
        ? 30
        : integer(root.clockToleranceSeconds, "config.mcp.auth.clockToleranceSeconds", 0),
    jwksCacheMaxAgeMs:
      root.jwksCacheMaxAgeMs === undefined
        ? 600_000
        : integer(root.jwksCacheMaxAgeMs, "config.mcp.auth.jwksCacheMaxAgeMs", 1_000),
    jwksTimeoutMs:
      root.jwksTimeoutMs === undefined
        ? 5_000
        : integer(root.jwksTimeoutMs, "config.mcp.auth.jwksTimeoutMs", 250),
    scopeClaim:
      root.scopeClaim === undefined
        ? "scope"
        : string(root.scopeClaim, "config.mcp.auth.scopeClaim"),
    resourceName:
      root.resourceName === undefined
        ? "SEO Citation Automation"
        : string(root.resourceName, "config.mcp.auth.resourceName"),
  };
}

function validateTrustedProxy(value: unknown): McpTrustedProxyConfig {
  const root = object(value, "config.mcp.publicEndpoint.trustedProxy");
  rejectUnknownKeys(
    root,
    ["trustForwardedFor", "hopCount", "trustedProxyAddresses"],
    "config.mcp.publicEndpoint.trustedProxy",
  );
  if (typeof root.trustForwardedFor !== "boolean") {
    throw new ConfigurationError(
      "config.mcp.publicEndpoint.trustedProxy.trustForwardedFor must be a boolean",
    );
  }
  const addresses = stringArray(
    root.trustedProxyAddresses,
    "config.mcp.publicEndpoint.trustedProxy.trustedProxyAddresses",
  ).map((entry) => entry.trim().toLowerCase());
  // Trusting a forwarded header without naming who may send one trusts every
  // peer, which is the same as trusting nothing in front -- refused rather than
  // accepted as a permissive default.
  if (root.trustForwardedFor && addresses.length === 0) {
    throw new ConfigurationError(
      "config.mcp.publicEndpoint.trustedProxy.trustedProxyAddresses must name at least one peer when trustForwardedFor is true; a forwarded header from an unnamed peer is attacker-controlled",
    );
  }
  return {
    trustForwardedFor: root.trustForwardedFor,
    hopCount:
      root.hopCount === undefined
        ? 1
        : integer(root.hopCount, "config.mcp.publicEndpoint.trustedProxy.hopCount", 1),
    trustedProxyAddresses: Object.freeze(addresses),
  };
}

/**
 * Validates the canonical public identity.
 *
 * `resourceUri` is the value Claude compares against what the user typed, and
 * every discovery URL and audience comparison is derived from it. It is
 * configuration precisely so that no request header can move it.
 */
export function validatePublicEndpointConfig(
  value: unknown,
  endpointPath: string,
): McpPublicEndpointConfig {
  const root = object(value, "config.mcp.publicEndpoint");
  rejectUnknownKeys(
    root,
    ["resourceUri", "allowedHosts", "trustedProxy"],
    "config.mcp.publicEndpoint",
  );

  const resourceUri = absoluteHttpsUrl(root.resourceUri, "config.mcp.publicEndpoint.resourceUri");
  const parsed = new URL(resourceUri);
  // Claude requires the metadata `resource` to match the URL the user enters,
  // including its path. A configured identity that does not end at the endpoint
  // this process actually serves would discover correctly and then 404.
  if (parsed.pathname !== endpointPath) {
    throw new ConfigurationError(
      `config.mcp.publicEndpoint.resourceUri must end with the MCP endpoint path ${endpointPath}; it is the identifier a client types and must address this server's endpoint`,
    );
  }

  const allowedHosts =
    root.allowedHosts === undefined
      ? [parsed.host.toLowerCase()]
      : stringArray(root.allowedHosts, "config.mcp.publicEndpoint.allowedHosts").map((host) =>
          host.trim().toLowerCase(),
        );
  if (allowedHosts.length === 0) {
    throw new ConfigurationError("config.mcp.publicEndpoint.allowedHosts must not be empty");
  }
  if (!allowedHosts.includes(parsed.host.toLowerCase())) {
    throw new ConfigurationError(
      "config.mcp.publicEndpoint.allowedHosts must include the host of config.mcp.publicEndpoint.resourceUri",
    );
  }

  const trustedProxy =
    root.trustedProxy === undefined ? undefined : validateTrustedProxy(root.trustedProxy);

  return {
    resourceUri,
    allowedHosts: Object.freeze(allowedHosts),
    ...(trustedProxy === undefined ? {} : { trustedProxy }),
  };
}

/** Production ceilings. Every value is required; none has a permissive default. */
export function validateRateLimitConfig(value: unknown): McpRateLimitConfig {
  const root = object(value, "config.mcp.rateLimits");
  rejectUnknownKeys(
    root,
    [
      "requestsPerMinutePerPrincipal",
      "statusPollsPerMinutePerPrincipal",
      "unauthenticatedRequestsPerMinute",
      "queuedJobsPerPrincipal",
      "queuedJobsGlobal",
      "maximumWorkbookBytes",
      "requestTimeoutMs",
      "shutdownGraceMs",
    ],
    "config.mcp.rateLimits",
  );
  const perPrincipal = integer(
    root.requestsPerMinutePerPrincipal,
    "config.mcp.rateLimits.requestsPerMinutePerPrincipal",
    1,
  );
  const statusPolls = integer(
    root.statusPollsPerMinutePerPrincipal,
    "config.mcp.rateLimits.statusPollsPerMinutePerPrincipal",
    1,
  );
  // A status budget larger than the request budget is not wrong, but it is
  // certainly not what was meant: the general budget bounds it anyway.
  if (statusPolls > perPrincipal) {
    throw new ConfigurationError(
      "config.mcp.rateLimits.statusPollsPerMinutePerPrincipal must not exceed requestsPerMinutePerPrincipal, which already bounds it",
    );
  }
  const perPrincipalJobs = integer(
    root.queuedJobsPerPrincipal,
    "config.mcp.rateLimits.queuedJobsPerPrincipal",
    1,
  );
  const globalJobs = integer(root.queuedJobsGlobal, "config.mcp.rateLimits.queuedJobsGlobal", 1);
  if (perPrincipalJobs > globalJobs) {
    throw new ConfigurationError(
      "config.mcp.rateLimits.queuedJobsPerPrincipal must not exceed queuedJobsGlobal",
    );
  }
  return {
    requestsPerMinutePerPrincipal: perPrincipal,
    statusPollsPerMinutePerPrincipal: statusPolls,
    unauthenticatedRequestsPerMinute: integer(
      root.unauthenticatedRequestsPerMinute,
      "config.mcp.rateLimits.unauthenticatedRequestsPerMinute",
      1,
    ),
    queuedJobsPerPrincipal: perPrincipalJobs,
    queuedJobsGlobal: globalJobs,
    maximumWorkbookBytes: integer(
      root.maximumWorkbookBytes,
      "config.mcp.rateLimits.maximumWorkbookBytes",
      1_024,
    ),
    requestTimeoutMs: integer(
      root.requestTimeoutMs,
      "config.mcp.rateLimits.requestTimeoutMs",
      1_000,
    ),
    shutdownGraceMs: integer(root.shutdownGraceMs, "config.mcp.rateLimits.shutdownGraceMs", 100),
  };
}

/** Lowercase hex SHA-256. Anything else is not a digest this build produced. */
const SHA256_HEX = /^[0-9a-f]{64}$/u;

/**
 * Validates the shared-secret production section.
 *
 * There is deliberately no field a raw token could occupy. The only accepted
 * form is a SHA-256 digest, so a configuration that tried to carry a token would
 * fail validation rather than quietly working -- which is a stronger guarantee
 * than a rule saying not to.
 */
export function validateStaticBearerConfig(value: unknown): McpStaticBearerConfig {
  const root = object(value, "config.mcp.staticBearer");
  rejectUnknownKeys(
    root,
    [
      "tokenDigest",
      "tokenVersion",
      "previousTokenDigest",
      "previousTokenExpiresAt",
      "principalId",
      "clientId",
      "workspaceId",
      "scopes",
    ],
    "config.mcp.staticBearer",
  );

  const tokenDigest = string(root.tokenDigest, "config.mcp.staticBearer.tokenDigest")
    .trim()
    .toLowerCase();
  if (!SHA256_HEX.test(tokenDigest)) {
    throw new ConfigurationError(
      "config.mcp.staticBearer.tokenDigest must be a 64-character lowercase hex SHA-256 digest. A raw token is never accepted here: generate one with `npm run token:generate`, which stores only the digest.",
    );
  }

  const previousTokenDigest =
    root.previousTokenDigest === undefined
      ? undefined
      : string(root.previousTokenDigest, "config.mcp.staticBearer.previousTokenDigest")
          .trim()
          .toLowerCase();
  if (previousTokenDigest !== undefined && !SHA256_HEX.test(previousTokenDigest)) {
    throw new ConfigurationError(
      "config.mcp.staticBearer.previousTokenDigest must be a 64-character lowercase hex SHA-256 digest",
    );
  }
  if (previousTokenDigest !== undefined && previousTokenDigest === tokenDigest) {
    throw new ConfigurationError(
      "config.mcp.staticBearer.previousTokenDigest is the same as tokenDigest, so no rotation has occurred and the overlap window grants nothing",
    );
  }

  const previousTokenExpiresAt =
    root.previousTokenExpiresAt === undefined
      ? undefined
      : string(root.previousTokenExpiresAt, "config.mcp.staticBearer.previousTokenExpiresAt");
  // An overlap without an end is not an overlap, it is two live tokens. The
  // expiry is therefore required with the digest and refused without it.
  if (previousTokenDigest !== undefined && previousTokenExpiresAt === undefined) {
    throw new ConfigurationError(
      "config.mcp.staticBearer.previousTokenExpiresAt is required with previousTokenDigest. A rotation overlap must be bounded; without an end the retired token stays valid forever.",
    );
  }
  if (previousTokenDigest === undefined && previousTokenExpiresAt !== undefined) {
    throw new ConfigurationError(
      "config.mcp.staticBearer.previousTokenExpiresAt has no meaning without previousTokenDigest",
    );
  }
  if (previousTokenExpiresAt !== undefined && Number.isNaN(Date.parse(previousTokenExpiresAt))) {
    throw new ConfigurationError(
      "config.mcp.staticBearer.previousTokenExpiresAt must be an ISO 8601 timestamp",
    );
  }

  const scopes = stringArray(root.scopes, "config.mcp.staticBearer.scopes");
  if (scopes.length === 0) {
    throw new ConfigurationError(
      "config.mcp.staticBearer.scopes must not be empty; a token that authorizes nothing is better expressed by not deploying one",
    );
  }
  for (const scope of scopes) {
    if (!APPROVED_SCOPES.includes(scope)) {
      throw new ConfigurationError(
        `config.mcp.staticBearer.scopes contains an unknown scope: ${scope}`,
      );
    }
  }

  const principalId = string(root.principalId, "config.mcp.staticBearer.principalId");
  const clientId = string(root.clientId, "config.mcp.staticBearer.clientId");
  const workspaceId = string(root.workspaceId, "config.mcp.staticBearer.workspaceId");
  // These become directory names under the storage root, so they are held to the
  // same shape as every other identifier that addresses storage.
  assertSafeId(principalId, "principal");
  assertSafeId(clientId, "client");
  assertSafeId(workspaceId, "workspace");

  return {
    tokenDigest,
    tokenVersion: integer(root.tokenVersion, "config.mcp.staticBearer.tokenVersion", 1),
    ...(previousTokenDigest === undefined ? {} : { previousTokenDigest }),
    ...(previousTokenExpiresAt === undefined ? {} : { previousTokenExpiresAt }),
    principalId,
    clientId,
    workspaceId,
    scopes: Object.freeze(scopes as PrincipalScope[]),
  };
}

/**
 * Validates the MCP transport section and the identity mode it selects.
 *
 * Two modes exist and exactly one must be chosen. The refusals below are all
 * load-time rather than request-time, because each of them describes a server
 * that should never have opened a socket:
 *
 * - a fixed development identity on a non-loopback host -- an unauthenticated
 *   server on the network;
 * - a development identity *and* production authentication -- a contradiction,
 *   where the safe reading and the dangerous reading are equally available;
 * - production authentication without a canonical public identity -- discovery
 *   would have to be derived from a request header;
 * - production authentication without ceilings -- an unbounded public endpoint;
 * - neither mode -- a server with no way to decide who is calling.
 */
export function validateMcpConfig(value: unknown, endpointPath = "/mcp"): McpRuntimeConfig {
  const root = object(value, "config.mcp");
  rejectUnknownKeys(
    root,
    [
      "host",
      "port",
      "maximumRequestBytes",
      "maximumResponseBytes",
      "developmentLocalIdentity",
      "auth",
      "staticBearer",
      "publicEndpoint",
      "rateLimits",
    ],
    "config.mcp",
  );
  const host = string(root.host, "config.mcp.host").trim();
  const port = integer(root.port, "config.mcp.port", 1);
  if (port > 65_535) throw new ConfigurationError("config.mcp.port must be <= 65535");

  const developmentLocalIdentity =
    root.developmentLocalIdentity === undefined
      ? undefined
      : validateDevelopmentIdentity(root.developmentLocalIdentity);
  const auth = root.auth === undefined ? undefined : validateOAuthConfig(root.auth);
  const staticBearer =
    root.staticBearer === undefined ? undefined : validateStaticBearerConfig(root.staticBearer);

  // Exactly one identity mode. Counting them rather than testing pairs, so that
  // adding a fourth mode later cannot quietly leave a combination unchecked.
  const selected = [
    developmentLocalIdentity === undefined ? undefined : "developmentLocalIdentity",
    staticBearer === undefined ? undefined : "staticBearer",
    auth === undefined ? undefined : "auth",
  ].filter((name): name is string => name !== undefined);

  if (selected.length > 1) {
    throw new ConfigurationError(
      `config.mcp selects more than one identity mode (${selected.join(", ")}). They are mutually exclusive: one is a fixed unauthenticated identity, one is a shared static token and one is per-user OAuth. A configuration carrying several does not say which the operator meant, and one of the readings is always weaker than intended, so it is refused rather than resolved.`,
    );
  }
  if (selected.length === 0) {
    throw new ConfigurationError(
      "config.mcp requires exactly one identity mode: developmentLocalIdentity for loopback development, staticBearer for a shared production token, or auth for per-user OAuth. None is present, and there is no safe default identity.",
    );
  }
  if (developmentLocalIdentity !== undefined && !isLoopbackHost(host)) {
    throw new ConfigurationError(
      "config.mcp.developmentLocalIdentity may only be used with a loopback host; it is a fixed unauthenticated identity and must never be reachable from the network",
    );
  }

  const publicEndpoint =
    root.publicEndpoint === undefined
      ? undefined
      : validatePublicEndpointConfig(root.publicEndpoint, endpointPath);
  const rateLimits =
    root.rateLimits === undefined ? undefined : validateRateLimitConfig(root.rateLimits);

  // Both production modes need the same two things, and for the same reasons:
  // a canonical identity that no request header can move, and ceilings, because
  // a public endpoint without them is unbounded.
  const productionMode = auth ?? staticBearer;
  const productionModeName = auth === undefined ? "config.mcp.staticBearer" : "config.mcp.auth";
  if (productionMode !== undefined && publicEndpoint === undefined) {
    throw new ConfigurationError(
      `config.mcp.publicEndpoint is required with ${productionModeName}: the canonical public resource URI is what the challenge, the host allowlist and (under OAuth) the metadata document and audience check are derived from, and it must never be inferred from a request header`,
    );
  }
  if (productionMode !== undefined && rateLimits === undefined) {
    throw new ConfigurationError(
      `config.mcp.rateLimits is required with ${productionModeName}: a production endpoint without request, rate and queue ceilings is unbounded`,
    );
  }
  if (productionMode === undefined && publicEndpoint !== undefined) {
    throw new ConfigurationError(
      "config.mcp.publicEndpoint requires config.mcp.auth or config.mcp.staticBearer; publishing a canonical public identity for an unauthenticated server would advertise an endpoint that cannot protect itself",
    );
  }
  // The audience must name this resource. A token minted for some other audience
  // that happened to be configured here would pass validation while having been
  // issued for a different service entirely.
  if (
    auth !== undefined &&
    publicEndpoint !== undefined &&
    auth.audience !== publicEndpoint.resourceUri
  ) {
    throw new ConfigurationError(
      "config.mcp.auth.audience must equal config.mcp.publicEndpoint.resourceUri. The audience is what proves a token was issued for this server; a different value accepts tokens minted for something else.",
    );
  }

  return {
    host,
    port,
    maximumRequestBytes: integer(root.maximumRequestBytes, "config.mcp.maximumRequestBytes", 1_024),
    maximumResponseBytes: integer(
      root.maximumResponseBytes,
      "config.mcp.maximumResponseBytes",
      1_024,
    ),
    ...(developmentLocalIdentity === undefined ? {} : { developmentLocalIdentity }),
    ...(auth === undefined ? {} : { auth }),
    ...(staticBearer === undefined ? {} : { staticBearer }),
    ...(publicEndpoint === undefined ? {} : { publicEndpoint }),
    ...(rateLimits === undefined ? {} : { rateLimits }),
  };
}

/**
 * Validates the durable queue section.
 *
 * The database path is confined to the workspace root by `resolveSafeChild`,
 * which rejects traversal and symlinked segments. An absolute path is refused
 * outright rather than normalised: the only way to place the database outside
 * the approved storage root should be to move the storage root.
 */
export function validateQueueConfig(value: unknown, workspaceDir: string): QueueRuntimeConfig {
  const root = object(value, "config.queue");
  rejectUnknownKeys(
    root,
    ["databasePath", "claimLeaseMs", "busyTimeoutMs", "operatorWaitHoldsSlot"],
    "config.queue",
  );
  const databasePath = string(root.databasePath, "config.queue.databasePath");
  if (isAbsolute(databasePath)) {
    throw new ConfigurationError("config.queue.databasePath must be workspace-relative");
  }
  // Throws on traversal or a symlinked segment.
  resolveSafeChild(workspaceDir, databasePath);
  if (typeof root.operatorWaitHoldsSlot !== "boolean") {
    throw new ConfigurationError("config.queue.operatorWaitHoldsSlot must be a boolean");
  }
  return {
    databasePath,
    claimLeaseMs: integer(root.claimLeaseMs, "config.queue.claimLeaseMs", 10_000),
    busyTimeoutMs: integer(root.busyTimeoutMs, "config.queue.busyTimeoutMs", 100),
    operatorWaitHoldsSlot: root.operatorWaitHoldsSlot,
  };
}

export function defaultRuntimeConfig(workspaceDir = process.cwd()): RuntimeConfig {
  return {
    schemaVersion: "1",
    workspaceDir: resolve(workspaceDir),
    directories: {
      input: "input",
      output: "output",
      runs: "runs",
      artifacts: "artifacts",
      profiles: "profiles",
    },
    profile: { probeProfileId: "phase0-session-retention" },
    browser: { headed: true, launchTimeoutMs: 30_000 },
    python: { command: "python", args: ["--version"], timeoutMs: 5_000 },
    versions: {
      nodeMinimumMajor: 22,
      nodeMaximumMajorExclusive: 25,
      playwright: "1.62.1",
      typescript: "5.9.2",
    },
  };
}

export function validateRuntimeConfig(value: unknown): RuntimeConfig {
  const root = object(value, "config");
  rejectUnknownKeys(
    root,
    [
      "schemaVersion",
      "workspaceDir",
      "directories",
      "profile",
      "browser",
      "python",
      "screencast",
      "mcp",
      "queue",
      "versions",
    ],
    "config",
  );
  if (root.schemaVersion !== "1") {
    throw new ConfigurationError('config.schemaVersion must be "1"');
  }

  const workspaceInput = string(root.workspaceDir, "config.workspaceDir");
  if (!isAbsolute(workspaceInput)) {
    throw new ConfigurationError("config.workspaceDir must be an absolute path");
  }
  const workspaceDir = resolve(workspaceInput);

  const directories = object(root.directories, "config.directories");
  rejectUnknownKeys(
    directories,
    ["input", "output", "runs", "artifacts", "profiles"],
    "config.directories",
  );
  const directoryValues = {
    input: string(directories.input, "config.directories.input"),
    output: string(directories.output, "config.directories.output"),
    runs: string(directories.runs, "config.directories.runs"),
    artifacts: string(directories.artifacts, "config.directories.artifacts"),
    profiles: string(directories.profiles, "config.directories.profiles"),
  };
  for (const [name, path] of Object.entries(directoryValues)) {
    if (isAbsolute(path)) {
      throw new ConfigurationError(`config.directories.${name} must be workspace-relative`);
    }
    resolveSafeChild(workspaceDir, path);
  }

  const profile = object(root.profile, "config.profile");
  rejectUnknownKeys(profile, ["probeProfileId"], "config.profile");
  const probeProfileId = string(profile.probeProfileId, "config.profile.probeProfileId");
  assertSafeProfileId(probeProfileId);

  const browser = object(root.browser, "config.browser");
  rejectUnknownKeys(browser, ["headed", "launchTimeoutMs"], "config.browser");
  if (browser.headed !== true) {
    throw new ConfigurationError("config.browser.headed must be true for Phase 0");
  }

  const python = object(root.python, "config.python");
  rejectUnknownKeys(python, ["command", "args", "timeoutMs"], "config.python");

  const screencast =
    root.screencast === undefined ? undefined : validateScreencastConfig(root.screencast);
  const mcp = root.mcp === undefined ? undefined : validateMcpConfig(root.mcp);
  const queue =
    root.queue === undefined ? undefined : validateQueueConfig(root.queue, workspaceDir);

  const versions = object(root.versions, "config.versions");
  rejectUnknownKeys(
    versions,
    ["nodeMinimumMajor", "nodeMaximumMajorExclusive", "playwright", "typescript"],
    "config.versions",
  );
  const nodeMinimumMajor = integer(versions.nodeMinimumMajor, "versions.nodeMinimumMajor", 1);
  const nodeMaximumMajorExclusive = integer(
    versions.nodeMaximumMajorExclusive,
    "versions.nodeMaximumMajorExclusive",
    2,
  );
  if (nodeMinimumMajor >= nodeMaximumMajorExclusive) {
    throw new ConfigurationError("Node version range is empty");
  }

  return {
    schemaVersion: "1",
    workspaceDir,
    directories: directoryValues,
    profile: { probeProfileId },
    browser: {
      headed: true,
      launchTimeoutMs: integer(browser.launchTimeoutMs, "config.browser.launchTimeoutMs", 1_000),
    },
    python: {
      command: string(python.command, "config.python.command"),
      args: stringArray(python.args, "config.python.args"),
      timeoutMs: integer(python.timeoutMs, "config.python.timeoutMs", 100),
    },
    ...(screencast === undefined ? {} : { screencast }),
    ...(mcp === undefined ? {} : { mcp }),
    ...(queue === undefined ? {} : { queue }),
    versions: {
      nodeMinimumMajor,
      nodeMaximumMajorExclusive,
      playwright: string(versions.playwright, "config.versions.playwright"),
      typescript: string(versions.typescript, "config.versions.typescript"),
    },
  };
}

export interface LoadedRuntimeConfig {
  readonly config: RuntimeConfig;
  /** Names of secrets that were substituted. Names only, never values. */
  readonly resolvedSecretKeys: readonly string[];
}

/**
 * Loads, resolves secrets in, and validates a configuration document.
 *
 * Secret substitution happens before validation so a `${env:...}` placeholder is
 * never itself validated as a URL, and so a missing secret fails at load rather
 * than producing a server that starts and then rejects every token.
 */
export function loadRuntimeConfigDetailed(configPath?: string): LoadedRuntimeConfig {
  if (configPath === undefined) {
    return { config: validateRuntimeConfig(defaultRuntimeConfig()), resolvedSecretKeys: [] };
  }
  const parsed: unknown = JSON.parse(readFileSync(resolve(configPath), "utf8"));
  const resolved = resolveConfigSecrets(parsed, { repositoryRoot: process.cwd() });
  return {
    config: validateRuntimeConfig(resolved.config),
    resolvedSecretKeys: resolved.resolvedKeys,
  };
}

export function loadRuntimeConfig(configPath?: string): RuntimeConfig {
  return loadRuntimeConfigDetailed(configPath).config;
}

export function resolveConfiguredDirectory(
  config: RuntimeConfig,
  name: keyof RuntimeConfig["directories"],
): string {
  return resolveSafeChild(config.workspaceDir, config.directories[name]);
}

export function resolveProbeProfileDirectory(config: RuntimeConfig): string {
  return resolveSafeChild(
    resolveConfiguredDirectory(config, "profiles"),
    config.profile.probeProfileId,
  );
}
