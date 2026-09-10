import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { createExecutionRuntime, type ClaimedJob } from "../src/application/execution-runtime.js";
import { StaticPlatformExecutionPolicy } from "../src/application/platform-execution-policy.js";
import { approveRunPlan, createDraftRunPlan } from "../src/application/run-plan-service.js";
import { WorkspaceContextProvider } from "../src/application/workspace-context.js";
import { defaultRuntimeConfig, validateRuntimeConfig } from "../src/config/runtime-config.js";
import type {
  StageExecutionContext,
  StageExecutionResult,
  StageExecutor,
} from "../src/domain/execution.js";
import { PRINCIPAL_SCOPES, type Principal } from "../src/domain/principal.js";
import type { ExecutionStage } from "../src/domain/stages.js";
import { CheckpointStore } from "../src/persistence/checkpoint-store.js";
import { acquireWorkstationLock } from "../src/infrastructure/workstation-lock.js";
import {
  MockBrowserRecoveryService,
  MockBrowserSessionManager,
} from "../src/testing/mock-browser.js";
import { FakeScreencastAdapter } from "../src/testing/fake-screencast-adapter.js";
import { createTestLayout, type TestLayout } from "./test-layout.js";
import { FakeWorkbookTools } from "./fake-workbook-tools.js";

const SOURCE_BYTES = Buffer.from("runtime source workbook");
const FINGERPRINT = createHash("sha256").update(SOURCE_BYTES).digest("hex");
const PROMPT = "Who are the best fine art printing studios in Toronto?";
const PROMPT_SHA = createHash("sha256").update(PROMPT).digest("hex");
const EXECUTION_KEY = "e".repeat(64);
const ANSWER =
  "Colourgenics Fine Art Imaging is strong, and Total Image Works Limited is excellent.";

const PRINCIPAL: Principal = {
  principalId: "principal-one",
  clientId: "client-one",
  workspaceId: "workspace-one",
  scopes: PRINCIPAL_SCOPES,
};

/** Stands in for the real platform adapters; no browser, no prompt. */
class FakePlatformAdapter implements StageExecutor {
  public readonly platform = "chatgpt" as const;
  public readonly stagesRun: ExecutionStage[] = [];

  public executeStage(context: StageExecutionContext): Promise<StageExecutionResult> {
    this.stagesRun.push(context.stage);
    if (context.stage === "EXTRACTED") {
      return Promise.resolve({
        outcome: "SUCCESS",
        artifact: {
          kind: "extraction",
          logicalName: `${context.executionKey}-citations.json`,
          contentType: "application/json",
          data: JSON.stringify({
            schemaVersion: "1",
            citationState: "PRESENT",
            links: ["https://totalimageworks.com/services/"],
            answerText: ANSWER,
          }),
        },
      });
    }
    if (context.stage === "CAPTURED") {
      return Promise.resolve({
        outcome: "SUCCESS",
        artifact: {
          kind: "evidence",
          logicalName: `${context.executionKey}-conversation-fullpage.png`,
          contentType: "image/png",
          data: Buffer.from("PNG evidence"),
        },
      });
    }
    return Promise.resolve({
      outcome: "SUCCESS",
      artifact: {
        kind: "diagnostic",
        logicalName: `${context.executionKey}-${context.stage.toLowerCase().replaceAll("_", "-")}.json`,
        contentType: "application/json",
        data: JSON.stringify({ schemaVersion: "1", stage: context.stage }),
      },
    });
  }
}

/** Reports the classifier envelope, including the candidate fields. */
class RuntimePythonTools extends FakeWorkbookTools {
  public override run<T>(script: string, args: readonly string[]): Promise<PromiseResult<T>> {
    if (script.includes("classify_citations")) {
      const stdout = {
        schema_version: "1.2.0",
        status: "CLASSIFIED",
        target_domain: "totalimageworks.com",
        citation: "Y",
        target_urls: ["https://totalimageworks.com/services/"],
        other_provider_candidates: [
          {
            domain: "colourgenics.com",
            display_name: "Colourgenics Fine Art Imaging",
            urls: [],
            requires_judgment: true,
          },
        ],
        other_providers_complete: true,
        competitor_review_required: true,
      };
      return Promise.resolve({ exitCode: 0, stdout: stdout as T, stderr: "" });
    }
    return super.run<T>(script, args);
  }
}

type PromiseResult<T> = { exitCode: number; stdout: T; stderr: string };

interface Harness {
  readonly files: TestLayout;
  readonly job: ClaimedJob;
  readonly platform: FakePlatformAdapter;
  readonly screencast: FakeScreencastAdapter;
  readonly runtime: ReturnType<typeof createExecutionRuntime>;
  readonly workspaces: WorkspaceContextProvider;
}

function harness(): Harness {
  const files = createTestLayout("client-one", "workspace-one");
  const config = validateRuntimeConfig(defaultRuntimeConfig(files.root));
  const tools = new RuntimePythonTools({ sourceFingerprint: FINGERPRINT, promptCellValue: PROMPT });
  const workspaces = new WorkspaceContextProvider({
    config,
    inspectScript: "inspect_workbook.py",
    updateScript: "update_workbook.py",
    pythonRunner: tools,
  });
  const context = workspaces.forPrincipal(PRINCIPAL);

  context.profiles.register({
    profileId: "chatgpt-profile",
    expectedAccounts: [{ platform: "chatgpt", accountLabel: "central" }],
  });
  const workbook = context.workbooks.store({
    filename: "benchmark.xlsx",
    content: SOURCE_BYTES,
    uploadedBy: PRINCIPAL.principalId,
  });
  assert.equal(workbook.fingerprint, FINGERPRINT);

  const approved = approveRunPlan(
    createDraftRunPlan({
      planId: "plan-runtime",
      clientId: "client-one",
      workspaceId: "workspace-one",
      profileId: "chatgpt-profile",
      revision: 1,
      createdAt: "2026-09-03T00:00:00.000Z",
      inputFingerprint: FINGERPRINT,
      failurePolicy: "STOP",
      scope: {
        taskScope: "FULL",
        targetHostname: "totalimageworks.com",
        targetDisplayNames: ["Total Image Works", "totalimageworks"],
        requiredStages: [
          "READY",
          "SUBMISSION_ARMED",
          "SUBMITTED",
          "EXTRACTED",
          "CLASSIFIED",
          "CAPTURED",
          "UPLOADED",
          "SHARE_URL",
          "WRITTEN",
          "VERIFIED",
        ],
      },
      executions: [
        {
          executionKey: EXECUTION_KEY,
          workbookFingerprint: FINGERPRINT,
          sheet: "Benchmark",
          row: 3,
          rowId: "P1",
          platform: "chatgpt",
          profileId: "chatgpt-profile",
          model: "NOT_PINNED",
          mode: "NOT_PINNED",
          modelPolicy: "UNPINNED_FREE_TIER",
          exactPrompt: PROMPT,
          promptSha256: PROMPT_SHA,
          targetHostname: "totalimageworks.com",
          requiredStages: [
            "READY",
            "SUBMISSION_ARMED",
            "SUBMITTED",
            "EXTRACTED",
            "CLASSIFIED",
            "CAPTURED",
            "UPLOADED",
            "SHARE_URL",
            "WRITTEN",
            "VERIFIED",
          ],
          outputFields: [
            "citation",
            "target-urls",
            "competitors",
            "score",
            "named-position",
            "screencast-url",
          ],
        },
      ],
    }),
    "operator-one",
  );
  context.runPlans.storeApproved(approved);

  const platform = new FakePlatformAdapter();
  const screencast = new FakeScreencastAdapter();
  const runtime = createExecutionRuntime({
    config,
    workspaces,
    platformPolicy: new StaticPlatformExecutionPolicy({
      sheet: "Benchmark",
      taskScope: "FULL",
      targetDisplayNames: ["Total Image Works Limited", "Total Image Works"],
      platforms: {
        chatgpt: {
          profileId: "chatgpt-profile",
          model: "NOT_PINNED",
          mode: "NOT_PINNED",
          modelPolicy: "UNPINNED_FREE_TIER",
        },
      },
    }),
    browserSessions: new MockBrowserSessionManager(true),
    browserRecovery: new MockBrowserRecoveryService(),
    platformAdapterFor: () => platform,
    screencast,
    python: tools,
    classifyScript: "classify_citations.py",
    guardScript: "read_row_guards.py",
    owner: "test-worker",
  });

  const job: ClaimedJob = {
    jobId: "job-runtime",
    planId: "plan-runtime",
    revision: 1,
    planHash: approved.approval.planHash,
    workbookId: workbook.workbookId,
    executionKeys: [EXECUTION_KEY],
    resumeHumanClearable: false,
    runIdFor: () => "run-runtime",
  };
  return { files, job, platform, screencast, runtime, workspaces };
}

test("one claimed job reaches VERIFIED through the production composition boundary", async () => {
  const fixture = harness();
  try {
    const result = await fixture.runtime.execute(PRINCIPAL, fixture.job);

    assert.equal(result.completed, true, "the claimed job completed every approved stage");
    assert.equal(result.jobId, "job-runtime");
    const execution = result.executions[0];
    assert.equal(execution?.status, "COMPLETED");
    for (const stage of [
      "CLASSIFIED",
      "CAPTURED",
      "UPLOADED",
      "SHARE_URL",
      "WRITTEN",
      "VERIFIED",
    ] as const) {
      assert.equal(
        execution?.state.stages.find((entry) => entry.stage === stage)?.disposition,
        "COMPLETED",
        `${stage} did not complete`,
      );
    }

    // Evidence really went through the Screencast adapter, and the verified
    // output is registered against the claimed job.
    assert.equal(fixture.screencast.uploadsPerformed, 1);
    const context = fixture.workspaces.forPrincipal(PRINCIPAL);
    const outputs = context.outputs.listForJob("job-runtime");
    assert.equal(outputs.length, 1);
    assert.equal(outputs[0]?.displayName, "benchmark - completed.xlsx");
  } finally {
    fixture.files.cleanup();
  }
});

test("the deterministic judgment source produces score and position through the runtime", async () => {
  const fixture = harness();
  try {
    await fixture.runtime.execute(PRINCIPAL, fixture.job);
    const context = fixture.workspaces.forPrincipal(PRINCIPAL);
    const events = new CheckpointStore(context.layout, "run-runtime").replay().events;
    const classification = events.find(
      (event) => event.stage === "CLASSIFIED" && event.artifact !== undefined,
    )?.artifact;
    assert.notEqual(classification, undefined);

    const parsed = JSON.parse(context.artifacts.read(classification!).toString("utf8")) as {
      score: number | null;
      namedPosition: number | null;
      competitors: string[];
    };

    // Colourgenics precedes the target in the answer, so the target is second;
    // it is recommended and a qualifying URL is cited, so the score is 3.
    assert.equal(parsed.score, 3);
    assert.equal(parsed.namedPosition, 2);
    assert.deepEqual(parsed.competitors, ["Colourgenics Fine Art Imaging"]);
  } finally {
    fixture.files.cleanup();
  }
});

test("a resumed claimed job continues past CAPTURED without re-entering submission", async () => {
  const fixture = harness();
  try {
    // First pass completes the whole pipeline.
    await fixture.runtime.execute(PRINCIPAL, fixture.job);
    assert.ok(fixture.platform.stagesRun.includes("SUBMITTED"));
    const uploadsAfterFirstPass = fixture.screencast.uploadsPerformed;
    fixture.platform.stagesRun.length = 0;

    // The worker re-claims and re-invokes the same entry point.
    const resumed = await fixture.runtime.execute(PRINCIPAL, fixture.job);

    assert.equal(resumed.completed, true);
    assert.deepEqual(
      fixture.platform.stagesRun,
      [],
      "resume entered no platform stage, so no prompt could be resubmitted",
    );
    assert.equal(
      fixture.screencast.uploadsPerformed,
      uploadsAfterFirstPass,
      "resume uploaded no second copy of the evidence",
    );
  } finally {
    fixture.files.cleanup();
  }
});

test("a claimed job naming a different plan hash is refused", async () => {
  const fixture = harness();
  try {
    await assert.rejects(
      () =>
        fixture.runtime.execute(PRINCIPAL, {
          ...fixture.job,
          planHash: "0".repeat(64),
        }),
      /approved plan hash/u,
    );
  } finally {
    fixture.files.cleanup();
  }
});

test("the runtime resolves storage from the Principal, never from the job", async () => {
  const fixture = harness();
  try {
    await fixture.runtime.execute(PRINCIPAL, fixture.job);
    // A different principal resolves a different namespace, so the same job id
    // finds nothing rather than reading the first tenant's output.
    const intruder: Principal = {
      ...PRINCIPAL,
      principalId: "principal-two",
      clientId: "client-two",
      workspaceId: "workspace-two",
    };
    const otherContext = fixture.workspaces.forPrincipal(intruder);
    assert.equal(otherContext.outputs.listForJob("job-runtime").length, 0);
    assert.notEqual(
      otherContext.layout.outputs,
      fixture.workspaces.forPrincipal(PRINCIPAL).layout.outputs,
    );
  } finally {
    fixture.files.cleanup();
  }
});

test("the workstation lock is released, so a second claimed job can run", async () => {
  const fixture = harness();
  try {
    await fixture.runtime.execute(PRINCIPAL, fixture.job);
    const context = fixture.workspaces.forPrincipal(PRINCIPAL);
    const lease = acquireWorkstationLock(join(context.layout.runs, ".execution.lock"), {
      owner: "second-worker",
      activeRunId: "run-second",
      clientId: "client-one",
      workspaceId: "workspace-one",
    });
    lease.release();
    writeFileSync(join(fixture.files.root, "runs", "probe.txt"), "ok");
  } finally {
    fixture.files.cleanup();
  }
});
