import type { CheckpointEvent } from "../domain/checkpoints.js";
import type { ExecutionState, PlannedStage } from "../domain/execution.js";
import type { ExecutionSpec } from "../domain/run-plan.js";
import { EXECUTION_STAGES, type ExecutionStage, type StageState } from "../domain/stages.js";
import { deriveSubmissionSafetyState } from "../domain/submission.js";
import { immutableClone } from "../security/immutable.js";

export function planExecutionStages(spec: ExecutionSpec): readonly PlannedStage[] {
  const required = new Set(spec.requiredStages);
  if (required.size !== spec.requiredStages.length)
    throw new Error("requiredStages contains duplicates");
  if (required.has("SUBMITTED") && !required.has("SUBMISSION_ARMED")) {
    throw new Error("SUBMITTED requires SUBMISSION_ARMED in the approved stage plan");
  }
  let previousIndex = -1;
  for (const stage of spec.requiredStages) {
    const index = EXECUTION_STAGES.indexOf(stage);
    if (index < previousIndex) throw new Error("requiredStages must follow canonical stage order");
    previousIndex = index;
  }
  return Object.freeze(
    EXECUTION_STAGES.map((stage) => ({
      stage,
      disposition: required.has(stage) ? ("PENDING" as const) : ("NOT_REQUIRED" as const),
    })),
  );
}

export function deriveExecutionState(
  spec: ExecutionSpec,
  events: readonly CheckpointEvent[],
): ExecutionState {
  const states = planExecutionStages(spec).map<StageState>((stage) => ({ ...stage }));
  let lastBlockingEvent: CheckpointEvent | undefined;
  for (const event of events) {
    if (event.executionKey !== spec.executionKey) continue;
    const index = EXECUTION_STAGES.indexOf(event.stage);
    const current = states[index];
    if (current === undefined) throw new Error(`Unknown checkpoint stage: ${event.stage}`);
    if (event.disposition === "COMPLETED") {
      states[index] = {
        stage: event.stage,
        disposition: "COMPLETED",
        ...(event.artifact === undefined ? {} : { artifactId: event.artifact.artifactId }),
      };
      if (lastBlockingEvent?.stage === event.stage) lastBlockingEvent = undefined;
    } else if (event.disposition === "NOT_REQUIRED") {
      if (spec.requiredStages.includes(event.stage)) {
        throw new Error(`Required stage cannot be checkpointed NOT_REQUIRED: ${event.stage}`);
      }
      states[index] = { stage: event.stage, disposition: "NOT_REQUIRED" };
    } else if (event.disposition === "BLOCKED") {
      lastBlockingEvent = event;
    }
  }

  const next = states.find((stage) => stage.disposition === "PENDING")?.stage;
  const complete = next === undefined;
  let status: ExecutionState["status"];
  if (complete) status = "COMPLETED";
  else if (lastBlockingEvent?.blocker?.disposition === "SAME_STAGE_RETRY") status = "RETRY_PENDING";
  else if (
    lastBlockingEvent?.blocker?.disposition === "REVIEW" ||
    lastBlockingEvent?.blocker?.disposition === "HUMAN_CLEARABLE"
  )
    status = "OPERATOR_REVIEW";
  else if (lastBlockingEvent?.blocker?.disposition === "TERMINAL") status = "FAILED";
  else if (lastBlockingEvent !== undefined) status = "BLOCKED";
  else if (events.some((event) => event.executionKey === spec.executionKey)) status = "RUNNING";
  else status = "INITIALIZED";

  const state: ExecutionState = {
    executionKey: spec.executionKey,
    status,
    stages: states,
    ...(next === undefined ? {} : { nextStage: next }),
    ...(lastBlockingEvent?.blocker === undefined ? {} : { lastBlocker: lastBlockingEvent.blocker }),
    ...(lastBlockingEvent === undefined ? {} : { lastBlockedStage: lastBlockingEvent.stage }),
    submissionState: deriveSubmissionSafetyState(
      events.filter((event) => event.executionKey === spec.executionKey),
      complete,
    ),
  };
  return immutableClone(state);
}

export function assertSequentialStage(state: ExecutionState, stage: ExecutionStage): void {
  if (state.status === "COMPLETED") throw new Error("Execution is already complete");
  if (state.nextStage !== stage) {
    throw new Error(`Stage ${stage} cannot execute before ${String(state.nextStage)}`);
  }
}
