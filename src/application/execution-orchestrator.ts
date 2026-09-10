import { join } from "node:path";

import {
  BrowserSessionLostError,
  type BrowserSession,
  type BrowserSessionManager,
  type BrowserRecoveryService,
} from "../browser/contracts.js";
import type { ArtifactReference } from "../domain/artifacts.js";
import { readJsonArtifact } from "./stages/execution-artifacts.js";
import { isResumableReviewBlocker } from "../domain/blockers.js";
import type { Blocker, BlockerCode, BlockerDisposition } from "../domain/blockers.js";
import type { CheckpointEvent, NewCheckpointEvent } from "../domain/checkpoints.js";
import type {
  ExecutionResult,
  ExecutionState,
  StageExecutionResult,
  StageExecutor,
} from "../domain/execution.js";
import { resolveExecutionProfileId } from "../domain/run-plan.js";
import type { ApprovedRunPlan, ExecutionSpec } from "../domain/run-plan.js";
import type { ExecutionStage } from "../domain/stages.js";
import type { SubmissionRecoveryResult } from "../domain/submission.js";
import {
  acquireWorkstationLock,
  type WorkstationLease,
} from "../infrastructure/workstation-lock.js";
import type { ProfileLease } from "../infrastructure/profile-lease-manager.js";
import type { ProfileLeaseManager } from "../infrastructure/profile-lease-manager.js";
import type { AuditLog } from "../logging/audit-log.js";
import type { ArtifactRepository } from "../persistence/artifact-repository.js";
import { CheckpointStore } from "../persistence/checkpoint-store.js";
import type { ProfileRegistry } from "../persistence/profile-registry.js";
import type { RunPlanRepository } from "../persistence/run-plan-repository.js";
import type { ClientWorkspaceStorage } from "../persistence/storage-layout.js";
import { immutableClone } from "../security/immutable.js";
import {
  deriveExecutionState,
  assertSequentialStage,
  planExecutionStages,
} from "./execution-state-machine.js";
import type { ReconciliationService } from "./reconciliation-service.js";

export interface ExecuteApprovedPlanRequest {
  readonly planId: string;
  readonly revision: number;
  readonly runId: string;
  readonly executionKey: string;
  /** Explicit resume authority for a prior HUMAN_CLEARABLE blocker. */
  readonly resumeHumanClearable?: boolean;
}

export interface ExecutionOrchestratorDependencies {
  readonly layout: ClientWorkspaceStorage;
  readonly workstationLockPath?: string;
  readonly owner: string;
  readonly runPlans: RunPlanRepository;
  readonly profileRegistry: ProfileRegistry;
  readonly profileLeases: ProfileLeaseManager;
  readonly artifacts: ArtifactRepository;
  readonly checkpoints?: (runId: string, lease: WorkstationLease) => CheckpointStore;
  readonly browserSessions: BrowserSessionManager;
  readonly browserRecovery: BrowserRecoveryService;
  readonly stageExecutor: StageExecutor;
  readonly reconciliation: ReconciliationService;
  readonly audit: AuditLog;
  readonly maximumSafeStageRetries?: number;
}

function blocker(code: BlockerCode, disposition: BlockerDisposition, safeMessage: string): Blocker {
  return { code, disposition, observedAt: new Date().toISOString(), safeMessage };
}

/**
 * True when nothing downstream of the write has been confirmed.
 *
 * Registration is what verification earns: `WorkbookStageExecutor.verify`
 * registers the output only after the copy reads back correctly, so a VERIFIED
 * stage that is not COMPLETED means no output exists for this execution. A
 * retry therefore cannot displace or duplicate a registered result.
 */
function noOutputWasRegistered(state: ExecutionState): boolean {
  return state.stages.find((stage) => stage.stage === "VERIFIED")?.disposition !== "COMPLETED";
}

function selectExecution(plan: ApprovedRunPlan, executionKey: string): ExecutionSpec {
  const spec = plan.executions.find((candidate) => candidate.executionKey === executionKey);
  if (spec === undefined)
    throw new Error(`Execution is not present in approved RunPlan: ${executionKey}`);
  return spec;
}

/**
 * The conversation URL this execution recorded when it submitted.
 *
 * Read from the SUBMITTED checkpoint's own submission observation, so it is the
 * address this execution created and no other. The armed observation is
 * deliberately not used: it records where the prompt was typed, which is the
 * platform's home page, not the conversation.
 *
 * Validated only as far as the application layer can honestly judge -- present,
 * a string, and HTTPS. Whether it is a conversation of a particular platform is
 * the adapter's question, and it asks it before capturing.
 */
export function recoveredConversationUrlFrom(
  events: readonly CheckpointEvent[],
  executionKey: string,
  artifacts: ArtifactRepository,
): string | undefined {
  const submitted = [...events]
    .reverse()
    .find(
      (event) =>
        event.executionKey === executionKey &&
        event.stage === "SUBMITTED" &&
        event.disposition === "COMPLETED" &&
        event.artifact !== undefined,
    );
  if (submitted?.artifact === undefined) return undefined;
  try {
    const observation = readJsonArtifact<{ readonly conversationUrl?: unknown }>(
      artifacts,
      submitted.artifact,
    );
    const url = observation.conversationUrl;
    if (typeof url !== "string") return undefined;
    return new URL(url).protocol === "https:" ? url : undefined;
  } catch {
    // A missing or unreadable observation is not a failure here: capture will
    // refuse for itself, and say so, rather than this silently deciding.
    return undefined;
  }
}

function checkpointArtifacts(events: readonly CheckpointEvent[]): readonly ArtifactReference[] {
  const references = new Map<string, ArtifactReference>();
  for (const event of events) {
    if (event.artifact !== undefined) references.set(event.artifact.artifactId, event.artifact);
  }
  return Object.freeze([...references.values()]);
}

export class ExecutionOrchestrator {
  private readonly maximumSafeStageRetries: number;

  public constructor(private readonly dependencies: ExecutionOrchestratorDependencies) {
    this.maximumSafeStageRetries = dependencies.maximumSafeStageRetries ?? 1;
    if (!Number.isInteger(this.maximumSafeStageRetries) || this.maximumSafeStageRetries < 0) {
      throw new Error("maximumSafeStageRetries must be a non-negative integer");
    }
  }

  public async execute(request: ExecuteApprovedPlanRequest): Promise<ExecutionResult> {
    const plan = this.dependencies.runPlans.loadApproved(request.planId, request.revision);
    if (this.dependencies.runPlans.terminalStatus(plan.planId, plan.revision) === "SUPERSEDED") {
      throw new Error("A superseded RunPlan cannot execute");
    }
    const spec = selectExecution(plan, request.executionKey);
    planExecutionStages(spec);
    const executionProfileId = resolveExecutionProfileId(plan, spec);
    const profile = this.dependencies.profileRegistry.get(executionProfileId);
    if (
      profile === undefined ||
      profile.clientId !== plan.clientId ||
      profile.workspaceId !== plan.workspaceId
    ) {
      throw new Error("Approved RunPlan profile ownership could not be validated");
    }

    let workstationLease: WorkstationLease | undefined;
    let profileLease: ProfileLease | undefined;
    let session: BrowserSession | undefined;
    let checkpointStore: CheckpointStore | undefined;
    try {
      workstationLease = acquireWorkstationLock(
        this.dependencies.workstationLockPath ??
          join(this.dependencies.layout.runs, ".execution.lock"),
        {
          owner: this.dependencies.owner,
          activeRunId: request.runId,
          clientId: plan.clientId,
          workspaceId: plan.workspaceId,
        },
      );
      profileLease = this.dependencies.profileLeases.acquire(
        executionProfileId,
        request.runId,
        this.dependencies.owner,
      );
      checkpointStore =
        this.dependencies.checkpoints?.(request.runId, workstationLease) ??
        new CheckpointStore(this.dependencies.layout, request.runId, workstationLease);

      this.dependencies.audit.write({
        runId: request.runId,
        category: "execution",
        action: "initialize",
        outcome: "INFO",
        details: {
          planHash: plan.approval.planHash,
          executionKey: spec.executionKey,
          profileId: executionProfileId,
        },
      });

      this.persistNotRequiredStages(checkpointStore, spec, request.runId);
      let state = deriveExecutionState(spec, checkpointStore.replay().events);
      if (state.status === "COMPLETED") {
        return this.finalize(plan, spec, request.runId, checkpointStore);
      }
      // An explicit resume clears a HUMAN_CLEARABLE blocker, and the few REVIEW
      // blockers whose own contract proves what happened -- each only at the
      // stage where that contract holds. Every other REVIEW blocker still stops
      // the resume: what happened is uncertain, and only a person can settle it.
      //
      // `resumeHumanClearable` is set for a RESUME job and nothing else, so an
      // ordinary replay of the same checkpoints never takes this path.
      //
      // The source workbook is deliberately not re-hashed here. Checking it at
      // the gate would be a check whose answer could change before the write
      // uses it; instead the retry itself binds to the approved fingerprint --
      // the guard read and `writeCopy` both re-inspect and refuse
      // WORKBOOK_FINGERPRINT_CHANGED -- so a workbook edited since approval
      // stops the write rather than passing a gate.
      const retryingHumanClearable =
        request.resumeHumanClearable === true &&
        state.status === "OPERATOR_REVIEW" &&
        (state.lastBlocker?.disposition === "HUMAN_CLEARABLE" ||
          (state.lastBlocker !== undefined &&
            isResumableReviewBlocker(
              state.lastBlocker.code,
              state.lastBlockedStage,
              state.lastBlocker.safeMessage,
            ) &&
            noOutputWasRegistered(state)));
      if (
        !retryingHumanClearable &&
        (state.status === "OPERATOR_REVIEW" ||
          state.status === "BLOCKED" ||
          state.status === "FAILED")
      ) {
        return this.finalize(plan, spec, request.runId, checkpointStore);
      }

      try {
        session = await this.dependencies.browserSessions.openSession({
          clientId: plan.clientId,
          workspaceId: plan.workspaceId,
          runId: request.runId,
          profileId: executionProfileId,
          profileLease,
        });
        if (session.state !== "AVAILABLE") {
          throw new Error(`Browser session state is ${session.state}`);
        }
      } catch {
        this.appendBlocked(
          checkpointStore,
          spec,
          request.runId,
          state.nextStage ?? "READY",
          blocker(
            "BROWSER_SESSION_UNAVAILABLE",
            "HUMAN_CLEARABLE",
            "Browser session is unavailable; operator intervention is required",
          ),
        );
        return this.finalize(plan, spec, request.runId, checkpointStore);
      }

      if (state.submissionState === "SUBMISSION_ARMED" && state.nextStage === "SUBMITTED") {
        await this.reconcileArmedSubmission(checkpointStore, spec, request.runId, session);
        state = deriveExecutionState(spec, checkpointStore.replay().events);
        if (
          state.status === "OPERATOR_REVIEW" ||
          state.status === "BLOCKED" ||
          state.status === "FAILED"
        ) {
          return this.finalize(plan, spec, request.runId, checkpointStore);
        }
      }

      while (state.status !== "COMPLETED") {
        const stage = state.nextStage;
        if (stage === undefined) break;
        assertSequentialStage(state, stage);
        const outcome = await this.executeStageSafely(
          checkpointStore,
          spec,
          stage,
          request.runId,
          executionProfileId,
          profileLease,
          session,
        );
        session = outcome.session;
        state = deriveExecutionState(spec, checkpointStore.replay().events);
        if (
          !outcome.continue ||
          state.status === "OPERATOR_REVIEW" ||
          state.status === "BLOCKED" ||
          state.status === "FAILED"
        ) {
          break;
        }
      }

      return this.finalize(plan, spec, request.runId, checkpointStore);
    } finally {
      if (session !== undefined) await session.close().catch(() => undefined);
      profileLease?.release();
      workstationLease?.release();
    }
  }

  private persistNotRequiredStages(
    store: CheckpointStore,
    spec: ExecutionSpec,
    runId: string,
  ): void {
    const existing = store
      .replay()
      .events.filter((event) => event.executionKey === spec.executionKey);
    const recorded = new Set(existing.map((event) => `${event.stage}:${event.disposition}`));
    for (const planned of planExecutionStages(spec)) {
      if (
        planned.disposition === "NOT_REQUIRED" &&
        !recorded.has(`${planned.stage}:NOT_REQUIRED`)
      ) {
        store.append(this.checkpointInput(spec, planned.stage, "NOT_REQUIRED", runId));
      }
    }
  }

  private async executeStageSafely(
    store: CheckpointStore,
    spec: ExecutionSpec,
    stage: ExecutionStage,
    runId: string,
    profileId: string,
    profileLease: ProfileLease,
    initialSession: BrowserSession,
  ): Promise<{ readonly continue: boolean; readonly session: BrowserSession }> {
    let session = initialSession;
    const recoveredConversationUrl = recoveredConversationUrlFrom(
      store.replay().events,
      spec.executionKey,
      this.dependencies.artifacts,
    );
    for (let attempt = 1; attempt <= this.maximumSafeStageRetries + 1; attempt += 1) {
      let result: StageExecutionResult;
      try {
        result = await this.dependencies.stageExecutor.executeStage({
          runId,
          executionKey: spec.executionKey,
          browserSessionId: session.sessionId,
          spec,
          stage,
          attempt,
          // Read fresh for every attempt: a stage that resumes must see the
          // artifacts earlier stages wrote, including ones written by a previous
          // process before an interruption.
          priorArtifacts: checkpointArtifacts(store.replay().events),
          // Read here, not in the adapter: artifacts are the application
          // layer's to open, and the browser layer holds no repository.
          ...(recoveredConversationUrl === undefined ? {} : { recoveredConversationUrl }),
        });
      } catch (error) {
        if (error instanceof BrowserSessionLostError) {
          if (stage === "SUBMITTED") {
            await this.reconcileArmedSubmission(store, spec, runId, session);
            return { continue: true, session };
          }
          const recovery = await this.dependencies.browserRecovery.recoverSession({
            clientId: this.dependencies.layout.clientId,
            workspaceId: this.dependencies.layout.workspaceId,
            runId,
            profileId,
            profileLease,
            priorSessionId: session.sessionId,
            reason: "browser crash during a stage-safe operation",
            checkpointEvents: store.replay().events,
            artifacts: checkpointArtifacts(store.replay().events),
          });
          if (recovery.outcome === "RECOVERED" && attempt <= this.maximumSafeStageRetries) {
            await session.close().catch(() => undefined);
            session = recovery.session;
            continue;
          }
          this.appendBlocked(
            store,
            spec,
            runId,
            stage,
            blocker(
              recovery.outcome === "SESSION_UNAVAILABLE"
                ? "BROWSER_SESSION_UNAVAILABLE"
                : "OPERATOR_REVIEW_REQUIRED",
              "HUMAN_CLEARABLE",
              recovery.outcome === "RECOVERED"
                ? "Browser recovery exceeded the approved retry bound"
                : recovery.reason,
            ),
          );
          return { continue: false, session };
        }
        this.appendBlocked(
          store,
          spec,
          runId,
          stage,
          blocker("OPERATOR_REVIEW_REQUIRED", "REVIEW", "Unexpected stage failure requires review"),
        );
        return { continue: false, session };
      }

      if (result.outcome === "SUCCESS") {
        if (result.artifact === undefined) {
          this.appendBlocked(
            store,
            spec,
            runId,
            stage,
            blocker(
              "MISSING_DURABLE_ARTIFACT",
              "REVIEW",
              "A completed stage did not return a durable artifact",
            ),
          );
          return { continue: false, session };
        }
        let artifact: ArtifactReference;
        try {
          artifact = this.dependencies.artifacts.write({ runId, ...result.artifact });
        } catch {
          this.appendBlocked(
            store,
            spec,
            runId,
            stage,
            blocker(
              "MISSING_DURABLE_ARTIFACT",
              "REVIEW",
              "Stage artifact could not be persisted durably",
            ),
          );
          return { continue: false, session };
        }
        store.append(this.checkpointInput(spec, stage, "COMPLETED", runId, artifact));
        return { continue: true, session };
      }

      if (result.artifact !== undefined) {
        try {
          this.dependencies.artifacts.write({ runId, ...result.artifact });
        } catch {
          // Diagnostic evidence is best-effort: failing to persist it must never
          // change the verdict a stage already reached.
        }
      }
      this.appendBlocked(store, spec, runId, stage, result.blocker);
      if (
        result.outcome === "RETRYABLE_FAILURE" &&
        result.blocker.disposition === "SAME_STAGE_RETRY" &&
        stage !== "SUBMISSION_ARMED" &&
        stage !== "SUBMITTED" &&
        attempt <= this.maximumSafeStageRetries
      ) {
        continue;
      }
      return { continue: false, session };
    }
    return { continue: false, session };
  }

  private async reconcileArmedSubmission(
    store: CheckpointStore,
    spec: ExecutionSpec,
    runId: string,
    session: BrowserSession,
  ): Promise<void> {
    const recovery = await this.dependencies.browserRecovery.reconcileSubmission({
      runId,
      spec,
      session,
      checkpointEvents: store.replay().events,
      artifacts: checkpointArtifacts(store.replay().events),
    });
    if (recovery.match === "ONE_MATCH") {
      const artifact = this.dependencies.artifacts.write({
        runId,
        kind: "submission-observation",
        logicalName: `${spec.executionKey}-submission-recovery.json`,
        contentType: "application/json",
        data: JSON.stringify({
          schemaVersion: "1",
          executionKey: spec.executionKey,
          promptSha256: spec.promptSha256,
          observedAt: recovery.observedAt,
          observationHash: recovery.observationHash,
          match: recovery.match,
        }),
      });
      store.append(this.checkpointInput(spec, "SUBMITTED", "COMPLETED", runId, artifact));
      return;
    }
    const recoveryBlocker = this.submissionRecoveryBlocker(recovery);
    this.appendBlocked(store, spec, runId, "SUBMITTED", recoveryBlocker);
  }

  private submissionRecoveryBlocker(recovery: SubmissionRecoveryResult): Blocker {
    if (recovery.match === "ZERO_MATCHES") {
      return blocker(
        "FAILED_SUBMISSION_ZERO_TURNS",
        "REVIEW",
        "No matching submitted turn was found; automatic resubmission is prohibited",
      );
    }
    if (recovery.match === "DUPLICATE_MATCHES") {
      return blocker(
        "CONTAMINATED_DUPLICATE_SUBMISSION",
        "TERMINAL",
        "Multiple matching submitted turns require contamination review",
      );
    }
    if (recovery.match === "SESSION_UNAVAILABLE") {
      return blocker("BROWSER_SESSION_UNAVAILABLE", "HUMAN_CLEARABLE", recovery.reason);
    }
    return blocker("SUBMISSION_REVIEW", "REVIEW", recovery.reason);
  }

  private appendBlocked(
    store: CheckpointStore,
    spec: ExecutionSpec,
    runId: string,
    stage: ExecutionStage,
    stageBlocker: Blocker,
  ): void {
    store.append(this.checkpointInput(spec, stage, "BLOCKED", runId, undefined, stageBlocker));
  }

  private checkpointInput(
    spec: ExecutionSpec,
    stage: ExecutionStage,
    disposition: "COMPLETED" | "NOT_REQUIRED" | "BLOCKED",
    runId: string,
    artifact?: ArtifactReference,
    stageBlocker?: Blocker,
  ): NewCheckpointEvent {
    return {
      clientId: this.dependencies.layout.clientId,
      workspaceId: this.dependencies.layout.workspaceId,
      runId,
      executionKey: spec.executionKey,
      stage,
      disposition,
      ...(artifact === undefined ? {} : { artifact }),
      ...(stageBlocker === undefined ? {} : { blocker: stageBlocker }),
    } as const;
  }

  private result(runId: string, spec: ExecutionSpec, store: CheckpointStore): ExecutionResult {
    const replay = store.replay();
    const relevant = replay.events.filter((event) => event.executionKey === spec.executionKey);
    const state = deriveExecutionState(spec, relevant);
    return immutableClone({
      runId,
      executionKey: spec.executionKey,
      state,
      status: state.status,
      artifacts: checkpointArtifacts(relevant),
      checkpointEvents: relevant,
    });
  }

  private finalize(
    plan: ApprovedRunPlan,
    spec: ExecutionSpec,
    runId: string,
    store: CheckpointStore,
  ): ExecutionResult {
    this.dependencies.reconciliation.reconcilePlan(
      plan,
      store.replay().events,
      this.dependencies.artifacts,
      this.dependencies.runPlans,
    );
    const result = this.result(runId, spec, store);
    this.dependencies.audit.write({
      runId,
      category: "execution",
      action: "finish",
      outcome: result.status === "COMPLETED" ? "SUCCESS" : "BLOCKED",
      details: { executionKey: spec.executionKey, status: result.status },
    });
    return result;
  }
}
