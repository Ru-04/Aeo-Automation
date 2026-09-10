import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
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
import { PROHIBITED_INPUT_FIELDS } from "../src/transport/mcp/schemas.js";
import {
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  startMcpServer,
} from "../src/transport/mcp/server.js";
import { TOOL_SCOPES } from "../src/transport/mcp/tool-scopes.js";
import { createTestLayout } from "./test-layout.js";
import { FakeInspectorRunner, SHEET } from "./fake-workbook-inspector.js";

/**
 * Keeps `scripts/mcp-surface-manifest.json` honest.
 *
 * That manifest is what `scripts/Validate-McpProtocol.ps1` compares a live
 * server against, and the operator runs that script without a model, without
 * Claude Code and without this repository's test suite. A manifest that has
 * drifted from the code would let the script report PASS against a surface
 * nobody approved -- so the drift is caught here instead, where a rename, a
 * reworded description or a new tool fails the build.
 *
 * The comparison is made against what a real MCP client is served, not against
 * the Zod schemas, because the JSON Schema the SDK derives is the thing the
 * script actually sees.
 */

const WORKBOOK = Buffer.from("PK manifest workbook bytes");

const MANIFEST_PATH = fileURLToPath(
  new URL("../../scripts/mcp-surface-manifest.json", import.meta.url),
);

interface ManifestTool {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly requiredScope: string;
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly openWorldHint: boolean;
  readonly inputSchema: Record<string, unknown>;
}

interface Manifest {
  readonly manifestVersion: number;
  readonly server: { readonly name: string; readonly version: string };
  readonly supportedProtocolVersions: readonly string[];
  readonly requestedProtocolVersion: string;
  readonly toolCount: number;
  readonly readOnlyTools: readonly string[];
  readonly safeToCallTools: readonly string[];
  readonly forbiddenToolNameSubstrings: readonly string[];
  readonly prohibitedInputFields: readonly string[];
  readonly tools: readonly ManifestTool[];
}

function readManifest(): Manifest {
  return JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as Manifest;
}

function mcpConfig(): McpRuntimeConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    maximumRequestBytes: 262_144,
    maximumResponseBytes: 262_144,
    developmentLocalIdentity: {
      principalId: "local-developer",
      clientId: "client-one",
      workspaceId: "workspace-one",
      scopes: PRINCIPAL_SCOPES,
    },
  };
}

interface ListedTool {
  readonly name: string;
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations?: {
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly openWorldHint?: boolean;
  };
}

/** Starts a server, lists its tools through a real client, and shuts down. */
async function listLiveTools(): Promise<readonly ListedTool[]> {
  const files = createTestLayout("client-one", "workspace-one");
  const runtime = validateRuntimeConfig(defaultRuntimeConfig(files.root));
  const config = mcpConfig();
  const server = await startMcpServer({
    config,
    principals: new DevelopmentLocalPrincipalResolver(config),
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
  try {
    const client = new Client({ name: "manifest-test", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(server.endpoint)) as unknown as Parameters<
        Client["connect"]
      >[0],
    );
    const listed = await client.listTools();
    await client.close();
    return listed.tools as unknown as readonly ListedTool[];
  } finally {
    await server.close();
    files.cleanup();
  }
}

test("the manifest describes exactly the tools a client is served", async () => {
  const manifest = readManifest();
  const live = await listLiveTools();

  assert.equal(live.length, manifest.toolCount, "tool count");
  assert.deepEqual(
    live.map((tool) => tool.name).sort(),
    manifest.tools.map((tool) => tool.name).sort(),
    "tool names",
  );

  for (const expected of manifest.tools) {
    const actual = live.find((tool) => tool.name === expected.name);
    assert.ok(actual !== undefined, `${expected.name} is served`);
    assert.equal(actual.title, expected.title, `${expected.name} title`);
    assert.equal(actual.description, expected.description, `${expected.name} description`);
    // Deep equality on the advertised JSON Schema. This is the check that
    // catches a loosened constraint: a `.strict()` dropped, a length ceiling
    // raised, a regex relaxed. The script compares the same document field by
    // field against a live server, so if it is wrong here it is wrong there.
    assert.deepEqual(actual.inputSchema, expected.inputSchema, `${expected.name} input schema`);
    assert.equal(
      actual.annotations?.readOnlyHint,
      expected.readOnlyHint,
      `${expected.name} readOnlyHint`,
    );
    assert.equal(
      actual.annotations?.destructiveHint,
      expected.destructiveHint,
      `${expected.name} destructiveHint`,
    );
    assert.equal(
      actual.annotations?.openWorldHint,
      expected.openWorldHint,
      `${expected.name} openWorldHint`,
    );
  }
});

test("the manifest names the server the script expects to be talking to", () => {
  const manifest = readManifest();
  assert.equal(manifest.server.name, MCP_SERVER_NAME);
  assert.equal(manifest.server.version, MCP_SERVER_VERSION);
});

test("every manifest tool records the scope the registry actually requires", () => {
  const manifest = readManifest();
  for (const tool of manifest.tools) {
    assert.equal(
      tool.requiredScope,
      TOOL_SCOPES[tool.name],
      `${tool.name} required scope
      A tool whose recorded scope drifts from the table would let the manifest
      claim a permission boundary the server does not enforce.`,
    );
  }
  // `seo:admin` appears in no tool: provisioning is a local CLI command, so no
  // token can create or enable a user.
  assert.ok(
    !manifest.tools.some((tool) => tool.requiredScope === "seo:admin"),
    "no tool may require an administrative scope, because none should exist over the wire",
  );
});

test("the manifest's prohibited input fields are the list the schemas defend", () => {
  const manifest = readManifest();
  assert.deepEqual(
    [...manifest.prohibitedInputFields].sort(),
    [...PROHIBITED_INPUT_FIELDS].sort(),
    "the script must refuse the same field names the schemas do",
  );
});

test("the forbidden name fragments do not match any approved tool", () => {
  const manifest = readManifest();
  // A fragment list that matched a legitimate tool would fail every run and be
  // deleted rather than fixed, which is how a safety check becomes decoration.
  for (const tool of manifest.tools) {
    for (const fragment of manifest.forbiddenToolNameSubstrings) {
      assert.ok(
        !tool.name.toLowerCase().includes(fragment),
        `${tool.name} matches the forbidden fragment "${fragment}"`,
      );
    }
  }
  for (const capability of ["browser", "shell", "exec", "read_file", "write_file", "admin"]) {
    assert.ok(
      manifest.forbiddenToolNameSubstrings.includes(capability),
      `the script must still look for "${capability}"`,
    );
  }
});

test("no approved tool declares a prohibited input field", async () => {
  const manifest = readManifest();
  const live = await listLiveTools();
  const prohibited = new Set(manifest.prohibitedInputFields.map((name) => name.toLowerCase()));

  for (const tool of live) {
    const properties = (tool.inputSchema as { properties?: Record<string, unknown> }).properties;
    for (const field of Object.keys(properties ?? {})) {
      assert.ok(
        !prohibited.has(field.toLowerCase()),
        `${tool.name} accepts the prohibited field ${field}`,
      );
    }
  }
});

test("the manifest's read-only set matches the annotations, and only two are called", () => {
  const manifest = readManifest();
  const annotatedReadOnly = manifest.tools
    .filter((tool) => tool.readOnlyHint)
    .map((tool) => tool.name)
    .sort();
  assert.deepEqual([...manifest.readOnlyTools].sort(), annotatedReadOnly);

  // Read-only is necessary but not sufficient for the validation script to call
  // a tool. `inspect_workbook` runs the Python inspector and `download_output`
  // returns workbook bytes; neither belongs in a check meant to prove nothing
  // happened.
  assert.deepEqual([...manifest.safeToCallTools], ["check_readiness", "get_run_status"]);
  for (const name of manifest.safeToCallTools) {
    assert.ok(manifest.readOnlyTools.includes(name), `${name} must be read-only to be called`);
  }
  assert.ok(!manifest.safeToCallTools.includes("inspect_workbook"));
  assert.ok(!manifest.safeToCallTools.includes("download_output"));
});

test("no mutating tool could be reached by the checks the script performs", () => {
  const manifest = readManifest();
  const mutating = manifest.tools.filter((tool) => !tool.readOnlyHint).map((tool) => tool.name);
  for (const name of mutating) {
    assert.ok(
      !manifest.safeToCallTools.includes(name),
      `${name} mutates state and must never appear in the script's call list`,
    );
  }
  assert.deepEqual(mutating.sort(), [
    "approve_pilot",
    "approve_run_plan",
    "create_run_plan",
    "resume_run",
    "start_batch",
    "start_pilot",
    "upload_workbook",
  ]);
});
