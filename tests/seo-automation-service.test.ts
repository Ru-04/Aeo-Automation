import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { StaticPlatformExecutionPolicy } from "../src/application/platform-execution-policy.js";
import {
  SeoAutomationError,
  SeoAutomationService,
} from "../src/application/seo-automation-service.js";
import { WorkspaceContextProvider } from "../src/application/workspace-context.js";
import type { TaskScope } from "../src/application/task-scope.js";
import type { ScreencastRuntimeConfig } from "../src/domain/runtime-config.js";
import { PRINCIPAL_SCOPES, type Principal } from "../src/domain/principal.js";
import type { ProfileRegistry } from "../src/persistence/profile-registry.js";
import { defaultRuntimeConfig, validateRuntimeConfig } from "../src/config/runtime-config.js";
import { createTestLayout } from "./test-layout.js";
import { FakeJobQueue } from "./fake-job-queue.js";
import { FakeInspectorRunner, PROMPTS, SHEET } from "./fake-workbook-inspector.js";

const WORKBOOK = Buffer.from("PK fake workbook bytes", "utf8");

function principal(overrides: Partial<Principal> = {}): Principal {
  return {
    principalId: "principal-one",
    clientId: "client-one",
    workspaceId: "workspace-one",
    scopes: PRINCIPAL_SCOPES,
    ...overrides,
  };
}

/** Trusted evidence configuration, as an operator would supply it. */
const SCREENCAST_CONFIG: ScreencastRuntimeConfig = Object.freeze({
  enabled: true,
  profileId: "screencast-profile",
  verificationUrl: "https://app.screencast.com/myprofile",
  folderUrl: "https://app.screencast.com/folder/testfolder",
  folderName: "seo-test",
  allowedHosts: Object.freeze(["screencast.com"]),
  privacyPolicy: "ACCOUNT_ONLY" as const,
  uploadTimeoutMs: 120_000,
  maximumArtifactBytes: 26_214_400,
});

interface BuildOptions {
  readonly taskScope?: TaskScope;
  readonly screencast?: ScreencastRuntimeConfig | undefined;
  readonly targetDisplayNames?: readonly string[];
}

function buildService(
  root: string,
  runner: FakeInspectorRunner,
  options: BuildOptions = {},
): { service: SeoAutomationService; jobs: FakeJobQueue } {
  const config = validateRuntimeConfig(defaultRuntimeConfig(root));
  const workspaces = new WorkspaceContextProvider({
    config,
    inspectScript: "inspect.py",
    updateScript: "update.py",
    pythonRunner: runner,
  });
  const jobs = new FakeJobQueue();
  const service = new SeoAutomationService({
    workspaces,
    jobs,
    ...(options.screencast === undefined && "screencast" in options
      ? {}
      : { screencast: options.screencast ?? SCREENCAST_CONFIG }),
    platformPolicy: new StaticPlatformExecutionPolicy({
      sheet: SHEET,
      taskScope: options.taskScope ?? "FULL",
      targetDisplayNames: options.targetDisplayNames ?? ["Total Image Works"],
      platforms: {
        chatgpt: {
          profileId: "chatgpt-profile",
          model: "NOT_PINNED",
          mode: "NOT_PINNED",
          modelPolicy: "UNPINNED_FREE_TIER",
        },
        gemini: {
          profileId: "gemini-profile",
          model: "NOT_PINNED",
          mode: "NOT_PINNED",
          modelPolicy: "UNPINNED_FREE_TIER",
        },
      },
    }),
  });
  return { service, jobs };
}

function registerProfiles(root: string): void {
  const config = validateRuntimeConfig(defaultRuntimeConfig(root));
  const provider = new WorkspaceContextProvider({
    config,
    inspectScript: "inspect.py",
    updateScript: "update.py",
    pythonRunner: new FakeInspectorRunner(WORKBOOK),
  });
  const context = provider.forPrincipal(principal());
  const registry: ProfileRegistry = context.profiles;
  registry.register({
    profileId: "chatgpt-profile",
    expectedAccounts: [{ platform: "chatgpt", accountLabel: "central" }],
  });
  registry.register({
    profileId: "gemini-profile",
    expectedAccounts: [{ platform: "gemini", accountLabel: "central" }],
  });
}

test("upload, inspect, plan and approve never expose prompt text", async () => {
  const fixture = createTestLayout();
  try {
    registerProfiles(fixture.root);
    const { service } = buildService(fixture.root, new FakeInspectorRunner(WORKBOOK));
    const caller = principal();

    const uploaded = service.uploadWorkbook({
      principal: caller,
      filename: "benchmark.xlsx",
      content: WORKBOOK,
    });
    assert.equal(uploaded.fingerprint, createHash("sha256").update(WORKBOOK).digest("hex"));

    const inspected = await service.inspectWorkbook({
      principal: caller,
      workbookId: uploaded.workbookId,
      targetDomain: "totalimageworks.com",
    });
    // The gateway strips prompt text from the sanitized report.
    const serializedInspection = JSON.stringify(inspected);
    for (const prompt of PROMPTS) assert.ok(!serializedInspection.includes(prompt));

    const plan = await service.createRunPlan({
      principal: caller,
      workbookId: uploaded.workbookId,
      targetHostname: "totalimageworks.com",
    });
    assert.equal(plan.requiresApproval, true);
    assert.equal(plan.plannedRows.length, 2);
    assert.equal(plan.workbookFingerprint, uploaded.fingerprint);
    assert.notEqual(plan.proposedPilot, undefined);

    // The plan summary carries digests and rows, never the prompts themselves.
    const serializedPlan = JSON.stringify(plan);
    for (const prompt of PROMPTS) assert.ok(!serializedPlan.includes(prompt));
    assert.ok(serializedPlan.includes(plan.plannedRows[0]!.promptSha256));

    const approved = service.approveRunPlan({
      principal: caller,
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.planHash,
    });
    assert.equal(approved.status, "APPROVED");
    assert.equal(approved.planHash, plan.planHash);
    assert.equal(approved.pilotApprovalRequired, true);
  } finally {
    fixture.cleanup();
  }
});

test("an approval that names a stale plan hash is refused", async () => {
  const fixture = createTestLayout();
  try {
    registerProfiles(fixture.root);
    const { service } = buildService(fixture.root, new FakeInspectorRunner(WORKBOOK));
    const caller = principal();
    const uploaded = service.uploadWorkbook({
      principal: caller,
      filename: "benchmark.xlsx",
      content: WORKBOOK,
    });
    const plan = await service.createRunPlan({
      principal: caller,
      workbookId: uploaded.workbookId,
      targetHostname: "totalimageworks.com",
    });

    assert.throws(
      () =>
        service.approveRunPlan({
          principal: caller,
          planId: plan.planId,
          revision: plan.revision,
          planHash: "0".repeat(64),
        }),
      (error: unknown) => error instanceof SeoAutomationError && error.code === "APPROVAL_STALE",
    );
  } finally {
    fixture.cleanup();
  }
});

test("production execution is refused until the pilot is explicitly approved", async () => {
  const fixture = createTestLayout();
  try {
    registerProfiles(fixture.root);
    const { service, jobs } = buildService(fixture.root, new FakeInspectorRunner(WORKBOOK));
    const caller = principal();
    const uploaded = service.uploadWorkbook({
      principal: caller,
      filename: "benchmark.xlsx",
      content: WORKBOOK,
    });
    const plan = await service.createRunPlan({
      principal: caller,
      workbookId: uploaded.workbookId,
      targetHostname: "totalimageworks.com",
    });
    service.approveRunPlan({
      principal: caller,
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.planHash,
    });

    // Mapping approval alone does not unlock production.
    assert.throws(
      () =>
        service.startBatch({
          principal: caller,
          planId: plan.planId,
          revision: plan.revision,
          planHash: plan.planHash,
          idempotencyKey: "key-batch-1",
        }),
      (error: unknown) =>
        error instanceof SeoAutomationError && error.code === "PILOT_NOT_APPROVED",
    );

    const pilot = service.startPilot({
      principal: caller,
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.planHash,
      idempotencyKey: "key-pilot-1",
    });
    assert.equal(pilot.executionCount, 1, "a pilot runs exactly one approved execution");

    // A pilot that has not completed cannot be approved.
    assert.throws(
      () =>
        service.approvePilot({
          principal: caller,
          planId: plan.planId,
          revision: plan.revision,
          planHash: plan.planHash,
          pilotJobId: pilot.jobId,
        }),
      (error: unknown) =>
        error instanceof SeoAutomationError && error.code === "PILOT_NOT_APPROVED",
    );

    jobs.markCompleted(pilot.jobId);
    service.approvePilot({
      principal: caller,
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.planHash,
      pilotJobId: pilot.jobId,
    });

    const batch = service.startBatch({
      principal: caller,
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.planHash,
      idempotencyKey: "key-batch-1",
    });
    assert.equal(batch.executionCount, 2);
  } finally {
    fixture.cleanup();
  }
});

test("a replayed idempotency key returns the original job instead of starting a second run", async () => {
  const fixture = createTestLayout();
  try {
    registerProfiles(fixture.root);
    const { service } = buildService(fixture.root, new FakeInspectorRunner(WORKBOOK));
    const caller = principal();
    const uploaded = service.uploadWorkbook({
      principal: caller,
      filename: "benchmark.xlsx",
      content: WORKBOOK,
    });
    const plan = await service.createRunPlan({
      principal: caller,
      workbookId: uploaded.workbookId,
      targetHostname: "totalimageworks.com",
    });
    service.approveRunPlan({
      principal: caller,
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.planHash,
    });

    const request = {
      principal: caller,
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.planHash,
      idempotencyKey: "key-pilot-1",
    } as const;
    const first = service.startPilot(request);
    const replay = service.startPilot(request);

    assert.equal(replay.jobId, first.jobId);
    assert.equal(replay.deduplicated, true);
    assert.equal(first.deduplicated, false);
  } finally {
    fixture.cleanup();
  }
});

test("scopes gate every mutating operation", async () => {
  const fixture = createTestLayout();
  try {
    registerProfiles(fixture.root);
    const { service } = buildService(fixture.root, new FakeInspectorRunner(WORKBOOK));
    const readOnly = principal({ scopes: ["seo:inspect", "seo:status"] });

    assert.throws(
      () =>
        service.uploadWorkbook({
          principal: readOnly,
          filename: "benchmark.xlsx",
          content: WORKBOOK,
        }),
      (error: unknown) => error instanceof SeoAutomationError && error.code === "FORBIDDEN_SCOPE",
    );

    const uploaded = service.uploadWorkbook({
      principal: principal(),
      filename: "benchmark.xlsx",
      content: WORKBOOK,
    });

    // Drafting a plan is a seo:plan operation, not a read: it creates durable
    // state that a later approval is bound to.
    await assert.rejects(
      () =>
        service.createRunPlan({
          principal: readOnly,
          workbookId: uploaded.workbookId,
          targetHostname: "totalimageworks.com",
        }),
      (error: unknown) => error instanceof SeoAutomationError && error.code === "FORBIDDEN_SCOPE",
    );

    // A credential that may plan still may not approve. That separation is the
    // whole reason the two scopes exist.
    const planner = principal({ scopes: ["seo:inspect", "seo:plan", "seo:status"] });
    const plan = await service.createRunPlan({
      principal: planner,
      workbookId: uploaded.workbookId,
      targetHostname: "totalimageworks.com",
    });
    assert.throws(
      () =>
        service.approveRunPlan({
          principal: planner,
          planId: plan.planId,
          revision: plan.revision,
          planHash: plan.planHash,
        }),
      (error: unknown) => error instanceof SeoAutomationError && error.code === "FORBIDDEN_SCOPE",
    );
  } finally {
    fixture.cleanup();
  }
});

test("a row whose stored digest disagrees with its text is excluded rather than guessed", async () => {
  const fixture = createTestLayout();
  try {
    registerProfiles(fixture.root);
    const runner = new FakeInspectorRunner(WORKBOOK, { corruptDigestOnRow: 3 });
    const { service } = buildService(fixture.root, runner);
    const caller = principal();
    const uploaded = service.uploadWorkbook({
      principal: caller,
      filename: "benchmark.xlsx",
      content: WORKBOOK,
    });

    const plan = await service.createRunPlan({
      principal: caller,
      workbookId: uploaded.workbookId,
      targetHostname: "totalimageworks.com",
    });
    assert.equal(plan.plannedRows.length, 1);
    const excluded = plan.excludedRows.find((row) => row.row === 3);
    assert.equal(excluded?.reason, "PROMPT_DIGEST_DISAGREEMENT");
    assert.ok(plan.warnings.some((warning) => warning.includes("whitespace")));
  } finally {
    fixture.cleanup();
  }
});

test("one tenant cannot reach another tenant's workbook or job", async () => {
  const fixture = createTestLayout();
  try {
    registerProfiles(fixture.root);
    const { service } = buildService(fixture.root, new FakeInspectorRunner(WORKBOOK));
    const owner = principal();
    const intruder = principal({
      principalId: "principal-two",
      clientId: "client-two",
      workspaceId: "workspace-two",
    });

    const uploaded = service.uploadWorkbook({
      principal: owner,
      filename: "benchmark.xlsx",
      content: WORKBOOK,
    });

    await assert.rejects(
      () => service.inspectWorkbook({ principal: intruder, workbookId: uploaded.workbookId }),
      (error: unknown) => error instanceof SeoAutomationError && error.code === "UNKNOWN_WORKBOOK",
    );
    assert.throws(
      () => service.getRunStatus({ principal: intruder, jobId: "job-does-not-exist" }),
      (error: unknown) => error instanceof SeoAutomationError && error.code === "UNKNOWN_JOB",
    );
  } finally {
    fixture.cleanup();
  }
});

test("readiness reports profile state without claiming an account is signed in", () => {
  const fixture = createTestLayout();
  try {
    registerProfiles(fixture.root);
    const { service } = buildService(fixture.root, new FakeInspectorRunner(WORKBOOK));
    const readiness = service.checkReadiness({ principal: principal() });

    const chatgpt = readiness.platforms.find((entry) => entry.platform === "chatgpt");
    assert.equal(chatgpt?.registered, true);
    assert.equal(chatgpt?.leaseHeld, false);

    // Perplexity has no configured profile in this policy, so it is not ready
    // and says why rather than being silently omitted.
    const perplexity = readiness.platforms.find((entry) => entry.platform === "perplexity");
    assert.equal(perplexity?.ready, false);
    assert.deepEqual(perplexity?.reasons, ["NO_PROFILE_CONFIGURED"]);

    assert.ok(
      readiness.notes.some((note) => note.includes("never automated")),
      "readiness must state that authentication is never automated",
    );
  } finally {
    fixture.cleanup();
  }
});

test("a FULL scope with no Screencast configuration blocks readiness before any browser opens", async () => {
  const fixture = createTestLayout();
  try {
    registerProfiles(fixture.root);
    const { service } = buildService(fixture.root, new FakeInspectorRunner(WORKBOOK), {
      taskScope: "FULL",
      screencast: undefined,
    });
    const caller = principal();

    const readiness = service.checkReadiness({ principal: caller });
    assert.equal(readiness.ready, false);
    assert.equal(readiness.taskScope, "FULL");
    const screencast = readiness.dependencies.find((entry) => entry.dependency === "SCREENCAST");
    assert.equal(screencast?.satisfied, false);
    assert.equal(screencast?.reason, "SCREENCAST_CONFIGURATION_MISSING");

    // And the run is refused at enqueue, not discovered after a prompt was sent.
    const uploaded = service.uploadWorkbook({
      principal: caller,
      filename: "benchmark.xlsx",
      content: WORKBOOK,
    });
    const plan = await service.createRunPlan({
      principal: caller,
      workbookId: uploaded.workbookId,
      targetHostname: "totalimageworks.com",
    });
    service.approveRunPlan({
      principal: caller,
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.planHash,
    });
    assert.throws(
      () =>
        service.startPilot({
          principal: caller,
          planId: plan.planId,
          revision: plan.revision,
          planHash: plan.planHash,
          idempotencyKey: "key-1",
        }),
      (error: unknown) =>
        error instanceof SeoAutomationError && error.code === "SCOPE_DEPENDENCY_UNAVAILABLE",
    );
  } finally {
    fixture.cleanup();
  }
});

test("a CITATION_ONLY scope is unaffected by absent Screencast configuration", async () => {
  const fixture = createTestLayout();
  try {
    registerProfiles(fixture.root);
    const { service } = buildService(fixture.root, new FakeInspectorRunner(WORKBOOK), {
      taskScope: "CITATION_ONLY",
      screencast: undefined,
    });
    const caller = principal();

    const readiness = service.checkReadiness({ principal: caller });
    assert.equal(readiness.taskScope, "CITATION_ONLY");
    assert.ok(
      !readiness.dependencies.some((entry) => entry.dependency === "SCREENCAST"),
      "a scope that never uploads must not be checked for evidence hosting",
    );
    assert.ok(readiness.dependencies.every((entry) => entry.satisfied));

    // The run enqueues normally.
    const uploaded = service.uploadWorkbook({
      principal: caller,
      filename: "benchmark.xlsx",
      content: WORKBOOK,
    });
    const plan = await service.createRunPlan({
      principal: caller,
      workbookId: uploaded.workbookId,
      targetHostname: "totalimageworks.com",
    });
    service.approveRunPlan({
      principal: caller,
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.planHash,
    });
    const pilot = service.startPilot({
      principal: caller,
      planId: plan.planId,
      revision: plan.revision,
      planHash: plan.planHash,
      idempotencyKey: "key-citation-only",
    });
    assert.equal(pilot.executionCount, 1);
  } finally {
    fixture.cleanup();
  }
});

test("a disabled Screencast configuration blocks a FULL scope just as a missing one does", () => {
  const fixture = createTestLayout();
  try {
    registerProfiles(fixture.root);
    const { service } = buildService(fixture.root, new FakeInspectorRunner(WORKBOOK), {
      taskScope: "FULL",
      screencast: { ...SCREENCAST_CONFIG, enabled: false },
    });
    const readiness = service.checkReadiness({ principal: principal() });
    const screencast = readiness.dependencies.find((entry) => entry.dependency === "SCREENCAST");
    assert.equal(screencast?.satisfied, false);
    assert.equal(screencast?.reason, "SCREENCAST_DISABLED");
  } finally {
    fixture.cleanup();
  }
});

test("a FULL scope without approved target names cannot establish score or position", () => {
  const fixture = createTestLayout();
  try {
    registerProfiles(fixture.root);
    const { service } = buildService(fixture.root, new FakeInspectorRunner(WORKBOOK), {
      taskScope: "FULL",
      targetDisplayNames: [],
    });
    const readiness = service.checkReadiness({ principal: principal() });
    const names = readiness.dependencies.find((entry) => entry.dependency === "TARGET_NAMES");
    assert.equal(names?.satisfied, false);
    assert.equal(names?.reason, "TARGET_DISPLAY_NAMES_NOT_CONFIGURED");
    assert.equal(readiness.ready, false);
  } finally {
    fixture.cleanup();
  }
});
