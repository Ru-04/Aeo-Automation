import assert from "node:assert/strict";
import test from "node:test";

import { createExecutionFixture, seedCompletedStages } from "./execution-fixture.js";

const request = {
  planId: "plan-one",
  revision: 1,
  runId: "run-one",
  executionKey: "execution-one",
} as const;

test("crash before SUBMISSION_ARMED recovers only the safe incomplete stage", async () => {
  const fixture = createExecutionFixture({
    scenario: { type: "BROWSER_CRASH", stage: "READY" },
    recovery: { sessionOutcome: "RECOVERED" },
  });
  try {
    const result = await fixture.orchestrator.execute(request);
    assert.equal(result.status, "COMPLETED");
    assert.equal(fixture.browserRecovery.sessionRecoveryCalls, 1);
    assert.equal(fixture.adapter.calls.filter((call) => call.stage === "READY").length, 2);
    assert.equal(fixture.adapter.calls.filter((call) => call.stage === "SUBMITTED").length, 1);
  } finally {
    fixture.cleanup();
  }
});

test("crash after SUBMISSION_ARMED before confirmed submission never blindly resubmits", async () => {
  const fixture = createExecutionFixture({
    scenario: { type: "BROWSER_CRASH", stage: "SUBMITTED" },
    recovery: { submissionMatch: "ZERO_MATCHES" },
  });
  try {
    const result = await fixture.orchestrator.execute(request);
    assert.equal(result.status, "OPERATOR_REVIEW");
    assert.equal(result.state.lastBlocker?.code, "FAILED_SUBMISSION_ZERO_TURNS");
    assert.equal(fixture.adapter.calls.filter((call) => call.stage === "SUBMITTED").length, 1);
    assert.equal(fixture.browserRecovery.submissionReconciliationCalls, 1);
  } finally {
    fixture.cleanup();
  }
});

test("crash after submission but before its checkpoint reconciles one match without resubmission", async () => {
  const fixture = createExecutionFixture({
    scenario: {
      type: "BROWSER_CRASH",
      stage: "SUBMITTED",
      submissionMayHaveOccurred: true,
    },
    recovery: { submissionMatch: "ONE_MATCH" },
  });
  try {
    const result = await fixture.orchestrator.execute(request);
    assert.equal(result.status, "COMPLETED");
    assert.equal(fixture.adapter.calls.filter((call) => call.stage === "SUBMITTED").length, 1);
    assert.equal(
      result.checkpointEvents.some(
        (event) => event.stage === "SUBMITTED" && event.disposition === "COMPLETED",
      ),
      true,
    );
  } finally {
    fixture.cleanup();
  }
});

test("resume with zero matching result stops for review and does not call submission", async () => {
  const fixture = createExecutionFixture({ recovery: { submissionMatch: "ZERO_MATCHES" } });
  try {
    seedCompletedStages(fixture, ["READY", "SUBMISSION_ARMED"]);
    const result = await fixture.orchestrator.execute(request);
    assert.equal(result.status, "OPERATOR_REVIEW");
    assert.equal(result.state.submissionState, "SUBMISSION_ARMED");
    assert.equal(fixture.adapter.calls.filter((call) => call.stage === "SUBMITTED").length, 0);
  } finally {
    fixture.cleanup();
  }
});

test("resume with exactly one matching result advances to SUBMITTED without calling submission", async () => {
  const fixture = createExecutionFixture({ recovery: { submissionMatch: "ONE_MATCH" } });
  try {
    seedCompletedStages(fixture, ["READY", "SUBMISSION_ARMED"]);
    const result = await fixture.orchestrator.execute(request);
    assert.equal(result.status, "COMPLETED");
    assert.equal(fixture.adapter.calls.filter((call) => call.stage === "SUBMITTED").length, 0);
    assert.equal(fixture.browserRecovery.submissionReconciliationCalls, 1);
  } finally {
    fixture.cleanup();
  }
});

test("resume with duplicate matching results becomes a terminal blocker", async () => {
  const fixture = createExecutionFixture({ recovery: { submissionMatch: "DUPLICATE_MATCHES" } });
  try {
    seedCompletedStages(fixture, ["READY", "SUBMISSION_ARMED"]);
    const result = await fixture.orchestrator.execute(request);
    assert.equal(result.status, "FAILED");
    assert.equal(result.state.lastBlocker?.code, "CONTAMINATED_DUPLICATE_SUBMISSION");
    assert.equal(result.state.submissionState, "AMBIGUOUS");
    assert.equal(fixture.adapter.calls.filter((call) => call.stage === "SUBMITTED").length, 0);
  } finally {
    fixture.cleanup();
  }
});

test("resume with an ambiguous result requires recovery review", async () => {
  const fixture = createExecutionFixture({ recovery: { submissionMatch: "AMBIGUOUS" } });
  try {
    seedCompletedStages(fixture, ["READY", "SUBMISSION_ARMED"]);
    const result = await fixture.orchestrator.execute(request);
    assert.equal(result.status, "OPERATOR_REVIEW");
    assert.equal(result.state.lastBlocker?.code, "SUBMISSION_REVIEW");
    assert.equal(result.state.submissionState, "RECOVERY_REVIEW");
    assert.equal(fixture.adapter.calls.filter((call) => call.stage === "SUBMITTED").length, 0);
  } finally {
    fixture.cleanup();
  }
});
