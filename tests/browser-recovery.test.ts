import assert from "node:assert/strict";
import test from "node:test";

import { createExecutionFixture } from "./execution-fixture.js";

const request = {
  planId: "plan-one",
  revision: 1,
  runId: "run-one",
  executionKey: "execution-one",
} as const;

test("browser crash with an unavailable recovery session stops for operator intervention", async () => {
  const fixture = createExecutionFixture({
    scenario: { type: "BROWSER_CRASH", stage: "READY" },
    recovery: { sessionOutcome: "SESSION_UNAVAILABLE" },
  });
  try {
    const result = await fixture.orchestrator.execute(request);
    assert.equal(result.status, "OPERATOR_REVIEW");
    assert.equal(result.state.lastBlocker?.code, "BROWSER_SESSION_UNAVAILABLE");
    assert.equal(fixture.adapter.calls.length, 1);
  } finally {
    fixture.cleanup();
  }
});

test("browser recovery can explicitly require operator intervention", async () => {
  const fixture = createExecutionFixture({
    scenario: { type: "BROWSER_CRASH", stage: "READY" },
    recovery: { sessionOutcome: "OPERATOR_INTERVENTION_REQUIRED" },
  });
  try {
    const result = await fixture.orchestrator.execute(request);
    assert.equal(result.status, "OPERATOR_REVIEW");
    assert.equal(result.state.lastBlocker?.code, "OPERATOR_REVIEW_REQUIRED");
    assert.equal(fixture.adapter.calls.length, 1);
  } finally {
    fixture.cleanup();
  }
});
