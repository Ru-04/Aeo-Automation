import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import test from "node:test";

import { InMemoryJobQueue } from "../src/application/in-memory-job-queue.js";
import { StaticPlatformExecutionPolicy } from "../src/application/platform-execution-policy.js";
import { SeoAutomationService } from "../src/application/seo-automation-service.js";
import { WorkspaceContextProvider } from "../src/application/workspace-context.js";
import { defaultRuntimeConfig, validateRuntimeConfig } from "../src/config/runtime-config.js";
import type { McpStaticBearerConfig } from "../src/domain/auth.js";
import type { McpRuntimeConfig } from "../src/domain/runtime-config.js";
import { generateStaticToken } from "../src/transport/mcp/static-bearer.js";
import { StaticBearerPrincipalResolver } from "../src/transport/mcp/principal-resolver.js";
import { startMcpServer, type RunningMcpServer } from "../src/transport/mcp/server.js";
import { createTestLayout, type TestLayout } from "./test-layout.js";
import { FakeInspectorRunner, SHEET } from "./fake-workbook-inspector.js";

/**
 * HTTP methods and protocol headers on the MCP endpoint.
 *
 * Written after a live protocol validation of the loopback bring-up found that
 * `GET /mcp` returned 200 and then held the connection open indefinitely. The
 * endpoint is stateless -- `sessionIdGenerator` is undefined and a fresh server
 * and transport are built per request -- so the standalone SSE stream a GET
 * opens belongs to a transport nothing else will ever reach. No message can be
 * written to it, and the SDK's session check is disabled in stateless mode and
 * so never catches it.
 *
 * These tests exist because that defect was invisible to every existing suite:
 * the protocol tests drive the SDK client, which only ever POSTs.
 */

const RESOURCE = "https://mcp.test.invalid/mcp";
const HOST = "mcp.test.invalid";
const WORKBOOK = Buffer.from("PK transport method workbook bytes");

interface Served {
  readonly server: RunningMcpServer;
  readonly token: string;
  readonly files: TestLayout;
  stop(): Promise<void>;
}

async function serveStatic(): Promise<Served> {
  const files = createTestLayout("client-one", "workspace-one");
  const runtime = validateRuntimeConfig(defaultRuntimeConfig(files.root));
  const { token, digest } = generateStaticToken();
  const bearer: McpStaticBearerConfig = {
    tokenDigest: digest,
    tokenVersion: 1,
    principalId: "shared-operator",
    clientId: "client-one",
    workspaceId: "workspace-one",
    scopes: ["seo:inspect", "seo:status"],
  };
  const config: McpRuntimeConfig = {
    host: "127.0.0.1",
    port: 0,
    maximumRequestBytes: 262_144,
    maximumResponseBytes: 262_144,
    staticBearer: bearer,
    publicEndpoint: { resourceUri: RESOURCE, allowedHosts: [HOST] },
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
  };
  const server = await startMcpServer({
    config,
    principals: new StaticBearerPrincipalResolver(bearer),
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
  /** True when the deadline passed with the response still unfinished. */
  readonly heldOpen: boolean;
}

/**
 * Sends one request under a deadline.
 *
 * The deadline is the point of this helper. A request that never completes is
 * exactly the defect under test, and a test that simply awaited it would hang
 * rather than fail -- which reads as a broken test run, not a broken server.
 */
function request(
  served: Served,
  path: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
    readonly deadlineMs?: number;
  } = {},
): Promise<RawResponse> {
  const deadlineMs = options.deadlineMs ?? 4_000;
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      {
        host: "127.0.0.1",
        port: served.server.port,
        path,
        method: options.method ?? "GET",
        headers: {
          host: HOST,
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
          clearTimeout(timer);
          const headers: Record<string, string> = {};
          for (const [key, value] of Object.entries(response.headers)) {
            headers[key] = Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
          }
          resolve({
            status: response.statusCode ?? 0,
            headers,
            text: Buffer.concat(chunks).toString("utf8"),
            heldOpen: false,
          });
        });
      },
    );
    const timer = setTimeout(() => {
      outgoing.destroy();
      resolve({ status: 0, headers: {}, text: "", heldOpen: true });
    }, deadlineMs);
    timer.unref();
    outgoing.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    if (options.body !== undefined) outgoing.write(options.body);
    outgoing.end();
  });
}

const LIST_BODY = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });

test("GET is refused with 405 instead of opening an SSE stream nothing can write to", async () => {
  const served = await serveStatic();
  try {
    const response = await request(served, "/mcp", {
      method: "GET",
      headers: { authorization: `Bearer ${served.token}` },
    });

    assert.equal(
      response.heldOpen,
      false,
      "GET must complete: a stateless endpoint that holds an SSE stream open spends a connection on a message that cannot arrive",
    );
    assert.equal(response.status, 405);
    assert.equal(response.headers["allow"], "POST");
    // The refusal says what to do instead, and names no credential.
    assert.match(response.text, /stateless/iu);
    assert.ok(!response.text.includes(served.token), "the refusal must not echo the credential");
  } finally {
    await served.stop();
  }
});

test("an unauthenticated GET is still answered by authentication, not by the method check", async () => {
  const served = await serveStatic();
  try {
    const response = await request(served, "/mcp", { method: "GET" });

    // Ordering matters. If the method refusal came first, an anonymous caller
    // would learn which methods the endpoint implements before proving anything.
    assert.equal(response.status, 401);
    const challenge = response.headers["www-authenticate"] ?? "";
    assert.ok(challenge.startsWith("Bearer"), challenge);
  } finally {
    await served.stop();
  }
});

test("refusing GET does not disturb POST", async () => {
  const served = await serveStatic();
  try {
    await request(served, "/mcp", {
      method: "GET",
      headers: { authorization: `Bearer ${served.token}` },
    });
    const response = await request(served, "/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${served.token}` },
      body: LIST_BODY,
    });

    assert.equal(response.status, 200);
    assert.equal(response.headers["content-type"], "text/event-stream");
    const payload = response.text
      .split("\n")
      .map((line) => line.trimEnd())
      .find((line) => line.startsWith("data:"));
    assert.ok(payload !== undefined, "a POST must still be answered over SSE");
    const envelope = JSON.parse(payload.slice("data:".length).trim()) as {
      result?: { tools?: unknown[] };
    };
    assert.equal(envelope.result?.tools?.length, 11);
  } finally {
    await served.stop();
  }
});

test("an unsupported HTTP method is refused", async () => {
  const served = await serveStatic();
  try {
    const response = await request(served, "/mcp", {
      method: "PUT",
      headers: { authorization: `Bearer ${served.token}` },
      body: LIST_BODY,
    });
    assert.equal(response.status, 405);
  } finally {
    await served.stop();
  }
});

test("an unsupported MCP-Protocol-Version is refused with 400", async () => {
  const served = await serveStatic();
  try {
    const response = await request(served, "/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer ${served.token}`,
        "mcp-protocol-version": "1999-01-01",
      },
      body: LIST_BODY,
    });
    assert.equal(response.status, 400);
    assert.match(response.text, /protocol version/iu);
  } finally {
    await served.stop();
  }
});

test("an Accept header that omits text/event-stream is refused with 406", async () => {
  const served = await serveStatic();
  try {
    const response = await request(served, "/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${served.token}`, accept: "application/json" },
      body: LIST_BODY,
    });
    assert.equal(response.status, 406);
  } finally {
    await served.stop();
  }
});

test("initialize negotiates a version and issues no session id", async () => {
  const served = await serveStatic();
  try {
    const response = await request(served, "/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${served.token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "transport-method-test", version: "1.0.0" },
        },
      }),
    });

    assert.equal(response.status, 200);
    // Stateless: there is no session to name, so naming one would invite a
    // client to send it back on requests that no longer share any state.
    assert.equal(response.headers["mcp-session-id"], undefined);

    const line = response.text.split("\n").find((entry) => entry.startsWith("data:"));
    assert.ok(line !== undefined);
    const envelope = JSON.parse(line.slice("data:".length).trim()) as {
      result?: { protocolVersion?: string; serverInfo?: { name?: string; version?: string } };
    };
    assert.equal(envelope.result?.protocolVersion, "2025-06-18");
    assert.equal(envelope.result?.serverInfo?.name, "seo-automation");
  } finally {
    await served.stop();
  }
});

test("a notification is accepted with 202 and produces no response body", async () => {
  const served = await serveStatic();
  try {
    const response = await request(served, "/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${served.token}` },
      // No id: that is the only thing that makes this a notification rather
      // than a request the server is obliged to answer.
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
    });
    assert.equal(response.status, 202);
    assert.equal(response.text, "");
  } finally {
    await served.stop();
  }
});
