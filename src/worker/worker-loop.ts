import type { ClaimableJobQueue } from "../persistence/sqlite-job-queue.js";
import type { JobExecutionHandler, JobExecutionOutcome } from "./job-execution-handler.js";

export interface WorkerLoopDependencies {
  readonly queue: ClaimableJobQueue;
  readonly handler: JobExecutionHandler;
  readonly owner: string;
  readonly pollIntervalMs: number;
  /** Renews the claim while a long stage runs, so it is not read as abandoned. */
  readonly heartbeatIntervalMs: number;
  readonly log?: (line: string) => void;
}

export interface WorkerLoopResult {
  readonly claimed: number;
  readonly outcomes: readonly JobExecutionOutcome[];
  /** Jobs finalized to CANCELLED before anything was claimed. */
  readonly cancelled: readonly string[];
}

/**
 * Claims and runs jobs, one at a time.
 *
 * The loop holds no browser state and makes no scheduling decision of its own:
 * the queue decides what may run, the handler decides what a result means. That
 * split is what lets a second worker be started safely -- it competes for the
 * same claim and loses cleanly.
 */
export class WorkerLoop {
  private stopping = false;
  private active = false;

  public constructor(private readonly dependencies: WorkerLoopDependencies) {}

  /**
   * Recovers jobs whose claim lease expired.
   *
   * Conservative by construction: an abandoned job never returns to QUEUED,
   * because the worker may have died in the moment between the browser
   * submitting a prompt and the checkpoint being written. Re-running from the
   * start would submit it twice. Recovery states the uncertainty instead and
   * leaves the decision to a human or an explicit resume.
   */
  public recoverAbandoned(now: Date = new Date()): readonly string[] {
    const abandoned = this.dependencies.queue.findAbandoned(now);
    const recovered: string[] = [];
    for (const job of abandoned) {
      this.dependencies.queue.recoverAbandoned(
        job.jobId,
        `A worker stopped while this job was ${job.state}. Its browser effect is unknown, so it was not restarted. Reconcile the run, then resume it explicitly; the prompt is never resubmitted automatically.`,
        now,
      );
      recovered.push(job.jobId);
      this.dependencies.log?.(`[worker] recovered abandoned job ${job.jobId} (was ${job.state})`);
    }
    return Object.freeze(recovered);
  }

  /**
   * Claims at most one job and runs it to a safe stopping point.
   *
   * This is the whole unit of work, and `worker:once` is exactly one call of it,
   * which is what makes local testing deterministic.
   */
  public async runOnce(): Promise<WorkerLoopResult> {
    // Before the claim, not after it. A cancellation-requested job resting in
    // WAITING_FOR_OPERATOR or REVIEW_REQUIRED is never a claim candidate, so
    // waiting for one to be claimed is waiting for something that cannot
    // happen. Finalizing first also means no plan is loaded, no dependency is
    // checked, no profile is leased and no browser is created for work an
    // operator has already stood down.
    //
    // Every pending cancellation is finalized in this one pass, because they are
    // independent single-row transactions with nothing to execute. Only the
    // claim below is limited to one job.
    const cancelled = this.dependencies.queue.finalizeCancellations().map((job) => job.jobId);
    for (const jobId of cancelled) {
      this.dependencies.log?.(`[worker] finalized cancellation for job ${jobId}`);
    }

    const claimed = this.dependencies.queue.claimNext(this.dependencies.owner);
    if (claimed === undefined) {
      return { claimed: 0, outcomes: Object.freeze([]), cancelled: Object.freeze(cancelled) };
    }

    this.active = true;
    // The heartbeat is what distinguishes a slow stage from a dead worker.
    const heartbeat = setInterval(() => {
      this.dependencies.queue.renewClaim(claimed.jobId, this.dependencies.owner);
    }, this.dependencies.heartbeatIntervalMs);
    heartbeat.unref();

    try {
      const outcome = await this.dependencies.handler.run(claimed);
      this.dependencies.log?.(
        `[worker] job ${outcome.jobId} finished as ${outcome.finalState}: ${outcome.reason}`,
      );
      return {
        claimed: 1,
        outcomes: Object.freeze([outcome]),
        cancelled: Object.freeze(cancelled),
      };
    } finally {
      clearInterval(heartbeat);
      this.active = false;
    }
  }

  /**
   * Runs until stopped.
   *
   * Shutdown stops claiming immediately but never interrupts a job in flight:
   * the current stage finishes and the handler records where it got to. Killing
   * mid-stage is what leaves a submitted prompt whose effect nobody knows.
   */
  public async run(): Promise<void> {
    this.recoverAbandoned();
    while (!this.stopping) {
      const result = await this.runOnce();
      if (this.stopping) break;
      if (result.claimed === 0) {
        await this.sleep(this.dependencies.pollIntervalMs);
      }
    }
  }

  /** Requests shutdown. The in-flight job is allowed to reach its boundary. */
  public stop(): void {
    this.stopping = true;
  }

  public get isActive(): boolean {
    return this.active;
  }

  private sleep(milliseconds: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, milliseconds);
      timer.unref();
    });
  }
}
