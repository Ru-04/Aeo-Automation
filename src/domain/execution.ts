import type { ArtifactKind, ArtifactReference } from "./artifacts.js";
import type { Blocker } from "./blockers.js";
import type { CheckpointEvent } from "./checkpoints.js";
import type { ExecutionSpec } from "./run-plan.js";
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
  readonly submissionState: SubmissionSafetyState;
}

export interface StageArtifactDraft {
  readonly kind: ArtifactKind;
  readonly logicalName: string;
  readonly contentType: string;
  readonly data: string | Uint8Array;
}

export type StageExecutionResult =
  | { readonly outcome: "SUCCESS"; readonly artifact?: StageArtifactDraft }
  | { readonly outcome: "RETRYABLE_FAILURE"; readonly blocker: Blocker }
  | { readonly outcome: "BLOCKED"; readonly blocker: Blocker }
  | { readonly outcome: "REVIEW_REQUIRED"; readonly blocker: Blocker };

export interface StageExecutionContext {
  readonly runId: string;
  readonly executionKey: string;
  readonly browserSessionId: string;
  readonly spec: ExecutionSpec;
  readonly stage: ExecutionStage;
  readonly attempt: number;
}

export interface StageExecutor {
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
