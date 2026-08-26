import { completeRunPlan } from "./run-plan-service.js";
import { deriveExecutionState } from "./execution-state-machine.js";
import type { CheckpointEvent } from "../domain/checkpoints.js";
import type { ApprovedRunPlan, ExecutionSpec } from "../domain/run-plan.js";
import type { ArtifactRepository } from "../persistence/artifact-repository.js";
import type { RunPlanRepository } from "../persistence/run-plan-repository.js";

export interface ExecutionReconciliation {
  readonly complete: boolean;
  readonly reasons: readonly string[];
}

export interface PlanReconciliation {
  readonly complete: boolean;
  readonly executionResults: Readonly<Record<string, ExecutionReconciliation>>;
}

export class ReconciliationService {
  public reconcileExecution(
    spec: ExecutionSpec,
    events: readonly CheckpointEvent[],
    artifacts: ArtifactRepository,
  ): ExecutionReconciliation {
    const relevant = events.filter((event) => event.executionKey === spec.executionKey);
    const state = deriveExecutionState(spec, relevant);
    const reasons: string[] = [];
    if (state.status !== "COMPLETED") reasons.push("required stages are incomplete");
    for (const stage of spec.requiredStages) {
      let completed: CheckpointEvent | undefined;
      for (const event of relevant) {
        if (event.stage === stage && event.disposition === "COMPLETED") completed = event;
      }
      if (completed === undefined) continue;
      if (completed.artifact === undefined) {
        reasons.push(`${stage} has no durable artifact reference`);
      } else {
        const integrity = artifacts.verify(completed.artifact);
        if (!integrity.valid)
          reasons.push(`${stage} artifact failed integrity: ${String(integrity.reason)}`);
      }
    }
    return { complete: reasons.length === 0, reasons: Object.freeze(reasons) };
  }

  public reconcilePlan(
    plan: ApprovedRunPlan,
    events: readonly CheckpointEvent[],
    artifacts: ArtifactRepository,
    plans: RunPlanRepository,
  ): PlanReconciliation {
    const executionResults: Record<string, ExecutionReconciliation> = {};
    for (const spec of plan.executions) {
      executionResults[spec.executionKey] = this.reconcileExecution(spec, events, artifacts);
    }
    const complete = Object.values(executionResults).every((result) => result.complete);
    if (complete && plans.terminalStatus(plan.planId, plan.revision) === undefined) {
      plans.storeCompleted(completeRunPlan(plan));
    }
    return { complete, executionResults: Object.freeze(executionResults) };
  }
}
