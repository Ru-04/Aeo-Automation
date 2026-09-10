import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { EnqueueJobInput } from "../src/application/job-queue.js";
import { JOB_STATES, isTerminalJobState } from "../src/domain/jobs.js";
import { SqliteJobQueue } from "../src/persistence/sqlite-job-queue.js";
import type { JobExecutionHandler } from "../src/worker/job-execution-handler.js";
import { WorkerLoop } from "../src/worker/worker-loop.js";

/**
 * Cancellation has to be able to finish.
 *
 * `requestCancellation` records a request and leaves the state change to the
 * worker, because a job mid-submission must reach a safe boundary first. But
 * `claimNext` only ever considers QUEUED rows, so a request recorded against a
 * job resting in WAITING_FOR_OPERATOR or REVIEW_REQUIRED had no observer at all:
 * the job stayed non-terminal for ever and kept counting towards readiness.
 *
 * Two live jobs were stuck exactly that way. These tests pin the finalizer that
 * releases them, and pin just as hard the three things it must not do: touch a
 * job a worker is executing, touch a terminal one, or take QUEUED away from the
 * claim path that already cancels it correctly.
 */

interface Fixture {
  readonly directory: string;
  readonly path: string;
  cleanup(): void;
}

function fixture(): Fixture {
  const directory = mkdtempSync(join(tmpdir(), "seo-cancel-"));
  return {
    directory,
    path: join(directory, "queue.db"),
    cleanup: () => {
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function queue(path: string, operatorWaitHoldsSlot = false): SqliteJobQueue {
  return new SqliteJobQueue({
    databasePath: path,
    busyTimeoutMs: 5_000,
    claimLeaseMs: 60_000,
    operatorWaitHoldsSlot,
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

/**
 * Drives a job to a resting non-terminal state the way the worker does: claim
 * it, then transition. Reaching these states through the real transitions is the
 * point -- a row written straight into WAITING_FOR_OPERATOR would not have the
 * released claim that makes it finalizable.
 */
function restingAt(q: SqliteJobQueue, state: "WAITING_FOR_OPERATOR" | "REVIEW_REQUIRED"): string {
  const { job } = q.enqueue(enqueueInput({ idempotencyKey: `key-${state.toLowerCase()}` }));
  q.claimNext("worker-one");
  q.transition({ jobId: job.jobId, to: state, reason: "stopped for a human", actor: "worker-one" });
  return job.jobId;
}

/* --------------------------- the non-terminal states ---------------------- */

/**
 * QUEUED is deliberately not finalized out here.
 *
 * It was never stranded: it is a claim candidate, and `JobExecutionHandler`
 * cancels it as the first thing it does, before it loads a plan, checks a
 * dependency, leases a profile or opens anything. That is the worker reaching
 * the job and deciding, rather than the job never being looked at, and
 * `tests/job-cancel.test.ts` pins it end to end with a runtime that throws if it
 * is ever asked to execute.
 *
 * This asserts the boundary, so that widening the finalizer to QUEUED becomes a
 * deliberate choice with a failing test attached rather than a silent change of
 * who cancels it.
 */
test("a cancellation requested from QUEUED is left to the claim path", () => {
  const files = fixture();
  const q = queue(files.path);
  try {
    const { job } = q.enqueue(enqueueInput());
    q.requestCancellation("client-one", "workspace-one", job.jobId);

    assert.deepEqual(q.finalizeCancellations(), []);
    assert.equal(q.get("client-one", "workspace-one", job.jobId)?.state, "QUEUED");
    // Still claimable, which is what carries it to the handler's own check.
    assert.equal(q.claimNext("worker-one")?.jobId, job.jobId);
  } finally {
    q.close();
    files.cleanup();
  }
});

test("a cancellation requested from WAITING_FOR_OPERATOR is finalized", () => {
  const files = fixture();
  const q = queue(files.path);
  try {
    const jobId = restingAt(q, "WAITING_FOR_OPERATOR");
    q.requestCancellation("client-one", "workspace-one", jobId);
    assert.equal(q.get("client-one", "workspace-one", jobId)?.state, "WAITING_FOR_OPERATOR");

    const cancelled = q.finalizeCancellations();

    assert.deepEqual(
      cancelled.map((entry) => entry.jobId),
      [jobId],
    );
    assert.equal(q.get("client-one", "workspace-one", jobId)?.state, "CANCELLED");
  } finally {
    q.close();
    files.cleanup();
  }
});

test("a cancellation requested from REVIEW_REQUIRED is finalized", () => {
  const files = fixture();
  const q = queue(files.path);
  try {
    const jobId = restingAt(q, "REVIEW_REQUIRED");
    q.requestCancellation("client-one", "workspace-one", jobId);
    assert.equal(q.get("client-one", "workspace-one", jobId)?.state, "REVIEW_REQUIRED");

    const cancelled = q.finalizeCancellations();

    assert.deepEqual(
      cancelled.map((entry) => entry.jobId),
      [jobId],
    );
    assert.equal(q.get("client-one", "workspace-one", jobId)?.state, "CANCELLED");
  } finally {
    q.close();
    files.cleanup();
  }
});

/**
 * The domain has eight job states and no RETRYABLE_FAILURE among them, so there
 * is no such case to cover. This asserts the set, so that adding a ninth
 * non-terminal state without deciding whether cancellation can be finalized from
 * it fails here rather than stranding another job.
 */
test("every non-terminal state is accounted for by the finalizer", () => {
  const nonTerminal = JOB_STATES.filter((state) => !isTerminalJobState(state));
  assert.deepEqual(
    [...nonTerminal],
    ["QUEUED", "STARTING", "RUNNING", "WAITING_FOR_OPERATOR", "REVIEW_REQUIRED"],
    "a new non-terminal state needs an explicit cancellation decision",
  );
});

test("a claimed, executing job is left to the handler's own boundary", () => {
  const files = fixture();
  const q = queue(files.path);
  try {
    const { job } = q.enqueue(enqueueInput());
    q.claimNext("worker-one");
    assert.equal(q.get("client-one", "workspace-one", job.jobId)?.state, "STARTING");
    q.requestCancellation("client-one", "workspace-one", job.jobId);

    const cancelled = q.finalizeCancellations();

    // Cancelling from out here would be the mid-stage kill the request protocol
    // exists to avoid: a prompt may already be in flight, and only the handler
    // knows what has been submitted.
    assert.deepEqual(cancelled, [], "a job a worker holds must not be cancelled underneath it");
    assert.equal(q.get("client-one", "workspace-one", job.jobId)?.state, "STARTING");
    assert.equal(q.isCancellationRequested(job.jobId), true, "the request is still pending");
  } finally {
    q.close();
    files.cleanup();
  }
});

/* ------------------------------ immutability ------------------------------ */

test("terminal jobs are never rewritten by finalization", () => {
  const files = fixture();
  const q = queue(files.path);
  try {
    const { job } = q.enqueue(enqueueInput());
    q.claimNext("worker-one");
    q.transition({ jobId: job.jobId, to: "RUNNING", actor: "worker-one" });
    q.transition({ jobId: job.jobId, to: "COMPLETED", reason: "done", actor: "worker-one" });

    const before = q.get("client-one", "workspace-one", job.jobId);
    const historyBefore = q.history(job.jobId).length;

    // A terminal job refuses the request itself, so there is nothing to
    // finalize -- but assert the finalizer agrees, not just the requester.
    q.requestCancellation("client-one", "workspace-one", job.jobId);
    const cancelled = q.finalizeCancellations();

    assert.deepEqual(cancelled, []);
    const after = q.get("client-one", "workspace-one", job.jobId);
    assert.equal(after?.state, "COMPLETED");
    assert.equal(after?.finishedAt, before?.finishedAt, "a finished job keeps its finish time");
    assert.equal(q.history(job.jobId).length, historyBefore, "no event was added");
  } finally {
    q.close();
    files.cleanup();
  }
});

test("finalization appends to history and never rewrites it", () => {
  const files = fixture();
  const q = queue(files.path);
  try {
    const jobId = restingAt(q, "REVIEW_REQUIRED");
    q.requestCancellation("client-one", "workspace-one", jobId);
    const before = q.history(jobId);

    q.finalizeCancellations();
    const after = q.history(jobId);

    assert.deepEqual(
      after.slice(0, before.length),
      before,
      "existing events must survive byte for byte",
    );
    assert.equal(after.length, before.length + 1);
    const last = after.at(-1);
    assert.equal(last?.from, "REVIEW_REQUIRED");
    assert.equal(last?.to, "CANCELLED");
    // The request and the finalization are both on the record, in order.
    assert.ok(
      before.some((event) => event.reason === "cancellation requested"),
      "the operator's request stays visible",
    );
    assert.equal(last?.reason, "cancellation finalized");

    const record = q.get("client-one", "workspace-one", jobId);
    assert.ok(record?.finishedAt !== undefined, "a terminal job records when it finished");
    assert.match(String(record?.stateReason), /no prompt was submitted/iu);
  } finally {
    q.close();
    files.cleanup();
  }
});

/* -------------------------------- readiness ------------------------------- */

test("a cancelled job stops counting towards readiness", () => {
  const files = fixture();
  const q = queue(files.path);
  try {
    const waiting = restingAt(q, "WAITING_FOR_OPERATOR");
    const review = restingAt(q, "REVIEW_REQUIRED");
    // This is what checkReadiness counts for activeJobs.
    assert.equal(q.listActive("client-one", "workspace-one").length, 2);
    assert.equal(q.countActiveGlobally(), 2);

    q.requestCancellation("client-one", "workspace-one", waiting);
    q.requestCancellation("client-one", "workspace-one", review);
    assert.equal(
      q.listActive("client-one", "workspace-one").length,
      2,
      "a request alone changes nothing; the jobs are still active",
    );

    q.finalizeCancellations();

    assert.equal(q.listActive("client-one", "workspace-one").length, 0);
    assert.equal(q.countActiveGlobally(), 0);
    // Neither job was deleted; both are still readable, as CANCELLED.
    for (const jobId of [waiting, review]) {
      assert.equal(q.get("client-one", "workspace-one", jobId)?.state, "CANCELLED");
    }
  } finally {
    q.close();
    files.cleanup();
  }
});

/* ------------------------------- the worker ------------------------------- */

/** A handler that fails the test if the loop ever reaches it. */
function forbiddenHandler(): JobExecutionHandler {
  return {
    run: () => {
      throw new Error(
        "the handler was invoked: cancellation must be finalized before anything is claimed",
      );
    },
  } as unknown as JobExecutionHandler;
}

function loopOver(q: SqliteJobQueue, handler: JobExecutionHandler): WorkerLoop {
  return new WorkerLoop({
    queue: q,
    handler,
    owner: "worker-one",
    pollIntervalMs: 1_000,
    heartbeatIntervalMs: 1_000,
  });
}

test("one worker pass finalizes every pending cancellation, before claiming anything", async () => {
  const files = fixture();
  const q = queue(files.path);
  try {
    // The two live jobs, in the two states that stranded them.
    const waiting = restingAt(q, "WAITING_FOR_OPERATOR");
    const review = restingAt(q, "REVIEW_REQUIRED");
    q.requestCancellation("client-one", "workspace-one", waiting);
    q.requestCancellation("client-one", "workspace-one", review);

    // The handler is the only thing that loads a plan, checks dependencies,
    // leases a profile, opens a browser or runs a stage. If it is never called,
    // none of that happened.
    const result = await loopOver(q, forbiddenHandler()).runOnce();

    assert.equal(result.claimed, 0, "nothing was claimed");
    assert.deepEqual([...result.cancelled].sort(), [waiting, review].sort());
    assert.deepEqual(result.outcomes, []);
    for (const jobId of [waiting, review]) {
      assert.equal(q.get("client-one", "workspace-one", jobId)?.state, "CANCELLED");
    }
    assert.equal(
      q.listActive("client-one", "workspace-one").length,
      0,
      "both jobs clear in a single worker invocation",
    );
  } finally {
    q.close();
    files.cleanup();
  }
});

test("finalizing a cancellation does not consume the worker's claim of real work", async () => {
  const files = fixture();
  const q = queue(files.path);
  try {
    const stranded = restingAt(q, "REVIEW_REQUIRED");
    q.requestCancellation("client-one", "workspace-one", stranded);
    const { job: runnable } = q.enqueue(enqueueInput({ idempotencyKey: "key-runnable" }));

    const claims: string[] = [];
    const handler = {
      run: (claimed: { jobId: string }) => {
        claims.push(claimed.jobId);
        return Promise.resolve({
          jobId: claimed.jobId,
          finalState: "COMPLETED",
          reason: "done",
        });
      },
    } as unknown as JobExecutionHandler;

    const result = await loopOver(q, handler).runOnce();

    // The stranded job is finalized and the queued one still gets its turn in
    // the same pass: finalization is not a claim and does not spend the slot.
    assert.deepEqual([...result.cancelled], [stranded]);
    assert.equal(result.claimed, 1);
    assert.deepEqual(claims, [runnable.jobId]);
  } finally {
    q.close();
    files.cleanup();
  }
});
