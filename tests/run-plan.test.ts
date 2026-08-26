import assert from "node:assert/strict";
import test from "node:test";

import {
  approveRunPlan,
  completeRunPlan,
  createDraftRunPlan,
  hashRunPlanDefinition,
  supersedeRunPlan,
  verifyApprovedRunPlan,
} from "../src/application/run-plan-service.js";
import type { DraftRunPlanInput } from "../src/application/run-plan-service.js";
import { RunPlanRepository } from "../src/persistence/run-plan-repository.js";
import { createTestLayout } from "./test-layout.js";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

function planInput(): DraftRunPlanInput {
  return {
    planId: "plan-one",
    clientId: "client-one",
    workspaceId: "workspace-one",
    profileId: "profile-one",
    revision: 1,
    createdAt: "2026-08-25T00:00:00.000Z",
    inputFingerprint: HASH_A,
    failurePolicy: "STOP",
    executions: [
      {
        executionKey: "execution-one",
        workbookFingerprint: HASH_A,
        sheet: "Prompts",
        row: 3,
        rowId: "P1",
        platform: "chatgpt",
        model: "ChatGPT",
        mode: "ChatGPT",
        exactPrompt: "Approved prompt",
        promptSha256: HASH_B,
        targetHostname: "example.com",
        requiredStages: ["READY", "SUBMISSION_ARMED", "SUBMITTED"],
        outputFields: ["citation"],
      },
    ],
  };
}

test("RunPlan canonical hash is stable across object property order", () => {
  const first = createDraftRunPlan(planInput());
  const original = planInput();
  const reordered = createDraftRunPlan({
    executions: original.executions,
    failurePolicy: original.failurePolicy,
    inputFingerprint: original.inputFingerprint,
    createdAt: original.createdAt,
    revision: original.revision,
    workspaceId: original.workspaceId,
    clientId: original.clientId,
    profileId: original.profileId,
    planId: original.planId,
  });
  assert.equal(hashRunPlanDefinition(first), hashRunPlanDefinition(reordered));
});

test("RunPlan approval lifecycle is immutable and integrity checked", () => {
  const draft = createDraftRunPlan(planInput());
  const approved = approveRunPlan(draft, "operator-one", "2026-08-25T01:00:00.000Z");
  assert.equal(draft.status, "DRAFT");
  assert.equal(approved.status, "APPROVED");
  assert.equal(verifyApprovedRunPlan(approved), true);
  assert.equal(Object.isFrozen(approved), true);
  assert.equal(Object.isFrozen(approved.executions), true);
  assert.throws(() => {
    (approved.executions as unknown as Array<unknown>).push("mutation");
  }, TypeError);

  const superseded = supersedeRunPlan(approved, HASH_B, "2026-08-25T02:00:00.000Z");
  assert.equal(superseded.status, "SUPERSEDED");
  assert.equal(approved.status, "APPROVED");

  const completed = completeRunPlan(approved, "2026-08-25T03:00:00.000Z");
  assert.equal(completed.status, "COMPLETED");
  assert.equal(completed.approval.planHash, approved.approval.planHash);
});

test("approved plan hash changes when approved content changes", () => {
  const first = createDraftRunPlan(planInput());
  const changed = createDraftRunPlan({ ...planInput(), failurePolicy: "CONTINUE_INDEPENDENT" });
  assert.notEqual(hashRunPlanDefinition(first), hashRunPlanDefinition(changed));
});

test("approved model and mode are required plan facts and affect the canonical hash", () => {
  const first = createDraftRunPlan(planInput());
  const input = planInput();
  const execution = input.executions[0];
  if (execution === undefined) throw new Error("test plan must contain one execution");
  const changedMode = createDraftRunPlan({
    ...input,
    executions: [{ ...execution, mode: "Different mode" }],
  });
  assert.notEqual(hashRunPlanDefinition(first), hashRunPlanDefinition(changedMode));
  assert.throws(
    () =>
      createDraftRunPlan({
        ...input,
        executions: [{ ...execution, model: "" }],
      }),
    /model must not be empty/u,
  );
});

test("RunPlanRepository stores approved plans immutably and verifies them on load", () => {
  const fixture = createTestLayout();
  try {
    const repository = new RunPlanRepository(fixture.layout);
    const draft = createDraftRunPlan(planInput());
    repository.saveDraft(draft);
    const approved = approveRunPlan(draft, "operator-one", "2026-08-25T01:00:00.000Z");
    const path = repository.storeApproved(approved);
    assert.equal(repository.storeApproved(approved), path);
    const loaded = repository.loadApproved("plan-one", 1);
    assert.equal(loaded.approval.planHash, approved.approval.planHash);
    assert.equal(Object.isFrozen(loaded), true);

    const changedDraft = createDraftRunPlan({
      ...planInput(),
      failurePolicy: "CONTINUE_INDEPENDENT",
    });
    const changedApproval = approveRunPlan(
      changedDraft,
      "operator-one",
      "2026-08-25T02:00:00.000Z",
    );
    assert.throws(() => repository.storeApproved(changedApproval), /immutable approved/u);
  } finally {
    fixture.cleanup();
  }
});

test("RunPlanRepository persists lifecycle state independently from checkpoints", () => {
  const fixture = createTestLayout();
  try {
    const repository = new RunPlanRepository(fixture.layout);
    const approved = approveRunPlan(createDraftRunPlan(planInput()), "operator-one");
    repository.storeApproved(approved);
    assert.equal(repository.terminalStatus("plan-one", 1), undefined);
    repository.storeCompleted(completeRunPlan(approved));
    assert.equal(repository.terminalStatus("plan-one", 1), "COMPLETED");
    assert.throws(
      () => repository.storeSuperseded(supersedeRunPlan(approved, HASH_B)),
      /completed RunPlan cannot be superseded/u,
    );
  } finally {
    fixture.cleanup();
  }
});
