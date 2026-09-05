import type { Blocker, BlockerCode, BlockerDisposition } from "../domain/blockers.js";
import type {
  StageArtifactDraft,
  StageExecutionContext,
  StageExecutionResult,
  StageExecutor,
} from "../domain/execution.js";
import type { ExecutionStage } from "../domain/stages.js";
import { BrowserSessionLostError } from "../browser/contracts.js";

export type MockPlatformScenario =
  | { readonly type: "SUCCESS" }
  | { readonly type: "TIMEOUT"; readonly stage: ExecutionStage }
  | {
      readonly type: "BROWSER_CRASH";
      readonly stage: ExecutionStage;
      readonly submissionMayHaveOccurred?: boolean;
    }
  | { readonly type: "DUPLICATE_RESPONSE"; readonly stage: ExecutionStage }
  | { readonly type: "MISSING_ARTIFACT"; readonly stage: ExecutionStage }
  | { readonly type: "SECURITY_BLOCKER"; readonly stage: ExecutionStage }
  | { readonly type: "RETRY_ONCE"; readonly stage: ExecutionStage };

function blocker(code: BlockerCode, disposition: BlockerDisposition, safeMessage: string): Blocker {
  return { code, disposition, observedAt: new Date().toISOString(), safeMessage };
}

function artifactFor(context: StageExecutionContext): StageArtifactDraft {
  const kindByStage: Record<ExecutionStage, StageArtifactDraft["kind"]> = {
    READY: "diagnostic",
    SUBMISSION_ARMED: "submission-observation",
    SUBMITTED: "submission-observation",
    ANSWER_STABLE: "completion-trace",
    SOURCES_SETTLED: "completion-trace",
    EXTRACTED: "extraction",
    CLASSIFIED: "classification",
    CAPTURED: "evidence",
    UPLOADED: "upload-receipt",
    SHARE_URL: "upload-receipt",
    WRITTEN: "workbook-write-plan",
    VERIFIED: "read-back-report",
  };
  return {
    kind: kindByStage[context.stage],
    logicalName: `${context.executionKey}-${context.stage.toLowerCase().replaceAll("_", "-")}.json`,
    contentType: "application/json",
    data: JSON.stringify({
      schemaVersion: "1",
      executionKey: context.executionKey,
      stage: context.stage,
      attempt: context.attempt,
    }),
  };
}

export class MockPlatformAdapter implements StageExecutor {
  public readonly platform = "chatgpt" as const;
  public readonly calls: StageExecutionContext[] = [];
  private readonly attempts = new Map<ExecutionStage, number>();

  public constructor(private readonly scenario: MockPlatformScenario = { type: "SUCCESS" }) {}

  public executeStage(context: StageExecutionContext): Promise<StageExecutionResult> {
    this.calls.push(context);
    const attempts = (this.attempts.get(context.stage) ?? 0) + 1;
    this.attempts.set(context.stage, attempts);
    if (this.scenario.type !== "SUCCESS" && this.scenario.stage === context.stage) {
      switch (this.scenario.type) {
        case "TIMEOUT":
          return Promise.resolve({
            outcome: "BLOCKED",
            blocker: blocker("RESPONSE_TIMEOUT", "HUMAN_CLEARABLE", "mock response timeout"),
          });
        case "BROWSER_CRASH":
          if (attempts === 1) {
            throw new BrowserSessionLostError(this.scenario.submissionMayHaveOccurred ?? false);
          }
          break;
        case "DUPLICATE_RESPONSE":
          return Promise.resolve({
            outcome: "BLOCKED",
            blocker: blocker(
              "CONTAMINATED_DUPLICATE_SUBMISSION",
              "TERMINAL",
              "mock duplicate response",
            ),
          });
        case "MISSING_ARTIFACT":
          return Promise.resolve({ outcome: "SUCCESS" });
        case "SECURITY_BLOCKER":
          return Promise.resolve({
            outcome: "BLOCKED",
            blocker: blocker(
              "BLOCKED_SECURITY_CHALLENGE",
              "HUMAN_CLEARABLE",
              "mock security blocker",
            ),
          });
        case "RETRY_ONCE":
          if (attempts === 1) {
            return Promise.resolve({
              outcome: "RETRYABLE_FAILURE",
              blocker: blocker("UI_CONTRACT_CHANGED", "SAME_STAGE_RETRY", "mock retry evidence"),
            });
          }
          break;
      }
    }
    return Promise.resolve({ outcome: "SUCCESS", artifact: artifactFor(context) });
  }
}
