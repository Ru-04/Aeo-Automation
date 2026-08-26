import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import test from "node:test";

import type { CheckpointEvent } from "../src/domain/checkpoints.js";
import {
  checkpointEventHash,
  CheckpointIntegrityError,
  CheckpointStore,
} from "../src/persistence/checkpoint-store.js";
import { acquireTestWorkstationLease, createTestLayout } from "./test-layout.js";

const baseInput = {
  clientId: "client-one",
  workspaceId: "workspace-one",
  runId: "run-one",
  executionKey: "execution-one",
  disposition: "COMPLETED",
} as const;

function nextEvent(
  first: CheckpointEvent,
  overrides: Partial<CheckpointEvent> = {},
): CheckpointEvent {
  const withoutHash = {
    schemaVersion: "1",
    eventId: "event-two",
    sequence: 2,
    previousEventHash: first.eventHash,
    occurredAt: "2026-08-25T02:00:00.000Z",
    clientId: first.clientId,
    workspaceId: first.workspaceId,
    runId: first.runId,
    executionKey: first.executionKey,
    stage: "SUBMISSION_ARMED",
    disposition: "COMPLETED",
    ...overrides,
  } as const;
  const { eventHash: ignored, ...hashInput } = withoutHash as CheckpointEvent;
  void ignored;
  return { ...hashInput, eventHash: checkpointEventHash(hashInput) };
}

test("CheckpointStore appends and replays an intact hash chain", () => {
  const fixture = createTestLayout();
  try {
    const lease = acquireTestWorkstationLease(fixture);
    const store = new CheckpointStore(fixture.layout, "run-one", lease);
    const first = store.append({ ...baseInput, eventId: "event-one", stage: "READY" });
    const second = store.append({
      ...baseInput,
      eventId: "event-two",
      stage: "SUBMISSION_ARMED",
    });
    const replay = store.replay();
    assert.equal(replay.truncatedTail, false);
    assert.equal(replay.events.length, 2);
    assert.equal(first.sequence, 1);
    assert.equal(second.sequence, 2);
    assert.equal(second.previousEventHash, first.eventHash);
    lease.release();
  } finally {
    fixture.cleanup();
  }
});

test("CheckpointStore ignores only an unterminated truncated final event", () => {
  const fixture = createTestLayout();
  try {
    const lease = acquireTestWorkstationLease(fixture);
    const store = new CheckpointStore(fixture.layout, "run-one", lease);
    store.append({ ...baseInput, eventId: "event-one", stage: "READY" });
    appendFileSync(store.path(), '{"schemaVersion":"1"', "utf8");
    const replay = store.replay();
    assert.equal(replay.events.length, 1);
    assert.equal(replay.truncatedTail, true);
    assert.throws(
      () => store.append({ ...baseInput, eventId: "event-two", stage: "SUBMISSION_ARMED" }),
      CheckpointIntegrityError,
    );
    lease.release();
  } finally {
    fixture.cleanup();
  }
});

test("CheckpointStore treats a valid but unterminated final event as an incomplete tail", () => {
  const fixture = createTestLayout();
  try {
    const lease = acquireTestWorkstationLease(fixture);
    const store = new CheckpointStore(fixture.layout, "run-one", lease);
    const first = store.append({ ...baseInput, eventId: "event-one", stage: "READY" });
    const unterminated = nextEvent(first);
    appendFileSync(store.path(), JSON.stringify(unterminated), "utf8");
    const replay = store.replay();
    assert.equal(replay.events.length, 1);
    assert.equal(replay.truncatedTail, true);
    lease.release();
  } finally {
    fixture.cleanup();
  }
});

test("CheckpointStore rejects duplicate event IDs", () => {
  const fixture = createTestLayout();
  try {
    const lease = acquireTestWorkstationLease(fixture);
    const store = new CheckpointStore(fixture.layout, "run-one", lease);
    const first = store.append({ ...baseInput, eventId: "event-one", stage: "READY" });
    const duplicate = nextEvent(first, { eventId: first.eventId });
    appendFileSync(store.path(), `${JSON.stringify(duplicate)}\n`, "utf8");
    assert.throws(() => store.replay(), /Duplicate event ID/u);
    lease.release();
  } finally {
    fixture.cleanup();
  }
});

test("CheckpointStore rejects invalid sequence numbers", () => {
  const fixture = createTestLayout();
  try {
    const lease = acquireTestWorkstationLease(fixture);
    const store = new CheckpointStore(fixture.layout, "run-one", lease);
    const first = store.append({ ...baseInput, eventId: "event-one", stage: "READY" });
    const invalid = nextEvent(first, { sequence: 3 });
    appendFileSync(store.path(), `${JSON.stringify(invalid)}\n`, "utf8");
    assert.throws(() => store.replay(), /Invalid sequence/u);
    lease.release();
  } finally {
    fixture.cleanup();
  }
});

test("CheckpointStore rejects mutation without a workstation lease", () => {
  const fixture = createTestLayout();
  try {
    const store = new CheckpointStore(fixture.layout, "run-one");
    assert.throws(
      () => store.append({ ...baseInput, stage: "READY" }),
      /requires workstation lock ownership/u,
    );
  } finally {
    fixture.cleanup();
  }
});

test("CheckpointStore rejects a foreign or released workstation lease", () => {
  const fixture = createTestLayout();
  try {
    const foreign = acquireTestWorkstationLease(fixture, "run-foreign");
    const foreignStore = new CheckpointStore(fixture.layout, "run-one", foreign);
    assert.throws(
      () => foreignStore.append({ ...baseInput, stage: "READY" }),
      /does not own this client\/workspace\/run/u,
    );
    foreign.release();

    const released = acquireTestWorkstationLease(fixture, "run-one");
    const releasedStore = new CheckpointStore(fixture.layout, "run-one", released);
    released.release();
    assert.throws(
      () => releasedStore.append({ ...baseInput, stage: "READY" }),
      /does not own this client\/workspace\/run/u,
    );
  } finally {
    fixture.cleanup();
  }
});
