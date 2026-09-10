import { randomUUID } from "node:crypto";

import type {
  EnqueueJobInput,
  EnqueueJobResult,
  JobProgressSnapshot,
  JobQueue,
} from "../application/job-queue.js";
import { JobQueueError } from "../application/job-queue.js";
import {
  canTransition,
  isTerminalJobState,
  type JobRecord,
  type JobState,
} from "../domain/jobs.js";
import type { Platform } from "../domain/run-plan.js";
import type { ExecutionStage } from "../domain/stages.js";
import { migrateQueueDatabase, openQueueDatabase, type SqliteDatabase } from "./sqlite/database.js";

/**
 * The worker's view of the queue.
 *
 * Kept separate from `JobQueue` so the MCP transport, which is constructed with
 * a `JobQueue`, has no way to claim, transition or complete a job. The two roles
 * genuinely differ: the transport accepts work, the worker performs it.
 */
export interface ClaimableJobQueue extends JobQueue {
  /**
   * Atomically claims the single global execution slot, or returns undefined.
   *
   * One job runs at a time across every process. The claim, the slot check and
   * the state change all happen inside one `BEGIN IMMEDIATE` transaction, so two
   * workers racing cannot both win.
   */
  claimNext(owner: string, now?: Date): ClaimedJobRecord | undefined;
  /** Extends a live claim so a long stage is not mistaken for an abandoned one. */
  renewClaim(jobId: string, owner: string, now?: Date): boolean;
  transition(input: TransitionInput): JobRecord;
  updateProgress(jobId: string, progress: JobProgressUpdate): void;
  /** Returns jobs whose claim lease expired, for conservative recovery. */
  findAbandoned(now?: Date): readonly JobRecord[];
  /** Moves an abandoned job to a state a human or a resume can act on. */
  recoverAbandoned(jobId: string, reason: string, now?: Date): JobRecord;
  isCancellationRequested(jobId: string): boolean;
  /**
   * Finalizes cancellation for jobs no worker is executing.
   *
   * `requestCancellation` records a request and leaves the state change to the
   * worker, because a job mid-submission must reach a safe boundary first. But
   * `claimNext` only ever considers QUEUED rows, so a request recorded against a
   * job resting in WAITING_FOR_OPERATOR or REVIEW_REQUIRED was never observed by
   * anything: the job stayed non-terminal for ever and kept counting towards
   * readiness. This is the observer those two states never had, and it covers
   * them only -- every other state already has one.
   */
  finalizeCancellations(now?: Date): readonly JobRecord[];
  close(): void;
}

export interface ClaimedJobRecord extends JobRecord {
  readonly claimOwner: string;
  readonly claimExpiresAt: string;
}

export interface TransitionInput {
  readonly jobId: string;
  readonly to: JobState;
  /** Operator-safe text. Never a stack trace, path or page content. */
  readonly reason?: string;
  readonly actor: string;
  readonly now?: Date;
}

export interface JobProgressUpdate {
  readonly totalExecutions?: number;
  readonly completedExecutions?: number;
  readonly reviewExecutions?: number;
  readonly failedExecutions?: number;
  readonly currentRow?: number | null;
  readonly currentPlatform?: Platform | null;
  readonly currentStage?: ExecutionStage | null;
}

export interface SqliteJobQueueOptions {
  readonly databasePath: string;
  readonly busyTimeoutMs: number;
  readonly claimLeaseMs: number;
  /** Whether a job waiting on a human keeps the single execution slot. */
  readonly operatorWaitHoldsSlot: boolean;
  readonly open?: (path: string) => SqliteDatabase;
}

interface JobRow {
  readonly job_id: string;
  readonly client_id: string;
  readonly workspace_id: string;
  readonly kind: string;
  readonly state: string;
  readonly plan_id: string;
  readonly revision: number;
  readonly plan_hash: string;
  readonly workbook_id: string;
  readonly workbook_fingerprint: string;
  readonly profile_ids: string;
  readonly execution_keys: string;
  readonly idempotency_key: string;
  readonly created_by: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly started_at: string | null;
  readonly finished_at: string | null;
  readonly resumes_job_id: string | null;
  readonly state_reason: string | null;
  readonly cancellation_requested: number;
  readonly recovery_reason: string | null;
  readonly claim_owner: string | null;
  readonly claim_expires_at: string | null;
  readonly total_executions: number;
  readonly completed_executions: number;
  readonly review_executions: number;
  readonly failed_executions: number;
  readonly current_row: number | null;
  readonly current_platform: string | null;
  readonly current_stage: string | null;
}

/** States that occupy the single global execution slot. */
const ACTIVE_STATES: readonly JobState[] = Object.freeze(["STARTING", "RUNNING"]);

function toRecord(row: JobRow): JobRecord {
  return Object.freeze({
    schemaVersion: "1" as const,
    jobId: row.job_id,
    clientId: row.client_id,
    workspaceId: row.workspace_id,
    kind: row.kind as JobRecord["kind"],
    state: row.state as JobState,
    planId: row.plan_id,
    revision: row.revision,
    planHash: row.plan_hash,
    workbookId: row.workbook_id,
    workbookFingerprint: row.workbook_fingerprint,
    profileIds: Object.freeze(JSON.parse(row.profile_ids) as string[]),
    executionKeys: Object.freeze(JSON.parse(row.execution_keys) as string[]),
    idempotencyKey: row.idempotency_key,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.started_at === null ? {} : { startedAt: row.started_at }),
    ...(row.finished_at === null ? {} : { finishedAt: row.finished_at }),
    ...(row.resumes_job_id === null ? {} : { resumesJobId: row.resumes_job_id }),
    ...(row.state_reason === null ? {} : { stateReason: row.state_reason }),
  });
}

/**
 * The durable queue shared by the MCP process and the worker.
 *
 * Every state change runs inside a transaction, and every one appends to an
 * append-only event log. The log is what makes a crash legible afterwards: the
 * job's current row says where it is, and its events say how it got there.
 *
 * The queue coordinates *scheduling* only. Browser and profile ownership remain
 * with the workstation lock and the profile leases, which the orchestrator
 * already holds; nothing here replaces them.
 */
export class SqliteJobQueue implements ClaimableJobQueue {
  public readonly durable = true as const;
  private readonly database: SqliteDatabase;
  private readonly claimLeaseMs: number;
  private readonly operatorWaitHoldsSlot: boolean;
  private closed = false;

  public constructor(options: SqliteJobQueueOptions) {
    this.database = openQueueDatabase({
      path: options.databasePath,
      busyTimeoutMs: options.busyTimeoutMs,
      ...(options.open === undefined ? {} : { open: options.open }),
    });
    migrateQueueDatabase(this.database);
    this.claimLeaseMs = options.claimLeaseMs;
    this.operatorWaitHoldsSlot = options.operatorWaitHoldsSlot;
  }

  /* --------------------------------- enqueue -------------------------------- */

  public enqueue(input: EnqueueJobInput): EnqueueJobResult {
    const now = new Date().toISOString();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.database
        .prepare(
          "SELECT * FROM jobs WHERE client_id = ? AND workspace_id = ? AND idempotency_key = ?",
        )
        .get(input.clientId, input.workspaceId, input.idempotencyKey) as JobRow | undefined;

      if (existing !== undefined) {
        // A replay returns the original job; the same key naming different
        // approved work is a contradiction, because one approval would then be
        // spent on another plan.
        if (existing.plan_hash !== input.planHash) {
          this.database.exec("ROLLBACK");
          throw new JobQueueError(
            "IDEMPOTENCY_KEY_CONFLICT",
            "This idempotency key was already used for a different approved plan",
          );
        }
        this.database.exec("COMMIT");
        return { job: toRecord(existing), deduplicated: true };
      }

      const jobId = `job-${randomUUID()}`;
      this.database
        .prepare(
          `INSERT INTO jobs (
             job_id, client_id, workspace_id, kind, state, plan_id, revision, plan_hash,
             workbook_id, workbook_fingerprint, profile_ids, execution_keys, idempotency_key,
             created_by, created_at, updated_at, resumes_job_id, state_reason, total_executions
           ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          jobId,
          input.clientId,
          input.workspaceId,
          input.kind,
          "QUEUED",
          input.planId,
          input.revision,
          input.planHash,
          input.workbookId,
          input.workbookFingerprint,
          JSON.stringify([...input.profileIds]),
          JSON.stringify([...input.executionKeys]),
          input.idempotencyKey,
          input.createdBy,
          now,
          now,
          input.resumesJobId ?? null,
          "Accepted and waiting for a worker to claim it.",
          input.executionKeys.length,
        );
      this.appendEvent(jobId, null, "QUEUED", "enqueued", input.createdBy, now);
      this.database.exec("COMMIT");
      return { job: this.requireRecord(jobId), deduplicated: false };
    } catch (error) {
      this.rollbackQuietly();
      throw error;
    }
  }

  /* ---------------------------------- reads --------------------------------- */

  public get(clientId: string, workspaceId: string, jobId: string): JobRecord | undefined {
    const row = this.database
      .prepare("SELECT * FROM jobs WHERE job_id = ? AND client_id = ? AND workspace_id = ?")
      .get(jobId, clientId, workspaceId) as JobRow | undefined;
    // Another tenant's job reads as absent, never as forbidden: a distinguishable
    // error would confirm the identifier exists somewhere.
    return row === undefined ? undefined : toRecord(row);
  }

  public progress(
    clientId: string,
    workspaceId: string,
    jobId: string,
  ): JobProgressSnapshot | undefined {
    const row = this.database
      .prepare("SELECT * FROM jobs WHERE job_id = ? AND client_id = ? AND workspace_id = ?")
      .get(jobId, clientId, workspaceId) as JobRow | undefined;
    if (row === undefined) return undefined;
    return {
      job: toRecord(row),
      executions: [],
      counts: Object.freeze({
        total: row.total_executions,
        completed: row.completed_executions,
        reviewRequired: row.review_executions,
        failed: row.failed_executions,
      }),
      ...(row.current_stage === null
        ? {}
        : {
            current: Object.freeze({
              ...(row.current_row === null ? {} : { row: row.current_row }),
              ...(row.current_platform === null
                ? {}
                : { platform: row.current_platform as Platform }),
              stage: row.current_stage as ExecutionStage,
            }),
          }),
      cancellationRequested: row.cancellation_requested === 1,
      ...(row.recovery_reason === null ? {} : { recoveryReason: row.recovery_reason }),
    };
  }

  public listActive(clientId: string, workspaceId: string): readonly JobRecord[] {
    const rows = this.database
      .prepare(
        `SELECT * FROM jobs WHERE client_id = ? AND workspace_id = ?
           AND state NOT IN ('COMPLETED','FAILED','CANCELLED') ORDER BY created_at DESC`,
      )
      .all(clientId, workspaceId) as JobRow[];
    return Object.freeze(rows.map(toRecord));
  }

  /**
   * Non-terminal jobs across every tenant.
   *
   * Counted in the database rather than by summing per-tenant reads: the worker
   * writes to the same file, so a count assembled from several statements could
   * describe a queue state that never existed.
   */
  public countActiveGlobally(): number {
    const row = this.database
      .prepare(
        `SELECT COUNT(*) AS total FROM jobs
           WHERE state NOT IN ('COMPLETED','FAILED','CANCELLED')`,
      )
      .get() as { total: number | bigint } | undefined;
    return Number(row?.total ?? 0);
  }

  /* ------------------------------- cancellation ------------------------------ */

  public requestCancellation(
    clientId: string,
    workspaceId: string,
    jobId: string,
  ): JobRecord | undefined {
    const now = new Date().toISOString();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const row = this.database
        .prepare("SELECT * FROM jobs WHERE job_id = ? AND client_id = ? AND workspace_id = ?")
        .get(jobId, clientId, workspaceId) as JobRow | undefined;
      if (row === undefined) {
        this.database.exec("COMMIT");
        return undefined;
      }
      // A terminal job is immutable: cancelling something already finished would
      // rewrite history rather than stop anything.
      if (isTerminalJobState(row.state as JobState)) {
        this.database.exec("COMMIT");
        return toRecord(row);
      }
      this.database
        .prepare(
          "UPDATE jobs SET cancellation_requested = 1, cancellation_requested_at = ?, updated_at = ? WHERE job_id = ?",
        )
        .run(now, now, jobId);
      // A request, not a state change. The worker observes it at the next safe
      // stage boundary; interrupting mid-stage could leave a submitted prompt
      // whose effect nobody recorded.
      this.appendEvent(jobId, row.state, row.state, "cancellation requested", "operator", now);
      this.database.exec("COMMIT");
      return this.requireRecord(jobId);
    } catch (error) {
      this.rollbackQuietly();
      throw error;
    }
  }

  public isCancellationRequested(jobId: string): boolean {
    const row = this.database
      .prepare("SELECT cancellation_requested FROM jobs WHERE job_id = ?")
      .get(jobId) as { cancellation_requested: number } | undefined;
    return row?.cancellation_requested === 1;
  }

  /**
   * States a cancellation may be finalized from without a worker in the loop.
   *
   * Exactly the two that no other observer reaches. Both have already stopped
   * and released their claim, so nothing is in flight.
   *
   * The other three are deliberately absent. QUEUED is not stranded: it is a
   * claim candidate, and `JobExecutionHandler` cancels it before it loads a
   * plan or opens anything, which is the worker reaching the job and deciding
   * rather than the job never being looked at. STARTING and RUNNING may have
   * something in flight, and only the handler knows what has been submitted;
   * cancelling one from out here would be the mid-stage kill the request
   * protocol exists to avoid.
   */
  private static readonly FINALIZABLE_STATES: readonly JobState[] = Object.freeze([
    "WAITING_FOR_OPERATOR",
    "REVIEW_REQUIRED",
  ]);

  public finalizeCancellations(now: Date = new Date()): readonly JobRecord[] {
    const timestamp = now.toISOString();
    const states = SqliteJobQueue.FINALIZABLE_STATES;
    const placeholders = states.map(() => "?").join(",");
    const candidates = this.database
      .prepare(
        `SELECT job_id, state FROM jobs
           WHERE cancellation_requested = 1
             AND state IN (${placeholders})
             AND claim_owner IS NULL
           ORDER BY created_at ASC`,
      )
      .all(...states) as { job_id: string; state: string }[];

    const cancelled: JobRecord[] = [];
    for (const candidate of candidates) {
      // One transaction per job, each re-checking the state it selected on. A
      // worker may claim a QUEUED row between the read above and the write
      // below; the conditional predicate makes that a no-op here rather than a
      // cancellation landing on a job someone has started -- the same idiom
      // `claimNext` uses to lose a race cleanly.
      this.database.exec("BEGIN IMMEDIATE");
      try {
        const updated = this.database
          .prepare(
            `UPDATE jobs SET state = 'CANCELLED', updated_at = ?, state_reason = ?,
               finished_at = ?, claim_owner = NULL, claim_expires_at = NULL
             WHERE job_id = ? AND state = ? AND claim_owner IS NULL
               AND cancellation_requested = 1`,
          )
          .run(
            timestamp,
            "Cancellation requested by an operator and finalized while the job was not executing. No browser was opened and no prompt was submitted.",
            timestamp,
            candidate.job_id,
            candidate.state,
          );
        if (Number(updated.changes) === 0) {
          this.database.exec("COMMIT");
          continue;
        }
        // History is appended, never rewritten: the row's earlier events stay
        // exactly as they were and this becomes the next one.
        this.appendEvent(
          candidate.job_id,
          candidate.state,
          "CANCELLED",
          "cancellation finalized",
          "operator",
          timestamp,
        );
        this.database.exec("COMMIT");
      } catch (error) {
        this.rollbackQuietly();
        throw error;
      }
      cancelled.push(this.requireRecord(candidate.job_id));
    }
    return Object.freeze(cancelled);
  }

  /* ---------------------------------- claim --------------------------------- */

  public claimNext(owner: string, now: Date = new Date()): ClaimedJobRecord | undefined {
    const timestamp = now.toISOString();
    const expiry = new Date(now.getTime() + this.claimLeaseMs).toISOString();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      // One global execution slot. Held by STARTING/RUNNING always, and by
      // WAITING_FOR_OPERATOR only when configured to -- an operator-blocked job
      // can wait indefinitely, and holding the only slot would stall the queue.
      const blockingStates = this.operatorWaitHoldsSlot
        ? [...ACTIVE_STATES, "WAITING_FOR_OPERATOR"]
        : [...ACTIVE_STATES];
      const placeholders = blockingStates.map(() => "?").join(",");
      const active = this.database
        .prepare(
          `SELECT COUNT(*) AS n FROM jobs
             WHERE state IN (${placeholders})
               AND (claim_expires_at IS NULL OR claim_expires_at > ?)`,
        )
        .get(...blockingStates, timestamp) as { n: number };
      if (active.n > 0) {
        this.database.exec("COMMIT");
        return undefined;
      }

      const candidate = this.database
        .prepare("SELECT * FROM jobs WHERE state = 'QUEUED' ORDER BY created_at ASC LIMIT 1")
        .get() as JobRow | undefined;
      if (candidate === undefined) {
        this.database.exec("COMMIT");
        return undefined;
      }

      // The conditional state predicate is what makes this atomic: a racing
      // worker's UPDATE matches zero rows and it claims nothing.
      const claimed = this.database
        .prepare(
          `UPDATE jobs SET state = 'STARTING', claim_owner = ?, claim_expires_at = ?,
             started_at = COALESCE(started_at, ?), updated_at = ?, state_reason = ?
           WHERE job_id = ? AND state = 'QUEUED'`,
        )
        .run(
          owner,
          expiry,
          timestamp,
          timestamp,
          "Claimed by a worker; acquiring leases.",
          candidate.job_id,
        );
      if (Number(claimed.changes) === 0) {
        this.database.exec("COMMIT");
        return undefined;
      }
      this.appendEvent(candidate.job_id, "QUEUED", "STARTING", "claimed", owner, timestamp);
      this.database.exec("COMMIT");

      const row = this.requireRow(candidate.job_id);
      return Object.freeze({
        ...toRecord(row),
        claimOwner: owner,
        claimExpiresAt: expiry,
      });
    } catch (error) {
      this.rollbackQuietly();
      throw error;
    }
  }

  public renewClaim(jobId: string, owner: string, now: Date = new Date()): boolean {
    const expiry = new Date(now.getTime() + this.claimLeaseMs).toISOString();
    const result = this.database
      .prepare(
        "UPDATE jobs SET claim_expires_at = ?, updated_at = ? WHERE job_id = ? AND claim_owner = ?",
      )
      .run(expiry, now.toISOString(), jobId, owner);
    return Number(result.changes) === 1;
  }

  /* ------------------------------- transitions ------------------------------ */

  public transition(input: TransitionInput): JobRecord {
    const now = (input.now ?? new Date()).toISOString();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const row = this.requireRow(input.jobId);
      const from = row.state as JobState;
      if (from === input.to && !isTerminalJobState(from)) {
        // A no-op transition still records its reason, which is how a heartbeat
        // of progress within RUNNING stays visible.
        this.database
          .prepare("UPDATE jobs SET updated_at = ?, state_reason = ? WHERE job_id = ?")
          .run(now, input.reason ?? row.state_reason, input.jobId);
        this.database.exec("COMMIT");
        return this.requireRecord(input.jobId);
      }
      if (!canTransition(from, input.to)) {
        this.database.exec("ROLLBACK");
        throw new JobQueueError(
          "ILLEGAL_TRANSITION",
          `A job cannot move from ${from} to ${input.to}`,
        );
      }

      const terminal = isTerminalJobState(input.to);
      this.database
        .prepare(
          `UPDATE jobs SET state = ?, updated_at = ?, state_reason = ?,
             finished_at = CASE WHEN ? = 1 THEN ? ELSE finished_at END,
             claim_owner = CASE WHEN ? = 1 THEN NULL ELSE claim_owner END,
             claim_expires_at = CASE WHEN ? = 1 THEN NULL ELSE claim_expires_at END
           WHERE job_id = ?`,
        )
        .run(
          input.to,
          now,
          input.reason ?? null,
          terminal ? 1 : 0,
          now,
          // A job that stops for a human or for review releases its claim: no
          // worker is doing anything with it, and holding the claim would make
          // recovery mistake it for a crash.
          terminal || input.to === "WAITING_FOR_OPERATOR" || input.to === "REVIEW_REQUIRED" ? 1 : 0,
          terminal || input.to === "WAITING_FOR_OPERATOR" || input.to === "REVIEW_REQUIRED" ? 1 : 0,
          input.jobId,
        );
      this.appendEvent(input.jobId, from, input.to, input.reason ?? null, input.actor, now);
      this.database.exec("COMMIT");
      return this.requireRecord(input.jobId);
    } catch (error) {
      this.rollbackQuietly();
      throw error;
    }
  }

  public updateProgress(jobId: string, progress: JobProgressUpdate): void {
    const now = new Date().toISOString();
    this.database
      .prepare(
        `UPDATE jobs SET
           total_executions = COALESCE(?, total_executions),
           completed_executions = COALESCE(?, completed_executions),
           review_executions = COALESCE(?, review_executions),
           failed_executions = COALESCE(?, failed_executions),
           current_row = ?, current_platform = ?, current_stage = ?, updated_at = ?
         WHERE job_id = ?`,
      )
      .run(
        progress.totalExecutions ?? null,
        progress.completedExecutions ?? null,
        progress.reviewExecutions ?? null,
        progress.failedExecutions ?? null,
        progress.currentRow ?? null,
        progress.currentPlatform ?? null,
        progress.currentStage ?? null,
        now,
        jobId,
      );
  }

  /* -------------------------------- recovery -------------------------------- */

  public findAbandoned(now: Date = new Date()): readonly JobRecord[] {
    const rows = this.database
      .prepare(
        `SELECT * FROM jobs WHERE state IN ('STARTING','RUNNING')
           AND claim_expires_at IS NOT NULL AND claim_expires_at <= ?`,
      )
      .all(now.toISOString()) as JobRow[];
    return Object.freeze(rows.map(toRecord));
  }

  /**
   * Moves an abandoned job somewhere a human or a resume can act on.
   *
   * Never back to QUEUED. The worker may have died immediately after the browser
   * submitted a prompt, and re-running from the beginning would submit it again.
   * REVIEW_REQUIRED states the uncertainty; the recovery reason and count record
   * why, without inventing a new externally visible job state.
   */
  public recoverAbandoned(jobId: string, reason: string, now: Date = new Date()): JobRecord {
    const timestamp = now.toISOString();
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const row = this.requireRow(jobId);
      const from = row.state as JobState;
      this.database
        .prepare(
          `UPDATE jobs SET state = 'REVIEW_REQUIRED', claim_owner = NULL, claim_expires_at = NULL,
             recovery_reason = ?, recovery_count = recovery_count + 1,
             state_reason = ?, updated_at = ? WHERE job_id = ?`,
        )
        .run(reason, reason, timestamp, jobId);
      this.appendEvent(jobId, from, "REVIEW_REQUIRED", reason, "recovery", timestamp);
      this.database.exec("COMMIT");
      return this.requireRecord(jobId);
    } catch (error) {
      this.rollbackQuietly();
      throw error;
    }
  }

  /** Append-only transition history, oldest first. */
  public history(jobId: string): readonly JobTransitionEvent[] {
    const rows = this.database
      .prepare(
        "SELECT occurred_at, from_state, to_state, reason, actor FROM job_events WHERE job_id = ? ORDER BY event_id ASC",
      )
      .all(jobId) as {
      occurred_at: string;
      from_state: string | null;
      to_state: string;
      reason: string | null;
      actor: string;
    }[];
    return Object.freeze(
      rows.map((row) =>
        Object.freeze({
          occurredAt: row.occurred_at,
          from: row.from_state as JobState | null,
          to: row.to_state as JobState,
          reason: row.reason,
          actor: row.actor,
        }),
      ),
    );
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.database.close();
  }

  /* --------------------------------- helpers -------------------------------- */

  private appendEvent(
    jobId: string,
    from: string | null,
    to: string,
    reason: string | null,
    actor: string,
    occurredAt: string,
  ): void {
    this.database
      .prepare(
        "INSERT INTO job_events (job_id, occurred_at, from_state, to_state, reason, actor) VALUES (?,?,?,?,?,?)",
      )
      .run(jobId, occurredAt, from, to, reason, actor);
  }

  private requireRow(jobId: string): JobRow {
    const row = this.database.prepare("SELECT * FROM jobs WHERE job_id = ?").get(jobId) as
      JobRow | undefined;
    if (row === undefined) throw new JobQueueError("UNKNOWN_JOB", `Unknown job: ${jobId}`);
    return row;
  }

  private requireRecord(jobId: string): JobRecord {
    return toRecord(this.requireRow(jobId));
  }

  private rollbackQuietly(): void {
    try {
      this.database.exec("ROLLBACK");
    } catch {
      // Already rolled back or never opened; the original error is what matters.
    }
  }
}

export interface JobTransitionEvent {
  readonly occurredAt: string;
  readonly from: JobState | null;
  readonly to: JobState;
  readonly reason: string | null;
  readonly actor: string;
}
