import type {
  StageExecutionContext,
  StageExecutionResult,
  StageExecutor,
} from "../../domain/execution.js";
import type { Platform } from "../../domain/run-plan.js";
import type { ExecutionStage } from "../../domain/stages.js";
import type { ClassificationStageExecutor } from "./classification-stage.js";
import type { EvidenceUploadStageExecutor } from "./evidence-upload-stage.js";
import type { WorkbookStageExecutor } from "./workbook-stage.js";

/** Stages the platform adapter owns: everything that touches the AI platform. */
export const PLATFORM_STAGES: readonly ExecutionStage[] = Object.freeze([
  "READY",
  "SUBMISSION_ARMED",
  "SUBMITTED",
  "ANSWER_STABLE",
  "SOURCES_SETTLED",
  "EXTRACTED",
  "CAPTURED",
]);

export interface CompositeStageExecutorDependencies {
  /** The existing, unmodified platform adapter. It remains the only browser engine for the platform. */
  readonly platformAdapter: StageExecutor;
  readonly classification: ClassificationStageExecutor;
  readonly evidence: EvidenceUploadStageExecutor;
  readonly workbook: WorkbookStageExecutor;
}

/**
 * Routes each stage to the executor that owns it.
 *
 * The platform adapter is passed through untouched for every stage it already
 * implements, so ChatGPT, Gemini and Perplexity navigation, submission,
 * completion, extraction and capture behave exactly as before. The post-capture
 * stages are application-layer work that never opens a platform page at all --
 * which is what guarantees that a failure after CAPTURED has no path back to
 * submission.
 */
export class CompositeStageExecutor implements StageExecutor {
  public readonly platform: Platform;

  public constructor(private readonly dependencies: CompositeStageExecutorDependencies) {
    this.platform = dependencies.platformAdapter.platform;
  }

  public executeStage(context: StageExecutionContext): Promise<StageExecutionResult> {
    switch (context.stage) {
      case "READY":
      case "SUBMISSION_ARMED":
      case "SUBMITTED":
      case "ANSWER_STABLE":
      case "SOURCES_SETTLED":
      case "EXTRACTED":
      case "CAPTURED":
        return this.dependencies.platformAdapter.executeStage(context);
      case "CLASSIFIED":
        return this.dependencies.classification.execute(context);
      case "UPLOADED":
        return this.dependencies.evidence.upload(context);
      case "SHARE_URL":
        return this.dependencies.evidence.shareUrl(context);
      case "WRITTEN":
        return this.dependencies.workbook.write(context);
      case "VERIFIED":
        return this.dependencies.workbook.verify(context);
    }
  }
}
