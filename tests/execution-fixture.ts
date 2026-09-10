import { join } from "node:path";

import { ExecutionOrchestrator } from "../src/application/execution-orchestrator.js";
import { ReconciliationService } from "../src/application/reconciliation-service.js";
import { approveRunPlan, createDraftRunPlan } from "../src/application/run-plan-service.js";
import type { OutputField } from "../src/domain/run-plan.js";
import type { ExecutionStage } from "../src/domain/stages.js";
import type { TaskScope } from "../src/domain/task-scope.js";
import type { StageExecutor } from "../src/domain/execution.js";
import { ProfileLeaseManager } from "../src/infrastructure/profile-lease-manager.js";
import { AuditLog } from "../src/logging/audit-log.js";
import { ArtifactRepository } from "../src/persistence/artifact-repository.js";
import { CheckpointStore } from "../src/persistence/checkpoint-store.js";
import { ProfileRegistry } from "../src/persistence/profile-registry.js";
import { RunPlanRepository } from "../src/persistence/run-plan-repository.js";
import {
  MockBrowserRecoveryService,
  MockBrowserSessionManager,
  type MockRecoveryOptions,
} from "../src/testing/mock-browser.js";
import {
  MockPlatformAdapter,
  type MockPlatformScenario,
} from "../src/testing/mock-platform-adapter.js";
import { acquireTestWorkstationLease, createTestLayout, type TestLayout } from "./test-layout.js";

/** What this fixture's modelled sheet holds in its prompt cell. */
export const FIXTURE_PROMPT = "local prompt never passed to logs or artifacts";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

export interface ExecutionFixtureOptions {
  /** Sets a per-execution profile that overrides the plan-level profile. */
  readonly executionProfileId?: string;
  readonly requiredStages?: readonly ExecutionStage[];
  readonly scenario?: MockPlatformScenario;
  readonly recovery?: MockRecoveryOptions;
  readonly browserAvailable?: boolean;
  readonly maximumSafeStageRetries?: number;
  readonly failurePolicy?: "STOP" | "CONTINUE_INDEPENDENT";
  readonly stageExecutor?: StageExecutor;
  /** Approved output scope; defaults to the citation + screenshot pair. */
  readonly outputFields?: readonly OutputField[];
  /** The plan's frozen task scope. CITATION_ONLY needs no target names. */
  readonly taskScope?: TaskScope;
  readonly targetDisplayNames?: readonly string[];
  /**
   * The workbook fingerprint the plan was approved against.
   *
   * Tests that exercise the workbook stages must set this to the real digest of
   * their source file, because the write path re-reads the workbook and refuses
   * a fingerprint that disagrees.
   */
  readonly workbookFingerprint?: string;
}

export interface ExecutionFixture {
  readonly files: TestLayout;
  readonly plans: RunPlanRepository;
  readonly profiles: ProfileRegistry;
  readonly artifacts: ArtifactRepository;
  readonly adapter: MockPlatformAdapter;
  readonly browserSessions: MockBrowserSessionManager;
  readonly browserRecovery: MockBrowserRecoveryService;
  readonly orchestrator: ExecutionOrchestrator;
  cleanup(): void;
}

export function createExecutionFixture(options: ExecutionFixtureOptions = {}): ExecutionFixture {
  const files = createTestLayout();
  const plans = new RunPlanRepository(files.layout);
  const profiles = new ProfileRegistry(files.layout);
  profiles.register({
    profileId: "profile-one",
    expectedAccounts: [{ platform: "chatgpt", accountLabel: "local account label" }],
  });
  if (options.executionProfileId !== undefined && options.executionProfileId !== "profile-one") {
    profiles.register({
      profileId: options.executionProfileId,
      expectedAccounts: [{ platform: "chatgpt", accountLabel: "second local account label" }],
    });
  }
  const approved = approveRunPlan(
    createDraftRunPlan({
      planId: "plan-one",
      clientId: files.layout.clientId,
      workspaceId: files.layout.workspaceId,
      profileId: "profile-one",
      revision: 1,
      createdAt: "2026-08-25T00:00:00.000Z",
      inputFingerprint: options.workbookFingerprint ?? HASH_A,
      failurePolicy: options.failurePolicy ?? "STOP",
      // Every plan now records what it was scoped to. The runtime rebuilds its
      // execution policy from exactly these values, so a fixture that omitted
      // them would be testing a plan the worker refuses to run.
      scope: {
        taskScope: options.taskScope ?? "CITATION_ONLY",
        targetHostname: "example.com",
        targetDisplayNames: options.targetDisplayNames ?? ["Example"],
        requiredStages: options.requiredStages ?? [
          "READY",
          "SUBMISSION_ARMED",
          "SUBMITTED",
          "EXTRACTED",
          "CAPTURED",
        ],
      },
      executions: [
        {
          executionKey: "execution-one",
          workbookFingerprint: options.workbookFingerprint ?? HASH_A,
          sheet: "Prompts",
          row: 2,
          rowId: "row-one",
          platform: "chatgpt",
          ...(options.executionProfileId === undefined
            ? {}
            : { profileId: options.executionProfileId }),
          model: "ChatGPT",
          mode: "ChatGPT",
          exactPrompt: FIXTURE_PROMPT,
          promptSha256: HASH_B,
          targetHostname: "example.com",
          requiredStages: options.requiredStages ?? [
            "READY",
            "SUBMISSION_ARMED",
            "SUBMITTED",
            "EXTRACTED",
            "CAPTURED",
          ],
          outputFields: options.outputFields ?? ["citation", "screenshot"],
        },
      ],
    }),
    "operator-one",
    "2026-08-25T00:01:00.000Z",
  );
  plans.storeApproved(approved);
  const artifacts = new ArtifactRepository(files.layout);
  const adapter = new MockPlatformAdapter(options.scenario);
  const browserSessions = new MockBrowserSessionManager(options.browserAvailable ?? true);
  const browserRecovery = new MockBrowserRecoveryService(options.recovery);
  const orchestrator = new ExecutionOrchestrator({
    layout: files.layout,
    workstationLockPath: join(files.root, "runs", ".workstation.lock"),
    owner: "test-runner",
    runPlans: plans,
    profileRegistry: profiles,
    profileLeases: new ProfileLeaseManager(profiles),
    artifacts,
    browserSessions,
    browserRecovery,
    stageExecutor: options.stageExecutor ?? adapter,
    reconciliation: new ReconciliationService(),
    audit: new AuditLog(files.layout),
    ...(options.maximumSafeStageRetries === undefined
      ? {}
      : { maximumSafeStageRetries: options.maximumSafeStageRetries }),
  });
  return {
    files,
    plans,
    profiles,
    artifacts,
    adapter,
    browserSessions,
    browserRecovery,
    orchestrator,
    cleanup: (): void => files.cleanup(),
  };
}

export function seedCompletedStages(
  fixture: ExecutionFixture,
  stages: readonly ExecutionStage[],
): void {
  const lease = acquireTestWorkstationLease(fixture.files);
  try {
    const store = new CheckpointStore(fixture.files.layout, "run-one", lease);
    for (const stage of stages) {
      const artifact = fixture.artifacts.write({
        runId: "run-one",
        kind:
          stage === "SUBMISSION_ARMED" || stage === "SUBMITTED"
            ? "submission-observation"
            : "diagnostic",
        logicalName: `seed-${stage.toLowerCase().replaceAll("_", "-")}.json`,
        contentType: "application/json",
        data: JSON.stringify({ schemaVersion: "1", stage, executionKey: "execution-one" }),
      });
      store.append({
        clientId: fixture.files.layout.clientId,
        workspaceId: fixture.files.layout.workspaceId,
        runId: "run-one",
        executionKey: "execution-one",
        stage,
        disposition: "COMPLETED",
        artifact,
      });
    }
  } finally {
    lease.release();
  }
}
