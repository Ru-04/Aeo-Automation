import { assertSafeId } from "../domain/identifiers.js";
import type {
  ApprovedRunPlan,
  CompletedRunPlan,
  DraftRunPlan,
  RunPlanDefinition,
  SupersededRunPlan,
} from "../domain/run-plan.js";
import { canonicalHash } from "../security/canonical-json.js";
import { immutableClone } from "../security/immutable.js";

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

export type DraftRunPlanInput = Omit<RunPlanDefinition, "schemaVersion">;

function definitionOf(plan: RunPlanDefinition): RunPlanDefinition {
  return {
    schemaVersion: "1",
    planId: plan.planId,
    clientId: plan.clientId,
    workspaceId: plan.workspaceId,
    profileId: plan.profileId,
    revision: plan.revision,
    createdAt: plan.createdAt,
    inputFingerprint: plan.inputFingerprint,
    failurePolicy: plan.failurePolicy,
    executions: plan.executions,
  };
}

function validateDefinition(plan: RunPlanDefinition): void {
  assertSafeId(plan.planId, "plan");
  assertSafeId(plan.clientId, "client");
  assertSafeId(plan.workspaceId, "workspace");
  assertSafeId(plan.profileId, "profile");
  if (!Number.isInteger(plan.revision) || plan.revision < 1)
    throw new Error("revision must be >= 1");
  if (!SHA256_PATTERN.test(plan.inputFingerprint))
    throw new Error("inputFingerprint must be SHA-256");
  if (plan.executions.length === 0) throw new Error("RunPlan requires at least one execution");

  const keys = new Set<string>();
  for (const execution of plan.executions) {
    assertSafeId(execution.executionKey, "execution");
    if (execution.profileId !== undefined) assertSafeId(execution.profileId, "profile");
    if (keys.has(execution.executionKey)) throw new Error("Duplicate executionKey in RunPlan");
    keys.add(execution.executionKey);
    if (!SHA256_PATTERN.test(execution.workbookFingerprint)) {
      throw new Error("workbookFingerprint must be SHA-256");
    }
    if (!SHA256_PATTERN.test(execution.promptSha256))
      throw new Error("promptSha256 must be SHA-256");
    if (execution.model.trim() === "") throw new Error("execution model must not be empty");
    if (execution.platform === "chatgpt" && (execution.mode?.trim() ?? "") === "") {
      throw new Error("ChatGPT execution mode must not be empty");
    }
    if (!Number.isInteger(execution.row) || execution.row < 1) throw new Error("row must be >= 1");
    if (execution.exactPrompt.length === 0) throw new Error("exactPrompt must not be empty");
    if (execution.requiredStages.length === 0) throw new Error("requiredStages must not be empty");
  }
}

export function hashRunPlanDefinition(plan: RunPlanDefinition): string {
  return canonicalHash(definitionOf(plan));
}

export function createDraftRunPlan(input: DraftRunPlanInput): DraftRunPlan {
  const draft: DraftRunPlan = { ...input, schemaVersion: "1", status: "DRAFT" };
  validateDefinition(draft);
  return immutableClone(draft);
}

export function approveRunPlan(
  draft: DraftRunPlan,
  approvedBy: string,
  approvedAt = new Date().toISOString(),
): ApprovedRunPlan {
  if (draft.status !== "DRAFT") throw new Error("Only a draft RunPlan can be approved");
  if (approvedBy.trim() === "") throw new Error("approvedBy must not be empty");
  validateDefinition(draft);
  const approved: ApprovedRunPlan = {
    ...definitionOf(draft),
    status: "APPROVED",
    approval: { planHash: hashRunPlanDefinition(draft), approvedAt, approvedBy },
  };
  return immutableClone(approved);
}

export function verifyApprovedRunPlan(plan: ApprovedRunPlan): boolean {
  try {
    validateDefinition(plan);
    return Object.isFrozen(plan) && plan.approval.planHash === hashRunPlanDefinition(plan);
  } catch {
    return false;
  }
}

export function supersedeRunPlan(
  plan: ApprovedRunPlan,
  replacementPlanHash: string,
  supersededAt = new Date().toISOString(),
): SupersededRunPlan {
  if (!verifyApprovedRunPlan(plan)) throw new Error("Approved RunPlan integrity check failed");
  if (!SHA256_PATTERN.test(replacementPlanHash))
    throw new Error("replacementPlanHash must be SHA-256");
  return immutableClone({
    ...definitionOf(plan),
    status: "SUPERSEDED",
    approval: plan.approval,
    supersededAt,
    replacementPlanHash,
  });
}

export function completeRunPlan(
  plan: ApprovedRunPlan,
  completedAt = new Date().toISOString(),
): CompletedRunPlan {
  if (!verifyApprovedRunPlan(plan)) throw new Error("Approved RunPlan integrity check failed");
  return immutableClone({
    ...definitionOf(plan),
    status: "COMPLETED",
    approval: plan.approval,
    completedAt,
  });
}
