import type { JobExecutionProgress, JobKind, JobRecord, JobState } from "../domain/jobs.js";

export interface EnqueueJobInput {
  readonly clientId: string;
  readonly workspaceId: string;
  readonly kind: JobKind;
  readonly planId: string;
  readonly revision: number;
  readonly planHash: string;
  readonly workbookId: string;
  readonly workbookFingerprint: string;
  readonly profileIds: readonly string[];
  readonly executionKeys: readonly string[];
  readonly idempotencyKey: string;
  readonly createdBy: string;
  readonly resumesJobId?: string;
}

export interface EnqueueJobResult {
  readonly job: JobRecord;
  /**
   * True when an existing job was returned rather than a new one created.
   *
   * The caller needs to know: a replayed enqueue must report the original job
   * rather than claim to have started a second run of the same approved plan.
   */
  readonly deduplicated: boolean;
}

export interface JobProgressSnapshot {
  readonly job: JobRecord;
  readonly executions: readonly JobExecutionProgress[];
  /** Durable execution tallies, so status survives a restart of either process. */
  readonly counts?: JobExecutionCounts;
  /** Where the run currently is, when that is safe to state. */
  readonly current?: JobCurrentPosition;
  readonly cancellationRequested?: boolean;
  /**
   * Why a job was recovered after a worker died.
   *
   * Carried as metadata rather than as a new job state: the eight states are the
   * caller-visible contract, and recovery is a reason a job is in
   * REVIEW_REQUIRED, not a different thing to be in.
   */
  readonly recoveryReason?: string;
}

export interface JobExecutionCounts {
  readonly total: number;
  readonly completed: number;
  readonly reviewRequired: number;
  readonly failed: number;
}

export interface JobCurrentPosition {
  readonly row?: number;
  readonly platform?: string;
  readonly stage: string;
}

/**
 * The application's view of the queue.
 *
 * Defined as a port so the service can be tested without a database and without
 * a browser, and so the worker process can be swapped without touching any
 * caller. Implementations own durability and the concurrency rules; the service
 * owns approval and authorization.
 */
export interface JobQueue {
  /**
   * Enqueues work, or returns the existing job for a replayed idempotency key.
   *
   * Deduplication is keyed on (clientId, workspaceId, idempotencyKey) and the
   * stored job additionally records the plan hash it was created for, so a key
   * replayed against a different plan is a conflict rather than a silent match.
   */
  enqueue(input: EnqueueJobInput): EnqueueJobResult;

  /** Tenant-scoped read. Returns undefined for another tenant's job. */
  get(clientId: string, workspaceId: string, jobId: string): JobRecord | undefined;

  /** Sanitized progress for status reporting. */
  progress(clientId: string, workspaceId: string, jobId: string): JobProgressSnapshot | undefined;

  /** Jobs in a non-terminal state for this tenant, newest first. */
  listActive(clientId: string, workspaceId: string): readonly JobRecord[];

  /**
   * Non-terminal jobs across every tenant.
   *
   * Optional on the port because a fake queue in a unit test has no reason to
   * implement it. Production refuses to start without it: a public endpoint
   * whose global queue ceiling cannot be evaluated is an unbounded one, so its
   * absence fails closed at startup rather than silently disabling the limit.
   */
  countActiveGlobally?(): number;

  /**
   * Requests cancellation.
   *
   * Cancellation is a request, never a kill: a job that has already armed or
   * sent a submission must reach a safe boundary before it stops, so the worker
   * observes the request between stages rather than being interrupted.
   */
  requestCancellation(clientId: string, workspaceId: string, jobId: string): JobRecord | undefined;
}

export class JobQueueError extends Error {
  public constructor(
    public readonly code:
      | "IDEMPOTENCY_KEY_CONFLICT"
      | "PROFILE_BUSY"
      | "CONCURRENCY_LIMIT"
      | "UNKNOWN_JOB"
      | "ILLEGAL_TRANSITION",
    message: string,
  ) {
    super(message);
    this.name = "JobQueueError";
  }
}

export function describeJobState(state: JobState): string {
  switch (state) {
    case "QUEUED":
      return "Accepted and waiting for the worker; no browser has been opened.";
    case "STARTING":
      return "Acquiring the workstation and profile leases.";
    case "RUNNING":
      return "Executing approved stages on the worker's browser.";
    case "WAITING_FOR_OPERATOR":
      return "Stopped for an action only a human at the worker can take, such as a sign-in or a consent screen. It cannot be cleared remotely.";
    case "REVIEW_REQUIRED":
      return "Stopped because the evidence was ambiguous. A human must decide what happened before this work continues; the prompt is never resubmitted automatically.";
    case "COMPLETED":
      return "Every required stage completed.";
    case "FAILED":
      return "Stopped on an unrecoverable condition.";
    case "CANCELLED":
      return "Cancelled at a safe stage boundary.";
  }
}
