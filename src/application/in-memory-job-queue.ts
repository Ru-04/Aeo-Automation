import { randomUUID } from "node:crypto";

import type {
  EnqueueJobInput,
  EnqueueJobResult,
  JobProgressSnapshot,
  JobQueue,
} from "./job-queue.js";
import { JobQueueError } from "./job-queue.js";
import { isTerminalJobState, type JobRecord } from "../domain/jobs.js";

/**
 * NON-DURABLE development queue. **Not suitable for deployment.**
 *
 * It exists only so the MCP transport can be exercised end to end before the
 * SQLite queue and the worker arrive in Phase 4. Its limitations are deliberate
 * and total:
 *
 * - every job is lost when the process exits;
 * - nothing claims or executes a job, so a queued job stays QUEUED forever;
 * - it enforces no profile or workstation concurrency, because nothing runs.
 *
 * The one property it does implement faithfully is idempotent enqueue, because
 * that is what the transport's contract depends on: a replayed key must return
 * the original job rather than appear to start a second run of an approved plan.
 *
 * Phase 4 replaces this without changing any MCP tool schema.
 */
export class InMemoryJobQueue implements JobQueue {
  public readonly durable = false as const;
  private readonly jobs = new Map<string, JobRecord>();
  private readonly byIdempotencyKey = new Map<string, string>();

  public enqueue(input: EnqueueJobInput): EnqueueJobResult {
    const key = `${input.clientId}:${input.workspaceId}:${input.idempotencyKey}`;
    const existingId = this.byIdempotencyKey.get(key);
    if (existingId !== undefined) {
      const existing = this.jobs.get(existingId);
      if (existing === undefined) throw new JobQueueError("UNKNOWN_JOB", "Job record vanished");
      if (existing.planHash !== input.planHash) {
        // The same key naming different approved work is a contradiction, not a
        // replay: failing closed prevents one approval from being spent on
        // another plan.
        throw new JobQueueError(
          "IDEMPOTENCY_KEY_CONFLICT",
          "This idempotency key was already used for a different approved plan",
        );
      }
      return { job: existing, deduplicated: true };
    }

    const now = new Date().toISOString();
    const job: JobRecord = {
      schemaVersion: "1",
      jobId: `job-${randomUUID()}`,
      clientId: input.clientId,
      workspaceId: input.workspaceId,
      kind: input.kind,
      state: "QUEUED",
      planId: input.planId,
      revision: input.revision,
      planHash: input.planHash,
      workbookId: input.workbookId,
      workbookFingerprint: input.workbookFingerprint,
      profileIds: input.profileIds,
      executionKeys: input.executionKeys,
      idempotencyKey: input.idempotencyKey,
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now,
      // Stated on the record itself so a status reader cannot mistake a queued
      // job for one that ran.
      stateReason:
        "Queued in the non-durable development queue. No worker exists yet, so this job has not been claimed and nothing has executed.",
      ...(input.resumesJobId === undefined ? {} : { resumesJobId: input.resumesJobId }),
    };
    this.jobs.set(job.jobId, job);
    this.byIdempotencyKey.set(key, job.jobId);
    return { job, deduplicated: false };
  }

  public get(clientId: string, workspaceId: string, jobId: string): JobRecord | undefined {
    const job = this.jobs.get(jobId);
    if (job === undefined) return undefined;
    // Another tenant's job is reported as absent, never as forbidden.
    return job.clientId === clientId && job.workspaceId === workspaceId ? job : undefined;
  }

  public progress(
    clientId: string,
    workspaceId: string,
    jobId: string,
  ): JobProgressSnapshot | undefined {
    const job = this.get(clientId, workspaceId, jobId);
    // No executions are reported: nothing has run, and inventing stage progress
    // for an unclaimed job would be a false completion signal.
    return job === undefined ? undefined : { job, executions: [] };
  }

  public listActive(clientId: string, workspaceId: string): readonly JobRecord[] {
    return Object.freeze(
      [...this.jobs.values()].filter(
        (job) =>
          job.clientId === clientId &&
          job.workspaceId === workspaceId &&
          !isTerminalJobState(job.state),
      ),
    );
  }

  public countActiveGlobally(): number {
    return [...this.jobs.values()].filter((job) => !isTerminalJobState(job.state)).length;
  }

  public requestCancellation(
    clientId: string,
    workspaceId: string,
    jobId: string,
  ): JobRecord | undefined {
    const job = this.get(clientId, workspaceId, jobId);
    if (job === undefined) return undefined;
    // Safe here only because nothing is executing: with a real worker,
    // cancellation is a request observed at a stage boundary.
    const cancelled: JobRecord = {
      ...job,
      state: "CANCELLED",
      updatedAt: new Date().toISOString(),
      stateReason: "Cancelled before any worker claimed it.",
    };
    this.jobs.set(jobId, cancelled);
    return cancelled;
  }
}
