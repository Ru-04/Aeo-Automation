import type { ExecutionStage } from "./stages.js";
import type { TaskScope } from "./task-scope.js";

export type RunPlanStatus = "DRAFT" | "APPROVED" | "SUPERSEDED" | "COMPLETED";
export type Platform = "chatgpt" | "gemini" | "perplexity";

/**
 * Platforms whose adapter is wired through the armed-submission protocol, and
 * which a supervised command may therefore execute.
 *
 * Single source of truth on purpose. The supervised guard and the adapter
 * dispatch previously carried their own copies of this list and drifted: the
 * guard allowed chatgpt and gemini while the dispatch sent everything that was
 * not gemini to the ChatGPT adapter, so a Perplexity plan was refused by one and
 * mis-driven by the other.
 */
export const SUPERVISED_PLATFORMS: readonly Platform[] = ["chatgpt", "gemini", "perplexity"];

export function isSupervisedPlatform(value: unknown): value is Platform {
  return SUPERVISED_PLATFORMS.includes(value as Platform);
}

/**
 * Whether an execution requires the platform's model to be pinned and verified.
 *
 * `PINNED` is the default and the safe value: absence of an explicit policy
 * must never be read as permission to run unpinned. `UNPINNED_FREE_TIER` is an
 * explicit, recorded operator decision accepting that cross-run model
 * comparability is not guaranteed for that platform.
 */
export type ModelPolicy = "PINNED" | "UNPINNED_FREE_TIER";

export type OutputField =
  | "citation"
  | "target-urls"
  | "competitors"
  | "screenshot"
  | "screencast-url"
  | "score"
  | "named-position";

export interface ExecutionSpec {
  readonly executionKey: string;
  readonly workbookFingerprint: string;
  readonly sheet: string;
  readonly row: number;
  readonly rowId?: string;
  readonly platform: Platform;
  /** Dedicated profile for this execution. Falls back to the plan profile for schema-v1 compatibility. */
  readonly profileId?: string;
  readonly model: string;
  /** Defaults to PINNED when absent; an unpinned run must say so explicitly. */
  readonly modelPolicy?: ModelPolicy;
  readonly mode?: string;
  readonly exactPrompt: string;
  readonly promptSha256: string;
  readonly targetHostname: string;
  readonly requiredStages: readonly ExecutionStage[];
  readonly outputFields: readonly OutputField[];
}

/**
 * What the plan was scoped to, frozen at approval.
 *
 * These four facts used to live only in whatever `PlatformExecutionPolicy` the
 * running process happened to construct. Two processes constructed it
 * independently, neither could receive a target's approved names, and so every
 * `FULL` job failed its scope-dependency check before it could be queued.
 *
 * Recording them on the plan fixes more than that. Different workbooks benchmark
 * different brands, so a single global setting is the wrong shape: the names a
 * run scores against belong to that run. Here they are reviewed once, frozen by
 * `approve_run_plan`, and covered by the plan hash -- so changing them
 * invalidates the approval rather than silently rescoring an approved run.
 *
 * Nothing reads target names from a request at execution time. By then the only
 * answer that can be trusted is the one a human already approved.
 */
export interface RunPlanScope {
  readonly taskScope: TaskScope;
  /** The bare hostname the run benchmarks. Never a URL. */
  readonly targetHostname: string;
  /**
   * Approved verbatim names the target is known by.
   *
   * May be empty only when the scope does not depend on TARGET_NAMES: score and
   * named position are unestablishable without them, and an empty list would
   * make every answer look like it never mentioned the target.
   */
  readonly targetDisplayNames: readonly string[];
  /** The scope's stage set as approved, not as the current build would compute it. */
  readonly requiredStages: readonly ExecutionStage[];
}

export interface RunPlanApproval {
  readonly planHash: string;
  readonly approvedAt: string;
  readonly approvedBy: string;
}

export interface RunPlanDefinition {
  readonly schemaVersion: "1";
  readonly planId: string;
  readonly clientId: string;
  readonly workspaceId: string;
  readonly profileId: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly inputFingerprint: string;
  readonly failurePolicy: "STOP" | "CONTINUE_INDEPENDENT";
  /**
   * Absent on plans drafted before the scope was recorded.
   *
   * Optional rather than required so that the hashed projection of an older
   * plan is byte-identical to what it was, and its recorded approval still
   * verifies. Such a plan can still be read; it cannot be executed, because
   * nothing can reconstruct what it was scoped to. `requirePlanScope` is where
   * that refusal is stated.
   */
  readonly scope?: RunPlanScope;
  readonly executions: readonly ExecutionSpec[];
}

export interface DraftRunPlan extends RunPlanDefinition {
  readonly status: "DRAFT";
}

export interface ApprovedRunPlan extends RunPlanDefinition {
  readonly status: "APPROVED";
  readonly approval: RunPlanApproval;
}

export interface SupersededRunPlan extends RunPlanDefinition {
  readonly status: "SUPERSEDED";
  readonly approval: RunPlanApproval;
  readonly supersededAt: string;
  readonly replacementPlanHash: string;
}

export interface CompletedRunPlan extends RunPlanDefinition {
  readonly status: "COMPLETED";
  readonly approval: RunPlanApproval;
  readonly completedAt: string;
}

export type RunPlan = DraftRunPlan | ApprovedRunPlan | SupersededRunPlan | CompletedRunPlan;

/**
 * The single authority for whether an execution may run without a verified
 * model. Absence of a policy resolves to PINNED so that a plan can never be
 * silently downgraded to unpinned execution.
 */
export function resolveModelPolicy(spec: Pick<ExecutionSpec, "modelPolicy">): ModelPolicy {
  return spec.modelPolicy ?? "PINNED";
}

/**
 * The single authority for which profile an execution opens.
 *
 * Operator preflight and the orchestrator must resolve this identically. When
 * they diverged, the operator attested to the plan profile on the command line
 * while the run opened the execution profile.
 */
export function resolveExecutionProfileId(
  plan: Pick<RunPlanDefinition, "profileId">,
  spec: Pick<ExecutionSpec, "profileId">,
): string {
  return spec.profileId ?? plan.profileId;
}

/**
 * Raised when a plan predating the recorded scope is asked to execute.
 *
 * Deliberately not a silent default. Defaulting would mean choosing a task scope
 * and a set of target names on the plan's behalf, and every one of those choices
 * changes what the run measures. The message names the one safe recovery.
 */
export class RunPlanScopeMissingError extends Error {
  public readonly code = "PLAN_SCOPE_MISSING";

  public constructor(planId: string, revision: number) {
    super(
      `Run plan ${planId} revision ${String(revision)} was approved before the task scope ` +
        `and target display names were recorded on the plan, so what it was scoped to ` +
        `measure cannot be reconstructed. Re-plan the workbook with create_run_plan and ` +
        `approve the new plan; the old approval stays readable and is not modified.`,
    );
    this.name = "RunPlanScopeMissingError";
  }
}

/**
 * The single authority for a plan's scope.
 *
 * Every execution path goes through this rather than reading `plan.scope`
 * directly, so there is exactly one place that decides what happens when it is
 * absent -- and it fails closed.
 */
export function requirePlanScope(
  plan: Pick<RunPlanDefinition, "planId" | "revision" | "scope">,
): RunPlanScope {
  if (plan.scope === undefined) throw new RunPlanScopeMissingError(plan.planId, plan.revision);
  return plan.scope;
}
