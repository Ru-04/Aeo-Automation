import { randomUUID } from "node:crypto";

import type {
  EnqueueJobInput,
  EnqueueJobResult,
  JobProgressSnapshot,
  JobQueue,
} from "../src/application/job-queue.js";
import { JobQueueError } from "../src/application/job-queue.js";
import { isTerminalJobState, type JobRecord } from "../src/domain/jobs.js";

/**
 * In-memory JobQueue for service tests.
 *
 * It implements the behaviours the service's contract depends on -- tenant
 * scoping and idempotent enqueue -- and nothing else. Durability, leases and
 * worker concurrency belong to the real implementation and are tested there.
 */
export class FakeJobQueue implements JobQueue {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly byIdempotencyKey = new Map<string, string>();

  public enqueue(input: EnqueueJobInput): EnqueueJobResult {
    const key = `${input.clientId}:${input.workspaceId}:${input.idempotencyKey}`;
    const existingId = this.byIdempotencyKey.get(key);
    if (existingId !== undefined) {
      const existing = this.jobs.get(existingId);
      if (existing === undefined) throw new JobQueueError("UNKNOWN_JOB", "Job record vanished");
      if (existing.planHash !== input.planHash) {
        throw new JobQueueError(
          "IDEMPOTENCY_KEY_CONFLICT",
          "This idempotency key was used for a different approved plan",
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
      ...(input.resumesJobId === undefined ? {} : { resumesJobId: input.resumesJobId }),
    };
    this.jobs.set(job.jobId, job);
    this.byIdempotencyKey.set(key, job.jobId);
    return { job, deduplicated: false };
  }

  public get(clientId: string, workspaceId: string, jobId: string): JobRecord | undefined {
    const job = this.jobs.get(jobId);
    if (job === undefined) return undefined;
    return job.clientId === clientId && job.workspaceId === workspaceId ? job : undefined;
  }

  public progress(
    clientId: string,
    workspaceId: string,
    jobId: string,
  ): JobProgressSnapshot | undefined {
    const job = this.get(clientId, workspaceId, jobId);
    return job === undefined ? undefined : { job, executions: [] };
  }

  public listActive(clientId: string, workspaceId: string): readonly JobRecord[] {
    return [...this.jobs.values()].filter(
      (job) =>
        job.clientId === clientId &&
        job.workspaceId === workspaceId &&
        !isTerminalJobState(job.state),
    );
  }

  public requestCancellation(
    clientId: string,
    workspaceId: string,
    jobId: string,
  ): JobRecord | undefined {
    const job = this.get(clientId, workspaceId, jobId);
    if (job === undefined) return undefined;
    const cancelled: JobRecord = {
      ...job,
      state: "CANCELLED",
      updatedAt: new Date().toISOString(),
    };
    this.jobs.set(jobId, cancelled);
    return cancelled;
  }

  /** Test affordance: drives a job to COMPLETED so pilot approval can be exercised. */
  public markCompleted(jobId: string): JobRecord {
    const job = this.jobs.get(jobId);
    if (job === undefined) throw new JobQueueError("UNKNOWN_JOB", `Unknown job: ${jobId}`);
    const completed: JobRecord = {
      ...job,
      state: "COMPLETED",
      updatedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    };
    this.jobs.set(jobId, completed);
    return completed;
  }
}
