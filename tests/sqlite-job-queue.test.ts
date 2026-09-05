import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { JobQueueError, type EnqueueJobInput } from "../src/application/job-queue.js";
import {
  migrateQueueDatabase,
  openQueueDatabase,
  QueueDatabaseError,
  readSchemaVersion,
  SCHEMA_VERSION,
} from "../src/persistence/sqlite/database.js";
import { SqliteJobQueue } from "../src/persistence/sqlite-job-queue.js";

interface Fixture {
  readonly directory: string;
  readonly path: string;
  cleanup(): void;
}

function fixture(): Fixture {
  const directory = mkdtempSync(join(tmpdir(), "seo-queue-"));
  return {
    directory,
    path: join(directory, "queue.db"),
    cleanup: () => {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function queue(
  path: string,
  overrides: Partial<{ claimLeaseMs: number; operatorWaitHoldsSlot: boolean }> = {},
): SqliteJobQueue {
  return new SqliteJobQueue({
    databasePath: path,
    busyTimeoutMs: 5_000,
    claimLeaseMs: overrides.claimLeaseMs ?? 60_000,
    operatorWaitHoldsSlot: overrides.operatorWaitHoldsSlot ?? false,
  });
}

function enqueueInput(overrides: Partial<EnqueueJobInput> = {}): EnqueueJobInput {
  return {
    clientId: "client-one",
    workspaceId: "workspace-one",
    kind: "PILOT",
    planId: "plan-one",
    revision: 1,
    planHash: "a".repeat(64),
    workbookId: "workbook-one",
    workbookFingerprint: "b".repeat(64),
    profileIds: ["chatgpt-profile"],
    executionKeys: ["exec-one"],
    idempotencyKey: "key-0001",
    createdBy: "principal-one",
    ...overrides,
  };
}

/* ------------------------------- database -------------------------------- */

test("a fresh database initializes to the current schema and reopens unchanged", () => {
  const files = fixture();
  try {
    const first = openQueueDatabase({ path: files.path, busyTimeoutMs: 5_000 });
    const applied = migrateQueueDatabase(first);
    assert.equal(applied.fromVersion, 0);
    assert.equal(applied.toVersion, SCHEMA_VERSION);
    assert.deepEqual([...applied.applied], [1, 2]);
    first.close();

    const second = openQueueDatabase({ path: files.path, busyTimeoutMs: 5_000 });
    const again = migrateQueueDatabase(second);
    assert.equal(readSchemaVersion(second), SCHEMA_VERSION);
    assert.deepEqual([...again.applied], [], "reopening applies nothing");
    second.close();
  } finally {
    files.cleanup();
  }
});

test("a database written by a newer build is refused, never downgraded", () => {
  const files = fixture();
  try {
    const database = openQueueDatabase({ path: files.path, busyTimeoutMs: 5_000 });
    migrateQueueDatabase(database);
    database
      .prepare("INSERT INTO schema_version (version, applied_at) VALUES (?, ?)")
      .run(SCHEMA_VERSION + 5, new Date().toISOString());

    assert.throws(
      () => migrateQueueDatabase(database),
      (error: unknown) => error instanceof QueueDatabaseError && error.code === "SCHEMA_TOO_NEW",
    );
    database.close();
  } finally {
    files.cleanup();
  }
});

test("a failing migration rolls back and leaves the version untouched", () => {
  const files = fixture();
  try {
    const database = openQueueDatabase({ path: files.path, busyTimeoutMs: 5_000 });
    // A table that collides with migration 1 makes it fail part-way.
    database.exec("CREATE TABLE jobs (nope INTEGER)");
    assert.throws(
      () => migrateQueueDatabase(database),
      (error: unknown) => error instanceof QueueDatabaseError && error.code === "MIGRATION_FAILED",
    );
    // Nothing was recorded, so a later corrected run starts from zero.
    assert.equal(readSchemaVersion(database), 0);
    database.close();
  } finally {
    files.cleanup();
  }
});

/* -------------------------------- enqueue --------------------------------- */

test("enqueue is idempotent per tenant and key, and conflicts on a different plan", () => {
  const files = fixture();
  const q = queue(files.path);
  try {
    const first = q.enqueue(enqueueInput());
    assert.equal(first.deduplicated, false);
    assert.equal(first.job.state, "QUEUED");

    const replay = q.enqueue(enqueueInput());
    assert.equal(replay.deduplicated, true);
    assert.equal(replay.job.jobId, first.job.jobId);

    assert.throws(
      () => q.enqueue(enqueueInput({ planHash: "c".repeat(64) })),
      (error: unknown) =>
        error instanceof JobQueueError && error.code === "IDEMPOTENCY_KEY_CONFLICT",
    );

    // The same key in another workspace is a different job entirely.
    const otherTenant = q.enqueue(enqueueInput({ workspaceId: "workspace-two" }));
    assert.notEqual(otherTenant.job.jobId, first.job.jobId);
  } finally {
    q.close();
    files.cleanup();
  }
});

/* --------------------------------- claim ---------------------------------- */

test("two independent queue connections cannot claim the same job", () => {
  const files = fixture();
  // Two connections stand in for two worker processes; the claim is enforced in
  // the database, not in either process's memory.
  const a = queue(files.path);
  const b = queue(files.path);
  try {
    a.enqueue(enqueueInput());
    const claimedByA = a.claimNext("worker-a");
    const claimedByB = b.claimNext("worker-b");

    assert.notEqual(claimedByA, undefined);
    assert.equal(claimedByB, undefined, "the second worker claimed nothing");
    assert.equal(claimedByA?.state, "STARTING");
    assert.equal(claimedByA?.claimOwner, "worker-a");
  } finally {
    a.close();
    b.close();
    files.cleanup();
  }
});

test("only one job runs globally, and the next becomes claimable when it finishes", () => {
  const files = fixture();
  const q = queue(files.path);
  try {
    const first = q.enqueue(enqueueInput({ idempotencyKey: "key-0001" }));
    q.enqueue(enqueueInput({ idempotencyKey: "key-0002" }));

    const claimed = q.claimNext("worker-a");
    assert.equal(claimed?.jobId, first.job.jobId);
    assert.equal(q.claimNext("worker-a"), undefined, "a second job waits while one is active");

    q.transition({ jobId: first.job.jobId, to: "RUNNING", actor: "worker-a" });
    assert.equal(q.claimNext("worker-a"), undefined, "still blocked while RUNNING");

    q.transition({ jobId: first.job.jobId, to: "COMPLETED", actor: "worker-a" });
    const second = q.claimNext("worker-a");
    assert.notEqual(second, undefined, "the slot is released on completion");
    assert.notEqual(second?.jobId, first.job.jobId);
  } finally {
    q.close();
    files.cleanup();
  }
});

test("an operator-blocked job releases the execution slot by default", () => {
  const files = fixture();
  const q = queue(files.path, { operatorWaitHoldsSlot: false });
  try {
    const first = q.enqueue(enqueueInput({ idempotencyKey: "key-0001" }));
    q.enqueue(enqueueInput({ idempotencyKey: "key-0002" }));
    q.claimNext("worker-a");
    q.transition({ jobId: first.job.jobId, to: "RUNNING", actor: "worker-a" });
    q.transition({
      jobId: first.job.jobId,
      to: "WAITING_FOR_OPERATOR",
      reason: "A human must sign in at the worker.",
      actor: "worker-a",
    });

    // A job waiting on a human can wait indefinitely; holding the only slot
    // would stall every other run behind it.
    assert.notEqual(q.claimNext("worker-a"), undefined);
  } finally {
    q.close();
    files.cleanup();
  }
});

test("when configured to, an operator-blocked job holds the slot", () => {
  const files = fixture();
  const q = queue(files.path, { operatorWaitHoldsSlot: true });
  try {
    const first = q.enqueue(enqueueInput({ idempotencyKey: "key-0001" }));
    q.enqueue(enqueueInput({ idempotencyKey: "key-0002" }));
    q.claimNext("worker-a");
    q.transition({ jobId: first.job.jobId, to: "RUNNING", actor: "worker-a" });
    q.transition({ jobId: first.job.jobId, to: "WAITING_FOR_OPERATOR", actor: "worker-a" });
    assert.equal(q.claimNext("worker-a"), undefined);
  } finally {
    q.close();
    files.cleanup();
  }
});

/* ------------------------------ transitions ------------------------------- */

test("illegal and backward transitions are refused, and terminal jobs are immutable", () => {
  const files = fixture();
  const q = queue(files.path);
  try {
    const job = q.enqueue(enqueueInput()).job;
    // QUEUED cannot jump straight to RUNNING.
    assert.throws(
      () => q.transition({ jobId: job.jobId, to: "RUNNING", actor: "worker-a" }),
      (error: unknown) => error instanceof JobQueueError && error.code === "ILLEGAL_TRANSITION",
    );

    q.claimNext("worker-a");
    q.transition({ jobId: job.jobId, to: "RUNNING", actor: "worker-a" });
    q.transition({ jobId: job.jobId, to: "COMPLETED", actor: "worker-a" });

    for (const target of ["RUNNING", "QUEUED", "FAILED", "CANCELLED"] as const) {
      assert.throws(
        () => q.transition({ jobId: job.jobId, to: target, actor: "worker-a" }),
        (error: unknown) => error instanceof JobQueueError && error.code === "ILLEGAL_TRANSITION",
        `a completed job must not become ${target}`,
      );
    }
  } finally {
    q.close();
    files.cleanup();
  }
});

test("every transition appends to an immutable history", () => {
  const files = fixture();
  const q = queue(files.path);
  try {
    const job = q.enqueue(enqueueInput()).job;
    q.claimNext("worker-a");
    q.transition({ jobId: job.jobId, to: "RUNNING", reason: "executing", actor: "worker-a" });
    q.transition({
      jobId: job.jobId,
      to: "COMPLETED",
      reason: "all stages done",
      actor: "worker-a",
    });

    const history = q.history(job.jobId);
    assert.deepEqual(
      history.map((event) => event.to),
      ["QUEUED", "STARTING", "RUNNING", "COMPLETED"],
    );
    assert.equal(history[1]?.from, "QUEUED");
    assert.equal(history[3]?.reason, "all stages done");
  } finally {
    q.close();
    files.cleanup();
  }
});

/* ----------------------------- cancellation ------------------------------- */

test("cancellation is recorded as a request and survives reopening", () => {
  const files = fixture();
  let jobId: string;
  const first = queue(files.path);
  try {
    jobId = first.enqueue(enqueueInput()).job.jobId;
    first.claimNext("worker-a");
    first.transition({ jobId, to: "RUNNING", actor: "worker-a" });
    first.requestCancellation("client-one", "workspace-one", jobId);
    // A request, not a state change: the worker observes it at a safe boundary.
    assert.equal(first.get("client-one", "workspace-one", jobId)?.state, "RUNNING");
    assert.equal(first.isCancellationRequested(jobId), true);
  } finally {
    first.close();
  }

  const reopened = queue(files.path);
  try {
    assert.equal(reopened.isCancellationRequested(jobId), true, "the request is durable");
    const snapshot = reopened.progress("client-one", "workspace-one", jobId);
    assert.equal(snapshot?.cancellationRequested, true);
  } finally {
    reopened.close();
    files.cleanup();
  }
});

test("a terminal job cannot be cancelled", () => {
  const files = fixture();
  const q = queue(files.path);
  try {
    const job = q.enqueue(enqueueInput()).job;
    q.claimNext("worker-a");
    q.transition({ jobId: job.jobId, to: "RUNNING", actor: "worker-a" });
    q.transition({ jobId: job.jobId, to: "COMPLETED", actor: "worker-a" });
    q.requestCancellation("client-one", "workspace-one", job.jobId);
    assert.equal(q.isCancellationRequested(job.jobId), false);
    assert.equal(q.get("client-one", "workspace-one", job.jobId)?.state, "COMPLETED");
  } finally {
    q.close();
    files.cleanup();
  }
});

/* -------------------------------- recovery -------------------------------- */

test("an abandoned claim becomes REVIEW_REQUIRED, never QUEUED", () => {
  const files = fixture();
  // A lease that has already expired stands in for a worker that died.
  const q = queue(files.path, { claimLeaseMs: 1 });
  try {
    const job = q.enqueue(enqueueInput()).job;
    q.claimNext("worker-a", new Date(Date.now() - 60_000));

    const abandoned = q.findAbandoned();
    assert.equal(abandoned.length, 1);
    assert.equal(abandoned[0]?.jobId, job.jobId);

    const recovered = q.recoverAbandoned(job.jobId, "worker stopped mid-run");
    assert.equal(
      recovered.state,
      "REVIEW_REQUIRED",
      "never QUEUED: the browser may have submitted a prompt before the worker died",
    );
    const snapshot = q.progress("client-one", "workspace-one", job.jobId);
    assert.equal(snapshot?.recoveryReason, "worker stopped mid-run");
    // And it does not silently become claimable again.
    assert.equal(q.claimNext("worker-b"), undefined);
  } finally {
    q.close();
    files.cleanup();
  }
});

test("a live claim is not treated as abandoned while the heartbeat renews it", () => {
  const files = fixture();
  const q = queue(files.path, { claimLeaseMs: 60_000 });
  try {
    const job = q.enqueue(enqueueInput()).job;
    q.claimNext("worker-a");
    assert.deepEqual([...q.findAbandoned()], []);
    assert.equal(q.renewClaim(job.jobId, "worker-a"), true);
    assert.equal(q.renewClaim(job.jobId, "worker-b"), false, "another owner cannot renew");
  } finally {
    q.close();
    files.cleanup();
  }
});

/* --------------------------- durability and scope ------------------------- */

test("queued jobs and history survive closing and reopening the database", () => {
  const files = fixture();
  let jobId: string;
  const first = queue(files.path);
  try {
    jobId = first.enqueue(enqueueInput()).job.jobId;
    first.claimNext("worker-a");
    first.transition({ jobId, to: "RUNNING", reason: "executing", actor: "worker-a" });
  } finally {
    first.close();
  }

  const reopened = queue(files.path);
  try {
    const job = reopened.get("client-one", "workspace-one", jobId);
    assert.equal(job?.state, "RUNNING");
    assert.equal(reopened.history(jobId).length, 3);
    assert.equal(reopened.listActive("client-one", "workspace-one").length, 1);
  } finally {
    reopened.close();
    files.cleanup();
  }
});

test("another workspace cannot read or cancel a job", () => {
  const files = fixture();
  const q = queue(files.path);
  try {
    const job = q.enqueue(enqueueInput()).job;
    assert.equal(q.get("client-two", "workspace-two", job.jobId), undefined);
    assert.equal(q.progress("client-two", "workspace-two", job.jobId), undefined);
    assert.equal(q.requestCancellation("client-two", "workspace-two", job.jobId), undefined);
    assert.equal(q.isCancellationRequested(job.jobId), false, "nothing was cancelled");
    assert.deepEqual([...q.listActive("client-two", "workspace-two")], []);
  } finally {
    q.close();
    files.cleanup();
  }
});

test("progress counts are durable and reported without page content", () => {
  const files = fixture();
  const q = queue(files.path);
  try {
    const job = q.enqueue(enqueueInput({ executionKeys: ["e1", "e2", "e3"] })).job;
    q.updateProgress(job.jobId, {
      totalExecutions: 3,
      completedExecutions: 2,
      reviewExecutions: 1,
      failedExecutions: 0,
      currentRow: 4,
      currentPlatform: "gemini",
      currentStage: "CAPTURED",
    });
    const snapshot = q.progress("client-one", "workspace-one", job.jobId);
    assert.deepEqual(snapshot?.counts, { total: 3, completed: 2, reviewRequired: 1, failed: 0 });
    assert.deepEqual(snapshot?.current, { row: 4, platform: "gemini", stage: "CAPTURED" });

    const serialized = JSON.stringify(snapshot);
    for (const forbidden of ["prompt", "cookie", "token", "C:\\", "answerText"]) {
      assert.ok(!serialized.includes(forbidden), `progress exposed ${forbidden}`);
    }
  } finally {
    q.close();
    files.cleanup();
  }
});

test("an MCP process restart retains queued jobs and their history", () => {
  const files = fixture();
  let jobId: string;
  // The MCP process enqueues.
  const mcpProcess = queue(files.path);
  try {
    jobId = mcpProcess.enqueue(enqueueInput()).job.jobId;
  } finally {
    mcpProcess.close();
  }

  // A separate worker connection claims it, as a second process would.
  const workerProcess = queue(files.path);
  try {
    const claimed = workerProcess.claimNext("worker-a");
    assert.equal(claimed?.jobId, jobId);
    workerProcess.transition({ jobId, to: "RUNNING", actor: "worker-a" });
  } finally {
    workerProcess.close();
  }

  // The MCP process restarts and still sees accurate durable state.
  const restartedMcp = queue(files.path);
  try {
    const snapshot = restartedMcp.progress("client-one", "workspace-one", jobId);
    assert.equal(snapshot?.job.state, "RUNNING");
    assert.deepEqual(
      restartedMcp.history(jobId).map((event) => event.to),
      ["QUEUED", "STARTING", "RUNNING"],
    );
  } finally {
    restartedMcp.close();
    files.cleanup();
  }
});

test("a queued job is never reported as executed while no worker has claimed it", () => {
  const files = fixture();
  const q = queue(files.path);
  try {
    const job = q.enqueue(enqueueInput()).job;
    const snapshot = q.progress("client-one", "workspace-one", job.jobId);
    assert.equal(snapshot?.job.state, "QUEUED");
    assert.equal(snapshot?.counts?.completed, 0);
    assert.equal(snapshot?.current, undefined, "no stage is claimed for an unclaimed job");
    assert.deepEqual(snapshot?.executions, []);
  } finally {
    q.close();
    files.cleanup();
  }
});
