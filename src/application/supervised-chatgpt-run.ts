import { join } from "node:path";

import type { BrowserRecoveryService, BrowserSessionManager } from "../browser/contracts.js";
import type { ArtifactRepository } from "../persistence/artifact-repository.js";
import type { ProfileRegistry } from "../persistence/profile-registry.js";
import type { RunPlanRepository } from "../persistence/run-plan-repository.js";
import type { ClientWorkspaceStorage } from "../persistence/storage-layout.js";
import type { ProfileLeaseManager } from "../infrastructure/profile-lease-manager.js";
import type { AuditLog } from "../logging/audit-log.js";
import type { Blocker, BlockerCode, BlockerDisposition } from "../domain/blockers.js";
import type { ExecutionResult, StageExecutor } from "../domain/execution.js";
import {
  SUPERVISED_PLATFORMS,
  isSupervisedPlatform,
  resolveExecutionProfileId,
  resolveModelPolicy,
} from "../domain/run-plan.js";
import type { ApprovedRunPlan, ExecutionSpec, ModelPolicy, Platform } from "../domain/run-plan.js";
import { ExecutionOrchestrator } from "./execution-orchestrator.js";
import type { ReconciliationService } from "./reconciliation-service.js";

export interface SupervisedChatGPTRunRequest {
  readonly planId: string;
  readonly revision: number;
  readonly clientId: string;
  readonly workspaceId: string;
  readonly profileId: string;
  readonly executionKey: string;
  readonly runId: string;
  /** Set only after the operator has manually reviewed the command inputs. */
  readonly operatorConfirmed: boolean;
}

/** The approved configuration one supervised execution runs under. */
export interface ChatGPTApprovedConfiguration {
  /** Selects the adapter; only platforms with a wired adapter reach here. */
  readonly platform: Platform;
  readonly model: string;
  readonly mode: string;
  /** Resolved from the approved plan; absent policies resolve to PINNED. */
  readonly modelPolicy: ModelPolicy;
}

export interface SupervisedChatGPTRunBlocked {
  readonly status: "BLOCKED";
  readonly planId: string;
  readonly executionKey: string;
  readonly runId: string;
  readonly blocker: Blocker;
}

export type SupervisedChatGPTRunResult = ExecutionResult | SupervisedChatGPTRunBlocked;

export interface SupervisedChatGPTRunDependencies {
  readonly layout: ClientWorkspaceStorage;
  readonly owner: string;
  readonly runPlans: RunPlanRepository;
  readonly profileRegistry: ProfileRegistry;
  readonly profileLeases: ProfileLeaseManager;
  readonly artifacts: ArtifactRepository;
  readonly browserSessions: BrowserSessionManager;
  readonly browserRecovery: BrowserRecoveryService;
  readonly stageExecutor: (configuration: ChatGPTApprovedConfiguration) => StageExecutor;
  readonly reconciliation: ReconciliationService;
  readonly audit: AuditLog;
  readonly workstationLockPath?: string;
}

function blocker(code: BlockerCode, disposition: BlockerDisposition, safeMessage: string): Blocker {
  return Object.freeze({ code, disposition, observedAt: new Date().toISOString(), safeMessage });
}

function approvedConfiguration(spec: ExecutionSpec): ChatGPTApprovedConfiguration | Blocker {
  const mode = spec.mode;
  const modelPolicy = resolveModelPolicy(spec);
  // Under an unpinned policy the plan still carries policy markers rather than
  // a model name, and readiness does not compare them against the page.
  if (
    modelPolicy === "PINNED" &&
    (spec.model.trim() === "" || mode === undefined || mode.trim() === "")
  ) {
    return blocker(
      "OPERATOR_REVIEW_REQUIRED",
      "REVIEW",
      "The approved ChatGPT model and mode must both be explicitly configured",
    );
  }
  return Object.freeze({
    platform: spec.platform,
    model: spec.model,
    mode: mode ?? "",
    modelPolicy,
  });
}

function isBlocker(value: ChatGPTApprovedConfiguration | Blocker): value is Blocker {
  return "code" in value;
}

/**
 * A narrow local execution use case. It validates supervised command gates,
 * then delegates all mutation, locking, checkpoints, and release behavior to
 * ExecutionOrchestrator.
 */
export class SupervisedChatGPTRunService {
  public constructor(private readonly dependencies: SupervisedChatGPTRunDependencies) {}

  public async execute(request: SupervisedChatGPTRunRequest): Promise<SupervisedChatGPTRunResult> {
    const plan = this.dependencies.runPlans.loadApproved(request.planId, request.revision);
    const preflight = this.preflight(plan, request);
    if (preflight !== undefined) return this.blocked(request, preflight);

    const spec = plan.executions.find(
      (candidate) => candidate.executionKey === request.executionKey,
    );
    if (spec === undefined) {
      return this.blocked(
        request,
        blocker("OPERATOR_REVIEW_REQUIRED", "REVIEW", "Approved execution could not be found"),
      );
    }
    const configuration = approvedConfiguration(spec);
    if (isBlocker(configuration)) return this.blocked(request, configuration);

    const orchestrator = new ExecutionOrchestrator({
      layout: this.dependencies.layout,
      ...(this.dependencies.workstationLockPath === undefined
        ? {}
        : { workstationLockPath: this.dependencies.workstationLockPath }),
      owner: this.dependencies.owner,
      runPlans: this.dependencies.runPlans,
      profileRegistry: this.dependencies.profileRegistry,
      profileLeases: this.dependencies.profileLeases,
      artifacts: this.dependencies.artifacts,
      browserSessions: this.dependencies.browserSessions,
      browserRecovery: this.dependencies.browserRecovery,
      stageExecutor: this.dependencies.stageExecutor(configuration),
      reconciliation: this.dependencies.reconciliation,
      audit: this.dependencies.audit,
    });
    return orchestrator.execute({
      planId: request.planId,
      revision: request.revision,
      runId: request.runId,
      executionKey: request.executionKey,
    });
  }

  private preflight(
    plan: ApprovedRunPlan,
    request: SupervisedChatGPTRunRequest,
  ): Blocker | undefined {
    if (plan.clientId !== request.clientId || plan.workspaceId !== request.workspaceId) {
      return blocker(
        "OPERATOR_REVIEW_REQUIRED",
        "REVIEW",
        "Approved RunPlan client or workspace does not match this command",
      );
    }
    const spec = plan.executions.find(
      (candidate) => candidate.executionKey === request.executionKey,
    );
    // One approved execution per supervised command, on a platform this
    // workspace has an adapter for. Membership is SUPERVISED_PLATFORMS, shared
    // with the adapter dispatch so the two cannot disagree about what may run.
    if (spec === undefined || !isSupervisedPlatform(spec.platform)) {
      return blocker(
        "OPERATOR_REVIEW_REQUIRED",
        "REVIEW",
        `This supervised command can execute only one approved execution on a supported platform (${SUPERVISED_PLATFORMS.join(", ")})`,
      );
    }
    // The operator must attest to the profile the run will actually open, not
    // to the plan-level default it may override.
    if (resolveExecutionProfileId(plan, spec) !== request.profileId) {
      return blocker(
        "OPERATOR_REVIEW_REQUIRED",
        "REVIEW",
        "Confirmed profile does not match the profile this approved execution will open",
      );
    }
    if (!request.operatorConfirmed) {
      return blocker(
        "OPERATOR_REVIEW_REQUIRED",
        "REVIEW",
        "Operator confirmation is required before any ChatGPT submission can be armed",
      );
    }
    return undefined;
  }

  private blocked(
    request: SupervisedChatGPTRunRequest,
    reason: Blocker,
  ): SupervisedChatGPTRunBlocked {
    return Object.freeze({
      status: "BLOCKED",
      planId: request.planId,
      executionKey: request.executionKey,
      runId: request.runId,
      blocker: reason,
    });
  }
}

export function defaultWorkstationLockPath(layout: ClientWorkspaceStorage): string {
  return join(layout.runs, ".execution.lock");
}
