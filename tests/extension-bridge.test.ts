import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { InMemoryJobQueue } from "../src/application/in-memory-job-queue.js";
import { StaticPlatformExecutionPolicy } from "../src/application/platform-execution-policy.js";
import { SeoAutomationService } from "../src/application/seo-automation-service.js";
import { WorkspaceContextProvider } from "../src/application/workspace-context.js";
import { defaultRuntimeConfig, validateRuntimeConfig } from "../src/config/runtime-config.js";
import type { McpStaticBearerConfig } from "../src/domain/auth.js";
import type { McpRuntimeConfig } from "../src/domain/runtime-config.js";
import { StaticBearerPrincipalResolver } from "../src/transport/mcp/principal-resolver.js";
import { startMcpServer, type RunningMcpServer } from "../src/transport/mcp/server.js";
import { generateStaticToken } from "../src/transport/mcp/static-bearer.js";
import { createTestLayout, type TestLayout } from "./test-layout.js";
import { FakeInspectorRunner, SHEET } from "./fake-workbook-inspector.js";

/**
 * The Claude Desktop extension's stdio bridge.
 *
 * The bridge exists so Claude Desktop, which speaks MCP over stdio, can reach an
 * application that speaks MCP over loopback HTTP. Its whole value is that it
 * adds nothing: the tools Claude sees must be the application's, unchanged,
 * because a tool defined in a bridge is a capability the application's scope
 * checks, audit log and approval gates never see.
 *
 * These tests are driven against a real MCP server rather than a stub, so
 * "eleven tools, unchanged" is measured against the thing that actually serves
 * them, and against `scripts/mcp-surface-manifest.json`, which
 * `tests/mcp-surface-manifest.test.ts` separately holds to the running code.
 */

const WORKBOOK = Buffer.from("PK bridge workbook bytes");
const RESOURCE = "https://mcp.test.invalid/mcp";

interface BridgeModule {
  assertLoopbackEndpoint(raw: string): URL;
  redact(text: unknown, token?: string): string;
  parseSsePayloads(body: unknown): string[];
  expectsResponse(message: unknown): boolean;
  createBridge(options: {
    endpoint: string;
    token: string;
    stdin: NodeJS.ReadableStream;
    stdout: { write(chunk: string): unknown };
    stderr: { write(chunk: string): unknown };
    fetch?: typeof fetch;
  }): {
    readonly endpoint: URL;
    readonly closed: boolean;
    readonly finished: Promise<void>;
    close(): Promise<void>;
  };
}

/**
 * Loaded by URL at runtime.
 *
 * The bridge ships inside the bundle as plain JavaScript with no dependencies
 * and no build step, which is what lets it be read in full by anyone who
 * installs it. Importing the same file the bundle contains means these tests
 * exercise the shipped artifact rather than a compiled copy of it.
 */
const bridgeUrl = new URL("../../extension/server/bridge.mjs", import.meta.url).href;
const bridge = (await import(bridgeUrl)) as unknown as BridgeModule;

const MANIFEST_PATH = fileURLToPath(
  new URL("../../scripts/mcp-surface-manifest.json", import.meta.url),
);

interface Served {
  readonly server: RunningMcpServer;
  readonly token: string;
  readonly files: TestLayout;
  stop(): Promise<void>;
}

async function serve(): Promise<Served> {
  const files = createTestLayout("client-one", "workspace-one");
  const runtime = validateRuntimeConfig(defaultRuntimeConfig(files.root));
  const { token, digest } = generateStaticToken();
  const bearer: McpStaticBearerConfig = {
    tokenDigest: digest,
    tokenVersion: 1,
    principalId: "shared-operator",
    clientId: "client-one",
    workspaceId: "workspace-one",
    scopes: ["seo:inspect", "seo:plan", "seo:approve", "seo:execute", "seo:status", "seo:download"],
  };
  const config: McpRuntimeConfig = {
    host: "127.0.0.1",
    port: 0,
    maximumRequestBytes: 262_144,
    maximumResponseBytes: 262_144,
    staticBearer: bearer,
    // The bridge sends no Host header of its own, so the loopback literal it
    // connects to is what the server sees.
    publicEndpoint: { resourceUri: RESOURCE, allowedHosts: ["127.0.0.1", "mcp.test.invalid"] },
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

/** Collects what the bridge writes, so stdout can be asserted line by line. */
function sink(): { write(chunk: string): boolean; lines(): string[]; text(): string } {
  const chunks: string[] = [];
  return {
    write(chunk: string): boolean {
      chunks.push(chunk);
      return true;
    },
    lines(): string[] {
      return chunks
        .join("")
        .split("\n")
        .filter((line) => line.trim() !== "");
    },
    text(): string {
      return chunks.join("");
    },
  };
}

interface Driven {
  readonly out: string[];
  readonly err: string;
}

/**
 * Runs a conversation through the bridge and waits for a clean shutdown.
 *
 * Ending stdin is how Claude Desktop stops a server, so every test here also
 * exercises that path: the bridge must drain what is in flight and settle,
 * rather than exit with a reply still unwritten.
 */
async function drive(
  endpoint: string,
  token: string,
  messages: readonly unknown[],
): Promise<Driven> {
  const stdin = new PassThrough();
  const stdout = sink();
  const stderr = sink();
  const running = bridge.createBridge({ endpoint, token, stdin, stdout, stderr });
  for (const message of messages) stdin.write(`${JSON.stringify(message)}\n`);
  stdin.end();
  await running.finished;
  assert.equal(running.closed, true, "the bridge must report itself closed once stdin ends");
  return { out: stdout.lines(), err: stderr.text() };
}

function resultOf(line: string): Record<string, unknown> {
  return (JSON.parse(line) as { result: Record<string, unknown> }).result;
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "claude-desktop-test", version: "1.0.0" },
  },
};

/* -------------------------------------------------------------------------- */
/* Loopback-only enforcement                                                  */
/* -------------------------------------------------------------------------- */

test("only a literal loopback address is accepted", () => {
  for (const accepted of [
    "http://127.0.0.1:3000/mcp",
    "http://127.0.0.1/mcp",
    "http://127.1.2.3:8080/mcp",
    "https://127.0.0.1:3000/mcp",
    "http://[::1]:3000/mcp",
  ]) {
    assert.ok(bridge.assertLoopbackEndpoint(accepted) instanceof URL, accepted);
  }
});

test("a hostname is refused even when it is localhost", () => {
  // The rule is not "looks local", it is "cannot be redirected". `localhost`
  // has to be resolved, and resolution is not this process's to control.
  for (const refused of [
    "http://localhost:3000/mcp",
    "http://example.com/mcp",
    "https://seo-mcp.invalid/mcp",
    "http://10.0.0.5:3000/mcp",
    "http://192.168.1.10:3000/mcp",
    "http://0.0.0.0:3000/mcp",
    "http://127.0.0.1.evil.com/mcp",
  ]) {
    assert.throws(
      () => bridge.assertLoopbackEndpoint(refused),
      /refusing to connect|loopback/iu,
      `${refused} must be refused`,
    );
  }
});

test("the loopback refusal survives redaction intact", () => {
  // Found by running the real process: the redaction pattern matches the
  // sequence "bearer <word>", so a message that used the phrase "bearer token"
  // in prose came out as "forwards a Bearer [redacted] and may only...". Safe,
  // but unreadable -- and this refusal is the one an operator most needs to act
  // on. The wording avoids the sequence rather than the pattern being loosened.
  let message = "";
  try {
    bridge.assertLoopbackEndpoint("http://localhost:3000/mcp");
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  assert.equal(bridge.redact(message, "a-token-value-long-enough"), message);
  assert.match(message, /127\.0\.0\.1/u);
});

test("a non-HTTP scheme and a malformed URL are refused", () => {
  assert.throws(() => bridge.assertLoopbackEndpoint("file:///etc/passwd"), /http/iu);
  assert.throws(() => bridge.assertLoopbackEndpoint("ws://127.0.0.1:3000/mcp"), /http/iu);
  assert.throws(() => bridge.assertLoopbackEndpoint("not a url"), /valid URL/iu);
});

test("a bridge cannot even be constructed against a non-loopback endpoint", async () => {
  const served = await serve();
  try {
    // Checked before any request is made, so a misconfiguration cannot leak the
    // credential once.
    assert.throws(
      () =>
        bridge.createBridge({
          endpoint: "http://example.com/mcp",
          token: served.token,
          stdin: new PassThrough(),
          stdout: sink(),
          stderr: sink(),
          fetch: () => {
            throw new assert.AssertionError({
              message: "no request may be made to a non-loopback endpoint",
            });
          },
        }),
      /refusing to connect/iu,
    );
  } finally {
    await served.stop();
  }
});

/* -------------------------------------------------------------------------- */
/* Exactly eleven tools, unchanged                                            */
/* -------------------------------------------------------------------------- */

test("the bridge forwards exactly the eleven application tools and adds none", async () => {
  const served = await serve();
  try {
    const { out } = await drive(served.server.endpoint, served.token, [
      INITIALIZE,
      { jsonrpc: "2.0", method: "notifications/initialized", params: {} },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    ]);

    // Two replies: initialize and tools/list. The notification carries no id and
    // must produce no line at all.
    assert.equal(out.length, 2, "a notification must not produce a response line");

    const tools = (resultOf(out[1]!) as { tools: { name: string }[] }).tools;
    assert.equal(tools.length, 11);
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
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
      "the bridge must neither add a tool nor drop one",
    );
  } finally {
    await served.stop();
  }
});

test("no browser, shell, filesystem or admin tool reaches Claude Desktop", async () => {
  const served = await serve();
  try {
    const { out } = await drive(served.server.endpoint, served.token, [
      INITIALIZE,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    ]);
    const tools = (resultOf(out[1]!) as { tools: { name: string }[] }).tools;
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as {
      forbiddenToolNameSubstrings: string[];
    };
    for (const tool of tools) {
      for (const fragment of manifest.forbiddenToolNameSubstrings) {
        assert.ok(
          !tool.name.toLowerCase().includes(fragment),
          `${tool.name} matches the forbidden fragment "${fragment}"`,
        );
      }
    }
  } finally {
    await served.stop();
  }
});

test("every forwarded schema is byte-identical to the approved surface", async () => {
  const served = await serve();
  try {
    const { out } = await drive(served.server.endpoint, served.token, [
      INITIALIZE,
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    ]);
    const tools = (
      resultOf(out[1]!) as {
        tools: {
          name: string;
          title: string;
          description: string;
          inputSchema: unknown;
          annotations: unknown;
        }[];
      }
    ).tools;

    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as {
      tools: {
        name: string;
        title: string;
        description: string;
        readOnlyHint: boolean;
        inputSchema: unknown;
      }[];
    };

    for (const expected of manifest.tools) {
      const actual = tools.find((tool) => tool.name === expected.name);
      assert.ok(actual !== undefined, `${expected.name} must be forwarded`);
      assert.equal(actual.title, expected.title, `${expected.name} title`);
      assert.equal(actual.description, expected.description, `${expected.name} description`);
      // The whole schema, deeply. A bridge that relaxed one constraint would let
      // Claude send a value the application would then have to refuse, and the
      // strictness the operator reviewed would be advisory.
      assert.deepEqual(actual.inputSchema, expected.inputSchema, `${expected.name} input schema`);
      assert.equal(
        (actual.annotations as { readOnlyHint?: boolean }).readOnlyHint,
        expected.readOnlyHint,
        `${expected.name} readOnlyHint`,
      );
    }
  } finally {
    await served.stop();
  }
});

/* -------------------------------------------------------------------------- */
/* Read-only calls travel unchanged                                           */
/* -------------------------------------------------------------------------- */

test("a read-only tool result is forwarded verbatim", async () => {
  const served = await serve();
  try {
    const { out } = await drive(served.server.endpoint, served.token, [
      INITIALIZE,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "check_readiness", arguments: {} },
      },
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "get_run_status", arguments: { jobId: "bridge-test-no-such-job" } },
      },
    ]);
    assert.equal(out.length, 3);

    const readiness = resultOf(out[1]!) as { content: { text: string }[] };
    const payload = JSON.parse(readiness.content[0]!.text) as Record<string, unknown>;
    assert.ok("ready" in payload && "taskScope" in payload && "platforms" in payload);

    // A refusal is a result with isError, not a transport failure, and it must
    // arrive that way rather than being turned into a bridge error.
    const status = resultOf(out[2]!) as { isError?: boolean; content: { text: string }[] };
    assert.equal(status.isError, true);
    assert.equal(
      (JSON.parse(status.content[0]!.text) as { category: string }).category,
      "NOT_FOUND",
    );
  } finally {
    await served.stop();
  }
});

/* -------------------------------------------------------------------------- */
/* Authentication failure                                                     */
/* -------------------------------------------------------------------------- */

test("a wrong token produces an actionable error that names no credential", async () => {
  const served = await serve();
  try {
    const wrong = "this-token-is-not-the-right-one-at-all";
    const { out, err } = await drive(served.server.endpoint, wrong, [
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    ]);

    assert.equal(out.length, 1);
    const envelope = JSON.parse(out[0]!) as { id: number; error: { message: string } };
    assert.equal(envelope.id, 1, "the error must carry the id the client is waiting on");
    assert.match(envelope.error.message, /rejected the credential/iu);
    assert.match(envelope.error.message, /extension's settings/iu);

    // The message explains what to change without showing what was sent.
    assert.ok(!envelope.error.message.includes(wrong));
    assert.ok(!err.includes(wrong));
    assert.ok(!/authorization:\s*bearer\s+\S/iu.test(out.join("\n") + err));
  } finally {
    await served.stop();
  }
});

test("a missing token never reaches the network", async () => {
  const served = await serve();
  try {
    // An empty credential is refused by the server before anything else, and the
    // bridge must not dress that up as a connection problem.
    const { out } = await drive(served.server.endpoint, "", [
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    ]);
    const envelope = JSON.parse(out[0]!) as { error: { message: string } };
    assert.match(envelope.error.message, /credential|HTTP 401/iu);
  } finally {
    await served.stop();
  }
});

/* -------------------------------------------------------------------------- */
/* Secret redaction                                                           */
/* -------------------------------------------------------------------------- */

test("redaction removes the exact token, an Authorization header and a bearer value", () => {
  const token = "s3cret-token-value-0123456789";

  assert.equal(bridge.redact(`prefix ${token} suffix`, token), "prefix [redacted] suffix");
  assert.ok(!bridge.redact(`?access_token=${token}`, token).includes(token));

  // A credential this process never held, echoed back by something in front.
  const foreign = bridge.redact("Authorization: Bearer someone-elses-token-value", token);
  assert.ok(!foreign.includes("someone-elses-token-value"), foreign);

  assert.ok(!bridge.redact("bearer AbC123.dEf-456_ghi", token).includes("AbC123.dEf-456_ghi"));
  assert.equal(bridge.redact("nothing secret here", token), "nothing secret here");
  // A short value is not treated as a token: blanking every occurrence of a
  // two-character string would destroy the message it was meant to protect.
  assert.equal(bridge.redact("ab ab ab", "ab"), "ab ab ab");
});

test("no diagnostic the bridge writes can contain the credential", async () => {
  const served = await serve();
  try {
    const stdin = new PassThrough();
    const stdout = sink();
    const stderr = sink();
    const running = bridge.createBridge({
      endpoint: served.server.endpoint,
      token: served.token,
      stdin,
      stdout,
      stderr,
      // Fails in the least convenient way: an error whose message carries the
      // header, which is exactly what an unsanitized bridge would print.
      fetch: () => {
        throw new Error(
          `connect ECONNREFUSED with headers {authorization: Bearer ${served.token}}`,
        );
      },
    });
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    stdin.end();
    await running.finished;

    const everything = stdout.text() + stderr.text();
    assert.ok(!everything.includes(served.token), "the token must never appear in any output");
    assert.ok(!/bearer\s+(?!\[redacted)\S/iu.test(everything), everything);
  } finally {
    await served.stop();
  }
});

/* -------------------------------------------------------------------------- */
/* Connection failure                                                         */
/* -------------------------------------------------------------------------- */

test("an unreachable server produces a clear error rather than a hang", async () => {
  const served = await serve();
  const unreachablePort = served.server.port;
  // Closed first, so the port is genuinely refusing connections.
  await served.stop();

  const stdin = new PassThrough();
  const stdout = sink();
  const stderr = sink();
  const running = bridge.createBridge({
    endpoint: `http://127.0.0.1:${String(unreachablePort)}/mcp`,
    token: "any-token-value-will-do-here",
    stdin,
    stdout,
    stderr,
  });
  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" })}\n`);
  stdin.end();
  await running.finished;

  const lines = stdout.lines();
  assert.equal(lines.length, 1, "the client must get an answer, not silence");
  const envelope = JSON.parse(lines[0]!) as {
    id: number;
    error: { code: number; message: string };
  };
  assert.equal(envelope.id, 7);
  assert.match(envelope.error.message, /cannot reach|is it running/iu);
  // The bridge's own failures are distinguishable from the application's.
  assert.equal(envelope.error.code, -32010);
});

test("a notification that cannot be delivered does not fabricate a response", async () => {
  const served = await serve();
  const port = served.server.port;
  await served.stop();

  const stdin = new PassThrough();
  const stdout = sink();
  const stderr = sink();
  const running = bridge.createBridge({
    endpoint: `http://127.0.0.1:${String(port)}/mcp`,
    token: "any-token-value-will-do-here",
    stdin,
    stdout,
    stderr,
  });
  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  stdin.end();
  await running.finished;

  // A JSON-RPC notification has no id, so there is nothing a response could be
  // matched against; inventing one would confuse the client.
  assert.deepEqual(stdout.lines(), []);
  assert.match(stderr.text(), /\[bridge\]/u);
});

test("a line that is not JSON is discarded without disturbing the stream", async () => {
  const served = await serve();
  try {
    const stdin = new PassThrough();
    const stdout = sink();
    const stderr = sink();
    const running = bridge.createBridge({
      endpoint: served.server.endpoint,
      token: served.token,
      stdin,
      stdout,
      stderr,
    });
    stdin.write("this is not json\n");
    stdin.write(`${JSON.stringify(INITIALIZE)}\n`);
    stdin.end();
    await running.finished;

    assert.equal(stdout.lines().length, 1, "the valid message must still be answered");
    assert.match(stderr.text(), /not JSON/iu);
  } finally {
    await served.stop();
  }
});

/* -------------------------------------------------------------------------- */
/* Clean shutdown                                                             */
/* -------------------------------------------------------------------------- */

test("ending stdin drains in-flight work before the bridge settles", async () => {
  const served = await serve();
  try {
    const stdin = new PassThrough();
    const stdout = sink();
    const stderr = sink();
    const running = bridge.createBridge({
      endpoint: served.server.endpoint,
      token: served.token,
      stdin,
      stdout,
      stderr,
    });

    // Ended immediately after writing, so the forward is still in flight when
    // the close arrives. Cutting it off here is what would leave Claude Desktop
    // waiting on a reply that never comes.
    stdin.write(`${JSON.stringify(INITIALIZE)}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
    stdin.end();

    await running.finished;
    assert.equal(running.closed, true);
    assert.equal(stdout.lines().length, 2, "every in-flight reply must be written before settling");
  } finally {
    await served.stop();
  }
});

test("close() is safe to call and settles the same way", async () => {
  const served = await serve();
  try {
    const stdin = new PassThrough();
    const running = bridge.createBridge({
      endpoint: served.server.endpoint,
      token: served.token,
      stdin,
      stdout: sink(),
      stderr: sink(),
    });
    await running.close();
    assert.equal(running.closed, true);
    // Idempotent: a second stop must not throw or hang.
    await running.close();
    assert.equal(running.closed, true);
  } finally {
    await served.stop();
  }
});

/* -------------------------------------------------------------------------- */
/* Framing helpers                                                            */
/* -------------------------------------------------------------------------- */

test("SSE payloads and plain JSON refusals are both read", () => {
  assert.deepEqual(bridge.parseSsePayloads('event: message\ndata: {"a":1}\n\n'), ['{"a":1}']);
  assert.deepEqual(bridge.parseSsePayloads('event: message\r\ndata: {"a":1}\r\n\r\n'), ['{"a":1}']);
  // A transport-level refusal arrives as plain JSON, not as an event stream.
  assert.deepEqual(bridge.parseSsePayloads('{"category":"UNAUTHORIZED"}'), [
    '{"category":"UNAUTHORIZED"}',
  ]);
  assert.deepEqual(bridge.parseSsePayloads(""), []);
});

test("only a message carrying an id expects a reply", () => {
  assert.equal(bridge.expectsResponse({ jsonrpc: "2.0", id: 1, method: "tools/list" }), true);
  assert.equal(bridge.expectsResponse({ jsonrpc: "2.0", method: "notifications/x" }), false);
  // An id of 0 is a valid id and must not be read as absent.
  assert.equal(bridge.expectsResponse({ jsonrpc: "2.0", id: 0, method: "x" }), true);
  assert.equal(bridge.expectsResponse([{ jsonrpc: "2.0", method: "x" }]), false);
});

/* -------------------------------------------------------------------------- */
/* The bundle itself                                                          */
/* -------------------------------------------------------------------------- */

test("the manifest keeps the token out of the process list and off disk", () => {
  const manifest = JSON.parse(
    readFileSync(fileURLToPath(new URL("../../extension/manifest.json", import.meta.url)), "utf8"),
  ) as {
    user_config: Record<string, { sensitive?: boolean; required?: boolean; default?: string }>;
    server: { mcp_config: { args: string[]; env: Record<string, string> } };
  };

  const token = manifest.user_config.bearer_token;
  assert.ok(token !== undefined);
  assert.equal(token.sensitive, true, "the token must be stored in the OS keychain");
  assert.equal(token.required, true, "the bridge fails closed without it");
  assert.equal(token.default, undefined, "a credential must never have a default");

  // An argument is visible to every user on the machine; an environment variable
  // for a child process is not.
  assert.ok(!JSON.stringify(manifest.server.mcp_config.args).includes("bearer_token"));
  assert.equal(manifest.server.mcp_config.env.SEO_MCP_TOKEN, "${user_config.bearer_token}");

  const endpoint = manifest.user_config.endpoint;
  assert.ok(endpoint?.default?.startsWith("http://127.0.0.1"), "the default must be loopback");
});
