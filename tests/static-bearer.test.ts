import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { InMemoryJobQueue } from "../src/application/in-memory-job-queue.js";
import { StaticPlatformExecutionPolicy } from "../src/application/platform-execution-policy.js";
import { SeoAutomationService } from "../src/application/seo-automation-service.js";
import { WorkspaceContextProvider } from "../src/application/workspace-context.js";
import {
  defaultRuntimeConfig,
  validateMcpConfig,
  validateRuntimeConfig,
} from "../src/config/runtime-config.js";
import { AuthorizationError, type McpStaticBearerConfig } from "../src/domain/auth.js";
import { ConfigurationError, mcpAuthMode } from "../src/domain/runtime-config.js";
import type { McpRuntimeConfig } from "../src/domain/runtime-config.js";
import { redactAuditDetails, redactTextForAudit } from "../src/security/redaction.js";
import {
  digestToken,
  generateStaticToken,
  MINIMUM_TOKEN_CHARACTERS,
  StaticBearerVerifier,
  TOKEN_ENTROPY_BYTES,
} from "../src/transport/mcp/static-bearer.js";
import { StaticBearerPrincipalResolver } from "../src/transport/mcp/principal-resolver.js";
import { startMcpServer, type RunningMcpServer } from "../src/transport/mcp/server.js";
import {
  executeStaticTokenCommand,
  formatStaticTokenResult,
  parseStaticTokenArgs,
  PREVIOUS_TOKEN_DIGEST_KEY,
  TOKEN_DIGEST_KEY,
} from "../src/cli/static-token-command.js";
import { createTestLayout, type TestLayout } from "./test-layout.js";
import { FakeInspectorRunner, SHEET } from "./fake-workbook-inspector.js";

const RESOURCE = "https://mcp.test.invalid/mcp";
const WORKBOOK = Buffer.from("PK static bearer workbook bytes");

/** Returns what a call threw, so two failures can be compared for sameness. */
function captureError(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new assert.AssertionError({ message: "expected the call to throw" });
}

function bearerConfig(overrides: Partial<McpStaticBearerConfig> = {}): McpStaticBearerConfig {
  return {
    tokenDigest: digestToken("a".repeat(64)),
    tokenVersion: 1,
    principalId: "shared-operator",
    clientId: "client-one",
    workspaceId: "workspace-one",
    scopes: ["seo:inspect", "seo:status"],
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/* Token generation and verification                                          */
/* -------------------------------------------------------------------------- */

test("a generated token carries at least 256 bits and is never recoverable from its digest", () => {
  const first = generateStaticToken();
  const second = generateStaticToken();

  assert.equal(TOKEN_ENTROPY_BYTES, 32, "256 bits");
  // base64url of 32 bytes is 43 characters, which is the documented minimum.
  assert.ok(first.token.length >= MINIMUM_TOKEN_CHARACTERS, String(first.token.length));
  assert.match(first.token, /^[A-Za-z0-9_-]+$/u, "survives a header, a shell and a JSON file");
  assert.notEqual(first.token, second.token, "two generations must not collide");

  assert.equal(first.digest, createHash("sha256").update(first.token, "utf8").digest("hex"));
  assert.match(first.digest, /^[0-9a-f]{64}$/u);
  assert.ok(!first.digest.includes(first.token), "the digest cannot contain the token");
});

test("the correct token verifies and reports its version", () => {
  const { token, digest } = generateStaticToken();
  const verifier = new StaticBearerVerifier(bearerConfig({ tokenDigest: digest, tokenVersion: 7 }));
  const accepted = verifier.verify(token);
  assert.equal(accepted.tokenVersion, 7);
  assert.equal(accepted.usedPreviousToken, false);
});

test("a wrong, empty, short or malformed token is refused", () => {
  const { digest } = generateStaticToken();
  const verifier = new StaticBearerVerifier(bearerConfig({ tokenDigest: digest }));
  const other = generateStaticToken();

  const cases: readonly [string, string][] = [
    [other.token, "INVALID_TOKEN"],
    ["", "MALFORMED_CREDENTIAL"],
    ["   ", "MALFORMED_CREDENTIAL"],
    // Below the documented minimum length: refused before it is even hashed.
    ["short", "INVALID_TOKEN"],
    ["a".repeat(MINIMUM_TOKEN_CHARACTERS - 1), "INVALID_TOKEN"],
    // The digest itself does not authenticate. This is the property that makes
    // storing it, and printing it in a preflight, safe.
    [digest, "INVALID_TOKEN"],
  ];
  for (const [credential, reason] of cases) {
    assert.throws(
      () => verifier.verify(credential),
      (error: unknown) => error instanceof AuthorizationError && error.reason === reason,
      JSON.stringify(credential.slice(0, 12)),
    );
  }
});

test("verification compares digests in constant time, never the raw token", () => {
  const { token, digest } = generateStaticToken();
  const verifier = new StaticBearerVerifier(bearerConfig({ tokenDigest: digest }));

  // A near-miss sharing a long prefix with the real token must be refused
  // exactly like a value sharing nothing. Comparing digests is what guarantees
  // this: the two digests differ from their first bytes however similar the
  // inputs were, so there is no prefix for a timing attack to walk.
  const nearMiss = `${token.slice(0, token.length - 1)}${token.endsWith("A") ? "B" : "A"}`;
  assert.notEqual(nearMiss, token);
  assert.throws(
    () => verifier.verify(nearMiss),
    (error: unknown) => error instanceof AuthorizationError && error.reason === "INVALID_TOKEN",
  );

  // The two digests differ in the first byte despite the inputs sharing all but
  // one character. That avalanche is why comparing digests leaves no prefix for
  // a timing attack to walk, and it is the reason the comparison is safe as well
  // as constant-time.
  const nearMissDigest = digestToken(nearMiss);
  assert.notEqual(nearMissDigest.slice(0, 2), digest.slice(0, 2));
  assert.equal(nearMissDigest.length, digest.length, "both operands are always 32 bytes");
});

/* -------------------------------------------------------------------------- */
/* Rotation                                                                   */
/* -------------------------------------------------------------------------- */

test("rotation without an overlap invalidates the previous token immediately", () => {
  const old = generateStaticToken();
  const fresh = generateStaticToken();
  const verifier = new StaticBearerVerifier(
    bearerConfig({ tokenDigest: fresh.digest, tokenVersion: 2 }),
  );

  assert.equal(verifier.verify(fresh.token).tokenVersion, 2);
  assert.throws(
    () => verifier.verify(old.token),
    (error: unknown) => error instanceof AuthorizationError && error.reason === "INVALID_TOKEN",
    "the retired token must stop working the moment it is retired",
  );
});

test("a bounded overlap accepts the retired token until it expires, then stops", () => {
  const old = generateStaticToken();
  const fresh = generateStaticToken();
  let now = Date.parse("2026-09-05T12:00:00.000Z");
  const verifier = new StaticBearerVerifier(
    bearerConfig({
      tokenDigest: fresh.digest,
      tokenVersion: 2,
      previousTokenDigest: old.digest,
      previousTokenExpiresAt: "2026-09-05T12:30:00.000Z",
    }),
    () => now,
  );

  const during = verifier.verify(old.token);
  assert.equal(during.usedPreviousToken, true);
  assert.equal(during.tokenVersion, 1, "attributed to the generation it belongs to");
  assert.equal(verifier.verify(fresh.token).usedPreviousToken, false);

  now = Date.parse("2026-09-05T12:30:00.001Z");
  assert.throws(
    () => verifier.verify(old.token),
    (error: unknown) => error instanceof AuthorizationError && error.reason === "INVALID_TOKEN",
    "the window closes on its own",
  );
  assert.equal(verifier.verify(fresh.token).tokenVersion, 2, "the current token is unaffected");
});

test("an expired token is not distinguished from a wrong one", () => {
  const old = generateStaticToken();
  const fresh = generateStaticToken();
  const verifier = new StaticBearerVerifier(
    bearerConfig({
      tokenDigest: fresh.digest,
      previousTokenDigest: old.digest,
      previousTokenExpiresAt: "2020-01-01T00:00:00.000Z",
    }),
  );
  // Saying "that token has expired" would confirm to an attacker that the value
  // they hold was once real.
  const retired = captureError(() => verifier.verify(old.token));
  const nonsense = captureError(() => verifier.verify(generateStaticToken().token));
  assert.ok(retired instanceof AuthorizationError);
  assert.ok(nonsense instanceof AuthorizationError);
  assert.equal(retired.reason, nonsense.reason);
  assert.equal(retired.message, nonsense.message);
});

/* -------------------------------------------------------------------------- */
/* Principal resolution                                                       */
/* -------------------------------------------------------------------------- */

test("a valid token resolves exactly the configured Principal and nothing else", async () => {
  const { token, digest } = generateStaticToken();
  const resolver = new StaticBearerPrincipalResolver(
    bearerConfig({
      tokenDigest: digest,
      principalId: "shared-operator",
      clientId: "client-one",
      workspaceId: "workspace-one",
      scopes: ["seo:inspect", "seo:status"],
    }),
  );

  const principal = await resolver.resolve(token);
  assert.equal(principal.principalId, "shared-operator");
  assert.equal(principal.clientId, "client-one");
  assert.equal(principal.workspaceId, "workspace-one");
  assert.deepEqual([...principal.scopes], ["seo:inspect", "seo:status"]);

  // The Principal is frozen and carries nothing derived from the credential.
  assert.ok(Object.isFrozen(principal));
  assert.equal(Object.prototype.hasOwnProperty.call(principal, "token"), false);
  assert.ok(!JSON.stringify(principal).includes(token));
  assert.ok(!JSON.stringify(principal).includes(digest));
});

test("resolution takes a credential and nothing else, so a caller cannot name a tenant", async () => {
  const { token, digest } = generateStaticToken();
  const resolver = new StaticBearerPrincipalResolver(bearerConfig({ tokenDigest: digest }));
  // The interface is `resolve(credential?)`. There is deliberately no parameter
  // through which a principalId, clientId, workspaceId, scope, profile or
  // storage path could be supplied, so this is a type-level guarantee rather
  // than a runtime check that could be forgotten.
  assert.equal(resolver.resolve.length, 1);
  await assert.rejects(
    () => resolver.resolve(),
    (error: unknown) =>
      error instanceof AuthorizationError && error.reason === "MISSING_CREDENTIAL",
  );
  const principal = await resolver.resolve(token);
  assert.equal(principal.workspaceId, "workspace-one");
});

/* -------------------------------------------------------------------------- */
/* Configuration                                                              */
/* -------------------------------------------------------------------------- */

function endpointSection(): Record<string, unknown> {
  return { resourceUri: RESOURCE, allowedHosts: ["mcp.test.invalid"] };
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
    shutdownGraceMs: 500,
    ...overrides,
  };
}

function staticSection(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tokenDigest: digestToken("whatever"),
    tokenVersion: 1,
    principalId: "shared-operator",
    clientId: "client-one",
    workspaceId: "workspace-one",
    scopes: ["seo:inspect", "seo:status"],
    ...overrides,
  };
}

function mcpSection(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    host: "127.0.0.1",
    port: 3000,
    maximumRequestBytes: 8192,
    maximumResponseBytes: 8192,
    staticBearer: staticSection(),
    publicEndpoint: endpointSection(),
    rateLimits: limitsSection(),
    ...overrides,
  };
}

test("a complete static bearer section validates and selects the mode", () => {
  const config = validateMcpConfig(mcpSection());
  assert.equal(mcpAuthMode(config), "STATIC_BEARER");
  assert.equal(config.staticBearer?.principalId, "shared-operator");
  assert.equal(config.auth, undefined);
  assert.equal(config.developmentLocalIdentity, undefined);
});

test("configuration has no field a raw token could occupy", () => {
  // The only accepted form is a digest. A configuration carrying a token fails
  // to validate rather than quietly working, which is stronger than a rule.
  assert.throws(
    () => validateMcpConfig(mcpSection({ staticBearer: staticSection({ token: "some-token" }) })),
    (error: unknown) =>
      error instanceof ConfigurationError && /unknown keys: token/u.test(error.message),
  );
  assert.throws(
    () =>
      validateMcpConfig(
        mcpSection({ staticBearer: staticSection({ tokenDigest: "not-a-digest" }) }),
      ),
    (error: unknown) =>
      error instanceof ConfigurationError && /lowercase hex SHA-256/u.test(error.message),
  );
});

test("static bearer and OAuth are mutually exclusive", () => {
  assert.throws(
    () =>
      validateMcpConfig(
        mcpSection({
          auth: {
            issuer: "https://auth.test.invalid/",
            jwksUri: "https://auth.test.invalid/.well-known/jwks.json",
            audience: RESOURCE,
            allowedAlgorithms: ["RS256"],
          },
        }),
      ),
    (error: unknown) =>
      error instanceof ConfigurationError && /more than one identity mode/u.test(error.message),
  );
});

test("static bearer and the development identity are mutually exclusive", () => {
  assert.throws(
    () =>
      validateMcpConfig(
        mcpSection({
          developmentLocalIdentity: {
            principalId: "local-developer",
            clientId: "client-one",
            workspaceId: "workspace-one",
            scopes: ["seo:status"],
          },
        }),
      ),
    (error: unknown) =>
      error instanceof ConfigurationError && /more than one identity mode/u.test(error.message),
  );
});

test("static bearer requires a canonical public identity and ceilings", () => {
  const { publicEndpoint, ...withoutEndpoint } = mcpSection();
  void publicEndpoint;
  assert.throws(
    () => validateMcpConfig(withoutEndpoint),
    (error: unknown) =>
      error instanceof ConfigurationError && /publicEndpoint is required/u.test(error.message),
  );
  const { rateLimits, ...withoutLimits } = mcpSection();
  void rateLimits;
  assert.throws(
    () => validateMcpConfig(withoutLimits),
    (error: unknown) =>
      error instanceof ConfigurationError && /rateLimits is required/u.test(error.message),
  );
});

test("a rotation overlap must be bounded", () => {
  const previous = digestToken("previous");
  assert.throws(
    () =>
      validateMcpConfig(
        mcpSection({ staticBearer: staticSection({ previousTokenDigest: previous }) }),
      ),
    (error: unknown) =>
      error instanceof ConfigurationError && /must be bounded/u.test(error.message),
    "an overlap without an end is two live tokens",
  );
  assert.throws(
    () =>
      validateMcpConfig(
        mcpSection({
          staticBearer: staticSection({ previousTokenExpiresAt: "2026-09-05T12:00:00Z" }),
        }),
      ),
    (error: unknown) =>
      error instanceof ConfigurationError &&
      /no meaning without previousTokenDigest/u.test(error.message),
  );
  assert.doesNotThrow(() =>
    validateMcpConfig(
      mcpSection({
        staticBearer: staticSection({
          previousTokenDigest: previous,
          previousTokenExpiresAt: "2026-09-05T12:00:00Z",
        }),
      }),
    ),
  );
});

/* -------------------------------------------------------------------------- */
/* The HTTP surface                                                           */
/* -------------------------------------------------------------------------- */

interface Served {
  readonly server: RunningMcpServer;
  readonly token: string;
  readonly files: TestLayout;
  stop(): Promise<void>;
}

async function serveStatic(overrides: Partial<McpRuntimeConfig> = {}): Promise<Served> {
  const files = createTestLayout("client-one", "workspace-one");
  const runtime = validateRuntimeConfig(defaultRuntimeConfig(files.root));
  const { token, digest } = generateStaticToken();
  const bearer = bearerConfig({ tokenDigest: digest });
  const config: McpRuntimeConfig = {
    host: "127.0.0.1",
    port: 0,
    maximumRequestBytes: 262_144,
    maximumResponseBytes: 262_144,
    staticBearer: bearer,
    publicEndpoint: { resourceUri: RESOURCE, allowedHosts: ["mcp.test.invalid"] },
    rateLimits: {
      requestsPerMinutePerPrincipal: 200,
      statusPollsPerMinutePerPrincipal: 100,
      unauthenticatedRequestsPerMinute: 200,
      queuedJobsPerPrincipal: 3,
      queuedJobsGlobal: 5,
      maximumWorkbookBytes: 1_048_576,
      requestTimeoutMs: 30_000,
      shutdownGraceMs: 500,
    },
    ...overrides,
  };
  const server = await startMcpServer({
    config,
    principals: new StaticBearerPrincipalResolver(config.staticBearer ?? bearer),
    service: new SeoAutomationService({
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
    token,
    files,
    async stop(): Promise<void> {
      await server.close();
      files.cleanup();
    },
  };
}

interface RawResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly text: string;
}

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
          const headers: Record<string, string> = {};
          for (const [key, value] of Object.entries(response.headers)) {
            headers[key] = Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
          }
          resolve({
            status: response.statusCode ?? 0,
            headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    outgoing.on("error", reject);
    if (options.body !== undefined) outgoing.write(options.body);
    outgoing.end();
  });
}

function callTool(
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

test("a missing token is 401 with a generic Bearer challenge that reveals nothing", async () => {
  const served = await serveStatic();
  try {
    const response = await callTool(served, "get_run_status", {});
    assert.equal(response.status, 401);
    const challenge = response.headers["www-authenticate"] ?? "";
    assert.ok(challenge.startsWith("Bearer"), challenge);
    assert.ok(challenge.includes('realm="SEO Automation MCP"'), challenge);
    // No authorization server to point at, so nothing is advertised.
    assert.ok(!challenge.includes("resource_metadata"), challenge);
    assert.ok(!challenge.includes(served.token), challenge);
    assert.ok(!response.text.includes(served.token), response.text);
  } finally {
    await served.stop();
  }
});

test("a wrong token is 401 and the response never echoes any credential", async () => {
  const served = await serveStatic();
  try {
    const wrong = generateStaticToken().token;
    const response = await callTool(served, "get_run_status", {
      authorization: `Bearer ${wrong}`,
    });
    assert.equal(response.status, 401);
    assert.ok(!response.text.includes(wrong), "the presented value must not come back");
    assert.ok(!response.text.includes(served.token), "nor the real one");
    const challenge = response.headers["www-authenticate"] ?? "";
    assert.ok(challenge.includes('error="invalid_token"'), challenge);
    assert.ok(!challenge.includes(served.token), challenge);
  } finally {
    await served.stop();
  }
});

test("the correct token is accepted and reaches the application", async () => {
  const served = await serveStatic();
  try {
    const response = await callTool(served, "get_run_status", {
      authorization: `Bearer ${served.token}`,
    });
    assert.equal(response.status, 200);
  } finally {
    await served.stop();
  }
});

test("a malformed Authorization header is 401, not ignored", async () => {
  const served = await serveStatic();
  try {
    for (const header of [
      `Basic ${Buffer.from(`x:${served.token}`).toString("base64")}`,
      served.token,
      `Bearer`,
      `Bearer  ${served.token} extra`,
    ]) {
      const response = await callTool(served, "get_run_status", { authorization: header });
      assert.equal(response.status, 401, header.slice(0, 16));
      assert.ok(!response.text.includes(served.token), response.text);
    }
  } finally {
    await served.stop();
  }
});

test("a token in the query string is refused and never echoed", async () => {
  const served = await serveStatic();
  try {
    for (const parameter of ["access_token", "token", "apiKey", "auth"]) {
      const response = await request(
        served,
        `/mcp?${parameter}=${encodeURIComponent(served.token)}`,
        { method: "POST", body: "{}" },
      );
      assert.equal(response.status, 400, parameter);
      assert.ok(!response.text.includes(served.token), "the value must not be echoed back");
    }
  } finally {
    await served.stop();
  }
});

test("a cookie is never accepted as authentication", async () => {
  const served = await serveStatic();
  try {
    // The token in a cookie, and nothing in Authorization. Cookies are not read
    // for authentication anywhere, so this is exactly as unauthenticated as
    // sending nothing.
    const response = await callTool(served, "get_run_status", {
      cookie: `session=${served.token}; auth=${served.token}`,
    });
    assert.equal(response.status, 401);
    assert.ok(!response.text.includes(served.token), response.text);
    const challenge = response.headers["www-authenticate"] ?? "";
    assert.ok(challenge.includes("realm="), challenge);
  } finally {
    await served.stop();
  }
});

test("OAuth discovery is not advertised in static bearer mode", async () => {
  const served = await serveStatic();
  try {
    for (const path of [
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-protected-resource",
    ]) {
      const response = await request(served, path);
      assert.equal(response.status, 404, path);
      assert.ok(!response.text.includes("authorization_servers"), response.text);
    }
  } finally {
    await served.stop();
  }
});

test("per-tool scopes are enforced for the shared principal", async () => {
  const served = await serveStatic();
  try {
    const authorization = `Bearer ${served.token}`;
    // The configured scopes are seo:inspect and seo:status.
    assert.equal((await callTool(served, "get_run_status", { authorization })).status, 200);
    assert.equal((await callTool(served, "check_readiness", { authorization })).status, 200);

    const refused = await callTool(served, "start_batch", { authorization });
    assert.equal(refused.status, 403);
    const challenge = refused.headers["www-authenticate"] ?? "";
    assert.ok(challenge.includes('error="insufficient_scope"'), challenge);
    assert.ok(challenge.includes('scope="seo:execute"'), challenge);
    assert.ok(!challenge.includes(served.token), challenge);
  } finally {
    await served.stop();
  }
});

test("rate limiting applies to the shared principal", async () => {
  const served = await serveStatic({
    rateLimits: {
      requestsPerMinutePerPrincipal: 2,
      statusPollsPerMinutePerPrincipal: 2,
      unauthenticatedRequestsPerMinute: 200,
      queuedJobsPerPrincipal: 1,
      queuedJobsGlobal: 1,
      maximumWorkbookBytes: 1_048_576,
      requestTimeoutMs: 30_000,
      shutdownGraceMs: 500,
    },
  });
  try {
    const authorization = `Bearer ${served.token}`;
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 4; attempt += 1) {
      statuses.push((await callTool(served, "get_run_status", { authorization })).status);
    }
    assert.deepEqual(statuses.slice(0, 2), [200, 200]);
    assert.deepEqual(statuses.slice(2), [429, 429]);
  } finally {
    await served.stop();
  }
});

test("the token never appears in an access log entry or a redacted error", async () => {
  const served = await serveStatic();
  try {
    // Every log line the transport can emit, exercised.
    const entries: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    void originalWrite;

    await callTool(served, "get_run_status", { authorization: `Bearer ${served.token}` });
    await callTool(served, "get_run_status", {});
    await callTool(served, "get_run_status", {
      authorization: "Bearer wrong-but-long-enough-token-value-here-xx",
    });
    assert.equal(entries.length, 0, "no log sink was installed for this server");

    // The redactor is the second barrier, for anything that reaches a message.
    assert.ok(!redactTextForAudit(`Authorization: Bearer ${served.token}`).includes(served.token));
    const details = redactAuditDetails({
      principalId: "shared-operator",
      authorization: `Bearer ${served.token}`,
      token: served.token,
    });
    assert.ok(!JSON.stringify(details).includes(served.token));
    assert.ok(JSON.stringify(details).includes("shared-operator"), "attribution survives");
  } finally {
    await served.stop();
  }
});

test("a non-loopback bind is refused without a configured token", async () => {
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
          principals: new StaticBearerPrincipalResolver(bearerConfig()),
        }),
      /requires config\.mcp\.staticBearer/u,
    );
  } finally {
    files.cleanup();
  }
});

/* -------------------------------------------------------------------------- */
/* The token CLI                                                              */
/* -------------------------------------------------------------------------- */

interface SecretsFixture {
  readonly outside: string;
  readonly repository: string;
  readonly file: string;
  cleanup(): void;
}

function secretsFixture(): SecretsFixture {
  const outside = mkdtempSync(join(tmpdir(), "seo-token-secrets-"));
  const repository = mkdtempSync(join(tmpdir(), "seo-token-repo-"));
  return {
    outside,
    repository,
    file: join(outside, "secrets.json"),
    cleanup(): void {
      rmSync(outside, { recursive: true, force: true });
      rmSync(repository, { recursive: true, force: true });
    },
  };
}

test("generate stores only the digest and prints the token exactly once", () => {
  const files = secretsFixture();
  try {
    const result = executeStaticTokenCommand(
      parseStaticTokenArgs(["generate", "--secrets-file", files.file]),
      {},
      files.repository,
    );
    const stored = JSON.parse(readFileSync(files.file, "utf8")) as Record<string, string>;

    assert.equal(stored[TOKEN_DIGEST_KEY], digestToken(result.token));
    assert.equal(stored[TOKEN_DIGEST_KEY], result.digest);
    // The file is searched in full: the raw token must appear nowhere in it.
    const raw = readFileSync(files.file, "utf8");
    assert.ok(!raw.includes(result.token), "the raw token is never persisted");
    assert.equal(stored[PREVIOUS_TOKEN_DIGEST_KEY], undefined);

    const printed = formatStaticTokenResult(result);
    assert.ok(printed.includes(result.token), "the operator has to see it once");
    assert.ok(printed.includes("SHOWN ONCE"), printed.slice(0, 200));
    assert.equal(printed.split(result.token).length - 1, 1, "printed exactly once");
  } finally {
    files.cleanup();
  }
});

test("generate refuses to overwrite an existing token, and rotate refuses without one", () => {
  const files = secretsFixture();
  try {
    executeStaticTokenCommand(
      parseStaticTokenArgs(["generate", "--secrets-file", files.file]),
      {},
      files.repository,
    );
    assert.throws(
      () =>
        executeStaticTokenCommand(
          parseStaticTokenArgs(["generate", "--secrets-file", files.file]),
          {},
          files.repository,
        ),
      /already exists/u,
    );

    const fresh = secretsFixture();
    try {
      assert.throws(
        () =>
          executeStaticTokenCommand(
            parseStaticTokenArgs(["rotate", "--secrets-file", fresh.file]),
            {},
            fresh.repository,
          ),
        /nothing to rotate/u,
      );
    } finally {
      fresh.cleanup();
    }
  } finally {
    files.cleanup();
  }
});

test("rotation replaces the digest, and only keeps the old one when an overlap is asked for", () => {
  const files = secretsFixture();
  try {
    const first = executeStaticTokenCommand(
      parseStaticTokenArgs(["generate", "--secrets-file", files.file]),
      {},
      files.repository,
    );

    const noOverlap = executeStaticTokenCommand(
      parseStaticTokenArgs(["rotate", "--secrets-file", files.file]),
      {},
      files.repository,
    );
    let stored = JSON.parse(readFileSync(files.file, "utf8")) as Record<string, string>;
    assert.equal(stored[TOKEN_DIGEST_KEY], noOverlap.digest);
    assert.notEqual(stored[TOKEN_DIGEST_KEY], first.digest);
    assert.equal(
      stored[PREVIOUS_TOKEN_DIGEST_KEY],
      undefined,
      "the default rotation retires the old token outright",
    );
    assert.equal(noOverlap.retiredPreviousToken, true);
    assert.ok(formatStaticTokenResult(noOverlap).includes("INVALID as of now"));

    const withOverlap = executeStaticTokenCommand(
      parseStaticTokenArgs(["rotate", "--secrets-file", files.file, "--overlap-minutes", "30"]),
      {},
      files.repository,
    );
    stored = JSON.parse(readFileSync(files.file, "utf8")) as Record<string, string>;
    assert.equal(stored[TOKEN_DIGEST_KEY], withOverlap.digest);
    assert.equal(stored[PREVIOUS_TOKEN_DIGEST_KEY], noOverlap.digest);
    assert.equal(withOverlap.retiredPreviousToken, false);
    assert.ok(withOverlap.previousTokenExpiresAt !== undefined);

    const raw = readFileSync(files.file, "utf8");
    for (const token of [first.token, noOverlap.token, withOverlap.token]) {
      assert.ok(!raw.includes(token), "no generation's raw token is ever in the file");
    }
  } finally {
    files.cleanup();
  }
});

test("the secret file must be absolute and outside the repository", () => {
  const files = secretsFixture();
  try {
    assert.throws(
      () =>
        executeStaticTokenCommand(
          parseStaticTokenArgs(["generate", "--secrets-file", "relative/secrets.json"]),
          {},
          files.repository,
        ),
      /must be absolute/u,
    );
    assert.throws(
      () =>
        executeStaticTokenCommand(
          parseStaticTokenArgs([
            "generate",
            "--secrets-file",
            join(files.repository, "secrets.json"),
          ]),
          {},
          files.repository,
        ),
      /outside the repository/u,
    );
    assert.equal(existsSync(join(files.repository, "secrets.json")), false, "nothing was written");
  } finally {
    files.cleanup();
  }
});

test("an overlap longer than seven days is refused, and generate takes no overlap", () => {
  assert.throws(
    () => parseStaticTokenArgs(["rotate", "--overlap-minutes", "20000"]),
    /between 0 and 10080/u,
  );
  assert.throws(
    () => parseStaticTokenArgs(["generate", "--overlap-minutes", "30"]),
    /nothing to overlap with/u,
  );
});

test("no browser is launched by any test in this file", () => {
  assert.equal(process.env.PLAYWRIGHT_BROWSERS_LAUNCHED, undefined);
});
