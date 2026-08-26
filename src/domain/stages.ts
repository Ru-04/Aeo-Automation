export const EXECUTION_STAGES = [
  "READY",
  "SUBMISSION_ARMED",
  "SUBMITTED",
  "ANSWER_STABLE",
  "SOURCES_SETTLED",
  "EXTRACTED",
  "CLASSIFIED",
  "CAPTURED",
  "UPLOADED",
  "SHARE_URL",
  "WRITTEN",
  "VERIFIED",
] as const;

export type ExecutionStage = (typeof EXECUTION_STAGES)[number];
export type StageDisposition = "PENDING" | "COMPLETED" | "NOT_REQUIRED" | "BLOCKED";

export interface StageState {
  readonly stage: ExecutionStage;
  readonly disposition: StageDisposition;
  readonly artifactId?: string;
}
