import type { ArtifactKind, ArtifactReference } from "./artifacts.js";
import type { Blocker } from "./blockers.js";
import type { CheckpointEvent } from "./checkpoints.js";
import type { ExecutionSpec, Platform } from "./run-plan.js";
import type { ExecutionStage, StageDisposition, StageState } from "./stages.js";
import type { SubmissionSafetyState } from "./submission.js";

export type ExecutionStatus =
  | "INITIALIZED"
  | "RUNNING"
  | "RETRY_PENDING"
  | "OPERATOR_REVIEW"
  | "BLOCKED"
  | "FAILED"
  | "COMPLETED";

export interface ExecutionState {
  readonly executionKey: string;
  readonly status: ExecutionStatus;
  readonly stages: readonly StageState[];
  readonly nextStage?: ExecutionStage;
  readonly lastBlocker?: Blocker;
  /**
   * The stage `lastBlocker` was raised at.
   *
   * Carried because a blocker code alone does not say whether retrying is safe:
   * the same code means "nothing was written" from one stage and "a copy exists
   * in an unknown state" from another.
   */
  readonly lastBlockedStage?: ExecutionStage;
  readonly submissionState: SubmissionSafetyState;
}

export interface StageArtifactDraft {
  readonly kind: ArtifactKind;
  readonly logicalName: string;
  readonly contentType: string;
  readonly data: string | Uint8Array;
}

/**
 * A failing stage may carry evidence too.
 *
 * Only SUCCESS could return an artifact, which is backwards for diagnosis: a
 * stage that stopped for review is exactly when the observation is most worth
 * having. A Gemini submission that reported an unknown effect wrote nothing at
 * all, so there was no record of what the adapter actually saw. Evidence on a
 * failure path is best-effort and never changes the verdict.
 */
export type StageExecutionResult =
  | { readonly outcome: "SUCCESS"; readonly artifact?: StageArtifactDraft }
  | {
      readonly outcome: "RETRYABLE_FAILURE";
      readonly blocker: Blocker;
      readonly artifact?: StageArtifactDraft;
    }
  | {
      readonly outcome: "BLOCKED";
      readonly blocker: Blocker;
      readonly artifact?: StageArtifactDraft;
    }
  | {
      readonly outcome: "REVIEW_REQUIRED";
      readonly blocker: Blocker;
      readonly artifact?: StageArtifactDraft;
    };

export interface StageExecutionContext {
  readonly runId: string;
  readonly executionKey: string;
  readonly browserSessionId: string;
  readonly spec: ExecutionSpec;
  readonly stage: ExecutionStage;
  readonly attempt: number;
  /**
   * Durable artifacts this run has already produced.
   *
   * Post-capture stages turn stored evidence into workbook values, so they need
   * to read what earlier stages wrote. It is optional because the platform
   * adapters neither need nor read it; a post-capture stage treats its absence
   * as missing evidence and stops for review rather than proceeding without it.
   */
  readonly priorArtifacts?: readonly ArtifactReference[];
  /**
   * The conversation this execution is known to have created, recovered from
   * its own durable submission record.
   *
   * A resume replays the stages that navigated to the conversation instead of
   * executing them, so a fresh browser session is not on it -- and a capture
   * that reloads whatever page is open captures the wrong thing, or nothing.
   * The URL is read by the application layer, which owns artifacts; adapters
   * receive it already read and validated as an HTTPS address, and remain
   * responsible for deciding whether it is a conversation of *their* platform.
   */
  readonly recoveredConversationUrl?: string;
}

export interface StageExecutor {
  /** The platform this executor drives, so a mis-dispatch is a type error rather than a silent wrong-adapter run. */
  readonly platform: Platform;
  executeStage(context: StageExecutionContext): Promise<StageExecutionResult>;
}

export interface ExecutionResult {
  readonly runId: string;
  readonly executionKey: string;
  readonly status: ExecutionStatus;
  readonly state: ExecutionState;
  readonly artifacts: readonly ArtifactReference[];
  readonly checkpointEvents: readonly CheckpointEvent[];
}

export interface PlannedStage {
  readonly stage: ExecutionStage;
  readonly disposition: Extract<StageDisposition, "PENDING" | "NOT_REQUIRED">;
}
