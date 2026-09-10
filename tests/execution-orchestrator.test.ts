import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";

import { recoveredConversationUrlFrom } from "../src/application/execution-orchestrator.js";
import { ArtifactRepository } from "../src/persistence/artifact-repository.js";
import type { ArtifactReference } from "../src/domain/artifacts.js";
import { createTestLayout } from "./test-layout.js";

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

test("an explicit resume may re-attempt the human-clearable stage but an ordinary replay may not", async () => {
  const fixture = createExecutionFixture({
    scenario: { type: "TIMEOUT", stage: "READY" },
  });
  try {
    const first = await fixture.orchestrator.execute(request);
    assert.equal(first.status, "OPERATOR_REVIEW");
    assert.equal(fixture.adapter.calls.filter((call) => call.stage === "READY").length, 1);

    await fixture.orchestrator.execute(request);
    assert.equal(
      fixture.adapter.calls.filter((call) => call.stage === "READY").length,
      1,
      "replaying the original job must not clear a human blocker",
    );

    await fixture.orchestrator.execute({ ...request, resumeHumanClearable: true });
    assert.equal(
      fixture.adapter.calls.filter((call) => call.stage === "READY").length,
      2,
      "a separately authorized resume may re-check the blocked stage",
    );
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

/* ------------------------- conversation recovery -------------------------- */

test("the conversation address is recovered from the SUBMITTED record, not the armed one", () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    const armed = artifacts.write({
      runId: "run-recovery",
      kind: "submission-observation",
      logicalName: "exec-one-armed.json",
      contentType: "application/json",
      // Where the prompt was typed: the platform's home page, not a conversation.
      data: JSON.stringify({ conversationUrl: "https://www.perplexity.ai/" }),
    });
    const submitted = artifacts.write({
      runId: "run-recovery",
      kind: "submission-observation",
      logicalName: "exec-one-submitted.json",
      contentType: "application/json",
      data: JSON.stringify({
        conversationUrl: "https://www.perplexity.ai/search/1ca10eeb-bfbe-4b86-81a2-17c128df7809",
      }),
    });

    const events = [
      {
        executionKey: "exec-one",
        stage: "SUBMISSION_ARMED",
        disposition: "COMPLETED",
        artifact: armed,
      },
      {
        executionKey: "exec-one",
        stage: "SUBMITTED",
        disposition: "COMPLETED",
        artifact: submitted,
      },
    ] as never;

    assert.equal(
      recoveredConversationUrlFrom(events, "exec-one", artifacts),
      "https://www.perplexity.ai/search/1ca10eeb-bfbe-4b86-81a2-17c128df7809",
    );
    // Selected by stage, not by position: an arming recorded after the
    // submission -- a re-arm on retry -- must not displace it.
    const reordered = [
      {
        executionKey: "exec-one",
        stage: "SUBMITTED",
        disposition: "COMPLETED",
        artifact: submitted,
      },
      {
        executionKey: "exec-one",
        stage: "SUBMISSION_ARMED",
        disposition: "COMPLETED",
        artifact: armed,
      },
    ] as never;
    assert.equal(
      recoveredConversationUrlFrom(reordered, "exec-one", artifacts),
      "https://www.perplexity.ai/search/1ca10eeb-bfbe-4b86-81a2-17c128df7809",
    );

    // Another execution's submission is never borrowed.
    assert.equal(recoveredConversationUrlFrom(events, "exec-two", artifacts), undefined);
  } finally {
    fixture.cleanup();
  }
});

test("an unusable recorded address is reported as absent rather than guessed at", () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    const write = (data: unknown): ArtifactReference =>
      artifacts.write({
        runId: "run-recovery",
        kind: "submission-observation",
        logicalName: `exec-${String(Math.random()).slice(2)}.json`,
        contentType: "application/json",
        data: JSON.stringify(data),
      });
    const eventsFor = (artifact: ArtifactReference): never =>
      [
        { executionKey: "exec-one", stage: "SUBMITTED", disposition: "COMPLETED", artifact },
      ] as never;

    // Plain HTTP is refused: evidence must not be fetched over an unprotected
    // address, and a downgrade is a signal in itself.
    assert.equal(
      recoveredConversationUrlFrom(
        eventsFor(write({ conversationUrl: "http://www.perplexity.ai/search/x" })),
        "exec-one",
        artifacts,
      ),
      undefined,
    );
    assert.equal(
      recoveredConversationUrlFrom(
        eventsFor(write({ conversationUrl: 42 })),
        "exec-one",
        artifacts,
      ),
      undefined,
    );
    assert.equal(
      recoveredConversationUrlFrom(eventsFor(write({})), "exec-one", artifacts),
      undefined,
    );
  } finally {
    fixture.cleanup();
  }
});
