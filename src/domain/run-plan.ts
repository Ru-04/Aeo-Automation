import type { ExecutionStage } from "./stages.js";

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
