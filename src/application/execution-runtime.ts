import { join } from "node:path";

import type { BrowserRecoveryService, BrowserSessionManager } from "../browser/contracts.js";
import type { ScreencastAdapter } from "../browser/adapters/screencast/contracts.js";
import type { ExecutionResult, StageExecutor } from "../domain/execution.js";
import type { Principal } from "../domain/principal.js";
import type { ApprovedRunPlan, ExecutionSpec, Platform } from "../domain/run-plan.js";
import { resolveExecutionProfileId } from "../domain/run-plan.js";
import type { RuntimeConfig } from "../domain/runtime-config.js";
import { ProfileLeaseManager } from "../infrastructure/profile-lease-manager.js";
import type { PythonToolExecutor } from "../infrastructure/python-tool-runner.js";
import { WorkbookRowGuardReader } from "../infrastructure/workbook-row-guard-reader.js";
import { ExecutionOrchestrator } from "./execution-orchestrator.js";
import { ReconciliationService } from "./reconciliation-service.js";
import type { PlatformExecutionPolicy } from "./platform-execution-policy.js";
import { planExecutionPolicy } from "./platform-execution-policy.js";
import { DeterministicProviderJudgmentSource } from "./stages/provider-judgment.js";
import { createPostCapturePipeline } from "./stages/post-capture-pipeline.js";
import { taskScopeDefinition } from "./task-scope.js";
import type { WorkspaceContext, WorkspaceContextProvider } from "./workspace-context.js";

/**
 * One unit of browser work a worker has claimed.
 *
 * It names only identifiers the server issued. No path, no configuration and no
 * credential crosses this boundary: everything else is resolved from the
 * Principal and the trusted WorkspaceContext.
 */
export interface ClaimedJob {
  readonly jobId: string;
  readonly planId: string;
  readonly revision: number;
  readonly planHash: string;
  readonly workbookId: string;
  readonly executionKeys: readonly string[];
  /** A new, explicitly requested resume may re-attempt a human-clearable stage. */
  readonly resumeHumanClearable: boolean;
  /** Stable per execution so a resumed job replays the same checkpoint history. */
  readonly runIdFor: (executionKey: string) => string;
}

export interface ExecutionRuntimeDependencies {
  readonly config: RuntimeConfig;
  readonly workspaces: WorkspaceContextProvider;
  readonly platformPolicy: PlatformExecutionPolicy;
  readonly browserSessions: BrowserSessionManager;
  readonly browserRecovery: BrowserRecoveryService;
  /** Builds the existing platform adapter for one execution's platform. */
  readonly platformAdapterFor: (
    platform: Platform,
    spec: ExecutionSpec,
    context: WorkspaceContext,
  ) => StageExecutor;
  readonly screencast: ScreencastAdapter;
  readonly python: PythonToolExecutor;
  readonly classifyScript: string;
  readonly guardScript: string;
  /** Identifies the lock holder in audit records. */
  readonly owner: string;
}

export interface ExecuteClaimedJobResult {
  readonly jobId: string;
  readonly executions: readonly ExecutionResult[];
  /** True when every approved execution reached COMPLETED. */
  readonly completed: boolean;
}

/**
 * The single entry point a worker calls to execute or resume a claimed job.
 *
 * Everything the run needs is assembled here from the Principal and trusted
 * configuration: repositories, leases, checkpoints, the platform adapter and the
 * post-capture pipeline. A worker therefore holds no knowledge of storage
 * layout, profile directories or Screencast configuration, and has no way to
 * supply any of them.
 *
 * Execute and resume are the same call. The orchestrator replays checkpoints and
 * starts at the first incomplete stage, so a job that already passed CAPTURED
 * continues from there and cannot re-enter submission.
 */
export interface ExecutionRuntime {
  execute(principal: Principal, job: ClaimedJob): Promise<ExecuteClaimedJobResult>;
}

class DefaultExecutionRuntime implements ExecutionRuntime {
  public constructor(private readonly dependencies: ExecutionRuntimeDependencies) {}

  public async execute(principal: Principal, job: ClaimedJob): Promise<ExecuteClaimedJobResult> {
    const context = this.dependencies.workspaces.forPrincipal(principal);
    const plan = context.runPlans.loadApproved(job.planId, job.revision);
    if (plan.approval.planHash !== job.planHash) {
      throw new Error("Claimed job does not match the approved plan hash");
    }

    // The policy comes from the plan, not from whatever this process was
    // constructed with. The worker used to build one with no target display
    // names and a scope nobody had approved, which is how a FULL run could be
    // scored against a target it had never been told the name of.
    const policy = planExecutionPolicy(plan);

    const results: ExecutionResult[] = [];
    // Sequential by contract: one browser job at a time, and a failure policy of
    // STOP must not have later rows already in flight when it triggers.
    for (const executionKey of job.executionKeys) {
      const spec = plan.executions.find((candidate) => candidate.executionKey === executionKey);
      if (spec === undefined) {
        throw new Error(`Execution is not present in the approved plan: ${executionKey}`);
      }
      const result = await this.executeOne(context, plan, spec, job, policy);
      results.push(result);
      if (result.status !== "COMPLETED" && plan.failurePolicy === "STOP") break;
    }

    return Object.freeze({
      jobId: job.jobId,
      executions: Object.freeze(results),
      completed:
        results.length === job.executionKeys.length &&
        results.every((result) => result.status === "COMPLETED"),
    });
  }

  private async executeOne(
    context: WorkspaceContext,
    plan: ApprovedRunPlan,
    spec: ExecutionSpec,
    job: ClaimedJob,
    /** Rebuilt from this plan, so the run uses the terms it was approved under. */
    policy: PlatformExecutionPolicy,
  ): Promise<ExecutionResult> {
    const workbook = context.workbooks.require(job.workbookId);
    if (workbook.fingerprint !== plan.inputFingerprint) {
      throw new Error("The workbook changed after this plan was approved");
    }

    const guards = new WorkbookRowGuardReader(
      this.dependencies.python,
      this.dependencies.guardScript,
    );
    const scope = taskScopeDefinition(policy.taskScope);

    // The post-capture stages share this execution's artifact repository and, via
    // the orchestrator, its checkpoint store -- so platform and post-capture
    // stages record against one identity and one history.
    const stageExecutor = createPostCapturePipeline({
      platformAdapter: this.dependencies.platformAdapterFor(spec.platform, spec, context),
      artifacts: context.artifacts,
      outputs: context.outputs,
      screencast: this.dependencies.screencast,
      python: this.dependencies.python,
      classifyScript: this.dependencies.classifyScript,
      gateway: context.workbookGateway,
      guards,
      clientId: context.clientId,
      workspaceId: context.workspaceId,
      planId: plan.planId,
      jobId: job.jobId,
      workbookId: workbook.workbookId,
      sourceWorkbookPath: context.workbooks.resolvePayloadPath(workbook.workbookId),
      outputDisplayName: outputNameFor(workbook.displayName),
      workbookExtension: workbook.extension,
      contentType: contentTypeFor(workbook.extension),
      // Only supplied when the scope actually writes an answer-derived field, so
      // a narrower scope never depends on target-name configuration.
      ...(scope.dependencies.includes("TARGET_NAMES")
        ? {
            providerJudgments: new DeterministicProviderJudgmentSource({
              targetDisplayNames: policy.targetDisplayNames,
            }),
          }
        : {}),
    });

    const orchestrator = new ExecutionOrchestrator({
      layout: context.layout,
      workstationLockPath: join(context.layout.runs, ".execution.lock"),
      owner: this.dependencies.owner,
      runPlans: context.runPlans,
      profileRegistry: context.profiles,
      profileLeases: new ProfileLeaseManager(context.profiles),
      artifacts: context.artifacts,
      browserSessions: this.dependencies.browserSessions,
      browserRecovery: this.dependencies.browserRecovery,
      stageExecutor,
      reconciliation: new ReconciliationService(),
      audit: context.audit,
    });

    // The profile is resolved from the approved plan, never from the job.
    resolveExecutionProfileId(plan, spec);
    return orchestrator.execute({
      planId: plan.planId,
      revision: plan.revision,
      runId: job.runIdFor(spec.executionKey),
      executionKey: spec.executionKey,
      resumeHumanClearable: job.resumeHumanClearable,
    });
  }
}

function outputNameFor(displayName: string): string {
  const withoutExtension = displayName.replace(/\.[A-Za-z0-9]{1,8}$/u, "");
  return `${withoutExtension} - completed.xlsx`;
}

function contentTypeFor(extension: string): string {
  if (extension === ".csv") return "text/csv";
  return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
}

/**
 * Builds the production execution runtime.
 *
 * This is the boundary the future worker calls. It is deliberately the only
 * place the orchestrator, the platform adapter and the post-capture pipeline are
 * assembled, so a worker cannot compose a partial pipeline that stops at
 * CAPTURED while the plan requires VERIFIED.
 */
export function createExecutionRuntime(
  dependencies: ExecutionRuntimeDependencies,
): ExecutionRuntime {
  return new DefaultExecutionRuntime(dependencies);
}
