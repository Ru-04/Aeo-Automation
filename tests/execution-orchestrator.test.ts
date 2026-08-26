import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";

import {
  LockConflictError,
  acquireWorkstationLock,
} from "../src/infrastructure/workstation-lock.js";
import {
  ProfileLeaseConflictError,
  ProfileLeaseManager,
} from "../src/infrastructure/profile-lease-manager.js";
import { createExecutionFixture } from "./execution-fixture.js";

const request = {
  planId: "plan-one",
  revision: 1,
  runId: "run-one",
  executionKey: "execution-one",
} as const;

test("ExecutionOrchestrator completes a mocked run in sequential stage order", async () => {
  const fixture = createExecutionFixture();
  try {
    const result = await fixture.orchestrator.execute(request);
    assert.equal(result.status, "COMPLETED");
    assert.deepEqual(
      fixture.adapter.calls.map((call) => call.stage),
      ["READY", "SUBMISSION_ARMED", "SUBMITTED", "EXTRACTED", "CAPTURED"],
    );
    assert.equal(result.artifacts.length, 5);
    for (const artifact of result.artifacts) {
      const content = fixture.artifacts.read(artifact).toString("utf8");
      assert.equal(content.includes("local prompt never passed"), false);
      assert.equal(content.includes("local account label"), false);
    }
    assert.equal(fixture.plans.terminalStatus("plan-one", 1), "COMPLETED");
    assert.equal(
      fixture.browserSessions.sessions.every((session) => session.closed),
      true,
    );

    const attempts = fixture.adapter.calls.length;
    const replayed = await fixture.orchestrator.execute(request);
    assert.equal(replayed.status, "COMPLETED");
    assert.equal(
      fixture.adapter.calls.length,
      attempts,
      "completed work must not be attempted twice",
    );
  } finally {
    fixture.cleanup();
  }
});

test("required stages execute while omitted stages are checkpointed NOT_REQUIRED", async () => {
  const fixture = createExecutionFixture({ requiredStages: ["READY", "EXTRACTED"] });
  try {
    const result = await fixture.orchestrator.execute(request);
    assert.equal(result.status, "COMPLETED");
    assert.deepEqual(
      fixture.adapter.calls.map((call) => call.stage),
      ["READY", "EXTRACTED"],
    );
    const omitted = result.checkpointEvents.filter((event) => event.disposition === "NOT_REQUIRED");
    assert.equal(omitted.length, 10);
    assert.equal(
      omitted.some((event) => event.stage === "SUBMITTED"),
      true,
    );
  } finally {
    fixture.cleanup();
  }
});

test("retryable failures retry only the same safe stage with evidence", async () => {
  const fixture = createExecutionFixture({
    requiredStages: ["READY", "EXTRACTED"],
    scenario: { type: "RETRY_ONCE", stage: "EXTRACTED" },
  });
  try {
    const result = await fixture.orchestrator.execute(request);
    assert.equal(result.status, "COMPLETED");
    assert.deepEqual(
      fixture.adapter.calls.map((call) => call.stage),
      ["READY", "EXTRACTED", "EXTRACTED"],
    );
    const extracted = result.checkpointEvents.filter((event) => event.stage === "EXTRACTED");
    assert.deepEqual(
      extracted.map((event) => event.disposition),
      ["BLOCKED", "COMPLETED"],
    );
  } finally {
    fixture.cleanup();
  }
});

test("non-retryable failure stops execution and preserves its blocker", async () => {
  const fixture = createExecutionFixture({
    scenario: { type: "SECURITY_BLOCKER", stage: "SUBMITTED" },
  });
  try {
    const result = await fixture.orchestrator.execute(request);
    assert.equal(result.status, "OPERATOR_REVIEW");
    assert.equal(result.state.lastBlocker?.code, "BLOCKED_SECURITY_CHALLENGE");
    assert.deepEqual(
      fixture.adapter.calls.map((call) => call.stage),
      ["READY", "SUBMISSION_ARMED", "SUBMITTED"],
    );
  } finally {
    fixture.cleanup();
  }
});

test("timeout remains human-clearable and does not trigger a blind retry", async () => {
  const fixture = createExecutionFixture({
    scenario: { type: "TIMEOUT", stage: "EXTRACTED" },
  });
  try {
    const result = await fixture.orchestrator.execute(request);
    assert.equal(result.status, "OPERATOR_REVIEW");
    assert.equal(result.state.lastBlocker?.code, "RESPONSE_TIMEOUT");
    assert.equal(fixture.adapter.calls.filter((call) => call.stage === "EXTRACTED").length, 1);
  } finally {
    fixture.cleanup();
  }
});

test("duplicate response is a non-retryable failed execution", async () => {
  const fixture = createExecutionFixture({
    scenario: { type: "DUPLICATE_RESPONSE", stage: "EXTRACTED" },
  });
  try {
    const result = await fixture.orchestrator.execute(request);
    assert.equal(result.status, "FAILED");
    assert.equal(result.state.lastBlocker?.code, "CONTAMINATED_DUPLICATE_SUBMISSION");
    assert.equal(fixture.adapter.calls.filter((call) => call.stage === "EXTRACTED").length, 1);
  } finally {
    fixture.cleanup();
  }
});

test("a stage cannot complete without a durable artifact reference", async () => {
  const fixture = createExecutionFixture({
    requiredStages: ["READY", "EXTRACTED"],
    scenario: { type: "MISSING_ARTIFACT", stage: "EXTRACTED" },
  });
  try {
    const result = await fixture.orchestrator.execute(request);
    assert.equal(result.status, "OPERATOR_REVIEW");
    assert.equal(result.state.lastBlocker?.code, "MISSING_DURABLE_ARTIFACT");
    assert.equal(
      result.checkpointEvents.some(
        (event) => event.stage === "EXTRACTED" && event.disposition === "COMPLETED",
      ),
      false,
    );
  } finally {
    fixture.cleanup();
  }
});

test("workstation lock conflict prevents execution from starting", async () => {
  const fixture = createExecutionFixture();
  const foreign = acquireWorkstationLock(join(fixture.files.root, "runs", ".workstation.lock"), {
    owner: "foreign-runner",
    activeRunId: "run-foreign",
    clientId: fixture.files.layout.clientId,
    workspaceId: fixture.files.layout.workspaceId,
  });
  try {
    await assert.rejects(fixture.orchestrator.execute(request), LockConflictError);
    assert.equal(fixture.adapter.calls.length, 0);
    assert.equal(fixture.browserSessions.opened.length, 0);
  } finally {
    foreign.release();
    fixture.cleanup();
  }
});

test("profile lease conflict prevents stage execution", async () => {
  const fixture = createExecutionFixture();
  const foreign = new ProfileLeaseManager(fixture.profiles).acquire(
    "profile-one",
    "run-foreign",
    "foreign-runner",
  );
  try {
    await assert.rejects(fixture.orchestrator.execute(request), ProfileLeaseConflictError);
    assert.equal(fixture.adapter.calls.length, 0);
    assert.equal(fixture.browserSessions.opened.length, 0);
  } finally {
    foreign.release();
    fixture.cleanup();
  }
});

test("unavailable initial browser session requires operator intervention", async () => {
  const fixture = createExecutionFixture({ browserAvailable: false });
  try {
    const result = await fixture.orchestrator.execute(request);
    assert.equal(result.status, "OPERATOR_REVIEW");
    assert.equal(result.state.lastBlocker?.code, "BROWSER_SESSION_UNAVAILABLE");
    assert.equal(fixture.adapter.calls.length, 0);
  } finally {
    fixture.cleanup();
  }
});
