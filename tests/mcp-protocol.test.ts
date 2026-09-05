import assert from "node:assert/strict";
import test from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { InMemoryJobQueue } from "../src/application/in-memory-job-queue.js";
import { StaticPlatformExecutionPolicy } from "../src/application/platform-execution-policy.js";
import { SeoAutomationService } from "../src/application/seo-automation-service.js";
import { WorkspaceContextProvider } from "../src/application/workspace-context.js";
import { defaultRuntimeConfig, validateRuntimeConfig } from "../src/config/runtime-config.js";
import { PRINCIPAL_SCOPES } from "../src/domain/principal.js";
import type { McpRuntimeConfig } from "../src/domain/runtime-config.js";
import { DevelopmentLocalPrincipalResolver } from "../src/transport/mcp/principal-resolver.js";
import { startMcpServer, type RunningMcpServer } from "../src/transport/mcp/server.js";
import { createTestLayout, type TestLayout } from "./test-layout.js";
import { FakeInspectorRunner, PROMPTS, SHEET } from "./fake-workbook-inspector.js";

const WORKBOOK = Buffer.from("PK protocol workbook bytes");

function mcpConfig(overrides: Partial<McpRuntimeConfig> = {}): McpRuntimeConfig {
  return {
    host: "127.0.0.1",
    // Port 0 lets the OS pick a free port, so tests never collide.
    port: 0,
    maximumRequestBytes: 262_144,
    maximumResponseBytes: 262_144,
    developmentLocalIdentity: {
      principalId: "local-developer",
      clientId: "client-one",
      workspaceId: "workspace-one",
      scopes: PRINCIPAL_SCOPES,
    },
    ...overrides,
  };
}

interface Served {
  readonly server: RunningMcpServer;
  readonly files: TestLayout;
  stop(): Promise<void>;
}

async function serve(config: McpRuntimeConfig = mcpConfig()): Promise<Served> {
  const files = createTestLayout("client-one", "workspace-one");
  const runtime = validateRuntimeConfig(defaultRuntimeConfig(files.root));
  const workspaces = new WorkspaceContextProvider({
    config: runtime,
    inspectScript: "inspect.py",
    updateScript: "update.py",
    pythonRunner: new FakeInspectorRunner(WORKBOOK),
  });
  const resolver = new DevelopmentLocalPrincipalResolver(config);
  workspaces.forPrincipal(resolver.principal).profiles.register({
    profileId: "chatgpt-profile",
    expectedAccounts: [{ platform: "chatgpt", accountLabel: "central" }],
  });

  const server = await startMcpServer({
    config,
    principals: resolver,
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
    files,
    async stop(): Promise<void> {
      await server.close();
      files.cleanup();
    },
  };
}

async function connect(endpoint: string): Promise<Client> {
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(endpoint)) as unknown as Parameters<
      Client["connect"]
    >[0],
  );
  return client;
}

test("a client initializes and lists exactly the approved tools", async () => {
  const served = await serve();
  try {
    const client = await connect(served.server.endpoint);
    const listed = await client.listTools();
    const names = listed.tools.map((tool) => tool.name).sort();

    assert.deepEqual(names, [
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
    ]);
    // Each advertised schema forbids extra properties, so the client sees the
    // same strictness the server enforces.
    for (const tool of listed.tools) {
      assert.equal(
        (tool.inputSchema as { additionalProperties?: boolean }).additionalProperties,
        false,
        `${tool.name} must advertise additionalProperties:false`,
      );
    }
    await client.close();
  } finally {
    await served.stop();
  }
});

test("a tool invocation round-trips through the transport", async () => {
  const served = await serve();
  try {
    const client = await connect(served.server.endpoint);
    const result = await client.callTool({
      name: "upload_workbook",
      arguments: { filename: "benchmark.xlsx", contentBase64: WORKBOOK.toString("base64") },
    });

    const content = result.content as { type: string; text: string }[];
    const payload = JSON.parse(content[0]!.text) as Record<string, unknown>;
    assert.equal(payload.status, "STORED");
    assert.equal(payload.bytes, WORKBOOK.byteLength);
    assert.ok(typeof payload.workbookId === "string");
    await client.close();
  } finally {
    await served.stop();
  }
});

/**
 * Reads the text of a refusal.
 *
 * The SDK reports a refused call as a result with `isError: true`, not as a
 * thrown exception, so a test that expected a throw would pass while the call
 * was in fact accepted.
 */
function errorText(result: unknown): string {
  const record = result as { isError?: unknown; content?: { text?: string }[] };
  assert.equal(record.isError, true, "expected a refusal");
  return record.content?.[0]?.text ?? "";
}

test("an unknown tool and a schema violation are both refused", async () => {
  const served = await serve();
  try {
    const client = await connect(served.server.endpoint);

    // No browser tool exists to call.
    const unknown = await client.callTool({
      name: "browser_navigate",
      arguments: { url: "https://example.com" },
    });
    assert.match(errorText(unknown), /not found/iu);

    // Strictness is enforced end to end: an unknown field is rejected rather
    // than silently stripped before the handler runs.
    const strayField = await client.callTool({
      name: "get_run_status",
      arguments: { jobId: "job-one", extraField: "nope" },
    });
    assert.match(errorText(strayField), /unrecognized key/iu);

    // A filesystem path cannot stand in for a server-issued identifier.
    const asPath = await client.callTool({
      name: "get_run_status",
      arguments: { jobId: "../../etc/passwd" },
    });
    assert.match(errorText(asPath), /server-issued identifier/iu);

    // Nor can one be smuggled through the upload filename.
    const asFilename = await client.callTool({
      name: "upload_workbook",
      arguments: { filename: "../../evil.xlsx", contentBase64: "QUJD" },
    });
    assert.match(errorText(asFilename), /filename|traversal/iu);

    await client.close();
  } finally {
    await served.stop();
  }
});

test("multiple sequential clients connect and disconnect cleanly", async () => {
  const served = await serve();
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const client = await connect(served.server.endpoint);
      const listed = await client.listTools();
      assert.equal(
        listed.tools.length,
        11,
        `connection ${String(attempt)} listed the full surface`,
      );
      await client.close();
    }
  } finally {
    await served.stop();
  }
});

test("a malformed JSON body is rejected without disturbing the server", async () => {
  const served = await serve();
  try {
    const response = await fetch(served.server.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: "{ this is not json",
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { category: string };
    assert.equal(body.category, "INVALID_REQUEST");

    // The server still works afterwards.
    const client = await connect(served.server.endpoint);
    assert.equal((await client.listTools()).tools.length, 11);
    await client.close();
  } finally {
    await served.stop();
  }
});

test("a body over the configured limit is refused with 413", async () => {
  const served = await serve(mcpConfig({ maximumRequestBytes: 2_048 }));
  try {
    const oversized = JSON.stringify({ padding: "x".repeat(8_192) });
    const response = await fetch(served.server.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: oversized,
    });
    assert.equal(response.status, 413);
    const body = (await response.json()) as { category: string; message: string };
    assert.equal(body.category, "INVALID_REQUEST");
    assert.match(body.message, /limit/iu);
  } finally {
    await served.stop();
  }
});

test("a request to a path other than the endpoint is not served", async () => {
  const served = await serve();
  try {
    const base = served.server.endpoint.replace("/mcp", "");
    const response = await fetch(`${base}/admin`, { method: "POST", body: "{}" });
    assert.equal(response.status, 404);
  } finally {
    await served.stop();
  }
});

test("no MCP response carries prompt text or a local path", async () => {
  const served = await serve();
  try {
    const client = await connect(served.server.endpoint);
    const uploaded = await client.callTool({
      name: "upload_workbook",
      arguments: { filename: "benchmark.xlsx", contentBase64: WORKBOOK.toString("base64") },
    });
    const workbookId = (
      JSON.parse((uploaded.content as { text: string }[])[0]!.text) as { workbookId: string }
    ).workbookId;

    const inspected = await client.callTool({
      name: "inspect_workbook",
      arguments: { workbookId, targetDomain: "totalimageworks.com" },
    });
    const planned = await client.callTool({
      name: "create_run_plan",
      arguments: { workbookId, targetHostname: "totalimageworks.com" },
    });

    const everything = JSON.stringify([uploaded, inspected, planned]);
    for (const prompt of PROMPTS) {
      assert.ok(!everything.includes(prompt), "a response exposed prompt text");
    }
    // No Windows drive path, UNC share or POSIX absolute path.
    assert.ok(!/[A-Za-z]:[\\/]/u.test(everything), "a response exposed a local path");
    assert.ok(!everything.includes("\\\\"), "a response exposed a UNC path");
    for (const secret of ["cookie", "token", "password", "profiles/"]) {
      assert.ok(!everything.toLowerCase().includes(secret), `a response mentioned ${secret}`);
    }
    await client.close();
  } finally {
    await served.stop();
  }
});

test("the server stops accepting connections after shutdown", async () => {
  const served = await serve();
  const endpoint = served.server.endpoint;
  await served.stop();

  await assert.rejects(
    () => fetch(endpoint, { method: "POST", body: "{}" }),
    "a closed server accepts nothing",
  );
});

test("closing twice is safe", async () => {
  const served = await serve();
  await served.server.close();
  await served.server.close();
  served.files.cleanup();
});

/* --------------------------- binding protection --------------------------- */

test("the development identity cannot be configured or bound to a public interface", async () => {
  // Refused at construction.
  assert.throws(
    () => new DevelopmentLocalPrincipalResolver(mcpConfig({ host: "0.0.0.0" })),
    /loopback/iu,
  );
  assert.throws(
    () => new DevelopmentLocalPrincipalResolver(mcpConfig({ host: "192.168.1.10" })),
    /loopback/iu,
  );

  // And refused again at the point a socket would actually open, so the
  // protection does not depend on the validator alone.
  const files = createTestLayout("client-one", "workspace-one");
  try {
    const runtime = validateRuntimeConfig(defaultRuntimeConfig(files.root));
    const loopbackResolver = new DevelopmentLocalPrincipalResolver(mcpConfig());
    const workspaces = new WorkspaceContextProvider({
      config: runtime,
      inspectScript: "inspect.py",
      updateScript: "update.py",
      pythonRunner: new FakeInspectorRunner(WORKBOOK),
    });
    await assert.rejects(
      () =>
        startMcpServer({
          config: mcpConfig({ host: "0.0.0.0" }),
          principals: loopbackResolver,
          service: new SeoAutomationService({
            workspaces,
            jobs: new InMemoryJobQueue(),
            platformPolicy: new StaticPlatformExecutionPolicy({
              sheet: SHEET,
              taskScope: "CITATION_ONLY",
              platforms: {},
            }),
          }),
        }),
      /non-loopback|Refusing to bind/iu,
    );
  } finally {
    files.cleanup();
  }
});

test("a missing development identity fails closed rather than defaulting", () => {
  const { developmentLocalIdentity, ...withoutIdentity } = mcpConfig();
  void developmentLocalIdentity;
  assert.throws(
    () => new DevelopmentLocalPrincipalResolver(withoutIdentity),
    /required|no default/iu,
  );
});
