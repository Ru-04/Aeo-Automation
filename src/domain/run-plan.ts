import type { ExecutionStage } from "./stages.js";

export type RunPlanStatus = "DRAFT" | "APPROVED" | "SUPERSEDED" | "COMPLETED";
export type Platform = "chatgpt" | "gemini" | "perplexity";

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
  readonly model: string;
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
