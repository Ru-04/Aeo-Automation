import type { ApprovedRunPlan, ExecutionSpec } from "../domain/run-plan.js";
import { immutableClone } from "../security/immutable.js";

export interface PlannedBatch {
  readonly batchNumber: number;
  readonly executions: readonly ExecutionSpec[];
}

export interface BatchPlan {
  readonly planHash: string;
  readonly failurePolicy: ApprovedRunPlan["failurePolicy"];
  readonly batches: readonly PlannedBatch[];
}

export class BatchPlanner {
  public plan(plan: ApprovedRunPlan, maximumExecutionsPerBatch: number): BatchPlan {
    if (!Number.isInteger(maximumExecutionsPerBatch) || maximumExecutionsPerBatch < 1) {
      throw new Error("maximumExecutionsPerBatch must be >= 1");
    }
    const batches: PlannedBatch[] = [];
    for (let index = 0; index < plan.executions.length; index += maximumExecutionsPerBatch) {
      batches.push({
        batchNumber: batches.length + 1,
        executions: plan.executions.slice(index, index + maximumExecutionsPerBatch),
      });
    }
    return immutableClone({
      planHash: plan.approval.planHash,
      failurePolicy: plan.failurePolicy,
      batches,
    });
  }

  public shouldContinueAfterFailure(
    policy: ApprovedRunPlan["failurePolicy"],
    failedExecutionKey: string,
    nextExecution: ExecutionSpec,
  ): boolean {
    if (policy === "STOP") return false;
    return nextExecution.executionKey !== failedExecutionKey;
  }
}
