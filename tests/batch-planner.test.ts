import assert from "node:assert/strict";
import test from "node:test";

import { BatchPlanner } from "../src/application/batch-planner.js";
import { approveRunPlan, createDraftRunPlan } from "../src/application/run-plan-service.js";
import type { ApprovedRunPlan, ExecutionSpec } from "../src/domain/run-plan.js";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function execution(index: number): ExecutionSpec {
  return {
    executionKey: `execution-${String(index)}`,
    workbookFingerprint: HASH_A,
    sheet: "Prompts",
    row: index + 1,
    platform: "chatgpt",
    model: "ChatGPT",
    mode: "ChatGPT",
    exactPrompt: `local prompt ${String(index)}`,
    promptSha256: HASH_B,
    targetHostname: "example.com",
    requiredStages: ["READY"],
    outputFields: ["citation"],
  };
}

function plan(policy: ApprovedRunPlan["failurePolicy"]): ApprovedRunPlan {
  return approveRunPlan(
    createDraftRunPlan({
      planId: `plan-${policy.toLowerCase().replaceAll("_", "-")}`,
      clientId: "client-one",
      workspaceId: "workspace-one",
      profileId: "profile-one",
      revision: 1,
      createdAt: "2026-08-25T00:00:00.000Z",
      inputFingerprint: HASH_A,
      failurePolicy: policy,
      executions: [execution(1), execution(2), execution(3), execution(4), execution(5)],
    }),
    "operator-one",
  );
}

test("BatchPlanner produces bounded sequential batches without executing them", () => {
  const planner = new BatchPlanner();
  const result = planner.plan(plan("STOP"), 2);
  assert.deepEqual(
    result.batches.map((batch) => batch.executions.length),
    [2, 2, 1],
  );
  assert.deepEqual(
    result.batches.map((batch) => batch.batchNumber),
    [1, 2, 3],
  );
  assert.deepEqual(
    result.batches.flatMap((batch) => batch.executions.map((item) => item.executionKey)),
    ["execution-1", "execution-2", "execution-3", "execution-4", "execution-5"],
  );
});

test("stop-on-first-failure policy prevents the next independent row", () => {
  const planner = new BatchPlanner();
  assert.equal(planner.shouldContinueAfterFailure("STOP", "execution-1", execution(2)), false);
});

test("continue-independent-rows policy advances only to a different execution", () => {
  const planner = new BatchPlanner();
  assert.equal(
    planner.shouldContinueAfterFailure("CONTINUE_INDEPENDENT", "execution-1", execution(2)),
    true,
  );
  assert.equal(
    planner.shouldContinueAfterFailure("CONTINUE_INDEPENDENT", "execution-2", execution(2)),
    false,
  );
});
