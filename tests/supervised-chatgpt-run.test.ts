import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";

import {
  SupervisedChatGPTRunService,
  type SupervisedChatGPTRunDependencies,
} from "../src/application/supervised-chatgpt-run.js";
import { ReconciliationService } from "../src/application/reconciliation-service.js";
import { AuditLog } from "../src/logging/audit-log.js";
import type { ApprovedRunPlan } from "../src/domain/run-plan.js";
import {
  LockConflictError,
  acquireWorkstationLock,
} from "../src/infrastructure/workstation-lock.js";
import { ProfileLeaseManager } from "../src/infrastructure/profile-lease-manager.js";
import { createExecutionFixture } from "./execution-fixture.js";

const request = {
  planId: "plan-one",
  revision: 1,
  clientId: "client-one",
  workspaceId: "workspace-one",
  profileId: "profile-one",
  executionKey: "execution-one",
  runId: "run-one",
  operatorConfirmed: true,
} as const;

function service(
  fixture: ReturnType<typeof createExecutionFixture>,
  overrides: Partial<SupervisedChatGPTRunDependencies> = {},
): SupervisedChatGPTRunService {
  return new SupervisedChatGPTRunService({
    layout: fixture.files.layout,
    owner: "supervised-test",
    runPlans: fixture.plans,
    profileRegistry: fixture.profiles,
    profileLeases: new ProfileLeaseManager(fixture.profiles),
    artifacts: fixture.artifacts,
    browserSessions: fixture.browserSessions,
    browserRecovery: fixture.browserRecovery,
    stageExecutor: () => fixture.adapter,
    reconciliation: new ReconciliationService(),
    audit: new AuditLog(fixture.files.layout),
    workstationLockPath: join(fixture.files.root, "runs", ".execution.lock"),
    ...overrides,
  });
}

test("supervised command loads an approved plan and completes a mocked end-to-end execution", async () => {
  const fixture = createExecutionFixture();
  try {
    const result = await service(fixture).execute(request);
    assert.equal(result.status, "COMPLETED");
    if ("checkpointEvents" in result) assert.equal(result.checkpointEvents.length > 0, true);
    assert.equal(fixture.browserSessions.opened.length, 1);
    assert.equal(
      fixture.browserSessions.sessions.every((session) => session.closed),
      true,
    );
    const lock = acquireWorkstationLock(join(fixture.files.root, "runs", ".execution.lock"), {
      owner: "release-check",
      activeRunId: "run-two",
      clientId: fixture.files.layout.clientId,
      workspaceId: fixture.files.layout.workspaceId,
    });
    lock.release();
    const profileLease = new ProfileLeaseManager(fixture.profiles).acquire(
      "profile-one",
      "run-two",
      "release-check",
    );
    profileLease.release();
  } finally {
    fixture.cleanup();
  }
});

test("missing approved model or mode blocks execution before browser creation", async () => {
  const fixture = createExecutionFixture();
  try {
    const valid = fixture.plans.loadApproved("plan-one", 1);
    const malformed = {
      ...valid,
      executions: [{ ...valid.executions[0], model: "", mode: "" }],
    } as unknown as ApprovedRunPlan;
    const result = await service(fixture, {
      runPlans: {
        loadApproved: () => malformed,
      } as unknown as SupervisedChatGPTRunDependencies["runPlans"],
    }).execute(request);
    assert.equal(result.status, "BLOCKED");
    if ("blocker" in result) assert.equal(result.blocker.code, "OPERATOR_REVIEW_REQUIRED");
    assert.equal(fixture.browserSessions.opened.length, 0);
  } finally {
    fixture.cleanup();
  }
});

test("operator confirmation is a mandatory manual gate", async () => {
  const fixture = createExecutionFixture();
  try {
    const result = await service(fixture).execute({ ...request, operatorConfirmed: false });
    assert.equal(result.status, "BLOCKED");
    assert.equal(fixture.browserSessions.opened.length, 0);
  } finally {
    fixture.cleanup();
  }
});

test("workstation lock acquisition failure prevents a supervised run", async () => {
  const fixture = createExecutionFixture();
  const foreign = acquireWorkstationLock(join(fixture.files.root, "runs", ".execution.lock"), {
    owner: "foreign",
    activeRunId: "run-foreign",
    clientId: fixture.files.layout.clientId,
    workspaceId: fixture.files.layout.workspaceId,
  });
  try {
    await assert.rejects(service(fixture).execute(request), LockConflictError);
    assert.equal(fixture.browserSessions.opened.length, 0);
  } finally {
    foreign.release();
    fixture.cleanup();
  }
});

test("profile lease conflicts prevent a supervised run", async () => {
  const fixture = createExecutionFixture();
  const foreign = new ProfileLeaseManager(fixture.profiles).acquire(
    "profile-one",
    "run-foreign",
    "foreign",
  );
  try {
    await assert.rejects(service(fixture).execute(request), /Profile lease is already held/u);
    assert.equal(fixture.browserSessions.opened.length, 0);
  } finally {
    foreign.release();
    fixture.cleanup();
  }
});

test("browser creation failure becomes a persisted browser-session blocker", async () => {
  const fixture = createExecutionFixture({ browserAvailable: false });
  try {
    const result = await service(fixture).execute(request);
    assert.equal(result.status, "OPERATOR_REVIEW");
    if ("state" in result)
      assert.equal(result.state.lastBlocker?.code, "BROWSER_SESSION_UNAVAILABLE");
  } finally {
    fixture.cleanup();
  }
});

test("adapter blockers propagate through the supervised command", async () => {
  const fixture = createExecutionFixture({
    scenario: { type: "SECURITY_BLOCKER", stage: "READY" },
  });
  try {
    const result = await service(fixture).execute(request);
    assert.equal(result.status, "OPERATOR_REVIEW");
    if ("state" in result)
      assert.equal(result.state.lastBlocker?.code, "BLOCKED_SECURITY_CHALLENGE");
  } finally {
    fixture.cleanup();
  }
});

test("a per-execution profile that the operator did not confirm is blocked", async () => {
  // The orchestrator opens `spec.profileId ?? plan.profileId`. Preflight must
  // resolve the same value, or the operator confirms one profile on the command
  // line while the run opens another.
  const fixture = createExecutionFixture({ executionProfileId: "profile-two" });
  try {
    const result = await service(fixture).execute(request);
    assert.equal(result.status, "BLOCKED");
    if ("blocker" in result) {
      assert.match(result.blocker.safeMessage, /profile this approved execution will open/i);
    }
    assert.equal(
      fixture.browserSessions.opened.length,
      0,
      "no browser may open on a profile mismatch",
    );
  } finally {
    fixture.cleanup();
  }
});

test("confirming the per-execution profile permits the run and leases that profile", async () => {
  const fixture = createExecutionFixture({ executionProfileId: "profile-two" });
  try {
    const result = await service(fixture).execute({ ...request, profileId: "profile-two" });
    assert.equal(result.status, "COMPLETED");
    assert.equal(fixture.browserSessions.opened.length, 1);
    assert.equal(fixture.browserSessions.opened[0]?.profileId, "profile-two");
  } finally {
    fixture.cleanup();
  }
});
