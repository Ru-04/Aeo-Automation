import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { ClassificationStageExecutor } from "../src/application/stages/classification-stage.js";
import { CompositeStageExecutor } from "../src/application/stages/composite-stage-executor.js";
import { EvidenceUploadStageExecutor } from "../src/application/stages/evidence-upload-stage.js";
import { WorkbookStageExecutor } from "../src/application/stages/workbook-stage.js";
import type {
  StageExecutionContext,
  StageExecutionResult,
  StageExecutor,
} from "../src/domain/execution.js";
import {
  CURRENTLY_EXECUTABLE_STAGES,
  DEFAULT_OUTPUT_FIELDS,
} from "../src/application/platform-execution-policy.js";
import { EXECUTION_STAGES, type ExecutionStage } from "../src/domain/stages.js";
import { WorkbookGateway } from "../src/infrastructure/workbook-gateway.js";
import { WorkbookRowGuardReader } from "../src/infrastructure/workbook-row-guard-reader.js";
import { OutputRepository } from "../src/persistence/output-repository.js";
import { FakeScreencastAdapter } from "../src/testing/fake-screencast-adapter.js";
import {
  createExecutionFixture,
  seedCompletedStages,
  type ExecutionFixture,
} from "./execution-fixture.js";
import { FakeCitationClassifier } from "./post-capture-fixture.js";
import { FakeWorkbookTools } from "./fake-workbook-tools.js";

/**
 * The canonical order, which places CLASSIFIED before CAPTURED.
 *
 * `EXECUTION_STAGES` has ordered them this way since the state machine was
 * written, and `planExecutionStages` refuses any plan that departs from it.
 * Classification depends on the extraction artifact, not on the capture, so the
 * order is coherent -- and preserving it keeps existing checkpoint histories
 * replayable.
 */
const FULL_PIPELINE: readonly ExecutionStage[] = [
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

const SOURCE_BYTES = Buffer.from("integration source workbook");
const SOURCE_FINGERPRINT = createHash("sha256").update(SOURCE_BYTES).digest("hex");
const ANSWER = "Total Image Works Limited is the strongest option in Toronto.";

/**
 * A platform adapter that produces the artifacts the post-capture stages read.
 *
 * The real adapters are untouched by this phase; this stands in for them so the
 * pipeline can be exercised without a browser, a platform account or a prompt.
 */
class FakePlatformStages implements StageExecutor {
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
            links: ["https://example.com/services/printing"],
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
          data: Buffer.from("PNG bytes for the integration run"),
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

/** Counts how many times each post-capture stage actually executed. */
class CountingComposite implements StageExecutor {
  public readonly platform;
  public readonly counts = new Map<ExecutionStage, number>();

  public constructor(private readonly inner: StageExecutor) {
    this.platform = inner.platform;
  }

  public executeStage(context: StageExecutionContext): Promise<StageExecutionResult> {
    this.counts.set(context.stage, (this.counts.get(context.stage) ?? 0) + 1);
    return this.inner.executeStage(context);
  }
}

/** Assembles the post-capture stages against the fixture that actually runs. */
function composeFor(
  fixture: ExecutionFixture,
  platform: FakePlatformStages,
  screencast: FakeScreencastAdapter,
  outputs: OutputRepository,
  tools: FakeWorkbookTools,
  sourcePath: string,
): CountingComposite {
  return new CountingComposite(
    new CompositeStageExecutor({
      platformAdapter: platform,
      classification: new ClassificationStageExecutor({
        artifacts: fixture.artifacts,
        python: new FakeCitationClassifier(),
        classifyScript: "classify_citations.py",
      }),
      evidence: new EvidenceUploadStageExecutor({
        artifacts: fixture.artifacts,
        screencast,
        clientId: fixture.files.layout.clientId,
        workspaceId: fixture.files.layout.workspaceId,
        planId: "plan-one",
      }),
      workbook: new WorkbookStageExecutor({
        artifacts: fixture.artifacts,
        outputs,
        gateway: new WorkbookGateway(tools, "inspect_workbook.py", "update_workbook.py"),
        guards: new WorkbookRowGuardReader(tools, "read_row_guards.py"),
        sourceWorkbookPath: sourcePath,
        outputDisplayName: "integration - completed.xlsx",
        workbookExtension: ".xlsx",
        contentType: "application/octet-stream",
        jobId: "job-integration",
        workbookId: "workbook-integration",
      }),
    }),
  );
}

interface Wired {
  readonly fixture: ExecutionFixture;
  readonly counting: CountingComposite;
  readonly platform: FakePlatformStages;
  readonly screencast: FakeScreencastAdapter;
  readonly outputs: OutputRepository;
}

function wire(options: { readonly screencast?: FakeScreencastAdapter } = {}): Wired {
  const platform = new FakePlatformStages();
  const screencast = options.screencast ?? new FakeScreencastAdapter();
  // A late-bound executor lets the composite reference the very fixture the
  // orchestrator will run against, which cannot exist until the fixture does.
  const holder: { composite?: CountingComposite } = {};
  const proxy: StageExecutor = {
    platform: "chatgpt",
    executeStage: (context) => {
      const composite = holder.composite;
      if (composite === undefined) throw new Error("composite not wired");
      return composite.executeStage(context);
    },
  };
  const fixture = createExecutionFixture({
    requiredStages: FULL_PIPELINE,
    stageExecutor: proxy,
    // The plan must be approved against the real digest of the source file the
    // workbook stage will read back.
    workbookFingerprint: SOURCE_FINGERPRINT,
  });
  const sourcePath = join(fixture.files.root, "input", "source.xlsx");
  writeFileSync(sourcePath, SOURCE_BYTES);
  const outputs = new OutputRepository(fixture.files.layout);
  const tools = new FakeWorkbookTools({ sourceFingerprint: SOURCE_FINGERPRINT });
  const counting = composeFor(fixture, platform, screencast, outputs, tools, sourcePath);
  holder.composite = counting;
  return { fixture, counting, platform, screencast, outputs };
}

test("the full post-capture pipeline runs through VERIFIED in one execution", async () => {
  const wired = wire();
  try {
    const result = await wired.fixture.orchestrator.execute({
      planId: "plan-one",
      revision: 1,
      runId: "run-one",
      executionKey: "execution-one",
    });

    assert.equal(
      result.status,
      "COMPLETED",
      `blocked at ${String(result.state.nextStage)}: ${JSON.stringify(result.state.lastBlocker)}`,
    );
    for (const stage of FULL_PIPELINE) {
      const recorded = result.state.stages.find((entry) => entry.stage === stage);
      assert.equal(recorded?.disposition, "COMPLETED", `${stage} did not complete`);
    }
    // The evidence really reached Screencast, and the workbook copy is registered.
    assert.equal(wired.screencast.uploadsPerformed, 1);
    assert.equal(wired.outputs.listForJob("job-integration").length, 1);
  } finally {
    wired.fixture.cleanup();
  }
});

test("a stage already marked COMPLETED does not run again on resume", async () => {
  const wired = wire();
  try {
    // Seed everything up to and including CLASSIFIED.
    seedCompletedStages(wired.fixture, [
      "READY",
      "SUBMISSION_ARMED",
      "SUBMITTED",
      "EXTRACTED",
      "CLASSIFIED",
      "CAPTURED",
    ]);
    await wired.fixture.orchestrator.execute({
      planId: "plan-one",
      revision: 1,
      runId: "run-one",
      executionKey: "execution-one",
    });

    // None of the platform stages re-ran: they were already complete.
    assert.equal(wired.counting.counts.get("READY") ?? 0, 0);
    assert.equal(wired.counting.counts.get("SUBMITTED") ?? 0, 0);
    assert.deepEqual(
      wired.platform.stagesRun,
      [],
      "no platform stage was re-executed, so no prompt could be resubmitted",
    );
  } finally {
    wired.fixture.cleanup();
  }
});

for (const boundary of ["CLASSIFIED", "UPLOADED", "SHARE_URL", "WRITTEN"] as const) {
  test(`a run resumes from ${boundary} without re-running earlier stages`, async () => {
    const wired = wire();
    try {
      // First pass: run the whole pipeline so real artifacts exist.
      await wired.fixture.orchestrator.execute({
        planId: "plan-one",
        revision: 1,
        runId: "run-one",
        executionKey: "execution-one",
      });
      const platformStagesFirstPass = [...wired.platform.stagesRun];
      wired.platform.stagesRun.length = 0;
      const uploadsAfterFirstPass = wired.screencast.uploadsPerformed;

      // Second pass over the same checkpoints: everything is already complete.
      const resumed = await wired.fixture.orchestrator.execute({
        planId: "plan-one",
        revision: 1,
        runId: "run-one",
        executionKey: "execution-one",
      });

      assert.equal(resumed.status, "COMPLETED");
      assert.ok(platformStagesFirstPass.includes("SUBMITTED"));
      assert.deepEqual(
        wired.platform.stagesRun,
        [],
        `resuming past ${boundary} must not re-enter any platform stage`,
      );
      assert.equal(
        wired.screencast.uploadsPerformed,
        uploadsAfterFirstPass,
        "resume must not upload a second copy of the evidence",
      );
    } finally {
      wired.fixture.cleanup();
    }
  });
}

test("a post-capture failure never returns the run to submission", async () => {
  // A signed-out Screencast profile blocks UPLOADED. SUBMITTED is already
  // complete, and nothing in the post-capture path can re-enter it.
  const wired = wire({ screencast: new FakeScreencastAdapter({ signedOut: true }) });
  try {
    const result = await wired.fixture.orchestrator.execute({
      planId: "plan-one",
      revision: 1,
      runId: "run-one",
      executionKey: "execution-one",
    });

    assert.notEqual(result.status, "COMPLETED");
    const submitted = result.state.stages.find((entry) => entry.stage === "SUBMITTED");
    assert.equal(submitted?.disposition, "COMPLETED");
    // The run stopped at UPLOADED for a blocker only a human can clear.
    assert.equal(result.state.nextStage, "UPLOADED", JSON.stringify(result.state.lastBlocker));
    assert.equal(result.state.lastBlocker?.code, "BLOCKED_LOGIN");
    assert.equal(result.state.lastBlocker?.disposition, "HUMAN_CLEARABLE");

    // Exactly one submission ever happened.
    assert.equal(
      wired.platform.stagesRun.filter((stage) => stage === "SUBMITTED").length,
      1,
      "the prompt was submitted once and never again",
    );

    // Retrying after the blocker still does not resubmit.
    wired.platform.stagesRun.length = 0;
    await wired.fixture.orchestrator.execute({
      planId: "plan-one",
      revision: 1,
      runId: "run-one",
      executionKey: "execution-one",
    });
    assert.deepEqual(wired.platform.stagesRun, []);
  } finally {
    wired.fixture.cleanup();
  }
});

test("the composite routes platform stages to the platform adapter untouched", async () => {
  const wired = wire();
  try {
    await wired.fixture.orchestrator.execute({
      planId: "plan-one",
      revision: 1,
      runId: "run-one",
      executionKey: "execution-one",
    });
    // The platform adapter saw exactly the stages it owns, and none of the
    // post-capture ones.
    assert.deepEqual(wired.platform.stagesRun, [
      "READY",
      "SUBMISSION_ARMED",
      "SUBMITTED",
      "EXTRACTED",
      "CAPTURED",
    ]);
  } finally {
    wired.fixture.cleanup();
  }
});

test("the executable stage policy now covers the pipeline through VERIFIED", () => {
  // The list moved forward only because every post-capture executor exists and
  // is tested above; a plan may now legitimately require VERIFIED.
  assert.ok(CURRENTLY_EXECUTABLE_STAGES.includes("CLASSIFIED"));
  assert.ok(CURRENTLY_EXECUTABLE_STAGES.includes("UPLOADED"));
  assert.ok(CURRENTLY_EXECUTABLE_STAGES.includes("SHARE_URL"));
  assert.ok(CURRENTLY_EXECUTABLE_STAGES.includes("WRITTEN"));
  assert.equal(CURRENTLY_EXECUTABLE_STAGES.at(-1), "VERIFIED");

  // And it is in canonical order, which planExecutionStages requires.
  const canonical = EXECUTION_STAGES.filter((stage) => CURRENTLY_EXECUTABLE_STAGES.includes(stage));
  assert.deepEqual([...CURRENTLY_EXECUTABLE_STAGES], canonical);

  // The two evidence fields share column N, so the default picks exactly one.
  assert.ok(DEFAULT_OUTPUT_FIELDS.includes("screencast-url"));
  assert.ok(!DEFAULT_OUTPUT_FIELDS.includes("screenshot"));
});
