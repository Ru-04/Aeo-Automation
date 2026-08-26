import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  acquireWorkstationLock,
  inspectWorkstationLock,
  LockConflictError,
} from "../src/infrastructure/workstation-lock.js";

const owner = {
  owner: "unit-test",
  activeRunId: "unit-run",
  clientId: "unit-client",
  workspaceId: "unit-workspace",
} as const;

test("workstation lock detects conflicts and can be safely released", () => {
  const directory = mkdtempSync(join(tmpdir(), "seo-phase0-lock-"));
  const lockPath = join(directory, "workstation.lock");
  try {
    const first = acquireWorkstationLock(lockPath, { ...owner, owner: "first" });
    assert.equal(existsSync(lockPath), true);
    assert.throws(
      () => acquireWorkstationLock(lockPath, { ...owner, owner: "second" }),
      LockConflictError,
    );
    first.release();
    assert.equal(existsSync(lockPath), false);

    const next = acquireWorkstationLock(lockPath, { ...owner, owner: "next" });
    next.release();
    next.release();
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("workstation lock records run ownership and reports stale locks without deleting them", () => {
  const directory = mkdtempSync(join(tmpdir(), "seo-phase1-lock-stale-"));
  const lockPath = join(directory, "workstation.lock");
  try {
    const lease = acquireWorkstationLock(lockPath, owner);
    const active = inspectWorkstationLock(lockPath, 60_000, Date.now());
    assert.equal(active.state, "ACTIVE");
    if (active.state === "ACTIVE") {
      assert.equal(active.metadata.activeRunId, "unit-run");
      assert.equal(active.metadata.clientId, "unit-client");
    }
    const stale = inspectWorkstationLock(lockPath, 1, Date.now() + 60_000);
    assert.equal(stale.state, "STALE_CANDIDATE");
    assert.equal(existsSync(lockPath), true);
    lease.release();
    assert.equal(inspectWorkstationLock(lockPath, 1).state, "ABSENT");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("workstation lock does not delete unknown lock contents", () => {
  const directory = mkdtempSync(join(tmpdir(), "seo-phase1-lock-unknown-"));
  const lockPath = join(directory, "workstation.lock");
  try {
    writeFileSync(lockPath, "unknown-owner");
    assert.equal(inspectWorkstationLock(lockPath, 1).state, "UNKNOWN");
    assert.equal(existsSync(lockPath), true);
    assert.throws(() => acquireWorkstationLock(lockPath, owner), LockConflictError);
    assert.equal(existsSync(lockPath), true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("lease refuses to release a lock with a different token", () => {
  const directory = mkdtempSync(join(tmpdir(), "seo-phase0-lock-token-"));
  const lockPath = join(directory, "workstation.lock");
  try {
    const lease = acquireWorkstationLock(lockPath, owner);
    const contents = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>;
    writeFileSync(lockPath, JSON.stringify({ ...contents, token: "changed" }));
    assert.throws(() => lease.release(), /another lease/u);
    assert.equal(existsSync(lockPath), true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
