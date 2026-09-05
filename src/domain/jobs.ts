import type { ExecutionStage } from "./stages.js";
import type { Platform } from "./run-plan.js";

/**
 * Lifecycle of one queued unit of browser work.
 *
 * The two non-terminal stop states are distinct on purpose, because they need
 * different things from a human:
 *
 * - `WAITING_FOR_OPERATOR` means the run cannot proceed until someone acts on
 *   the workstation -- a sign-in, a CAPTCHA, a consent screen, an unavailable
 *   browser. Nobody remote can clear it.
 * - `REVIEW_REQUIRED` means the run stopped because its evidence was ambiguous
 *   -- an unestablishable submission, a duplicate turn, a failed capture. A
 *   human must decide what happened before anything else may run.
 *
 * Collapsing them would lose exactly the distinction that decides whether a
 * prompt may ever be sent again.
 */
export const JOB_STATES = Object.freeze([
  "QUEUED",
  "STARTING",
  "RUNNING",
  "WAITING_FOR_OPERATOR",
  "REVIEW_REQUIRED",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
] as const);

export type JobState = (typeof JOB_STATES)[number];

export const TERMINAL_JOB_STATES: readonly JobState[] = Object.freeze([
  "COMPLETED",
  "FAILED",
  "CANCELLED",
]);

export function isTerminalJobState(state: JobState): boolean {
  return TERMINAL_JOB_STATES.includes(state);
}

/**
 * Legal state transitions.
 *
 * A terminal state has no successors: a completed or cancelled job is never
 * revived, because reviving one would detach the job from the checkpoint history
 * that justified its outcome. Resuming produces a new job that replays from the
 * existing checkpoints instead.
 */
const TRANSITIONS: Readonly<Record<JobState, readonly JobState[]>> = Object.freeze({
  QUEUED: Object.freeze(["STARTING", "CANCELLED", "FAILED"] as const),
  // REVIEW_REQUIRED is reachable from STARTING because validation happens while
  // starting: a plan that changed, a workbook that moved, or a batch whose pilot
  // approval is gone are all discovered before RUNNING, and each needs a human
  // rather than a failure. Nothing has executed at that point.
  STARTING: Object.freeze([
    "RUNNING",
    "WAITING_FOR_OPERATOR",
    "REVIEW_REQUIRED",
    "FAILED",
    "CANCELLED",
  ] as const),
  RUNNING: Object.freeze([
    "RUNNING",
    "WAITING_FOR_OPERATOR",
    "REVIEW_REQUIRED",
    "COMPLETED",
    "FAILED",
    "CANCELLED",
  ] as const),
  WAITING_FOR_OPERATOR: Object.freeze(["CANCELLED", "FAILED"] as const),
  REVIEW_REQUIRED: Object.freeze(["CANCELLED", "FAILED"] as const),
  COMPLETED: Object.freeze([] as const),
  FAILED: Object.freeze([] as const),
  CANCELLED: Object.freeze([] as const),
});

export function canTransition(from: JobState, to: JobState): boolean {
  return TRANSITIONS[from].includes(to);
}

export type JobKind = "PILOT" | "BATCH" | "RESUME";

/** Sanitized per-execution progress. Carries no prompt text and no page content. */
export interface JobExecutionProgress {
  readonly executionKey: string;
  readonly row: number;
  readonly rowId?: string;
  readonly platform: Platform;
  readonly state: JobState;
  readonly completedStages: readonly ExecutionStage[];
  readonly nextStage?: ExecutionStage;
  /** Approved blocker code plus its safe message. Never a raw error or DOM excerpt. */
  readonly blockerCode?: string;
  readonly blockerMessage?: string;
}

export interface JobRecord {
  readonly schemaVersion: "1";
  readonly jobId: string;
  readonly clientId: string;
  readonly workspaceId: string;
  readonly kind: JobKind;
  readonly state: JobState;
  readonly planId: string;
  readonly revision: number;
  /** Binds the queued work to the exact approved plan, per ARCHITECTURE.md 16.1. */
  readonly planHash: string;
  readonly workbookId: string;
  readonly workbookFingerprint: string;
  /** Profiles this job will lease. At most one active job may hold any of them. */
  readonly profileIds: readonly string[];
  readonly executionKeys: readonly string[];
  readonly idempotencyKey: string;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  /** Populated when the job resumes an earlier one. */
  readonly resumesJobId?: string;
  readonly stateReason?: string;
}
