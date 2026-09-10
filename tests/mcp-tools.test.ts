import assert from "node:assert/strict";
import test from "node:test";
import type { z } from "zod";

import { InMemoryJobQueue } from "../src/application/in-memory-job-queue.js";
import { StaticPlatformExecutionPolicy } from "../src/application/platform-execution-policy.js";
import {
  SeoAutomationError,
  SeoAutomationService,
} from "../src/application/seo-automation-service.js";
import { WorkspaceContextProvider } from "../src/application/workspace-context.js";
import { defaultRuntimeConfig, validateRuntimeConfig } from "../src/config/runtime-config.js";
import type { McpRuntimeConfig, ScreencastRuntimeConfig } from "../src/domain/runtime-config.js";
import { PRINCIPAL_SCOPES } from "../src/domain/principal.js";
import { DevelopmentLocalPrincipalResolver } from "../src/transport/mcp/principal-resolver.js";
import { PROHIBITED_INPUT_FIELDS, uploadWorkbookInput } from "../src/transport/mcp/schemas.js";
import {
  createToolDefinitions,
  invokeTool,
  type ToolContext,
} from "../src/transport/mcp/tool-registry.js";
import { mapError } from "../src/transport/mcp/error-mapper.js";
import { createTestLayout } from "./test-layout.js";
import { FakeInspectorRunner, PROMPTS, SHEET } from "./fake-workbook-inspector.js";

const WORKBOOK = Buffer.from("PK fake workbook bytes for mcp");

const MCP_CONFIG: McpRuntimeConfig = Object.freeze({
  host: "127.0.0.1",
  port: 0,
  maximumRequestBytes: 1_048_576,
  maximumResponseBytes: 1_048_576,
  developmentLocalIdentity: Object.freeze({
    principalId: "local-developer",
    clientId: "client-one",
    workspaceId: "workspace-one",
    scopes: PRINCIPAL_SCOPES,
  }),
});

const SCREENCAST: ScreencastRuntimeConfig = Object.freeze({
  enabled: true,
  profileId: "screencast-profile",
  verificationUrl: "https://app.screencast.com/myprofile",
  folderUrl: "https://app.screencast.com/folder/abc123",
  folderName: "seo-test",
  allowedHosts: Object.freeze(["screencast.com"]),
  privacyPolicy: "ACCOUNT_ONLY",
  uploadTimeoutMs: 120_000,
  maximumArtifactBytes: 26_214_400,
});

interface Harness {
  readonly context: ToolContext;
  readonly resolver: DevelopmentLocalPrincipalResolver;
  readonly cleanup: () => void;
  readonly call: (tool: string, input: unknown) => Promise<unknown>;
}

function harness(): Harness {
  const files = createTestLayout("client-one", "workspace-one");
  const config = validateRuntimeConfig(defaultRuntimeConfig(files.root));
  const workspaces = new WorkspaceContextProvider({
    config,
    inspectScript: "inspect.py",
    updateScript: "update.py",
    pythonRunner: new FakeInspectorRunner(WORKBOOK),
  });
  const resolver = new DevelopmentLocalPrincipalResolver(MCP_CONFIG);
  const workspace = workspaces.forPrincipal(resolver.principal);
  workspace.profiles.register({
    profileId: "chatgpt-profile",
    expectedAccounts: [{ platform: "chatgpt", accountLabel: "central" }],
  });
  workspace.profiles.register({
    profileId: "gemini-profile",
    expectedAccounts: [{ platform: "gemini", accountLabel: "central" }],
  });

  const service = new SeoAutomationService({
    workspaces,
    jobs: new InMemoryJobQueue(),
    screencast: SCREENCAST,
    platformPolicy: new StaticPlatformExecutionPolicy({
      sheet: SHEET,
      taskScope: "FULL",
      targetDisplayNames: ["Total Image Works"],
      platforms: {
        chatgpt: {
          profileId: "chatgpt-profile",
          model: "NOT_PINNED",
          mode: "NOT_PINNED",
          modelPolicy: "UNPINNED_FREE_TIER",
        },
        gemini: {
          profileId: "gemini-profile",
          model: "NOT_PINNED",
          mode: "NOT_PINNED",
          modelPolicy: "UNPINNED_FREE_TIER",
        },
      },
    }),
  });

  const context: ToolContext = { service, limits: MCP_CONFIG };
  const tools = createToolDefinitions();
  return {
    context,
    resolver,
    cleanup: () => {
      files.cleanup();
    },
    call: async (name, input) => {
      const tool = tools.find((candidate) => candidate.name === name);
      if (tool === undefined) throw new Error(`no such tool: ${name}`);
      return invokeTool(tool, input, resolver, context);
    },
  };
}

const EXPECTED_TOOLS = [
  "upload_workbook",
  "inspect_workbook",
  "create_run_plan",
  "approve_run_plan",
  "check_readiness",
  "start_pilot",
  "approve_pilot",
  "start_batch",
  "resume_run",
  "get_run_status",
  "download_output",
];

/* ------------------------------ tool surface ----------------------------- */

test("exactly the approved tools are advertised, each with a strict object schema", () => {
  const tools = createToolDefinitions();
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    [...EXPECTED_TOOLS].sort(),
    "the advertised surface must match the approved list exactly",
  );

  for (const tool of tools) {
    const shape = tool.schema as unknown as z.ZodObject<z.ZodRawShape>;
    assert.ok(shape.shape !== undefined, `${tool.name} must expose an object schema`);
    // Every schema rejects unknown fields.
    const withStray = shape.safeParse({ definitelyNotAField: 1 });
    assert.equal(withStray.success, false, `${tool.name} accepted an unknown field`);
    assert.ok(tool.description.length > 20, `${tool.name} needs a usable description`);
  }
});

test("no raw browser, shell or filesystem tool is exposed", () => {
  const names = new Set(createToolDefinitions().map((tool) => tool.name));
  for (const forbidden of [
    "browser_click",
    "browser_navigate",
    "browser_evaluate",
    "run_shell",
    "read_file",
    "write_file",
    "select_profile_path",
    "execute_script",
  ]) {
    assert.ok(!names.has(forbidden), `${forbidden} must never be exposed`);
  }
});

test("no tool accepts a path, profile, Screencast or model-policy field", () => {
  for (const tool of createToolDefinitions()) {
    const shape = tool.schema as unknown as z.ZodObject<z.ZodRawShape>;
    const keys = new Set(Object.keys(shape.shape));
    for (const prohibited of PROHIBITED_INPUT_FIELDS) {
      assert.ok(
        !keys.has(prohibited),
        `${tool.name} must not accept "${prohibited}": it is server-side configuration`,
      );
    }
  }
});

test("a filename that expresses a path is rejected before any storage", () => {
  for (const filename of [
    "../../etc/passwd",
    "C:/Windows/system32/config.xlsx",
    "sub/dir/book.xlsx",
    "..\\book.xlsx",
  ]) {
    const parsed = uploadWorkbookInput.safeParse({ filename, contentBase64: "QUJD" });
    assert.equal(parsed.success, false, `${filename} must be rejected`);
  }
  assert.equal(
    uploadWorkbookInput.safeParse({ filename: "book.xlsx", contentBase64: "QUJD" }).success,
    true,
  );
});

/* -------------------------------- uploads -------------------------------- */

test("upload stores the workbook and never echoes its bytes", async () => {
  const fixture = harness();
  try {
    const result = (await fixture.call("upload_workbook", {
      filename: "benchmark.xlsx",
      contentBase64: WORKBOOK.toString("base64"),
    })) as Record<string, unknown>;

    assert.equal(result.status, "STORED");
    assert.ok(typeof result.workbookId === "string");
    assert.ok(typeof result.fingerprint === "string");
    assert.equal(result.bytes, WORKBOOK.byteLength);
    // The payload itself is absent from the response.
    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes(WORKBOOK.toString("base64")));
    assert.ok(!("contentBase64" in result));
  } finally {
    fixture.cleanup();
  }
});

test("malformed base64 is rejected before persistence", async () => {
  const fixture = harness();
  try {
    for (const bad of ["not base64!!", "QUJ", "QU=JD", "!!!!"]) {
      await assert.rejects(
        () => fixture.call("upload_workbook", { filename: "b.xlsx", contentBase64: bad }),
        /base64/iu,
        `${bad} should be refused`,
      );
    }
  } finally {
    fixture.cleanup();
  }
});

test("an oversized upload is refused before anything is stored", async () => {
  const fixture = harness();
  try {
    const tiny: ToolContext = {
      ...fixture.context,
      limits: { ...MCP_CONFIG, maximumRequestBytes: 16 },
    };
    const tool = createToolDefinitions().find((candidate) => candidate.name === "upload_workbook")!;
    await assert.rejects(
      () =>
        invokeTool(
          tool,
          { filename: "b.xlsx", contentBase64: Buffer.alloc(4096, 7).toString("base64") },
          fixture.resolver,
          tiny,
        ),
      /exceeds/iu,
    );
  } finally {
    fixture.cleanup();
  }
});

/* --------------------------- workflow and gates -------------------------- */

test("the full local workflow maps onto the service and never leaks prompt text", async () => {
  const fixture = harness();
  try {
    const uploaded = (await fixture.call("upload_workbook", {
      filename: "benchmark.xlsx",
      contentBase64: WORKBOOK.toString("base64"),
    })) as { workbookId: string };

    const inspected = await fixture.call("inspect_workbook", {
      workbookId: uploaded.workbookId,
      targetDomain: "totalimageworks.com",
    });
    const plan = (await fixture.call("create_run_plan", {
      workbookId: uploaded.workbookId,
      targetHostname: "totalimageworks.com",
    })) as {
      planId: string;
      revision: number;
      planHash: string;
      plannedRows: readonly Record<string, unknown>[];
      proposedPilot: Record<string, unknown>;
    };

    assert.equal(typeof plan.proposedPilot, "object");
    assert.deepEqual(
      plan.proposedPilot,
      plan.plannedRows[0],
      "a repeated pilot reference must be serialized as data, not mistaken for a cycle",
    );

    const approved = (await fixture.call("approve_run_plan", {
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.planHash,
    })) as { status: string; pilotApprovalRequired: boolean };
    assert.equal(approved.status, "APPROVED");
    assert.equal(approved.pilotApprovalRequired, true);

    const readiness = (await fixture.call("check_readiness", {})) as { taskScope: string };
    assert.equal(readiness.taskScope, "FULL");

    const pilot = (await fixture.call("start_pilot", {
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.planHash,
      idempotencyKey: "key-pilot-0001",
    })) as { jobId: string; state: string };
    assert.equal(pilot.state, "QUEUED");

    // Nothing anywhere in the exchange contains a prompt.
    const everything = JSON.stringify([inspected, plan, approved, readiness, pilot]);
    for (const prompt of PROMPTS) {
      assert.ok(!everything.includes(prompt), "a response exposed prompt text");
    }
  } finally {
    fixture.cleanup();
  }
});

test("a stale plan hash is refused, and duplicate identical approvals are safe", async () => {
  const fixture = harness();
  try {
    const uploaded = (await fixture.call("upload_workbook", {
      filename: "benchmark.xlsx",
      contentBase64: WORKBOOK.toString("base64"),
    })) as { workbookId: string };
    const plan = (await fixture.call("create_run_plan", {
      workbookId: uploaded.workbookId,
      targetHostname: "totalimageworks.com",
    })) as { planId: string; revision: number; planHash: string };

    await assert.rejects(
      () =>
        fixture.call("approve_run_plan", {
          planId: plan.planId,
          revision: plan.revision,
          planHash: "0".repeat(64),
        }),
      /changed|does not match/iu,
    );

    const first = await fixture.call("approve_run_plan", {
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.planHash,
    });
    const second = await fixture.call("approve_run_plan", {
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.planHash,
    });
    assert.deepEqual(first, second, "an identical approval repeats safely");
  } finally {
    fixture.cleanup();
  }
});

test("pilot approval is refused for a job that has not completed", async () => {
  const fixture = harness();
  try {
    const uploaded = (await fixture.call("upload_workbook", {
      filename: "benchmark.xlsx",
      contentBase64: WORKBOOK.toString("base64"),
    })) as { workbookId: string };
    const plan = (await fixture.call("create_run_plan", {
      workbookId: uploaded.workbookId,
      targetHostname: "totalimageworks.com",
    })) as { planId: string; revision: number; planHash: string };
    await fixture.call("approve_run_plan", {
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.planHash,
    });
    const pilot = (await fixture.call("start_pilot", {
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.planHash,
      idempotencyKey: "key-pilot-0001",
    })) as { jobId: string };

    // No worker exists, so the job is still QUEUED and cannot be approved.
    await assert.rejects(
      () =>
        fixture.call("approve_pilot", {
          planId: plan.planId,
          revision: plan.revision,
          planHash: plan.planHash,
          pilotJobId: pilot.jobId,
        }),
      /cannot be approved|only a completed pilot/iu,
    );

    // And production stays gated.
    await assert.rejects(
      () =>
        fixture.call("start_batch", {
          planId: plan.planId,
          revision: plan.revision,
          planHash: plan.planHash,
          idempotencyKey: "key-batch-0001",
        }),
      /pilot approval/iu,
    );
  } finally {
    fixture.cleanup();
  }
});

test("a replayed idempotency key returns the original job", async () => {
  const fixture = harness();
  try {
    const uploaded = (await fixture.call("upload_workbook", {
      filename: "benchmark.xlsx",
      contentBase64: WORKBOOK.toString("base64"),
    })) as { workbookId: string };
    const plan = (await fixture.call("create_run_plan", {
      workbookId: uploaded.workbookId,
      targetHostname: "totalimageworks.com",
    })) as { planId: string; revision: number; planHash: string };
    await fixture.call("approve_run_plan", {
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.planHash,
    });
    const request = {
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.planHash,
      idempotencyKey: "key-pilot-0001",
    };
    const first = (await fixture.call("start_pilot", request)) as Record<string, unknown>;
    const replay = (await fixture.call("start_pilot", request)) as Record<string, unknown>;
    assert.equal(replay.jobId, first.jobId);
    assert.equal(replay.deduplicated, true);
  } finally {
    fixture.cleanup();
  }
});

/* --------------------------------- status -------------------------------- */

test("status reports a queued job as unclaimed and never as executed", async () => {
  const fixture = harness();
  try {
    const uploaded = (await fixture.call("upload_workbook", {
      filename: "benchmark.xlsx",
      contentBase64: WORKBOOK.toString("base64"),
    })) as { workbookId: string };
    const plan = (await fixture.call("create_run_plan", {
      workbookId: uploaded.workbookId,
      targetHostname: "totalimageworks.com",
    })) as { planId: string; revision: number; planHash: string };
    await fixture.call("approve_run_plan", {
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.planHash,
    });
    const pilot = (await fixture.call("start_pilot", {
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.planHash,
      idempotencyKey: "key-pilot-0001",
    })) as { jobId: string };

    const status = (await fixture.call("get_run_status", { jobId: pilot.jobId })) as {
      state: string;
      stateReason?: string;
      executions: {
        executionKey: string;
        row: number;
        rowId?: string;
        platform: string;
        state: string;
        completedStages: unknown[];
        nextStage?: string;
      }[];
      outputs: unknown[];
    };
    assert.equal(status.state, "QUEUED");
    assert.match(String(status.stateReason), /no worker|has not been claimed/iu);
    assert.equal(status.executions.length, 1);
    assert.deepEqual(status.executions[0], {
      executionKey: status.executions[0]!.executionKey,
      row: 2,
      rowId: "P1",
      platform: "chatgpt",
      state: "QUEUED",
      completedStages: [],
      nextStage: "READY",
    });
    assert.deepEqual(status.outputs, []);
  } finally {
    fixture.cleanup();
  }
});

test("an unknown job and an unknown output are reported as not found", async () => {
  const fixture = harness();
  try {
    await assert.rejects(
      () => fixture.call("get_run_status", { jobId: "job-missing" }),
      /Unknown job/iu,
    );
    await assert.rejects(
      () => fixture.call("download_output", { jobId: "job-missing", outputId: "out-missing" }),
      /Unknown job/iu,
    );
  } finally {
    fixture.cleanup();
  }
});

/* --------------------------- errors and sanitizing ------------------------ */

test("an unexpected failure is sanitized to a correlation ID", () => {
  const recorded: string[] = [];
  const mapped = mapError(new Error("C:/WDS/Seo-playwright/profiles/user/main/secret cookie=abc"), {
    record: (id) => recorded.push(id),
  });

  assert.equal(mapped.category, "INTERNAL_ERROR");
  assert.ok(mapped.correlationId !== undefined);
  assert.equal(recorded[0], mapped.correlationId, "the detail is logged server-side only");
  // The message carries no path, no cookie and no stack.
  assert.ok(!mapped.message.includes("C:/"));
  assert.ok(!mapped.message.toLowerCase().includes("cookie"));
  assert.ok(!/\bat\s+\w+/u.test(mapped.message));
});

test("known application failures keep a safe, actionable category and code", () => {
  const cases = [
    ["FORBIDDEN_SCOPE", "FORBIDDEN"],
    ["UNKNOWN_WORKBOOK", "NOT_FOUND"],
    ["APPROVAL_STALE", "PRECONDITION_FAILED"],
    ["SCOPE_DEPENDENCY_UNAVAILABLE", "NOT_READY"],
    ["PILOT_NOT_APPROVED", "PRECONDITION_FAILED"],
  ] as const;
  for (const [code, category] of cases) {
    const mapped = mapError(new SeoAutomationError(code, "safe operator-facing message"));
    assert.equal(mapped.category, category, `${code} should map to ${category}`);
    assert.equal(mapped.code, code);
    assert.equal(mapped.correlationId, undefined, "expected failures need no correlation ID");
    assert.equal(mapped.message, "safe operator-facing message");
  }
});
