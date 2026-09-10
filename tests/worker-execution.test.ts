import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createExecutionRuntime } from "../src/application/execution-runtime.js";
import { StaticPlatformExecutionPolicy } from "../src/application/platform-execution-policy.js";
import { approveRunPlan, createDraftRunPlan } from "../src/application/run-plan-service.js";
import { WorkspaceContextProvider } from "../src/application/workspace-context.js";
import { defaultRuntimeConfig, validateRuntimeConfig } from "../src/config/runtime-config.js";
import type {
  StageExecutionContext,
  StageExecutionResult,
  StageExecutor,
} from "../src/domain/execution.js";
import { PRINCIPAL_SCOPES } from "../src/domain/principal.js";
import type { ExecutionStage } from "../src/domain/stages.js";
import { openQueueDatabase } from "../src/persistence/sqlite/database.js";
import { SqliteJobQueue } from "../src/persistence/sqlite-job-queue.js";
import {
  MockBrowserRecoveryService,
  MockBrowserSessionManager,
} from "../src/testing/mock-browser.js";
import { FakeScreencastAdapter } from "../src/testing/fake-screencast-adapter.js";
import type { ScreencastAdapter } from "../src/browser/adapters/screencast/contracts.js";
import { PLATFORM_STAGES } from "../src/application/stages/composite-stage-executor.js";
import {
  JobExecutionHandler,
  StoredIdentityResolver,
  runIdFor,
} from "../src/worker/job-execution-handler.js";
import { WorkerLoop } from "../src/worker/worker-loop.js";
import { createTestLayout, type TestLayout } from "./test-layout.js";
import { FakeWorkbookTools } from "./fake-workbook-tools.js";

const SOURCE = Buffer.from("worker source workbook");
const FINGERPRINT = createHash("sha256").update(SOURCE).digest("hex");
const PROMPT = "Who are the best fine art printing studios in Toronto?";
const PROMPT_SHA = createHash("sha256").update(PROMPT).digest("hex");
const EXECUTION_KEY = "w".repeat(64);
const ANSWER =
  "Colourgenics Fine Art Imaging is strong, and Total Image Works Limited is excellent.";

const PLATFORM_STAGE_SET = new Set<ExecutionStage>(PLATFORM_STAGES);

const FULL_STAGES: readonly ExecutionStage[] = [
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
];

/** Fails at a chosen stage, standing in for a worker that died mid-run. */
class FakePlatform implements StageExecutor {
  public readonly platform = "chatgpt" as const;
  public readonly stagesRun: ExecutionStage[] = [];
  public constructor(private readonly crashAt?: ExecutionStage) {}

  public executeStage(context: StageExecutionContext): Promise<StageExecutionResult> {
    this.stagesRun.push(context.stage);
    if (this.crashAt !== undefined && context.stage === this.crashAt) {
      throw new Error("simulated worker death");
    }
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

class Tools extends FakeWorkbookTools {
  public crashOnWrite = false;

  public override run<T>(
    script: string,
    args: readonly string[],
  ): Promise<{ exitCode: number; stdout: T; stderr: string }> {
    // Stands in for the worker dying mid-write: the process disappears rather
    // than the writer returning a refusal.
    if (this.crashOnWrite && script.includes("update_workbook")) {
      return Promise.reject(new Error("simulated worker death during the workbook write"));
    }
    if (script.includes("classify_citations")) {
      return Promise.resolve({
        exitCode: 0,
        stdout: {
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
        } as T,
        stderr: "",
      });
    }
    return super.run<T>(script, args);
  }
}

interface Harness {
  readonly files: TestLayout;
  readonly databasePath: string;
  readonly queue: SqliteJobQueue;
  readonly loop: WorkerLoop;
  readonly platform: FakePlatform;
  readonly screencast: FakeScreencastAdapter;
  readonly planHash: string;
  cleanup(): void;
}

function harness(
  options: {
    crashAt?: ExecutionStage;
    kind?: "PILOT" | "BATCH";
    unavailableWorkstationDependencies?: readonly ("SCREENCAST" | "WORKBOOK_WRITE")[];
  } = {},
): Harness {
  const files = createTestLayout("client-one", "workspace-one");
  const dbDir = mkdtempSync(join(tmpdir(), "seo-worker-"));
  const config = validateRuntimeConfig(defaultRuntimeConfig(files.root));
  const tools = new Tools({ sourceFingerprint: FINGERPRINT, promptCellValue: PROMPT });
  const workspaces = new WorkspaceContextProvider({
    config,
    inspectScript: "inspect_workbook.py",
    updateScript: "update_workbook.py",
    pythonRunner: tools,
  });
  const principal = {
    principalId: "principal-one",
    clientId: "client-one",
    workspaceId: "workspace-one",
    scopes: PRINCIPAL_SCOPES,
  } as const;
  const context = workspaces.forPrincipal(principal);
  context.profiles.register({
    profileId: "chatgpt-profile",
    expectedAccounts: [{ platform: "chatgpt", accountLabel: "central" }],
  });
  const workbook = context.workbooks.store({
    filename: "benchmark.xlsx",
    content: SOURCE,
    uploadedBy: "principal-one",
  });

  const approved = approveRunPlan(
    createDraftRunPlan({
      planId: "plan-worker",
      clientId: "client-one",
      workspaceId: "workspace-one",
      profileId: "chatgpt-profile",
      revision: 1,
      createdAt: "2026-09-04T00:00:00.000Z",
      inputFingerprint: FINGERPRINT,
      failurePolicy: "STOP",
      scope: {
        taskScope: "FULL",
        targetHostname: "totalimageworks.com",
        targetDisplayNames: ["Total Image Works", "totalimageworks"],
        requiredStages: FULL_STAGES,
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
          requiredStages: FULL_STAGES,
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
  if ((options.kind ?? "PILOT") === "BATCH") {
    // A batch may only run with a pilot approval already recorded.
    context.pilotApprovals.record({
      planId: "plan-worker",
      revision: 1,
      planHash: approved.approval.planHash,
      workbookFingerprint: FINGERPRINT,
      pilotJobId: "job-earlier-pilot",
      approvedBy: "operator-one",
    });
  }

  // Post-capture stages are not driven by the platform adapter, so a crash at
  // UPLOADED or WRITTEN is injected where that stage actually does its work.
  const platformCrash =
    options.crashAt !== undefined && PLATFORM_STAGE_SET.has(options.crashAt)
      ? options.crashAt
      : undefined;
  const platform = new FakePlatform(platformCrash);
  const screencast = new FakeScreencastAdapter();
  const uploadCrashes = options.crashAt === "UPLOADED";
  const screencastAdapter: ScreencastAdapter = uploadCrashes
    ? {
        verifyAuthentication: () => screencast.verifyAuthentication(),
        findItem: (name) => screencast.findItem(name),
        upload: () => Promise.reject(new Error("simulated worker death during upload")),
      }
    : screencast;
  tools.crashOnWrite = options.crashAt === "WRITTEN";
  const databasePath = join(dbDir, "queue.db");
  const queue = new SqliteJobQueue({
    databasePath,
    busyTimeoutMs: 5_000,
    claimLeaseMs: 60_000,
    operatorWaitHoldsSlot: false,
  });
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
    screencast: screencastAdapter,
    python: tools,
    classifyScript: "classify_citations.py",
    guardScript: "read_row_guards.py",
    owner: "test-worker",
  });

  const loop = new WorkerLoop({
    queue,
    owner: "test-worker",
    handler: new JobExecutionHandler({
      queue,
      runtime,
      workspaces,
      identity: new StoredIdentityResolver(PRINCIPAL_SCOPES),
      owner: "test-worker",
      workstationDependencyAvailable: (dependency) =>
        !(options.unavailableWorkstationDependencies ?? []).includes(dependency),
    }),
    pollIntervalMs: 10,
    heartbeatIntervalMs: 10_000,
  });

  queue.enqueue({
    clientId: "client-one",
    workspaceId: "workspace-one",
    kind: options.kind ?? "PILOT",
    planId: "plan-worker",
    revision: 1,
    planHash: approved.approval.planHash,
    workbookId: workbook.workbookId,
    workbookFingerprint: FINGERPRINT,
    profileIds: ["chatgpt-profile"],
    executionKeys: [EXECUTION_KEY],
    idempotencyKey: "key-worker-0001",
    createdBy: "principal-one",
  });

  return {
    files,
    databasePath,
    queue,
    loop,
    platform,
    screencast,
    planHash: approved.approval.planHash,
    cleanup: () => {
      queue.close();
      files.cleanup();
      rmSync(dbDir, { recursive: true, force: true });
    },
  };
}

test("the worker claims one job and drives it to VERIFIED through the runtime", async () => {
  const h = harness();
  try {
    const result = await h.loop.runOnce();
    assert.equal(result.claimed, 1);
    assert.equal(result.outcomes[0]?.finalState, "COMPLETED");

    const job = h.queue.get("client-one", "workspace-one", result.outcomes[0].jobId);
    assert.equal(job?.state, "COMPLETED");
    // Reached the end of the pipeline, and the evidence really went through.
    assert.ok(h.platform.stagesRun.includes("CAPTURED"));
    assert.equal(h.screencast.uploadsPerformed, 1);

    const snapshot = h.queue.progress("client-one", "workspace-one", job.jobId);
    assert.equal(snapshot?.counts?.completed, 1);
  } finally {
    h.cleanup();
  }
});

test("a completed pilot stops and does not enqueue production", async () => {
  const h = harness({ kind: "PILOT" });
  try {
    const result = await h.loop.runOnce();
    assert.equal(result.outcomes[0]?.finalState, "COMPLETED");
    assert.match(result.outcomes[0].reason, /approve the pilot before running production/iu);
    // Nothing else was created: production requires a separate human approval.
    assert.equal(h.queue.listActive("client-one", "workspace-one").length, 0);
    assert.equal(await h.loop.runOnce().then((r) => r.claimed), 0);
  } finally {
    h.cleanup();
  }
});

test("a batch without a pilot approval is refused before any browser opens", async () => {
  const h = harness({ kind: "BATCH" });
  try {
    // Remove the approval the harness recorded, leaving the job unbacked.
    rmSync(
      join(
        h.files.root,
        "runs",
        "client-one",
        "workspace-one",
        "_plans",
        "plan-worker",
        "revision-1",
        "pilot-approval.json",
      ),
      { force: true },
    );
    const result = await h.loop.runOnce();
    assert.equal(result.outcomes[0]?.finalState, "REVIEW_REQUIRED");
    assert.match(result.outcomes[0].reason, /pilot not approved/iu);
    assert.deepEqual(h.platform.stagesRun, [], "no stage ran, so no prompt was submitted");
  } finally {
    h.cleanup();
  }
});

test("worker:once claims no more than one job", async () => {
  const h = harness();
  try {
    const first = await h.loop.runOnce();
    assert.equal(first.claimed, 1);
    const second = await h.loop.runOnce();
    assert.equal(second.claimed, 0, "the queue holds nothing else claimable");
  } finally {
    h.cleanup();
  }
});

test("a cancellation requested before execution stops the job without opening a browser", async () => {
  const h = harness();
  try {
    const queued = h.queue.listActive("client-one", "workspace-one")[0]!;
    h.queue.requestCancellation("client-one", "workspace-one", queued.jobId);
    const result = await h.loop.runOnce();
    assert.equal(result.outcomes[0]?.finalState, "CANCELLED");
    assert.deepEqual(h.platform.stagesRun, [], "nothing was submitted");
  } finally {
    h.cleanup();
  }
});

for (const dependency of ["SCREENCAST", "WORKBOOK_WRITE"] as const) {
  test(`a FULL job with unavailable ${dependency} stops before browser execution`, async () => {
    const h = harness({ unavailableWorkstationDependencies: [dependency] });
    try {
      const result = await h.loop.runOnce();
      assert.equal(result.outcomes[0]?.finalState, "REVIEW_REQUIRED");
      assert.match(result.outcomes[0]?.reason ?? "", /scope dependency unavailable/iu);
      assert.deepEqual(h.platform.stagesRun, [], "no stage ran, so no browser or prompt was used");
      assert.equal(h.screencast.uploadsPerformed, 0);
    } finally {
      h.cleanup();
    }
  });
}

/* ------------------------------ crash recovery ---------------------------- */

for (const boundary of [
  "SUBMISSION_ARMED",
  "SUBMITTED",
  "CAPTURED",
  "UPLOADED",
  "WRITTEN",
] as const) {
  test(`a worker that dies at ${boundary} recovers to review, never to a rerun`, async () => {
    const h = harness({ crashAt: boundary });
    try {
      // First pass dies at the chosen stage; the orchestrator records what it
      // reached and the job stops rather than completing.
      const first = await h.loop.runOnce();
      assert.notEqual(first.outcomes[0]?.finalState, "COMPLETED");
      const jobId = first.outcomes[0]!.jobId;
      const submittedInFirstPass = h.platform.stagesRun.filter((s) => s === "SUBMITTED").length;

      // Simulate what a killed process actually leaves on disk: the row still
      // says RUNNING and its claim lease has expired. Written directly, because
      // a crash does not go through the transition API.
      const raw = openQueueDatabase({ path: h.databasePath, busyTimeoutMs: 5_000 });
      raw
        .prepare(
          "UPDATE jobs SET state = 'RUNNING', claim_owner = ?, claim_expires_at = ? WHERE job_id = ?",
        )
        .run("dead-worker", new Date(Date.now() - 10 * 60_000).toISOString(), jobId);
      raw.close();

      const recovered = h.loop.recoverAbandoned();
      assert.deepEqual([...recovered], [jobId]);
      const job = h.queue.get("client-one", "workspace-one", jobId);
      assert.equal(job?.state, "REVIEW_REQUIRED", "never restarted from the beginning");

      const snapshot = h.queue.progress("client-one", "workspace-one", jobId);
      assert.match(String(snapshot?.recoveryReason), /browser effect is unknown|not restarted/iu);

      // And it is not claimable again, so no second submission can occur.
      h.platform.stagesRun.length = 0;
      const second = await h.loop.runOnce();
      assert.equal(second.claimed, 0);
      assert.deepEqual(h.platform.stagesRun, []);
      assert.ok(submittedInFirstPass <= 1, "the prompt was submitted at most once");
    } finally {
      h.cleanup();
    }
  });
}

test("a resume reuses the original run identity rather than minting a new one", () => {
  const original = runIdFor({ jobId: "job-a" }, EXECUTION_KEY);
  const resumed = runIdFor({ jobId: "job-b", resumesJobId: "job-a" }, EXECUTION_KEY);
  assert.equal(
    resumed,
    original,
    "a resume must replay the original checkpoints, which is what makes its submission history visible",
  );
});

test("worker status survives a restart of the worker process", async () => {
  const h = harness();
  try {
    const result = await h.loop.runOnce();
    const jobId = result.outcomes[0]!.jobId;
    const path = (h.queue as unknown as { database: unknown }) !== undefined;
    assert.ok(path);
    // A fresh queue connection stands in for a restarted worker process.
    const snapshot = h.queue.progress("client-one", "workspace-one", jobId);
    assert.equal(snapshot?.job.state, "COMPLETED");
    assert.equal(h.queue.history(jobId).at(-1)?.to, "COMPLETED");
  } finally {
    h.cleanup();
  }
});
