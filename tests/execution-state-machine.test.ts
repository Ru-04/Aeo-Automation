import assert from "node:assert/strict";
import test from "node:test";

import {
  assertSequentialStage,
  deriveExecutionState,
  planExecutionStages,
} from "../src/application/execution-state-machine.js";
import type { CheckpointEvent } from "../src/domain/checkpoints.js";
import type { ExecutionSpec } from "../src/domain/run-plan.js";

const spec: ExecutionSpec = {
  executionKey: "execution-one",
  workbookFingerprint: "a".repeat(64),
  sheet: "Prompts",
  row: 2,
  platform: "chatgpt",
  model: "ChatGPT",
  mode: "ChatGPT",
  exactPrompt: "local prompt",
  promptSha256: "b".repeat(64),
  targetHostname: "example.com",
  requiredStages: ["READY", "SUBMISSION_ARMED", "SUBMITTED"],
  outputFields: ["citation"],
};

test("execution state machine plans canonical required and NOT_REQUIRED stages", () => {
  const planned = planExecutionStages(spec);
  assert.equal(planned.find((item) => item.stage === "READY")?.disposition, "PENDING");
  assert.equal(planned.find((item) => item.stage === "EXTRACTED")?.disposition, "NOT_REQUIRED");
  const initial = deriveExecutionState(spec, []);
  assert.equal(initial.status, "INITIALIZED");
  assert.equal(initial.nextStage, "READY");
  assert.throws(() => assertSequentialStage(initial, "SUBMITTED"), /cannot execute before READY/u);
});

test("execution state machine rejects an unsafe submission plan without SUBMISSION_ARMED", () => {
  assert.throws(
    () => planExecutionStages({ ...spec, requiredStages: ["READY", "SUBMITTED"] }),
    /SUBMITTED requires SUBMISSION_ARMED/u,
  );
});

test("a successful retry clears the earlier retry blocker", () => {
  const base = {
    schemaVersion: "1",
    clientId: "client-one",
    workspaceId: "workspace-one",
    runId: "run-one",
    executionKey: "execution-one",
    previousEventHash: null,
    occurredAt: "2026-08-25T00:00:00.000Z",
  } as const;
  const events = [
    {
      ...base,
      eventId: "blocked",
      eventHash: "hash-one",
      sequence: 1,
      stage: "READY",
      disposition: "BLOCKED",
      blocker: {
        code: "UI_CONTRACT_CHANGED",
        disposition: "SAME_STAGE_RETRY",
        observedAt: base.occurredAt,
        safeMessage: "evidenced zero effect",
      },
    },
    {
      ...base,
      eventId: "completed",
      eventHash: "hash-two",
      sequence: 2,
      previousEventHash: "hash-one",
      stage: "READY",
      disposition: "COMPLETED",
    },
  ] satisfies readonly CheckpointEvent[];
  const state = deriveExecutionState(spec, events);
  assert.equal(state.status, "RUNNING");
  assert.equal(state.nextStage, "SUBMISSION_ARMED");
  assert.equal(state.lastBlocker, undefined);
});
