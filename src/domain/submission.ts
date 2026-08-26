import type { CheckpointEvent } from "./checkpoints.js";

export type SubmissionSafetyState =
  | "NOT_ARMED"
  | "SUBMISSION_ARMED"
  | "SUBMITTED"
  | "EXTRACTED"
  | "CAPTURED"
  | "COMPLETED"
  | "AMBIGUOUS"
  | "RECOVERY_REVIEW";

export type SubmissionRecoveryMatch =
  "ZERO_MATCHES" | "ONE_MATCH" | "DUPLICATE_MATCHES" | "AMBIGUOUS" | "SESSION_UNAVAILABLE";

export interface SubmissionRecoveryResult {
  readonly match: SubmissionRecoveryMatch;
  readonly observedAt: string;
  readonly observationHash?: string;
  readonly reason: string;
}

export function deriveSubmissionSafetyState(
  events: readonly CheckpointEvent[],
  executionComplete: boolean,
): SubmissionSafetyState {
  const completedStages = new Set(
    events.filter((event) => event.disposition === "COMPLETED").map((event) => event.stage),
  );
  let latestSubmissionCompletion = -1;
  let latestRecoveryBlocker: CheckpointEvent | undefined;
  for (const event of events) {
    if (event.disposition === "COMPLETED" && event.stage === "SUBMITTED") {
      latestSubmissionCompletion = event.sequence;
    }
    const eventBlocker = event.blocker;
    if (
      event.disposition === "BLOCKED" &&
      eventBlocker !== undefined &&
      (eventBlocker.code === "SUBMISSION_REVIEW" ||
        eventBlocker.code === "CONTAMINATED_DUPLICATE_SUBMISSION")
    ) {
      latestRecoveryBlocker = event;
    }
  }
  if (
    latestRecoveryBlocker !== undefined &&
    latestRecoveryBlocker.sequence > latestSubmissionCompletion
  ) {
    if (latestRecoveryBlocker.blocker?.code === "SUBMISSION_REVIEW") return "RECOVERY_REVIEW";
    return "AMBIGUOUS";
  }
  if (executionComplete) return "COMPLETED";
  if (completedStages.has("CAPTURED")) return "CAPTURED";
  if (completedStages.has("EXTRACTED")) return "EXTRACTED";
  if (completedStages.has("SUBMITTED")) return "SUBMITTED";
  if (completedStages.has("SUBMISSION_ARMED")) return "SUBMISSION_ARMED";
  return "NOT_ARMED";
}
