import type { ExecutionRuntime } from "../application/execution-runtime.js";
import type { ClaimableJobQueue, ClaimedJobRecord } from "../persistence/sqlite-job-queue.js";
import type { WorkspaceContextProvider } from "../application/workspace-context.js";
import type { Principal, PrincipalScope } from "../domain/principal.js";
import type { JobState } from "../domain/jobs.js";
import type { ApprovedRunPlan } from "../domain/run-plan.js";
import { requirePlanScope } from "../domain/run-plan.js";
import { taskScopeDefinition } from "../application/task-scope.js";
import type { ScopeDependency } from "../domain/task-scope.js";
import type { WorkspaceContext } from "../application/workspace-context.js";

/**
 * Rebuilds the Principal a job runs as, from stored identity only.
 *
 * The job record carries the tenant it was enqueued for; the scopes come from
 * trusted server configuration. Nothing a remote caller sent influences either,
 * which is what keeps a claimed job confined to the workspace it was created in.
 */
export interface WorkerIdentityResolver {
  principalFor(job: ClaimedJobRecord): Principal;
}

export class StoredIdentityResolver implements WorkerIdentityResolver {
  public constructor(private readonly scopes: readonly PrincipalScope[]) {}

  public principalFor(job: ClaimedJobRecord): Principal {
    return Object.freeze({
      // The worker acts on the enqueuer's behalf, and says so rather than
      // borrowing their identity.
      principalId: `worker:${job.createdBy}`,
      clientId: job.clientId,
      workspaceId: job.workspaceId,
      scopes: this.scopes,
    });
  }
}

export interface JobExecutionHandlerDependencies {
  readonly queue: ClaimableJobQueue;
  readonly runtime: ExecutionRuntime;
  readonly workspaces: WorkspaceContextProvider;
  readonly identity: WorkerIdentityResolver;
  readonly owner: string;
  /**
   * Capabilities supplied by the worker composition root rather than by a
   * workspace record. Profiles and target names are checked from the approved
   * plan below; evidence hosting and workbook writing depend on the process
   * that is about to execute it.
   */
  readonly workstationDependencyAvailable: (
    dependency: Extract<ScopeDependency, "SCREENCAST" | "WORKBOOK_WRITE">,
  ) => boolean;
  /** Injected in tests so a heartbeat does not need real time. */
  readonly now?: () => Date;
}

export interface JobExecutionOutcome {
  readonly jobId: string;
  readonly finalState: JobState;
  readonly reason: string;
}

/**
 * Runs one claimed job to a safe stopping point.
 *
 * The handler owns job bookkeeping only: it moves the job through its states,
 * records sanitized progress, and translates the runtime's verdict into a state
 * a human or a later resume can act on. All browser work happens inside
 * `ExecutionRuntime`, which is where the orchestrator, the adapters and the
 * leases already live. No Playwright type appears in this file.
 */
export class JobExecutionHandler {
  public constructor(private readonly dependencies: JobExecutionHandlerDependencies) {}

  private unmetScopeDependencies(plan: ApprovedRunPlan, context: WorkspaceContext): string[] {
    return unmetScopeDependenciesFor(
      plan,
      context,
      this.dependencies.workstationDependencyAvailable,
    );
  }

  public async run(job: ClaimedJobRecord): Promise<JobExecutionOutcome> {
    const { queue, owner } = this.dependencies;
    const now = this.dependencies.now ?? ((): Date => new Date());

    // Cancellation is observed at boundaries. Here, before any browser opens, is
    // the cheapest one: nothing has been submitted, so stopping costs nothing.
    if (queue.isCancellationRequested(job.jobId)) {
      queue.transition({
        jobId: job.jobId,
        to: "CANCELLED",
        reason: "Cancelled before execution began; no browser was opened.",
        actor: owner,
      });
      return { jobId: job.jobId, finalState: "CANCELLED", reason: "cancelled before start" };
    }

    const principal = this.dependencies.identity.principalFor(job);
    const context = this.dependencies.workspaces.forPrincipal(principal);

    // The approved plan and the workbook are re-validated here rather than
    // trusted from the job row: both may have changed since the job was queued.
    let planHashMatches: boolean;
    let plan: ApprovedRunPlan;
    try {
      plan = context.runPlans.loadApproved(job.planId, job.revision);
      planHashMatches = plan.approval.planHash === job.planHash;
      const workbook = context.workbooks.get(job.workbookId);
      if (workbook === undefined || workbook.fingerprint !== job.workbookFingerprint) {
        queue.transition({
          jobId: job.jobId,
          to: "REVIEW_REQUIRED",
          reason:
            "The workbook this job was approved against is missing or has changed. Re-plan and re-approve before running it.",
          actor: owner,
        });
        return { jobId: job.jobId, finalState: "REVIEW_REQUIRED", reason: "workbook changed" };
      }
    } catch {
      queue.transition({
        jobId: job.jobId,
        to: "REVIEW_REQUIRED",
        reason: "The approved plan for this job could not be loaded.",
        actor: owner,
      });
      return { jobId: job.jobId, finalState: "REVIEW_REQUIRED", reason: "plan unavailable" };
    }
    if (!planHashMatches) {
      queue.transition({
        jobId: job.jobId,
        to: "REVIEW_REQUIRED",
        reason: "The approved plan changed after this job was queued.",
        actor: owner,
      });
      return { jobId: job.jobId, finalState: "REVIEW_REQUIRED", reason: "plan hash mismatch" };
    }

    // A batch must still hold its pilot approval at the moment it runs, not only
    // when it was queued.
    if (job.kind === "BATCH") {
      const approved = context.pilotApprovals.isApprovedFor(
        job.planId,
        job.revision,
        job.planHash,
        job.workbookFingerprint,
      );
      if (!approved) {
        queue.transition({
          jobId: job.jobId,
          to: "REVIEW_REQUIRED",
          reason:
            "Production execution requires a pilot approval bound to this plan hash and workbook fingerprint.",
          actor: owner,
        });
        return { jobId: job.jobId, finalState: "REVIEW_REQUIRED", reason: "pilot not approved" };
      }
    }

    // The last gate before anything opens a browser.
    //
    // Everything above re-validated what the job says about itself; this asks
    // whether the workstation can actually satisfy what the plan was approved
    // for. It runs here, after cancellation, plan load, hash and fingerprint,
    // because it is the most expensive check and the least likely to fail --
    // and it runs before `runtime.execute` because after SUBMITTED a missing
    // dependency has already cost a prompt that can never be resubmitted.
    const unmet = this.unmetScopeDependencies(plan, context);
    if (unmet.length > 0) {
      queue.transition({
        jobId: job.jobId,
        to: "REVIEW_REQUIRED",
        // Dependency names only. They are fixed vocabulary, not configuration.
        reason: `The approved task scope requires something this workstation cannot provide: ${unmet.join(
          ", ",
        )}. No browser was opened. Resolve it and resume the job.`,
        actor: owner,
      });
      return {
        jobId: job.jobId,
        finalState: "REVIEW_REQUIRED",
        reason: "scope dependency unavailable",
      };
    }

    queue.transition({
      jobId: job.jobId,
      to: "RUNNING",
      reason: "Executing approved stages.",
      actor: owner,
    });

    let result;
    try {
      result = await this.dependencies.runtime.execute(principal, {
        jobId: job.jobId,
        planId: job.planId,
        revision: job.revision,
        planHash: job.planHash,
        workbookId: job.workbookId,
        executionKeys: job.executionKeys,
        resumeHumanClearable: job.kind === "RESUME" && job.resumesJobId !== undefined,
        // Stable per execution and derived from the job, so a resume replays the
        // same checkpoint history rather than starting a new one.
        runIdFor: (executionKey) => runIdFor(job, executionKey),
      });
    } catch {
      // The runtime failed in a way it could not classify. The prompt may have
      // been submitted, so this is never a retry -- it is a review.
      queue.transition({
        jobId: job.jobId,
        to: "REVIEW_REQUIRED",
        reason:
          "Execution stopped unexpectedly. Any submitted prompt must be reconciled before this job runs again.",
        actor: owner,
      });
      return { jobId: job.jobId, finalState: "REVIEW_REQUIRED", reason: "unexpected failure" };
    }

    const completed = result.executions.filter((entry) => entry.status === "COMPLETED").length;
    const review = result.executions.filter(
      (entry) => entry.status === "OPERATOR_REVIEW" || entry.status === "BLOCKED",
    ).length;
    const failed = result.executions.filter((entry) => entry.status === "FAILED").length;
    const last = result.executions.at(-1);
    queue.updateProgress(job.jobId, {
      totalExecutions: job.executionKeys.length,
      completedExecutions: completed,
      reviewExecutions: review,
      failedExecutions: failed,
      ...(last?.state.nextStage === undefined ? {} : { currentStage: last.state.nextStage }),
    });

    if (result.completed) {
      // A PILOT stops here by design. It does not enqueue production: that
      // requires a separate human approval of this pilot's evidence.
      const reason =
        job.kind === "PILOT"
          ? "The pilot completed. Review its evidence and approve the pilot before running production."
          : "Every approved execution completed.";
      queue.transition({ jobId: job.jobId, to: "COMPLETED", reason, actor: owner });
      return { jobId: job.jobId, finalState: "COMPLETED", reason };
    }

    // Something stopped. Which state depends on who can clear it: a human at the
    // worker, or a human deciding what happened.
    const blocker = last?.state.lastBlocker;
    const humanClearable = blocker?.disposition === "HUMAN_CLEARABLE";
    const to: JobState = humanClearable ? "WAITING_FOR_OPERATOR" : "REVIEW_REQUIRED";
    const reason =
      blocker?.safeMessage ??
      "Execution stopped before completing every approved stage and requires review.";
    queue.transition({ jobId: job.jobId, to, reason, actor: owner });
    void now;
    return { jobId: job.jobId, finalState: to, reason };
  }
}

/**
 * The run identity one execution replays under.
 *
 * Derived from the job that first executed it -- a RESUME job reuses the
 * original job's identity rather than minting a new one, which is what makes its
 * checkpoints, and therefore its submission history, visible to the resume.
 */
/**
 * Scope dependencies this workstation cannot satisfy for this plan.
 *
 * Reads the plan's own frozen scope. Reading a process-wide policy instead is
 * exactly the defect this replaces: the worker's policy carried no target names
 * and a scope nobody had approved, so it could neither confirm nor deny what the
 * plan actually needed.
 *
 * A plan with no recorded scope reports `PLAN_SCOPE_MISSING` rather than being
 * waved through. Executing it would mean inventing the terms it runs under.
 */
function unmetScopeDependenciesFor(
  plan: ApprovedRunPlan,
  context: WorkspaceContext,
  workstationDependencyAvailable: (
    dependency: Extract<ScopeDependency, "SCREENCAST" | "WORKBOOK_WRITE">,
  ) => boolean,
): string[] {
  let scope;
  try {
    scope = requirePlanScope(plan);
  } catch {
    return ["PLAN_SCOPE_MISSING"];
  }
  const unmet: string[] = [];
  for (const dependency of taskScopeDefinition(scope.taskScope).dependencies) {
    switch (dependency) {
      case "TARGET_NAMES":
        if (scope.targetDisplayNames.length === 0) unmet.push(dependency);
        break;
      case "PLATFORM_PROFILE": {
        const missing = [
          ...new Set(plan.executions.map((spec) => spec.profileId ?? plan.profileId)),
        ].filter((profileId) => context.profiles.get(profileId) === undefined);
        if (missing.length > 0) unmet.push(dependency);
        break;
      }
      case "SCREENCAST":
      case "WORKBOOK_WRITE":
        if (!workstationDependencyAvailable(dependency)) unmet.push(dependency);
        break;
      default: {
        // Compile-time exhaustive and runtime fail-closed. If persisted data or
        // a future build introduces a dependency this worker does not know how
        // to establish, it must never be ignored before browser execution.
        const unknown: never = dependency;
        unmet.push(String(unknown));
      }
    }
  }
  return unmet;
}

export function runIdFor(
  job: { readonly jobId: string; readonly resumesJobId?: string },
  executionKey: string,
): string {
  const origin = job.resumesJobId ?? job.jobId;
  return `run-${origin}-${executionKey.slice(0, 16)}`;
}
