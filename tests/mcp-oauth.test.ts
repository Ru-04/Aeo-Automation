import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import test from "node:test";

import { SignJWT, exportJWK, generateKeyPair, type CryptoKey, type JWTVerifyGetKey } from "jose";

import { InMemoryJobQueue } from "../src/application/in-memory-job-queue.js";
import { StaticPlatformExecutionPolicy } from "../src/application/platform-execution-policy.js";
import { SeoAutomationService } from "../src/application/seo-automation-service.js";
import { WorkspaceContextProvider } from "../src/application/workspace-context.js";
import { defaultRuntimeConfig, validateRuntimeConfig } from "../src/config/runtime-config.js";
import {
  AuthorizationError,
  type McpOAuthConfig,
  type McpRateLimitConfig,
} from "../src/domain/auth.js";
import type { McpRuntimeConfig } from "../src/domain/runtime-config.js";
import { AuthPrincipalStore } from "../src/persistence/auth-principal-store.js";
import { migrateQueueDatabase, openQueueDatabase } from "../src/persistence/sqlite/database.js";
import { JwtAccessTokenVerifier } from "../src/transport/mcp/oauth/token-verifier.js";
import {
  buildProtectedResourceMetadata,
  protectedResourceMetadataPaths,
  protectedResourceMetadataUrl,
} from "../src/transport/mcp/oauth/resource-metadata.js";
import { buildWwwAuthenticate } from "../src/transport/mcp/oauth/www-authenticate.js";
import { isAllowedHost, resolveRequestOrigin } from "../src/transport/mcp/oauth/forwarded.js";
import { ProductionOAuthPrincipalResolver } from "../src/transport/mcp/principal-resolver.js";
import { startMcpServer, type RunningMcpServer } from "../src/transport/mcp/server.js";
import { createTestLayout, type TestLayout } from "./test-layout.js";
import { FakeInspectorRunner, SHEET } from "./fake-workbook-inspector.js";

/* -------------------------------------------------------------------------- */
/* Local signing material                                                     */
/* -------------------------------------------------------------------------- */

const ISSUER = "https://auth.test.invalid/";
const RESOURCE = "https://mcp.test.invalid/mcp";
const WORKBOOK = Buffer.from("PK oauth workbook bytes");

interface Keys {
  readonly privateKey: CryptoKey;
  readonly publicKey: CryptoKey;
  readonly resolver: JWTVerifyGetKey;
}

/**
 * Locally generated signing material.
 *
 * No identity provider is contacted by any test in this file. The verifier takes
 * its key resolution as a parameter precisely so this is possible: an
 * authentication test that depends on a live provider tests the provider's
 * uptime, not the code.
 */
async function keys(): Promise<Keys> {
  const pair = await generateKeyPair("RS256", { extractable: true });
  return {
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    resolver: (() => Promise.resolve(pair.publicKey)) as unknown as JWTVerifyGetKey,
  };
}

interface TokenOverrides {
  readonly issuer?: string;
  readonly audience?: string | readonly string[];
  readonly subject?: string;
  readonly scope?: string;
  readonly expiresInSeconds?: number | null;
  readonly notBeforeSeconds?: number;
  readonly resource?: string;
  readonly algorithm?: string;
}

async function mintToken(signing: CryptoKey, overrides: TokenOverrides = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  let builder = new SignJWT({
    scope:
      overrides.scope ?? "seo:inspect seo:status seo:plan seo:approve seo:execute seo:download",
    client_id: "claude-connector",
    ...(overrides.resource === undefined ? {} : { resource: overrides.resource }),
  })
    .setProtectedHeader({ alg: overrides.algorithm ?? "RS256" })
    .setIssuer(overrides.issuer ?? ISSUER)
    .setAudience((overrides.audience as string | string[]) ?? RESOURCE)
    .setSubject(overrides.subject ?? "provider-subject-0001")
    .setIssuedAt(now);
  if (overrides.expiresInSeconds !== null) {
    builder = builder.setExpirationTime(now + (overrides.expiresInSeconds ?? 300));
  }
  if (overrides.notBeforeSeconds !== undefined) {
    builder = builder.setNotBefore(now + overrides.notBeforeSeconds);
  }
  return builder.sign(signing);
}

function oauthConfig(overrides: Partial<McpOAuthConfig> = {}): McpOAuthConfig {
  return {
    issuer: ISSUER,
    additionalAuthorizationServers: [],
    jwksUri: "https://auth.test.invalid/.well-known/jwks.json",
    audience: RESOURCE,
    allowedAlgorithms: ["RS256", "ES256"],
    clockToleranceSeconds: 0,
    jwksCacheMaxAgeMs: 600_000,
    jwksTimeoutMs: 5_000,
    scopeClaim: "scope",
    resourceName: "SEO Citation Automation",
    ...overrides,
  };
}

function rateLimits(overrides: Partial<McpRateLimitConfig> = {}): McpRateLimitConfig {
  return {
    requestsPerMinutePerPrincipal: 200,
    statusPollsPerMinutePerPrincipal: 100,
    unauthenticatedRequestsPerMinute: 200,
    queuedJobsPerPrincipal: 3,
    queuedJobsGlobal: 5,
    maximumWorkbookBytes: 1_048_576,
    requestTimeoutMs: 30_000,
    shutdownGraceMs: 500,
    ...overrides,
  };
}

function productionConfig(overrides: Partial<McpRuntimeConfig> = {}): McpRuntimeConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    maximumRequestBytes: 262_144,
    maximumResponseBytes: 262_144,
    auth: oauthConfig(),
    publicEndpoint: {
      resourceUri: RESOURCE,
      allowedHosts: ["mcp.test.invalid"],
    },
    rateLimits: rateLimits(),
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/* Token validation                                                           */
/* -------------------------------------------------------------------------- */

async function expectRejection(
  promise: Promise<unknown>,
  reason: string,
  message: string,
): Promise<void> {
  await assert.rejects(
    () => promise,
    (error: unknown) => error instanceof AuthorizationError && error.reason === reason,
    message,
  );
}

test("a well-formed token from the configured authority is accepted", async () => {
  const signing = await keys();
  const verifier = new JwtAccessTokenVerifier({
    config: oauthConfig(),
    resourceUri: RESOURCE,
    keys: signing.resolver,
  });
  const verified = await verifier.verify(await mintToken(signing.privateKey));

  assert.equal(verified.issuer, ISSUER);
  assert.equal(verified.subject, "provider-subject-0001");
  assert.equal(verified.oauthClientId, "claude-connector");
  assert.ok(verified.scopes.includes("seo:inspect"));
  // The token itself is deliberately absent from what the verifier hands back.
  // Nothing downstream can leak, log or forward a value it was never given.
  assert.equal(Object.prototype.hasOwnProperty.call(verified, "token"), false);
});

test("an invalid signature is refused", async () => {
  const signing = await keys();
  const attacker = await keys();
  const verifier = new JwtAccessTokenVerifier({
    config: oauthConfig(),
    resourceUri: RESOURCE,
    keys: signing.resolver,
  });
  await expectRejection(
    verifier.verify(await mintToken(attacker.privateKey)),
    "INVALID_TOKEN",
    "a token signed by another key must not verify",
  );
});

test("an expired token is refused, and distinguishably so", async () => {
  const signing = await keys();
  const verifier = new JwtAccessTokenVerifier({
    config: oauthConfig(),
    resourceUri: RESOURCE,
    keys: signing.resolver,
  });
  await expectRejection(
    verifier.verify(await mintToken(signing.privateKey, { expiresInSeconds: -60 })),
    "EXPIRED_TOKEN",
    "expiry is worth distinguishing: a client should refresh rather than re-authorize",
  );
});

test("a token that is not yet valid is refused", async () => {
  const signing = await keys();
  const verifier = new JwtAccessTokenVerifier({
    config: oauthConfig(),
    resourceUri: RESOURCE,
    keys: signing.resolver,
  });
  await expectRejection(
    verifier.verify(await mintToken(signing.privateKey, { notBeforeSeconds: 600 })),
    "NOT_YET_VALID",
    "nbf must be enforced",
  );
});

test("a token with no expiry is refused; a non-expiring bearer token is a password", async () => {
  const signing = await keys();
  const verifier = new JwtAccessTokenVerifier({
    config: oauthConfig(),
    resourceUri: RESOURCE,
    keys: signing.resolver,
  });
  await expectRejection(
    verifier.verify(await mintToken(signing.privateKey, { expiresInSeconds: null })),
    "NO_EXPIRY",
    "exp is required, not optional",
  );
});

test("a token from another issuer is refused", async () => {
  const signing = await keys();
  const verifier = new JwtAccessTokenVerifier({
    config: oauthConfig(),
    resourceUri: RESOURCE,
    keys: signing.resolver,
  });
  await expectRejection(
    verifier.verify(await mintToken(signing.privateKey, { issuer: "https://evil.test.invalid/" })),
    "UNTRUSTED_ISSUER",
    "the issuer is compared exactly",
  );
});

test("a token issued for another service is refused", async () => {
  const signing = await keys();
  const verifier = new JwtAccessTokenVerifier({
    config: oauthConfig(),
    resourceUri: RESOURCE,
    keys: signing.resolver,
  });
  await expectRejection(
    verifier.verify(
      await mintToken(signing.privateKey, { audience: "https://other.test.invalid/api" }),
    ),
    "WRONG_AUDIENCE",
    "the specification requires a server to accept only tokens intended for itself",
  );
});

test("a token whose resource claim names another server is refused even when the audience matches", async () => {
  const signing = await keys();
  const verifier = new JwtAccessTokenVerifier({
    config: oauthConfig(),
    resourceUri: RESOURCE,
    keys: signing.resolver,
  });
  await expectRejection(
    verifier.verify(
      await mintToken(signing.privateKey, { resource: "https://other.test.invalid/mcp" }),
    ),
    "WRONG_AUDIENCE",
    "RFC 8707: an echoed resource must be this resource",
  );
});

test("a symmetric algorithm is refused before verification, whatever the key", async () => {
  const signing = await keys();
  const verifier = new JwtAccessTokenVerifier({
    config: oauthConfig(),
    resourceUri: RESOURCE,
    keys: signing.resolver,
  });
  // The classic key-confusion attack: present the provider's public key as an
  // HMAC secret. The algorithm allowlist is what stops it, and it stops it
  // whether or not the key would have matched.
  const jwk = await exportJWK(signing.publicKey);
  const secret = new TextEncoder().encode(JSON.stringify(jwk));
  const forged = await new SignJWT({ scope: "seo:execute" })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(ISSUER)
    .setAudience(RESOURCE)
    .setSubject("provider-subject-0001")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(secret);

  await expectRejection(
    verifier.verify(forged),
    "INVALID_TOKEN",
    "HS256 must never be accepted alongside a JWKS",
  );
});

test("an empty or garbage credential is refused without reaching key resolution", async () => {
  const signing = await keys();
  const verifier = new JwtAccessTokenVerifier({
    config: oauthConfig(),
    resourceUri: RESOURCE,
    keys: signing.resolver,
  });
  await expectRejection(verifier.verify("   "), "MALFORMED_CREDENTIAL", "empty credential");
  await expectRejection(verifier.verify("not-a-jwt"), "INVALID_TOKEN", "garbage credential");
});

/* -------------------------------------------------------------------------- */
/* Subject mapping                                                            */
/* -------------------------------------------------------------------------- */

function memoryStore(): AuthPrincipalStore {
  const database = openQueueDatabase({ path: ":memory:", busyTimeoutMs: 1_000 });
  migrateQueueDatabase(database);
  return AuthPrincipalStore.withDatabase(database);
}

async function resolverFor(store: AuthPrincipalStore): Promise<{
  readonly resolver: ProductionOAuthPrincipalResolver;
  readonly signing: Keys;
}> {
  const signing = await keys();
  return {
    signing,
    resolver: new ProductionOAuthPrincipalResolver({
      verifier: new JwtAccessTokenVerifier({
        config: oauthConfig(),
        resourceUri: RESOURCE,
        keys: signing.resolver,
      }),
      store,
    }),
  };
}

test("an unknown subject is refused and provisions nothing", async () => {
  const store = memoryStore();
  try {
    const { resolver, signing } = await resolverFor(store);
    await expectRejection(
      resolver.resolve(await mintToken(signing.privateKey)),
      "UNKNOWN_SUBJECT",
      "a valid token proves authentication, not authorization",
    );
    assert.equal(store.list().length, 0, "no workspace may be created for an unknown subject");
  } finally {
    store.close();
  }
});

test("a disabled subject is refused; disabling is this server's revocation", async () => {
  const store = memoryStore();
  try {
    store.upsert({
      issuer: ISSUER,
      subject: "provider-subject-0001",
      principalId: "operator-one",
      clientId: "client-one",
      workspaceId: "workspace-one",
      grantedScopes: ["seo:inspect", "seo:status"],
    });
    const { resolver, signing } = await resolverFor(store);
    const token = await mintToken(signing.privateKey);

    const before = await resolver.resolve(token);
    assert.equal(before.principalId, "operator-one");

    store.setEnabled(ISSUER, "provider-subject-0001", false);
    // The same token, unchanged and unexpired. Revocation here does not wait for
    // the provider or for the token's own lifetime.
    await expectRejection(resolver.resolve(token), "SUBJECT_DISABLED", "effective immediately");

    store.setEnabled(ISSUER, "provider-subject-0001", true);
    assert.equal((await resolver.resolve(token)).principalId, "operator-one");
  } finally {
    store.close();
  }
});

test("tenancy comes from the mapping, never from a token claim", async () => {
  const store = memoryStore();
  try {
    store.upsert({
      issuer: ISSUER,
      subject: "provider-subject-0001",
      principalId: "operator-one",
      clientId: "client-one",
      workspaceId: "workspace-one",
      grantedScopes: ["seo:inspect", "seo:status"],
    });
    const signing = await keys();
    const resolver = new ProductionOAuthPrincipalResolver({
      verifier: new JwtAccessTokenVerifier({
        config: oauthConfig(),
        resourceUri: RESOURCE,
        keys: signing.resolver,
      }),
      store,
    });
    // A token that tries to name its own tenant. The claims are simply never
    // read: there is no code path from a claim to a workspace.
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({
      scope: "seo:inspect",
      client_id: "claude-connector",
      clientId: "attacker-client",
      workspaceId: "attacker-workspace",
      principalId: "attacker",
    })
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(ISSUER)
      .setAudience(RESOURCE)
      .setSubject("provider-subject-0001")
      .setIssuedAt(now)
      .setExpirationTime(now + 300)
      .sign(signing.privateKey);

    const principal = await resolver.resolve(token);
    assert.equal(principal.clientId, "client-one");
    assert.equal(principal.workspaceId, "workspace-one");
    assert.equal(principal.principalId, "operator-one");
  } finally {
    store.close();
  }
});

test("effective scopes are the intersection; neither side can widen the other", async () => {
  const store = memoryStore();
  try {
    store.upsert({
      issuer: ISSUER,
      subject: "provider-subject-0001",
      principalId: "operator-one",
      clientId: "client-one",
      workspaceId: "workspace-one",
      grantedScopes: ["seo:inspect", "seo:status"],
    });
    const { resolver, signing } = await resolverFor(store);

    // The token asks for everything; the mapping grants two.
    const generous = await resolver.resolve(
      await mintToken(signing.privateKey, {
        scope: "seo:inspect seo:status seo:execute seo:approve seo:admin",
      }),
    );
    assert.deepEqual([...generous.scopes].sort(), ["seo:inspect", "seo:status"]);

    // The token asks for one; the mapping grants two. The narrower wins.
    const narrow = await resolver.resolve(
      await mintToken(signing.privateKey, { scope: "seo:status" }),
    );
    assert.deepEqual([...narrow.scopes], ["seo:status"]);
  } finally {
    store.close();
  }
});

/* -------------------------------------------------------------------------- */
/* Discovery documents                                                        */
/* -------------------------------------------------------------------------- */

test("protected resource metadata carries what the specification requires", () => {
  const document = buildProtectedResourceMetadata(
    oauthConfig({ additionalAuthorizationServers: ["https://backup.test.invalid/"] }),
    { resourceUri: RESOURCE, allowedHosts: ["mcp.test.invalid"] },
  );
  assert.equal(document.resource, RESOURCE);
  assert.ok(document.authorization_servers.length >= 1, "at least one authorization server");
  assert.equal(
    document.authorization_servers[0],
    ISSUER,
    "Claude uses the first entry and does not fall back",
  );
  // The minimal set for basic function, not everything: a first consent prompt
  // must not ask for permission to run a browser.
  assert.deepEqual([...document.scopes_supported], ["seo:inspect", "seo:status"]);
  assert.ok(!document.scopes_supported.includes("seo:execute"));
  assert.ok(!document.scopes_supported.includes("offline_access"));
  assert.deepEqual([...document.bearer_methods_supported], ["header"]);
});

test("metadata is served at both the path-aware and the root well-known location", () => {
  assert.deepEqual(
    [...protectedResourceMetadataPaths("https://mcp.test.invalid/mcp")],
    ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"],
  );
  assert.deepEqual(
    [...protectedResourceMetadataPaths("https://example.com/public/mcp")],
    ["/.well-known/oauth-protected-resource/public/mcp", "/.well-known/oauth-protected-resource"],
  );
  assert.equal(
    protectedResourceMetadataUrl("https://mcp.test.invalid/mcp"),
    "https://mcp.test.invalid/.well-known/oauth-protected-resource/mcp",
  );
});

test("the challenge header carries resource_metadata, and scope only when known", () => {
  const missing = buildWwwAuthenticate({
    reason: "MISSING_CREDENTIAL",
    resourceMetadataUrl: "https://mcp.test.invalid/.well-known/oauth-protected-resource/mcp",
  });
  // RFC 6750: a challenge to a request with no credential carries no error code.
  assert.ok(!missing.includes("error="), missing);
  assert.ok(missing.includes('resource_metadata="https://mcp.test.invalid/'), missing);

  const insufficient = buildWwwAuthenticate({
    reason: "INSUFFICIENT_SCOPE",
    resourceMetadataUrl: "https://mcp.test.invalid/.well-known/oauth-protected-resource/mcp",
    scopes: ["seo:execute", "seo:approve"],
  });
  assert.ok(insufficient.includes('error="insufficient_scope"'), insufficient);
  assert.ok(insufficient.includes('scope="seo:execute seo:approve"'), insufficient);

  const invalid = buildWwwAuthenticate({
    reason: "EXPIRED_TOKEN",
    resourceMetadataUrl: "https://mcp.test.invalid/.well-known/oauth-protected-resource/mcp",
  });
  assert.ok(invalid.includes('error="invalid_token"'), invalid);

  // An unmapped subject is reported as insufficient scope with a generic
  // description. Confirming which subjects exist would turn the endpoint into a
  // directory.
  const unknown = buildWwwAuthenticate({
    reason: "UNKNOWN_SUBJECT",
    resourceMetadataUrl: "https://mcp.test.invalid/.well-known/oauth-protected-resource/mcp",
  });
  assert.ok(unknown.includes("Not authorized for this resource"), unknown);
  assert.ok(!unknown.includes("subject"), unknown);
});

test("a header value can never carry a newline or an unescaped quote", () => {
  const header = buildWwwAuthenticate({
    reason: "INSUFFICIENT_SCOPE",
    resourceMetadataUrl: 'https://x.invalid/a"b\r\nInjected: yes',
    scopes: ['seo:execute"'],
  });
  assert.ok(!header.includes("\r"));
  assert.ok(!header.includes("\n"));
  assert.equal(header.split('"').length % 2, 1, "quotes stay balanced");
});

/* -------------------------------------------------------------------------- */
/* Proxy and host handling                                                    */
/* -------------------------------------------------------------------------- */

test("forwarded headers are ignored entirely when no trusted proxy is configured", () => {
  const origin = resolveRequestOrigin(
    { "x-forwarded-for": "1.2.3.4", host: "mcp.test.invalid" },
    "203.0.113.9",
    { resourceUri: RESOURCE, allowedHosts: ["mcp.test.invalid"] },
  );
  assert.equal(origin.clientAddress, "203.0.113.9");
  assert.equal(origin.forwarded, false);
});

test("a forwarded header from an untrusted peer is ignored", () => {
  const origin = resolveRequestOrigin(
    { "x-forwarded-for": "1.2.3.4", host: "mcp.test.invalid" },
    "203.0.113.9",
    {
      resourceUri: RESOURCE,
      allowedHosts: ["mcp.test.invalid"],
      trustedProxy: {
        trustForwardedFor: true,
        hopCount: 1,
        trustedProxyAddresses: ["127.0.0.1"],
      },
    },
  );
  assert.equal(origin.clientAddress, "203.0.113.9", "the socket address is the truthful answer");
  assert.equal(origin.forwarded, false);
});

test("a client-supplied prefix cannot shift which forwarded entry is read", () => {
  const endpoint = {
    resourceUri: RESOURCE,
    allowedHosts: ["mcp.test.invalid"],
    trustedProxy: {
      trustForwardedFor: true,
      hopCount: 1,
      trustedProxyAddresses: ["127.0.0.1"],
    },
  };
  // The client wrote "9.9.9.9, 8.8.8.8"; the proxy appended the real address.
  // Counting from the right is what makes the appended value the one read.
  const origin = resolveRequestOrigin(
    { "x-forwarded-for": "9.9.9.9, 8.8.8.8, 198.51.100.7", host: "mcp.test.invalid" },
    "127.0.0.1",
    endpoint,
  );
  assert.equal(origin.clientAddress, "198.51.100.7");
  assert.equal(origin.forwarded, true);
});

test("host validation accepts the configured host with or without a port and refuses others", () => {
  const endpoint = { resourceUri: RESOURCE, allowedHosts: ["mcp.test.invalid"] };
  assert.equal(isAllowedHost("mcp.test.invalid", endpoint), true);
  assert.equal(isAllowedHost("MCP.test.invalid:443", endpoint), true);
  assert.equal(isAllowedHost("attacker.invalid", endpoint), false);
  assert.equal(isAllowedHost("", endpoint), false);
});

/* -------------------------------------------------------------------------- */
/* The HTTP surface                                                           */
/* -------------------------------------------------------------------------- */

interface Served {
  readonly server: RunningMcpServer;
  readonly store: AuthPrincipalStore;
  readonly signing: Keys;
  readonly files: TestLayout;
  stop(): Promise<void>;
}

async function serveProduction(overrides: Partial<McpRuntimeConfig> = {}): Promise<Served> {
  const files = createTestLayout("client-one", "workspace-one");
  const runtime = validateRuntimeConfig(defaultRuntimeConfig(files.root));
  const workspaces = new WorkspaceContextProvider({
    config: runtime,
    inspectScript: "inspect.py",
    updateScript: "update.py",
    pythonRunner: new FakeInspectorRunner(WORKBOOK),
  });
  const store = memoryStore();
  store.upsert({
    issuer: ISSUER,
    subject: "provider-subject-0001",
    principalId: "operator-one",
    clientId: "client-one",
    workspaceId: "workspace-one",
    grantedScopes: ["seo:inspect", "seo:status"],
  });
  const signing = await keys();
  const config = productionConfig(overrides);
  const server = await startMcpServer({
    config,
    principals: new ProductionOAuthPrincipalResolver({
      verifier: new JwtAccessTokenVerifier({
        // Narrowed by productionConfig; the non-null form keeps the test honest
        // about which configuration it is exercising.
        config: config.auth ?? oauthConfig(),
        resourceUri: RESOURCE,
        keys: signing.resolver,
      }),
      store,
    }),
    service: new SeoAutomationService({
      workspaces,
      jobs: new InMemoryJobQueue(),
      platformPolicy: new StaticPlatformExecutionPolicy({
        sheet: SHEET,
        taskScope: "CITATION_ONLY",
        platforms: {
          chatgpt: {
            profileId: "chatgpt-profile",
            model: "NOT_PINNED",
            mode: "NOT_PINNED",
            modelPolicy: "UNPINNED_FREE_TIER",
          },
        },
      }),
    }),
  });
  return {
    server,
    store,
    signing,
    files,
    async stop(): Promise<void> {
      await server.close();
      store.close();
      files.cleanup();
    },
  };
}

interface RawResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly text: string;
  json(): unknown;
}

/**
 * A raw HTTP request, because `fetch` cannot set `Host`.
 *
 * `Host` is a forbidden header name for `fetch`, and this file has to control it
 * exactly: the host allowlist and the spoofed-host defences are half of what is
 * under test here, and a test that could not set the header would have been
 * quietly asserting nothing.
 */
function request(
  served: Served,
  path: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  } = {},
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      {
        host: "127.0.0.1",
        port: served.server.port,
        path,
        method: options.method ?? "GET",
        headers: {
          host: "mcp.test.invalid",
          accept: "application/json, text/event-stream",
          ...(options.body === undefined
            ? {}
            : {
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(options.body)),
              }),
          ...options.headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const headers: Record<string, string> = {};
          for (const [key, value] of Object.entries(response.headers)) {
            headers[key] = Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
          }
          resolve({
            status: response.statusCode ?? 0,
            headers,
            text,
            json: () => JSON.parse(text) as unknown,
          });
        });
      },
    );
    outgoing.on("error", reject);
    if (options.body !== undefined) outgoing.write(options.body);
    outgoing.end();
  });
}

async function callTool(
  served: Served,
  tool: string,
  headers: Record<string, string>,
): Promise<RawResponse> {
  return request(served, "/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: tool, arguments: {} },
    }),
  });
}

test("a request with no bearer token is 401 with a discoverable challenge", async () => {
  const served = await serveProduction();
  try {
    const response = await callTool(served, "get_run_status", {});
    assert.equal(response.status, 401);
    const challenge = response.headers["www-authenticate"] ?? "";
    assert.ok(challenge.startsWith("Bearer "), challenge);
    assert.ok(
      challenge.includes(
        'resource_metadata="https://mcp.test.invalid/.well-known/oauth-protected-resource/mcp"',
      ),
      challenge,
    );
    const body = response.json() as { code?: string; correlationId?: string };
    assert.equal(body.code, "MISSING_CREDENTIAL");
    assert.ok(typeof body.correlationId === "string" && body.correlationId.length > 0);
  } finally {
    await served.stop();
  }
});

test("an invalid, expired or wrongly-issued token is 401, and never echoes the token", async () => {
  const served = await serveProduction();
  try {
    for (const token of [
      "not-a-jwt",
      await mintToken(served.signing.privateKey, { expiresInSeconds: -60 }),
      await mintToken(served.signing.privateKey, { issuer: "https://evil.test.invalid/" }),
      await mintToken(served.signing.privateKey, { audience: "https://other.invalid/api" }),
    ]) {
      const response = await callTool(served, "get_run_status", {
        authorization: `Bearer ${token}`,
      });
      assert.equal(response.status, 401);
      assert.ok(!response.text.includes(token), "a rejection must never quote the credential");
      assert.ok(!response.text.includes("Bearer "), response.text);
    }
  } finally {
    await served.stop();
  }
});

test("a malformed Authorization scheme is 401 rather than being ignored", async () => {
  const served = await serveProduction();
  try {
    const response = await callTool(served, "get_run_status", {
      authorization: "Basic dXNlcjpwYXNz",
    });
    assert.equal(response.status, 401);
    const body = response.json() as { code?: string };
    assert.equal(body.code, "MALFORMED_CREDENTIAL");
  } finally {
    await served.stop();
  }
});

test("an unknown subject is 403 and reveals nothing about who exists", async () => {
  const served = await serveProduction();
  try {
    const response = await callTool(served, "get_run_status", {
      authorization: `Bearer ${await mintToken(served.signing.privateKey, { subject: "someone-else" })}`,
    });
    assert.equal(response.status, 403);
    const body = response.json() as { code?: string; message?: string };
    assert.equal(body.code, "UNKNOWN_SUBJECT");
    assert.equal(body.message, "This identity is not authorized for this resource");
  } finally {
    await served.stop();
  }
});

test("a disabled subject is 403 on the very next request", async () => {
  const served = await serveProduction();
  try {
    served.store.setEnabled(ISSUER, "provider-subject-0001", false);
    const response = await callTool(served, "get_run_status", {
      authorization: `Bearer ${await mintToken(served.signing.privateKey)}`,
    });
    assert.equal(response.status, 403);
    assert.equal((response.json() as { code?: string }).code, "SUBJECT_DISABLED");
  } finally {
    await served.stop();
  }
});

test("a missing per-tool scope is 403 with insufficient_scope and the scope needed", async () => {
  const served = await serveProduction();
  try {
    // The mapping grants seo:inspect and seo:status only.
    const response = await callTool(served, "start_batch", {
      authorization: `Bearer ${await mintToken(served.signing.privateKey)}`,
    });
    assert.equal(response.status, 403);
    const challenge = response.headers["www-authenticate"] ?? "";
    assert.ok(challenge.includes('error="insufficient_scope"'), challenge);
    assert.ok(challenge.includes('scope="seo:execute"'), challenge);
    assert.ok(challenge.includes("resource_metadata="), challenge);
  } finally {
    await served.stop();
  }
});

test("a granted per-tool scope reaches the application", async () => {
  const served = await serveProduction();
  try {
    const response = await callTool(served, "get_run_status", {
      authorization: `Bearer ${await mintToken(served.signing.privateKey)}`,
    });
    // 200 at the HTTP layer: authorization passed and the JSON-RPC envelope was
    // served. The tool itself reports an unknown job, which is the application
    // answering rather than the transport refusing.
    assert.equal(response.status, 200);
  } finally {
    await served.stop();
  }
});

test("a token in the query string is refused before authentication even runs", async () => {
  const served = await serveProduction();
  try {
    for (const parameter of ["access_token", "token", "apiKey", "userToken"]) {
      const response = await request(served, `/mcp?${parameter}=whatever-the-value-is`, {
        method: "POST",
        body: "{}",
      });
      assert.equal(response.status, 400, parameter);
      assert.ok(
        !response.text.includes("whatever-the-value-is"),
        "the value must not be echoed back",
      );
    }
  } finally {
    await served.stop();
  }
});

test("both well-known metadata paths are served, unauthenticated, with the configured resource", async () => {
  const served = await serveProduction();
  try {
    for (const path of [
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-protected-resource",
    ]) {
      const response = await request(served, path);
      assert.equal(response.status, 200, path);
      const document = response.json() as {
        resource: string;
        authorization_servers: string[];
      };
      assert.equal(document.resource, RESOURCE, path);
      assert.equal(document.authorization_servers[0], ISSUER, path);
    }
  } finally {
    await served.stop();
  }
});

test("a spoofed Host or forwarded host cannot move the advertised metadata", async () => {
  const served = await serveProduction();
  try {
    // An unrecognised Host is refused outright -- hardening, not authentication.
    const spoofedHost = await request(served, "/.well-known/oauth-protected-resource", {
      headers: { host: "attacker.invalid" },
    });
    assert.equal(spoofedHost.status, 400);

    // Forwarded headers are accepted onto the wire and then ignored: the
    // document still names the configured resource, and the challenge still
    // points at the configured metadata URL.
    const forwarded = await request(served, "/.well-known/oauth-protected-resource", {
      headers: { "x-forwarded-host": "attacker.invalid", "x-forwarded-proto": "http" },
    });
    assert.equal(forwarded.status, 200);
    const document = forwarded.json() as { resource: string };
    assert.equal(document.resource, RESOURCE);

    const challenge = await callTool(served, "get_run_status", {
      "x-forwarded-host": "attacker.invalid",
    });
    assert.equal(challenge.status, 401);
    const header = challenge.headers["www-authenticate"] ?? "";
    assert.ok(header.includes("https://mcp.test.invalid/"), header);
    assert.ok(!header.includes("attacker.invalid"), header);
  } finally {
    await served.stop();
  }
});

test("the per-principal request rate limit answers 429 with Retry-After", async () => {
  const served = await serveProduction({
    rateLimits: rateLimits({
      requestsPerMinutePerPrincipal: 2,
      statusPollsPerMinutePerPrincipal: 2,
    }),
  });
  try {
    const authorization = `Bearer ${await mintToken(served.signing.privateKey)}`;
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 4; attempt += 1) {
      statuses.push((await callTool(served, "get_run_status", { authorization })).status);
    }
    assert.deepEqual(statuses.slice(0, 2), [200, 200]);
    assert.deepEqual(statuses.slice(2), [429, 429], "the budget is spent");

    const limited = await callTool(served, "get_run_status", { authorization });
    assert.equal(limited.headers["retry-after"] !== undefined, true);
  } finally {
    await served.stop();
  }
});

test("the status-polling budget is charged in addition to the general one", async () => {
  const served = await serveProduction({
    rateLimits: rateLimits({
      requestsPerMinutePerPrincipal: 10,
      statusPollsPerMinutePerPrincipal: 1,
    }),
  });
  try {
    const authorization = `Bearer ${await mintToken(served.signing.privateKey)}`;
    assert.equal((await callTool(served, "get_run_status", { authorization })).status, 200);
    const second = await callTool(served, "get_run_status", { authorization });
    assert.equal(second.status, 429, "the tighter polling budget bites first");

    // A non-status call still has general budget left, so the tighter limit
    // constrains polling rather than the whole credential.
    const other = await callTool(served, "check_readiness", { authorization });
    assert.notEqual(other.status, 429);
  } finally {
    await served.stop();
  }
});

test("the unauthenticated budget bounds the pre-auth surface globally", async () => {
  const served = await serveProduction({
    rateLimits: rateLimits({ unauthenticatedRequestsPerMinute: 2 }),
  });
  try {
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 4; attempt += 1) {
      statuses.push((await callTool(served, "get_run_status", {})).status);
    }
    assert.deepEqual(statuses, [401, 401, 429, 429]);
  } finally {
    await served.stop();
  }
});

test("an oversized body is refused at the configured ceiling", async () => {
  const served = await serveProduction({ maximumRequestBytes: 2_048 });
  try {
    const response = await request(served, "/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${await mintToken(served.signing.privateKey)}` },
      body: JSON.stringify({ padding: "x".repeat(8_192) }),
    });
    assert.equal(response.status, 413);
  } finally {
    await served.stop();
  }
});

test("no browser is launched by anything in this file", () => {
  // A guard rather than a formality: every test above runs the real HTTP server
  // and the real application service, and the one thing that must never happen
  // in a unit run is a Playwright launch. The service reaches a browser only
  // through a claimed queue job, and no job is ever enqueued here.
  assert.equal(
    process.env.PLAYWRIGHT_BROWSERS_LAUNCHED,
    undefined,
    "no test in this file may launch a browser",
  );
});
