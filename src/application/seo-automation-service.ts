import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { promptDigest } from "../domain/execution-key.js";
import type { JobExecutionProgress, JobRecord } from "../domain/jobs.js";
import type { Principal, PrincipalScope } from "../domain/principal.js";
import type {
  ApprovedRunPlan,
  DraftRunPlan,
  ExecutionSpec,
  Platform,
  RunPlanDefinition,
  RunPlanScope,
} from "../domain/run-plan.js";
import { SUPERVISED_PLATFORMS, requirePlanScope } from "../domain/run-plan.js";
import type { TaskScope } from "../domain/task-scope.js";
import type { PromptInspectionRow } from "../infrastructure/workbook-gateway.js";
import { CheckpointStore } from "../persistence/checkpoint-store.js";
import { resolveRunDirectory } from "../persistence/storage-layout.js";
import type { StoredWorkbook } from "../persistence/workbook-repository.js";
import type { OutputRecord } from "../persistence/output-repository.js";
import { approveRunPlan, createDraftRunPlan, hashRunPlanDefinition } from "./run-plan-service.js";
import { describeJobState } from "./job-queue.js";
import type { EnqueueJobInput, JobQueue } from "./job-queue.js";
import { WorkbookRowPlanner } from "./workbook-row-planner.js";
import { deriveExecutionState } from "./execution-state-machine.js";
import type {
  ApprovedPlanningConfiguration,
  ApprovedPlatformConfiguration,
  ApprovedWorkbookRow,
} from "./workbook-row-planner.js";
import type { WorkspaceContext, WorkspaceContextProvider } from "./workspace-context.js";
import type { PlatformExecutionPolicy } from "./platform-execution-policy.js";
import {
  scopeRequiresTargetNames,
  taskScopeDefinition,
  type ScopeDependency,
} from "./task-scope.js";
import type { ScreencastRuntimeConfig } from "../domain/runtime-config.js";
import type { McpRateLimitConfig } from "../domain/auth.js";

export class SeoAutomationError extends Error {
  public constructor(
    public readonly code: SeoAutomationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SeoAutomationError";
  }
}

export type SeoAutomationErrorCode =
  | "FORBIDDEN_SCOPE"
  | "UNKNOWN_WORKBOOK"
  | "WORKBOOK_CHANGED"
  | "UNKNOWN_PLAN"
  | "APPROVAL_STALE"
  | "PLAN_NOT_APPROVED"
  | "PILOT_NOT_APPROVED"
  | "NO_ELIGIBLE_ROWS"
  | "PLANNING_CONFIGURATION_ERROR"
  | "PROFILE_NOT_REGISTERED"
  | "SCOPE_DEPENDENCY_UNAVAILABLE"
  | "TARGET_NAMES_AMBIGUOUS"
  | "PLAN_SCOPE_MISSING"
  | "QUEUE_LIMIT_REACHED"
  | "UNKNOWN_JOB"
  | "UNKNOWN_OUTPUT";

function requireScope(principal: Principal, scope: PrincipalScope): void {
  if (!principal.scopes.includes(scope)) {
    throw new SeoAutomationError("FORBIDDEN_SCOPE", `This credential lacks the ${scope} scope`);
  }
}

/* -------------------------------------------------------------------------- */
/* Request and response shapes                                                */
/* -------------------------------------------------------------------------- */

export interface UploadWorkbookRequest {
  readonly principal: Principal;
  readonly filename: string;
  readonly content: Uint8Array;
}

export interface UploadWorkbookResult {
  readonly workbookId: string;
  readonly displayName: string;
  readonly bytes: number;
  readonly fingerprint: string;
  readonly uploadedAt: string;
}

export interface InspectWorkbookRequest {
  readonly principal: Principal;
  readonly workbookId: string;
  readonly targetDomain?: string;
}

export interface InspectWorkbookResult {
  readonly workbookId: string;
  readonly displayName: string;
  readonly fingerprint: string;
  /** The inspector's sanitized report. Prompt text is stripped by the gateway. */
  readonly inspection: unknown;
}

export interface CreateRunPlanRequest {
  readonly principal: Principal;
  readonly workbookId: string;
  readonly targetHostname: string;
  /** Restricts planning to these platforms. Absent means every supervised platform. */
  readonly platforms?: readonly Platform[];
  /**
   * Verbatim names the target is known by, for scoring.
   *
   * Supplied here and nowhere else. Absent, one is proposed from the hostname
   * when that can be done without guessing, and the proposal is returned for
   * review before approval freezes it.
   */
  readonly targetDisplayNames?: readonly string[];
}

/** Where the approved target names came from, so a reviewer can weigh them. */
export type TargetDisplayNameSource = "SUPPLIED" | "DERIVED_FROM_HOSTNAME" | "NOT_REQUIRED";

/** One planned row, described without prompt text. */
export interface PlannedRowSummary {
  readonly row: number;
  readonly rowId?: string;
  readonly platform: Platform;
  readonly executionKey: string;
  readonly promptSha256: string;
  readonly profileId: string;
}

export interface ExcludedRowSummary {
  readonly row: number;
  readonly status: string;
  readonly reason: string;
}

export interface CreateRunPlanResult {
  readonly planId: string;
  readonly revision: number;
  /** Approval must echo this. It changes whenever any planned fact changes. */
  readonly planHash: string;
  readonly workbookId: string;
  readonly workbookFingerprint: string;
  readonly sheet: string;
  readonly targetHostname: string;
  /** The scope frozen into the draft, and therefore into its hash. */
  readonly taskScope: TaskScope;
  readonly targetDisplayNames: readonly string[];
  readonly targetDisplayNameSource: TargetDisplayNameSource;
  /** Scope dependencies as this plan will be judged by, not as configured globally. */
  readonly dependencies: readonly DependencyReadiness[];
  readonly plannedRows: readonly PlannedRowSummary[];
  readonly excludedRows: readonly ExcludedRowSummary[];
  readonly proposedPilot: PlannedRowSummary | undefined;
  readonly warnings: readonly string[];
  readonly requiresApproval: true;
}

export interface ApproveRunPlanRequest {
  readonly principal: Principal;
  readonly planId: string;
  readonly revision: number;
  /** The hash the approver saw. A mismatch means the plan changed since review. */
  readonly planHash: string;
}

export interface ApproveRunPlanResult {
  readonly planId: string;
  readonly revision: number;
  readonly planHash: string;
  readonly approvedAt: string;
  readonly status: "APPROVED";
  /** Echoed so the approver can see exactly what the hash now covers. */
  readonly taskScope: TaskScope;
  readonly targetHostname: string;
  readonly targetDisplayNames: readonly string[];
  readonly pilotApprovalRequired: true;
}

export interface ApprovePilotRequest {
  readonly principal: Principal;
  readonly planId: string;
  readonly revision: number;
  readonly planHash: string;
  readonly pilotJobId: string;
}

export interface ApprovePilotResult {
  readonly planId: string;
  readonly revision: number;
  readonly planHash: string;
  readonly pilotJobId: string;
  readonly approvedAt: string;
  readonly productionExecutionUnlocked: true;
}

export interface CheckReadinessRequest {
  readonly principal: Principal;
  readonly planId?: string;
  readonly revision?: number;
}

export interface PlatformReadiness {
  readonly platform: Platform;
  readonly profileId?: string;
  readonly registered: boolean;
  readonly health?: string;
  readonly leaseHeld: boolean;
  readonly ready: boolean;
  readonly reasons: readonly string[];
}

/** One production capability the approved scope depends on. */
export interface DependencyReadiness {
  readonly dependency: ScopeDependency;
  readonly satisfied: boolean;
  readonly reason?: string;
}

export interface CheckReadinessResult {
  readonly ready: boolean;
  readonly taskScope: string;
  readonly platforms: readonly PlatformReadiness[];
  /** Scope dependencies, checked before any browser opens. */
  readonly dependencies: readonly DependencyReadiness[];
  readonly activeJobs: number;
  readonly notes: readonly string[];
}

export interface StartRunRequest {
  readonly principal: Principal;
  readonly planId: string;
  readonly revision: number;
  readonly planHash: string;
  readonly idempotencyKey: string;
}

export interface StartRunResult {
  readonly jobId: string;
  readonly state: string;
  readonly kind: string;
  readonly executionCount: number;
  readonly deduplicated: boolean;
}

export interface ResumeRunRequest {
  readonly principal: Principal;
  readonly jobId: string;
  readonly idempotencyKey: string;
}

export interface GetRunStatusRequest {
  readonly principal: Principal;
  readonly jobId: string;
}

export interface RunStatusResult {
  readonly jobId: string;
  readonly kind: string;
  readonly state: string;
  readonly stateDescription: string;
  readonly stateReason?: string;
  /** Durable tallies; present once a queue records them. */
  readonly totalExecutions?: number;
  readonly completedExecutions?: number;
  readonly reviewRequiredExecutions?: number;
  readonly failedExecutions?: number;
  /** Where the run is, when safe to state. Never page content. */
  readonly current?: { readonly row?: number; readonly platform?: string; readonly stage: string };
  readonly cancellationRequested?: boolean;
  /** Why a crashed run was recovered, if it was. */
  readonly recoveryReason?: string;
  readonly planId: string;
  readonly workbookId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly executions: readonly JobExecutionProgress[];
  readonly outputs: readonly OutputSummary[];
}

export interface OutputSummary {
  readonly outputId: string;
  readonly displayName: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly createdAt: string;
}

export interface DownloadOutputRequest {
  readonly principal: Principal;
  readonly jobId: string;
  readonly outputId: string;
}

export interface DownloadOutputResult {
  readonly outputId: string;
  readonly displayName: string;
  readonly contentType: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly content: Buffer;
}

export interface SeoAutomationServiceDependencies {
  readonly workspaces: WorkspaceContextProvider;
  readonly jobs: JobQueue;
  readonly platformPolicy: PlatformExecutionPolicy;
  /**
   * Trusted evidence-hosting configuration, or absent when none is configured.
   *
   * Absent resolves safely: it blocks only the scopes that actually upload.
   */
  readonly screencast?: ScreencastRuntimeConfig;
  /**
   * Production queue ceilings, or absent for a development server.
   *
   * Enforced here rather than at the transport because this is where every job
   * is created: a ceiling checked at one caller is one new caller away from not
   * being a ceiling.
   */
  readonly queueLimits?: McpRateLimitConfig;
}

/* -------------------------------------------------------------------------- */
/* Service                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * The one application service every transport calls.
 *
 * It owns the workflow gates -- upload validation, approval binding, pilot
 * gating, authorization -- and owns none of the mechanics. Browser work is
 * delegated to the queue and thence to the existing ExecutionOrchestrator;
 * workbook reading and writing is delegated to the existing WorkbookGateway.
 *
 * Nothing here formats a response for a particular transport, and nothing here
 * accepts a filesystem path.
 */
export class SeoAutomationService {
  private readonly planner = new WorkbookRowPlanner();

  public constructor(private readonly dependencies: SeoAutomationServiceDependencies) {}

  /* ------------------------------ upload ------------------------------ */

  public uploadWorkbook(request: UploadWorkbookRequest): UploadWorkbookResult {
    requireScope(request.principal, "seo:plan");
    const context = this.dependencies.workspaces.forPrincipal(request.principal);
    const stored = context.workbooks.store({
      filename: request.filename,
      content: request.content,
      uploadedBy: request.principal.principalId,
    });
    context.audit.write({
      category: "workbook",
      action: "upload",
      outcome: "SUCCESS",
      details: {
        workbookId: stored.workbookId,
        fingerprint: stored.fingerprint,
        bytes: stored.bytes,
        principalId: request.principal.principalId,
      },
    });
    return {
      workbookId: stored.workbookId,
      displayName: stored.displayName,
      bytes: stored.bytes,
      fingerprint: stored.fingerprint,
      uploadedAt: stored.uploadedAt,
    };
  }

  /* ----------------------------- inspection ---------------------------- */

  public async inspectWorkbook(request: InspectWorkbookRequest): Promise<InspectWorkbookResult> {
    requireScope(request.principal, "seo:inspect");
    const context = this.dependencies.workspaces.forPrincipal(request.principal);
    const workbook = this.requireWorkbook(context, request.workbookId);
    const path = context.workbooks.resolvePayloadPath(workbook.workbookId);

    // `inspect` is the sanitized reader: the gateway strips `prompt` and
    // `prompt_preview` before returning. Inspection stays read-only -- it opens
    // no browser and writes nothing.
    const inspection = await context.workbookGateway.inspect(
      path,
      request.targetDomain === undefined ? undefined : { targetDomain: request.targetDomain },
    );
    context.audit.write({
      category: "workbook",
      action: "inspect",
      outcome: "SUCCESS",
      details: { workbookId: workbook.workbookId, principalId: request.principal.principalId },
    });
    return {
      workbookId: workbook.workbookId,
      displayName: workbook.displayName,
      fingerprint: workbook.fingerprint,
      inspection,
    };
  }

  /* ------------------------------ planning ----------------------------- */

  public async createRunPlan(request: CreateRunPlanRequest): Promise<CreateRunPlanResult> {
    requireScope(request.principal, "seo:plan");
    const context = this.dependencies.workspaces.forPrincipal(request.principal);
    const workbook = this.requireWorkbook(context, request.workbookId);
    this.assertWorkbookUnchanged(context, workbook);

    const platforms = this.resolveRequestedPlatforms(request.platforms);
    const configuration = this.planningConfiguration(context, request.targetHostname, platforms);

    // The prompts-included read is deliberate and local-only: an ExecutionSpec
    // must carry the exact prompt it will submit. The report never leaves this
    // method -- only digests, rows and platforms reach the result.
    const path = context.workbooks.resolvePayloadPath(workbook.workbookId);
    const report = await context.workbookGateway.inspectWithPrompts(path, {
      targetDomain: request.targetHostname,
    });
    if (report.sha256 !== workbook.fingerprint) {
      throw new SeoAutomationError(
        "WORKBOOK_CHANGED",
        "Workbook fingerprint changed between upload and planning",
      );
    }

    const excluded: ExcludedRowSummary[] = [];
    const warnings: string[] = [];
    const rows = this.toPlannerRows(report.rows.detail, platforms, excluded, warnings);
    if (rows.length === 0) {
      throw new SeoAutomationError(
        "NO_ELIGIBLE_ROWS",
        "No eligible row remains for the requested platforms",
      );
    }

    const planned = this.planner.plan(workbook.fingerprint, rows, configuration);
    if (planned.status === "CONFIGURATION_ERROR") {
      throw new SeoAutomationError(
        "PLANNING_CONFIGURATION_ERROR",
        `Planning configuration is incomplete: ${planned.reasons.join("; ")}`,
      );
    }

    const executions: ExecutionSpec[] = [];
    for (const result of planned.rows) {
      if (result.status === "PLANNED") executions.push(result.execution);
      else excluded.push({ row: result.row, status: result.status, reason: result.reason });
    }
    if (executions.length === 0) {
      throw new SeoAutomationError("NO_ELIGIBLE_ROWS", "Every candidate row was excluded");
    }

    // Resolved once, here, and then frozen. Nothing downstream may supply or
    // change target names: by execution time the only trustworthy answer is the
    // one a human approved.
    const taskScope = this.dependencies.platformPolicy.taskScope;
    const resolvedNames = this.resolveTargetDisplayNames(
      taskScope,
      request.targetHostname,
      request.targetDisplayNames,
    );
    const scope: RunPlanScope = {
      taskScope,
      targetHostname: request.targetHostname,
      targetDisplayNames: Object.freeze([...resolvedNames.names]),
      requiredStages: this.dependencies.platformPolicy.requiredStages,
    };

    const planId = `plan-${randomUUID()}`;
    const draft = createDraftRunPlan({
      planId,
      clientId: context.clientId,
      workspaceId: context.workspaceId,
      // Plan-level profile is the fallback; every execution carries its own,
      // resolved per platform by resolveExecutionProfileId.
      profileId:
        executions[0]?.profileId ?? configuration.platforms[platforms[0] as Platform]!.profileId,
      revision: 1,
      createdAt: new Date().toISOString(),
      inputFingerprint: workbook.fingerprint,
      failurePolicy: this.dependencies.platformPolicy.failurePolicy,
      scope,
      executions,
    });
    context.runPlans.saveDraft(draft);

    const planHash = hashRunPlanDefinition(draft);
    const plannedRows = executions.map((execution) => summarizeExecution(execution, draft));
    context.audit.write({
      category: "plan",
      action: "create-draft",
      outcome: "SUCCESS",
      details: {
        planId,
        planHash,
        workbookId: workbook.workbookId,
        executionCount: executions.length,
        taskScope: scope.taskScope,
        // The count, not the names: an audit record is not the place to repeat
        // a client's brand list on every plan.
        targetDisplayNameCount: scope.targetDisplayNames.length,
        targetDisplayNameSource: resolvedNames.source,
        principalId: request.principal.principalId,
      },
    });

    return {
      planId,
      revision: 1,
      planHash,
      workbookId: workbook.workbookId,
      workbookFingerprint: workbook.fingerprint,
      sheet: configuration.sheet,
      targetHostname: configuration.targetHostname,
      taskScope: scope.taskScope,
      targetDisplayNames: scope.targetDisplayNames,
      targetDisplayNameSource: resolvedNames.source,
      dependencies: this.dependencyReadiness(scope),
      plannedRows,
      excludedRows: Object.freeze(excluded),
      proposedPilot: plannedRows[0],
      warnings: Object.freeze(warnings),
      requiresApproval: true,
    };
  }

  /* ------------------------------ approval ----------------------------- */

  public approveRunPlan(request: ApproveRunPlanRequest): ApproveRunPlanResult {
    requireScope(request.principal, "seo:approve");
    const context = this.dependencies.workspaces.forPrincipal(request.principal);
    const draft = context.runPlans.loadDraft(request.planId, request.revision);
    if (draft === undefined) {
      throw new SeoAutomationError("UNKNOWN_PLAN", `Unknown plan: ${request.planId}`);
    }

    // Approval binds to the immutable plan hash. Re-planning writes a new draft
    // with a different hash, so an approval issued against the old one is stale
    // and is refused rather than silently applied to different work.
    const currentHash = hashRunPlanDefinition(draft);
    if (currentHash !== request.planHash) {
      context.audit.write({
        category: "plan",
        action: "approve",
        outcome: "BLOCKED",
        details: {
          planId: request.planId,
          expected: currentHash,
          supplied: request.planHash,
          principalId: request.principal.principalId,
        },
      });
      throw new SeoAutomationError(
        "APPROVAL_STALE",
        "The plan changed after it was reviewed; re-inspect the plan and approve the current hash",
      );
    }

    // Approval is what freezes the scope. A draft that records none cannot be
    // approved at all: approving it would create an immutable plan nothing
    // could later reconstruct the terms of.
    this.planScope(draft);

    const approved = approveRunPlan(draft, request.principal.principalId);
    context.runPlans.storeApproved(approved);
    // Read back the persisted approval rather than returning the object just
    // built. The repository is write-once, so a duplicate call stores nothing
    // new -- and returning a freshly stamped `approvedAt` would suggest a second
    // approval occurred when the recorded one is unchanged.
    const persisted = context.runPlans.loadApproved(approved.planId, approved.revision);
    context.audit.write({
      category: "plan",
      action: "approve",
      outcome: "SUCCESS",
      details: {
        planId: persisted.planId,
        planHash: persisted.approval.planHash,
        principalId: request.principal.principalId,
      },
    });
    const frozen = this.planScope(persisted);
    return {
      planId: persisted.planId,
      revision: persisted.revision,
      planHash: persisted.approval.planHash,
      approvedAt: persisted.approval.approvedAt,
      status: "APPROVED",
      taskScope: frozen.taskScope,
      targetHostname: frozen.targetHostname,
      targetDisplayNames: frozen.targetDisplayNames,
      pilotApprovalRequired: true,
    };
  }

  public approvePilot(request: ApprovePilotRequest): ApprovePilotResult {
    requireScope(request.principal, "seo:approve");
    const context = this.dependencies.workspaces.forPrincipal(request.principal);
    const plan = this.requireApprovedPlan(context, request.planId, request.revision);
    if (plan.approval.planHash !== request.planHash) {
      throw new SeoAutomationError(
        "APPROVAL_STALE",
        "Pilot approval does not match the approved plan hash",
      );
    }

    // A pilot may only be approved on evidence that exists: the named job must
    // belong to this tenant, to this plan, and must have finished.
    const job = this.dependencies.jobs.get(
      context.clientId,
      context.workspaceId,
      request.pilotJobId,
    );
    if (job === undefined || job.planId !== plan.planId || job.revision !== plan.revision) {
      throw new SeoAutomationError(
        "UNKNOWN_JOB",
        "The named pilot job does not belong to this plan",
      );
    }
    if (job.state !== "COMPLETED") {
      throw new SeoAutomationError(
        "PILOT_NOT_APPROVED",
        `A pilot in state ${job.state} cannot be approved; only a completed pilot can be`,
      );
    }

    const approval = context.pilotApprovals.record({
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.approval.planHash,
      workbookFingerprint: plan.inputFingerprint,
      pilotJobId: request.pilotJobId,
      approvedBy: request.principal.principalId,
    });
    context.audit.write({
      category: "plan",
      action: "approve-pilot",
      outcome: "SUCCESS",
      details: {
        planId: plan.planId,
        planHash: plan.approval.planHash,
        pilotJobId: request.pilotJobId,
        principalId: request.principal.principalId,
      },
    });
    return {
      planId: approval.planId,
      revision: approval.revision,
      planHash: approval.planHash,
      pilotJobId: approval.pilotJobId,
      approvedAt: approval.approvedAt,
      productionExecutionUnlocked: true,
    };
  }

  /* ----------------------------- readiness ----------------------------- */

  public checkReadiness(request: CheckReadinessRequest): CheckReadinessResult {
    requireScope(request.principal, "seo:inspect");
    const context = this.dependencies.workspaces.forPrincipal(request.principal);

    let platforms: readonly Platform[] = SUPERVISED_PLATFORMS;
    // Named a plan? Then answer about that plan. Its scope is the one its job
    // will be judged by, and it may differ from any other plan in the workspace.
    let scope: RunPlanScope | undefined;
    if (request.planId !== undefined) {
      const plan = this.requireApprovedPlan(context, request.planId, request.revision ?? 1);
      platforms = Object.freeze([...new Set(plan.executions.map((spec) => spec.platform))]);
      scope = requirePlanScope(plan);
    }

    const readiness = platforms.map((platform) => this.platformReadiness(context, platform));
    const scopeDependencies = this.dependencyReadiness(scope);
    const activeJobs = this.dependencies.jobs.listActive(
      context.clientId,
      context.workspaceId,
    ).length;

    return {
      ready:
        readiness.every((entry) => entry.ready) &&
        scopeDependencies.every((entry) => entry.satisfied) &&
        activeJobs === 0,
      taskScope: scope?.taskScope ?? this.dependencies.platformPolicy.taskScope,
      platforms: Object.freeze(readiness),
      dependencies: scopeDependencies,
      activeJobs,
      notes: Object.freeze([
        "Readiness reports registration, health and lease state only. Whether an account is still signed in is proven by the run itself, because a signed-in check that reads a landing page has been wrong before.",
        "Authentication is never automated. A profile that needs a sign-in must be handled by a human at the worker.",
      ]),
    };
  }

  /* ------------------------------ execution ---------------------------- */

  public startPilot(request: StartRunRequest): StartRunResult {
    requireScope(request.principal, "seo:execute");
    const context = this.dependencies.workspaces.forPrincipal(request.principal);
    const plan = this.requireApprovedPlan(context, request.planId, request.revision);
    this.assertPlanHash(plan, request.planHash);
    this.assertPlanWorkbookUnchanged(context, plan);

    // The pilot is the first approved execution only. Production requires a
    // second, separate approval that names this pilot.
    const pilot = plan.executions[0];
    if (pilot === undefined) {
      throw new SeoAutomationError("NO_ELIGIBLE_ROWS", "The approved plan has no executions");
    }
    return this.enqueue(context, request, plan, "PILOT", [pilot]);
  }

  public startBatch(request: StartRunRequest): StartRunResult {
    requireScope(request.principal, "seo:execute");
    const context = this.dependencies.workspaces.forPrincipal(request.principal);
    const plan = this.requireApprovedPlan(context, request.planId, request.revision);
    this.assertPlanHash(plan, request.planHash);
    this.assertPlanWorkbookUnchanged(context, plan);

    if (
      !context.pilotApprovals.isApprovedFor(
        plan.planId,
        plan.revision,
        plan.approval.planHash,
        plan.inputFingerprint,
      )
    ) {
      throw new SeoAutomationError(
        "PILOT_NOT_APPROVED",
        "Production execution requires an explicit pilot approval bound to this plan hash and workbook fingerprint",
      );
    }
    return this.enqueue(context, request, plan, "BATCH", this.productionExecutions(context, plan));
  }

  /**
   * The approved executions production still has to run.
   *
   * The pilot is one of the plan's executions and, by the time a batch may
   * start, it has already completed -- `approvePilot` accepts nothing else. A
   * batch carrying it again would submit that prompt to a live platform a second
   * time, and nothing downstream would recognise the repeat: checkpoints are
   * replayed per run identity, `runIdFor` derives that identity from the job,
   * and a BATCH job is a different job from the PILOT one. So the pilot's
   * SUBMITTED checkpoint is invisible to the batch, the orchestrator starts the
   * execution from READY, and the run produces exactly the contaminated
   * duplicate the whole stage protocol exists to prevent -- with a second answer
   * overwriting a verified one.
   *
   * Subtracting it here is deliberate. This is the only place that holds both
   * the plan and the approval that names the pilot job; asking the worker to
   * infer it would put the rule where the approval is not visible.
   */
  private productionExecutions(
    context: WorkspaceContext,
    plan: ApprovedRunPlan,
  ): readonly ExecutionSpec[] {
    const approval = context.pilotApprovals.get(plan.planId, plan.revision);
    if (approval === undefined) {
      // Unreachable: the caller has just verified the same approval. Stated
      // rather than assumed, because the alternative to an approval record here
      // is silently batching the pilot again.
      throw new SeoAutomationError(
        "PILOT_NOT_APPROVED",
        "The pilot approval could not be read back, so what the pilot already ran cannot be established",
      );
    }
    const pilotJob = this.dependencies.jobs.get(
      context.clientId,
      context.workspaceId,
      approval.pilotJobId,
    );
    if (
      pilotJob === undefined ||
      pilotJob.planId !== plan.planId ||
      pilotJob.revision !== plan.revision
    ) {
      // Failing closed costs a re-plan. Failing open costs a duplicate
      // submission to a live platform, which no later step can undo.
      throw new SeoAutomationError(
        "UNKNOWN_JOB",
        "The approved pilot job is no longer readable for this plan, so what it already submitted cannot be established. Re-plan the workbook and approve a new pilot rather than risk submitting the same prompt twice.",
      );
    }
    if (pilotJob.state !== "COMPLETED") {
      // COMPLETED is terminal and approval required it, so a different state
      // means the record moved underneath the approval.
      throw new SeoAutomationError(
        "PILOT_NOT_APPROVED",
        `The approved pilot job is in state ${pilotJob.state} rather than COMPLETED, so production cannot start from it`,
      );
    }

    const alreadyRun = new Set(pilotJob.executionKeys);
    const remaining = plan.executions.filter((spec) => !alreadyRun.has(spec.executionKey));
    if (remaining.length === 0) {
      throw new SeoAutomationError(
        "NO_ELIGIBLE_ROWS",
        "Every approved execution already completed in the pilot, so a batch would only repeat it. There is nothing left for production to run.",
      );
    }
    return Object.freeze(remaining);
  }

  public resumeRun(request: ResumeRunRequest): StartRunResult {
    requireScope(request.principal, "seo:execute");
    const context = this.dependencies.workspaces.forPrincipal(request.principal);
    const previous = this.dependencies.jobs.get(
      context.clientId,
      context.workspaceId,
      request.jobId,
    );
    if (previous === undefined) {
      throw new SeoAutomationError("UNKNOWN_JOB", `Unknown job: ${request.jobId}`);
    }
    const plan = this.requireApprovedPlan(context, previous.planId, previous.revision);
    this.assertPlanHash(plan, previous.planHash);
    this.assertPlanWorkbookUnchanged(context, plan);
    this.assertScopeDependenciesSatisfied(plan);

    // Resume replays the same approved executions. The orchestrator decides
    // per execution what is safe to continue from its checkpoints; nothing here
    // may assert a stage was or was not reached.
    const enqueued = this.dependencies.jobs.enqueue({
      clientId: context.clientId,
      workspaceId: context.workspaceId,
      kind: "RESUME",
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.approval.planHash,
      workbookId: previous.workbookId,
      workbookFingerprint: plan.inputFingerprint,
      profileIds: profileIdsOf(plan, previous.executionKeys),
      executionKeys: previous.executionKeys,
      idempotencyKey: request.idempotencyKey,
      createdBy: request.principal.principalId,
      // Preserve the original run identity through any number of resumes.
      resumesJobId: previous.resumesJobId ?? previous.jobId,
    });
    context.audit.write({
      category: "job",
      action: "resume",
      outcome: "SUCCESS",
      details: {
        jobId: enqueued.job.jobId,
        resumesJobId: previous.jobId,
        principalId: request.principal.principalId,
      },
    });
    return summarizeJob(enqueued.job, enqueued.deduplicated);
  }

  /* -------------------------------- status ----------------------------- */

  public getRunStatus(request: GetRunStatusRequest): RunStatusResult {
    requireScope(request.principal, "seo:status");
    const context = this.dependencies.workspaces.forPrincipal(request.principal);
    const snapshot = this.dependencies.jobs.progress(
      context.clientId,
      context.workspaceId,
      request.jobId,
    );
    if (snapshot === undefined) {
      throw new SeoAutomationError("UNKNOWN_JOB", `Unknown job: ${request.jobId}`);
    }
    const outputs = context.outputs.listForJob(request.jobId).map(summarizeOutput);
    const { job } = snapshot;
    return {
      jobId: job.jobId,
      kind: job.kind,
      state: job.state,
      stateDescription: describeJobState(job.state),
      ...(job.stateReason === undefined ? {} : { stateReason: job.stateReason }),
      planId: job.planId,
      workbookId: job.workbookId,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      ...(job.startedAt === undefined ? {} : { startedAt: job.startedAt }),
      ...(job.finishedAt === undefined ? {} : { finishedAt: job.finishedAt }),
      ...(snapshot.counts === undefined
        ? {}
        : {
            totalExecutions: snapshot.counts.total,
            completedExecutions: snapshot.counts.completed,
            reviewRequiredExecutions: snapshot.counts.reviewRequired,
            failedExecutions: snapshot.counts.failed,
          }),
      ...(snapshot.current === undefined ? {} : { current: snapshot.current }),
      ...(snapshot.cancellationRequested === undefined
        ? {}
        : { cancellationRequested: snapshot.cancellationRequested }),
      ...(snapshot.recoveryReason === undefined ? {} : { recoveryReason: snapshot.recoveryReason }),
      executions:
        snapshot.executions.length > 0
          ? snapshot.executions
          : reconstructExecutionProgress(context, job),
      outputs: Object.freeze(outputs),
    };
  }

  /* ------------------------------- download ---------------------------- */

  public downloadOutput(request: DownloadOutputRequest): DownloadOutputResult {
    requireScope(request.principal, "seo:download");
    const context = this.dependencies.workspaces.forPrincipal(request.principal);

    // Ownership is verified as a chain, not as a single lookup: the context
    // proves user -> workspace, the job lookup proves workspace -> job, and the
    // repository proves job -> output.
    const job = this.dependencies.jobs.get(context.clientId, context.workspaceId, request.jobId);
    if (job === undefined) {
      throw new SeoAutomationError("UNKNOWN_JOB", `Unknown job: ${request.jobId}`);
    }
    const { record, content } = context.outputs.read(request.outputId, job.jobId);
    context.audit.write({
      category: "output",
      action: "download",
      outcome: "SUCCESS",
      details: {
        outputId: record.outputId,
        jobId: job.jobId,
        bytes: record.bytes,
        principalId: request.principal.principalId,
      },
    });
    return {
      outputId: record.outputId,
      displayName: record.displayName,
      contentType: record.contentType,
      bytes: record.bytes,
      sha256: record.sha256,
      content,
    };
  }

  /* -------------------------------- helpers ---------------------------- */

  /**
   * Refuses to queue work whose scope depends on something not configured.
   *
   * Deliberately before the queue rather than inside the worker: a run that
   * discovers a missing dependency after SUBMITTED has already sent a prompt
   * that can never be resubmitted, and the row is then stuck in review for a
   * reason that was knowable before the browser opened.
   */
  private assertScopeDependenciesSatisfied(plan: RunPlanDefinition): void {
    const unmet = this.dependencyReadiness(this.planScope(plan)).filter(
      (entry) => !entry.satisfied,
    );
    if (unmet.length > 0) {
      throw new SeoAutomationError(
        "SCOPE_DEPENDENCY_UNAVAILABLE",
        `The approved task scope requires configuration that is unavailable: ${unmet
          .map((entry) => `${entry.dependency} (${entry.reason ?? "UNAVAILABLE"})`)
          .join("; ")}`,
      );
    }
  }

  /**
   * The plan's frozen scope, or an actionable refusal.
   *
   * Translates the domain's migration error into this service's error contract
   * so a remote caller is told to re-plan rather than shown an internal failure.
   */
  private planScope(plan: RunPlanDefinition): RunPlanScope {
    try {
      return requirePlanScope(plan);
    } catch (error) {
      throw new SeoAutomationError(
        "PLAN_SCOPE_MISSING",
        error instanceof Error ? error.message : "The plan records no task scope",
      );
    }
  }

  private enqueue(
    context: WorkspaceContext,
    request: StartRunRequest,
    plan: ApprovedRunPlan,
    kind: "PILOT" | "BATCH",
    executions: readonly ExecutionSpec[],
  ): StartRunResult {
    this.assertScopeDependenciesSatisfied(plan);
    this.assertQueueCapacity(context, request.principal.principalId);
    const input: EnqueueJobInput = {
      clientId: context.clientId,
      workspaceId: context.workspaceId,
      kind,
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.approval.planHash,
      workbookId: this.workbookIdForPlan(context, plan),
      workbookFingerprint: plan.inputFingerprint,
      profileIds: Object.freeze([
        ...new Set(executions.map((spec) => spec.profileId ?? plan.profileId)),
      ]),
      executionKeys: Object.freeze(executions.map((spec) => spec.executionKey)),
      idempotencyKey: request.idempotencyKey,
      createdBy: request.principal.principalId,
    };
    const enqueued = this.dependencies.jobs.enqueue(input);
    context.audit.write({
      category: "job",
      action: kind === "PILOT" ? "start-pilot" : "start-batch",
      outcome: "SUCCESS",
      details: {
        jobId: enqueued.job.jobId,
        planId: plan.planId,
        planHash: plan.approval.planHash,
        executionCount: executions.length,
        deduplicated: enqueued.deduplicated,
        principalId: request.principal.principalId,
      },
    });
    return summarizeJob(enqueued.job, enqueued.deduplicated);
  }

  /**
   * Refuses a new job once a queue ceiling is reached.
   *
   * Two ceilings, checked before enqueue rather than at claim time: a job that
   * is accepted and then can never be claimed has already told the caller
   * something untrue. The per-principal ceiling stops one caller filling the
   * queue and the global one stops several doing it together.
   *
   * A queue that cannot report a global count is not silently exempted -- the
   * MCP entry point refuses to start in production mode without one, so
   * reaching here with an unsupported queue means development mode, where no
   * ceiling was configured either.
   */
  private assertQueueCapacity(context: WorkspaceContext, principalId: string): void {
    const limits = this.dependencies.queueLimits;
    if (limits === undefined) return;
    const jobs = this.dependencies.jobs;
    const globalActive = jobs.countActiveGlobally?.();
    if (globalActive !== undefined && globalActive >= limits.queuedJobsGlobal) {
      throw new SeoAutomationError(
        "QUEUE_LIMIT_REACHED",
        `The queue is at its global limit of ${String(limits.queuedJobsGlobal)} active jobs. Wait for work in progress to finish.`,
      );
    }
    const mine = jobs
      .listActive(context.clientId, context.workspaceId)
      .filter((job) => job.createdBy === principalId).length;
    if (mine >= limits.queuedJobsPerPrincipal) {
      throw new SeoAutomationError(
        "QUEUE_LIMIT_REACHED",
        `You already have ${String(mine)} active jobs, which is this credential's limit. Wait for one to finish.`,
      );
    }
  }

  /**
   * Checks the production capabilities the approved scope needs.
   *
   * This runs before any browser opens, which is the whole point: a FULL run
   * that discovers at UPLOADED that Screencast was never configured has already
   * spent an account's quota and submitted a prompt that must never be
   * resubmitted. A dependency the scope does not use is not checked at all, so a
   * CITATION_ONLY run is unaffected by absent evidence configuration.
   */
  /**
   * Resolves the target's approved display names, or refuses.
   *
   * Supplied names win outright. Absent them, exactly one name is derived from
   * the hostname, and only when the derivation is not a guess: a hyphenated
   * label could be several words, and more than two labels cannot be split into
   * name and suffix without a public suffix list. Both cases are refused rather
   * than guessed, because a wrong name does not produce a missing score -- it
   * produces a confident zero on every row, which reads as a measured result.
   */
  private resolveTargetDisplayNames(
    taskScope: TaskScope,
    targetHostname: string,
    supplied: readonly string[] | undefined,
  ): { readonly names: readonly string[]; readonly source: TargetDisplayNameSource } {
    if (supplied !== undefined && supplied.length > 0) {
      const cleaned: string[] = [];
      const seen = new Set<string>();
      for (const raw of supplied) {
        const name = raw.trim();
        if (name === "") continue;
        const key = name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        cleaned.push(name);
      }
      if (cleaned.length === 0) {
        throw new SeoAutomationError(
          "TARGET_NAMES_AMBIGUOUS",
          "targetDisplayNames contained no usable name",
        );
      }
      return { names: Object.freeze(cleaned), source: "SUPPLIED" };
    }

    if (!scopeRequiresTargetNames(taskScope)) {
      return { names: Object.freeze([]), source: "NOT_REQUIRED" };
    }

    const labels = targetHostname
      .toLowerCase()
      .replace(/^www\./u, "")
      .split(".");
    const candidate = labels[0] ?? "";
    const ambiguous =
      labels.length !== 2 ||
      candidate.includes("-") ||
      candidate.length < 3 ||
      /^\d+$/u.test(candidate);
    if (ambiguous) {
      throw new SeoAutomationError(
        "TARGET_NAMES_AMBIGUOUS",
        `A display name cannot be derived from ${targetHostname} without guessing. ` +
          `Supply targetDisplayNames explicitly: the score and the named position are ` +
          `decided by matching these names verbatim in the answer.`,
      );
    }
    return { names: Object.freeze([candidate]), source: "DERIVED_FROM_HOSTNAME" };
  }

  /**
   * Scope dependencies for one plan.
   *
   * Takes the plan's frozen scope rather than reading the process-wide policy.
   * That was the defect: the MCP process and the worker each built their own
   * policy with no target names, so a job approved with names still failed the
   * check, and two workbooks benchmarking different brands could not both be
   * satisfied by one global setting.
   */
  private dependencyReadiness(scope?: RunPlanScope): readonly DependencyReadiness[] {
    const policy = this.dependencies.platformPolicy;
    const definition = taskScopeDefinition(scope?.taskScope ?? policy.taskScope);
    const targetDisplayNames = scope?.targetDisplayNames ?? policy.targetDisplayNames;
    const screencast = this.dependencies.screencast;

    return Object.freeze(
      definition.dependencies.map((dependency): DependencyReadiness => {
        if (dependency === "SCREENCAST") {
          if (screencast === undefined) {
            return {
              dependency,
              satisfied: false,
              reason: "SCREENCAST_CONFIGURATION_MISSING",
            };
          }
          if (!screencast.enabled) {
            return { dependency, satisfied: false, reason: "SCREENCAST_DISABLED" };
          }
          return { dependency, satisfied: true };
        }
        if (dependency === "TARGET_NAMES") {
          return targetDisplayNames.length > 0
            ? { dependency, satisfied: true }
            : {
                dependency,
                satisfied: false,
                reason: "TARGET_DISPLAY_NAMES_NOT_CONFIGURED",
              };
        }
        // PLATFORM_PROFILE is reported per platform above; WORKBOOK_WRITE needs
        // only the Python tooling every workspace already has.
        return { dependency, satisfied: true };
      }),
    );
  }

  private platformReadiness(context: WorkspaceContext, platform: Platform): PlatformReadiness {
    const reasons: string[] = [];
    const profileId = this.dependencies.platformPolicy.profileFor(platform);
    if (profileId === undefined) {
      return {
        platform,
        registered: false,
        leaseHeld: false,
        ready: false,
        reasons: Object.freeze(["NO_PROFILE_CONFIGURED"]),
      };
    }
    const profile = context.profiles.get(profileId);
    if (profile === undefined) {
      return {
        platform,
        profileId,
        registered: false,
        leaseHeld: false,
        ready: false,
        reasons: Object.freeze(["PROFILE_NOT_REGISTERED"]),
      };
    }
    if (!profile.expectedAccounts.some((account) => account.platform === platform)) {
      reasons.push("PROFILE_NOT_REGISTERED_FOR_PLATFORM");
    }
    if (profile.health === "UNHEALTHY" || profile.health === "REAUTH_REQUIRED") {
      reasons.push(`PROFILE_HEALTH_${profile.health}`);
    }
    const leaseHeld = existsLease(context, profileId);
    if (leaseHeld) reasons.push("PROFILE_LEASE_HELD");
    return {
      platform,
      profileId,
      registered: true,
      health: profile.health,
      leaseHeld,
      ready: reasons.length === 0,
      reasons: Object.freeze(reasons),
    };
  }

  private toPlannerRows(
    detail: readonly PromptInspectionRow[],
    platforms: readonly Platform[],
    excluded: ExcludedRowSummary[],
    warnings: string[],
  ): readonly ApprovedWorkbookRow[] {
    const rows: ApprovedWorkbookRow[] = [];
    for (const entry of detail) {
      if (entry.classification !== "ELIGIBLE") {
        excluded.push({
          row: entry.row,
          status: "NOT_ELIGIBLE",
          reason: entry.classification,
        });
        continue;
      }
      const platform = entry.platform?.toLowerCase();
      if (platform === undefined || !platforms.includes(platform as Platform)) {
        excluded.push({
          row: entry.row,
          status: "PLATFORM_NOT_REQUESTED",
          reason: `platform ${platform ?? "unknown"} was not requested`,
        });
        continue;
      }
      const prompt = entry.prompt;
      if (prompt === undefined || prompt === "") {
        excluded.push({ row: entry.row, status: "INVALID_ROW", reason: "PROMPT_EMPTY" });
        continue;
      }

      // The inspector hashes the raw cell but reports the stripped prompt, so a
      // cell with surrounding whitespace yields two different digests. Which one
      // is canonical decides the execution key, and therefore whether this row
      // is the same work as a previous run -- so a disagreement stops the row
      // instead of being resolved by preference.
      if (entry.prompt_sha256 !== null && promptDigest(prompt) !== entry.prompt_sha256) {
        excluded.push({
          row: entry.row,
          status: "NEEDS_REVIEW",
          reason: "PROMPT_DIGEST_DISAGREEMENT",
        });
        warnings.push(
          `Row ${String(entry.row)}: the prompt cell's stored digest does not match its visible text, which usually means surrounding whitespace. Fix the cell before planning.`,
        );
        continue;
      }
      if (entry.hygiene.length > 0) {
        warnings.push(`Row ${String(entry.row)}: ${entry.hygiene.join(", ")}`);
      }

      rows.push({
        row: entry.row,
        engine: platform,
        promptId: entry.row_id ?? "",
        promptType: "",
        exactPrompt: prompt,
        existingOutputs: {},
      });
    }
    return Object.freeze(rows);
  }

  private planningConfiguration(
    context: WorkspaceContext,
    targetHostname: string,
    platforms: readonly Platform[],
  ): ApprovedPlanningConfiguration {
    const configured: Partial<Record<Platform, ApprovedPlatformConfiguration>> = {};
    for (const platform of platforms) {
      const entry = this.dependencies.platformPolicy.configurationFor(platform);
      if (entry === undefined) continue;
      if (context.profiles.get(entry.profileId) === undefined) {
        throw new SeoAutomationError(
          "PROFILE_NOT_REGISTERED",
          `No registered profile for ${platform}: ${entry.profileId}`,
        );
      }
      configured[platform] = entry;
    }
    return {
      targetHostname,
      sheet: this.dependencies.platformPolicy.sheet,
      outputFields: this.dependencies.platformPolicy.outputFields,
      requiredStages: this.dependencies.platformPolicy.requiredStages,
      platforms: configured,
    };
  }

  private resolveRequestedPlatforms(requested?: readonly Platform[]): readonly Platform[] {
    if (requested === undefined || requested.length === 0) return SUPERVISED_PLATFORMS;
    const unknown = requested.filter((platform) => !SUPERVISED_PLATFORMS.includes(platform));
    if (unknown.length > 0) {
      throw new SeoAutomationError(
        "PLANNING_CONFIGURATION_ERROR",
        `Unsupported platform requested: ${unknown.join(", ")}`,
      );
    }
    return Object.freeze([...new Set(requested)]);
  }

  private requireWorkbook(context: WorkspaceContext, workbookId: string): StoredWorkbook {
    const workbook = context.workbooks.get(workbookId);
    if (workbook === undefined) {
      throw new SeoAutomationError("UNKNOWN_WORKBOOK", `Unknown workbook: ${workbookId}`);
    }
    return workbook;
  }

  private assertWorkbookUnchanged(context: WorkspaceContext, workbook: StoredWorkbook): void {
    if (!context.workbooks.verifyFingerprint(workbook.workbookId)) {
      throw new SeoAutomationError(
        "WORKBOOK_CHANGED",
        "The stored workbook no longer matches the fingerprint recorded at upload",
      );
    }
  }

  private assertPlanWorkbookUnchanged(context: WorkspaceContext, plan: ApprovedRunPlan): void {
    const workbookId = this.workbookIdForPlan(context, plan);
    const workbook = this.requireWorkbook(context, workbookId);
    if (workbook.fingerprint !== plan.inputFingerprint) {
      throw new SeoAutomationError(
        "WORKBOOK_CHANGED",
        "The workbook changed after this plan was approved; re-plan and re-approve",
      );
    }
    this.assertWorkbookUnchanged(context, workbook);
  }

  private workbookIdForPlan(context: WorkspaceContext, plan: ApprovedRunPlan): string {
    const match = context.workbooks
      .list()
      .find((workbook) => workbook.fingerprint === plan.inputFingerprint);
    if (match === undefined) {
      throw new SeoAutomationError(
        "UNKNOWN_WORKBOOK",
        "The workbook this plan was built from is no longer stored",
      );
    }
    return match.workbookId;
  }

  private requireApprovedPlan(
    context: WorkspaceContext,
    planId: string,
    revision: number,
  ): ApprovedRunPlan {
    try {
      return context.runPlans.loadApproved(planId, revision);
    } catch {
      throw new SeoAutomationError(
        "PLAN_NOT_APPROVED",
        `No approved plan for ${planId} revision ${String(revision)}`,
      );
    }
  }

  private assertPlanHash(plan: ApprovedRunPlan, supplied: string): void {
    if (plan.approval.planHash !== supplied) {
      throw new SeoAutomationError(
        "APPROVAL_STALE",
        "The supplied plan hash does not match the approved plan",
      );
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Sanitizers                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Projects an ExecutionSpec for a transport response.
 *
 * `exactPrompt` is deliberately absent: it is local-plane data (DECISIONS.md
 * decision 2). Only its digest crosses the boundary.
 */
function summarizeExecution(execution: ExecutionSpec, plan: DraftRunPlan): PlannedRowSummary {
  return Object.freeze({
    row: execution.row,
    ...(execution.rowId === undefined ? {} : { rowId: execution.rowId }),
    platform: execution.platform,
    executionKey: execution.executionKey,
    promptSha256: execution.promptSha256,
    profileId: execution.profileId ?? plan.profileId,
  });
}

function summarizeJob(job: JobRecord, deduplicated: boolean): StartRunResult {
  return Object.freeze({
    jobId: job.jobId,
    state: job.state,
    kind: job.kind,
    executionCount: job.executionKeys.length,
    deduplicated,
  });
}

function summarizeOutput(record: OutputRecord): OutputSummary {
  return Object.freeze({
    outputId: record.outputId,
    displayName: record.displayName,
    bytes: record.bytes,
    sha256: record.sha256,
    createdAt: record.createdAt,
  });
}

/**
 * Reconstructs durable per-row status from the approved plan and checkpoint
 * journals when the queue implementation stores only aggregate counters.
 */
function reconstructExecutionProgress(
  context: WorkspaceContext,
  job: JobRecord,
): readonly JobExecutionProgress[] {
  let plan: ApprovedRunPlan;
  try {
    plan = context.runPlans.loadApproved(job.planId, job.revision);
  } catch {
    return Object.freeze([]);
  }

  const selected = new Set(job.executionKeys);
  const originJobId = job.resumesJobId ?? job.jobId;
  return Object.freeze(
    plan.executions
      .filter((spec) => selected.has(spec.executionKey))
      .map((spec): JobExecutionProgress => {
        const runId = `run-${originJobId}-${spec.executionKey.slice(0, 16)}`;
        // Status is read-only: do not construct a CheckpointStore until the
        // worker has created this run directory, because its constructor owns
        // writer-side directory creation.
        const events = existsSync(resolveRunDirectory(context.layout, runId))
          ? new CheckpointStore(context.layout, runId).replay().events
          : [];
        const state = deriveExecutionState(spec, events);
        const blocker = state.lastBlocker;
        const rowState: JobExecutionProgress["state"] =
          state.status === "COMPLETED"
            ? "COMPLETED"
            : state.status === "FAILED"
              ? "FAILED"
              : state.status === "OPERATOR_REVIEW"
                ? blocker?.disposition === "HUMAN_CLEARABLE"
                  ? "WAITING_FOR_OPERATOR"
                  : "REVIEW_REQUIRED"
                : job.state;
        return Object.freeze({
          executionKey: spec.executionKey,
          row: spec.row,
          ...(spec.rowId === undefined ? {} : { rowId: spec.rowId }),
          platform: spec.platform,
          state: rowState,
          completedStages: Object.freeze(
            state.stages
              .filter((stage) => stage.disposition === "COMPLETED")
              .map((stage) => stage.stage),
          ),
          ...(state.nextStage === undefined ? {} : { nextStage: state.nextStage }),
          ...(blocker === undefined
            ? {}
            : { blockerCode: blocker.code, blockerMessage: blocker.safeMessage }),
        });
      }),
  );
}

function profileIdsOf(plan: ApprovedRunPlan, executionKeys: readonly string[]): readonly string[] {
  const keys = new Set(executionKeys);
  return Object.freeze([
    ...new Set(
      plan.executions
        .filter((spec) => keys.has(spec.executionKey))
        .map((spec) => spec.profileId ?? plan.profileId),
    ),
  ]);
}

/**
 * Whether a profile lease file is present.
 *
 * Read-only: readiness reports the lease, it never clears one. Only the holder
 * may release a lease, and a stale lease is an operator decision (Decision 1).
 */
function existsLease(context: WorkspaceContext, profileId: string): boolean {
  try {
    return existsSync(join(context.profiles.profileDataDirectory(profileId), ".lease.json"));
  } catch {
    return false;
  }
}
