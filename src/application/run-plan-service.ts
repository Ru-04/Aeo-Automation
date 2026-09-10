import { assertSafeId } from "../domain/identifiers.js";
import type {
  ApprovedRunPlan,
  CompletedRunPlan,
  DraftRunPlan,
  RunPlanDefinition,
  RunPlanScope,
  SupersededRunPlan,
} from "../domain/run-plan.js";
import { isTaskScope } from "../domain/task-scope.js";
import { scopeRequiresTargetNames } from "./task-scope.js";
import { canonicalHash } from "../security/canonical-json.js";
import { immutableClone } from "../security/immutable.js";

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

export type DraftRunPlanInput = Omit<RunPlanDefinition, "schemaVersion">;

/**
 * The projection that is hashed, and therefore the projection approval binds to.
 *
 * `scope` is spread in only when the plan carries one. That is what keeps an
 * older plan's recorded hash valid: its projection is byte-for-byte what it was
 * before the scope existed. For every plan that does carry a scope, the task
 * scope, the target hostname, the approved display names and the required
 * stages are all inside the hash -- so changing any of them produces a different
 * plan that the old approval does not cover.
 */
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
    ...(plan.scope === undefined ? {} : { scope: plan.scope }),
    executions: plan.executions,
  };
}

/** A bare hostname: at least two labels, lowercase, no scheme and no path. */
const HOSTNAME_PATTERN = /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/u;

/**
 * Validates the frozen scope.
 *
 * The emptiness rule is the one that matters. A `FULL` run writes a score and a
 * named position, both of which are derived by looking for the target's names
 * verbatim in the answer -- so an empty list does not produce a missing result,
 * it produces a confident zero for every row. That is worse than a refusal.
 */
function validateScope(scope: RunPlanScope): void {
  // Narrowed to `never` by the type, so the value is stringified rather than
  // interpolated: this guard exists for data that reached here untyped, from a
  // stored plan written by an older build.
  if (!isTaskScope(scope.taskScope)) {
    throw new Error(`Unknown task scope: ${String(scope.taskScope)}`);
  }
  if (!HOSTNAME_PATTERN.test(scope.targetHostname)) {
    throw new Error("scope.targetHostname must be a bare lowercase hostname, not a URL");
  }
  if (scope.requiredStages.length === 0) throw new Error("scope.requiredStages must not be empty");

  const seen = new Set<string>();
  for (const name of scope.targetDisplayNames) {
    if (name.trim() === "") throw new Error("scope.targetDisplayNames must not contain a blank");
    if (name !== name.trim()) {
      throw new Error("scope.targetDisplayNames must not carry leading or trailing space");
    }
    const key = name.toLowerCase();
    if (seen.has(key)) throw new Error(`Duplicate target display name: ${name}`);
    seen.add(key);
  }
  // A scope that needs names and has none cannot score anything. Refusing here
  // means such a plan can never be approved, rather than being approved and then
  // refused at every queue attempt for a reason nobody can act on.
  if (scopeRequiresTargetNames(scope.taskScope) && scope.targetDisplayNames.length === 0) {
    throw new Error(
      `Task scope ${scope.taskScope} scores the answer against the target, so at least one ` +
        `target display name must be approved with the plan`,
    );
  }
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
  if (plan.scope !== undefined) validateScope(plan.scope);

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
