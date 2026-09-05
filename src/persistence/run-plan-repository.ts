import { existsSync, mkdirSync, readFileSync } from "node:fs";

import { verifyApprovedRunPlan } from "../application/run-plan-service.js";
import { resolveSafeChild } from "../config/path-safety.js";
import { assertSafeId } from "../domain/identifiers.js";
import type {
  ApprovedRunPlan,
  CompletedRunPlan,
  DraftRunPlan,
  SupersededRunPlan,
} from "../domain/run-plan.js";
import { immutableClone } from "../security/immutable.js";
import { writeJsonAtomically, writeJsonOnceAtomically } from "./atomic-json.js";
import type { ClientWorkspaceStorage } from "./storage-layout.js";

function isApprovedRunPlan(value: unknown): value is ApprovedRunPlan {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.schemaVersion === "1" &&
    record.status === "APPROVED" &&
    typeof record.planId === "string" &&
    typeof record.clientId === "string" &&
    typeof record.workspaceId === "string" &&
    typeof record.profileId === "string" &&
    typeof record.revision === "number" &&
    Array.isArray(record.executions) &&
    typeof record.approval === "object" &&
    record.approval !== null
  );
}

function isDraftRunPlan(value: unknown): value is DraftRunPlan {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.schemaVersion === "1" &&
    record.status === "DRAFT" &&
    typeof record.planId === "string" &&
    typeof record.clientId === "string" &&
    typeof record.workspaceId === "string" &&
    typeof record.profileId === "string" &&
    typeof record.revision === "number" &&
    Array.isArray(record.executions)
  );
}

export class RunPlanRepository {
  private readonly plansRoot: string;

  public constructor(private readonly layout: ClientWorkspaceStorage) {
    this.plansRoot = resolveSafeChild(layout.runs, "_plans");
    mkdirSync(this.plansRoot, { recursive: true });
  }

  public saveDraft(plan: DraftRunPlan): string {
    this.assertOwnership(plan);
    const directory = this.revisionDirectory(plan.planId, plan.revision);
    mkdirSync(directory, { recursive: true });
    const path = resolveSafeChild(directory, "draft.json");
    writeJsonAtomically(path, plan);
    return path;
  }

  public storeApproved(plan: ApprovedRunPlan): string {
    this.assertOwnership(plan);
    if (!verifyApprovedRunPlan(plan)) throw new Error("Approved RunPlan integrity check failed");
    const directory = this.revisionDirectory(plan.planId, plan.revision);
    mkdirSync(directory, { recursive: true });
    const path = resolveSafeChild(directory, "approved.json");
    if (existsSync(path)) {
      const existing = this.loadApproved(plan.planId, plan.revision);
      if (existing.approval.planHash !== plan.approval.planHash) {
        throw new Error("An immutable approved RunPlan already exists for this revision");
      }
      return path;
    }
    writeJsonOnceAtomically(path, plan);
    return path;
  }

  /**
   * Loads a draft for approval.
   *
   * Drafts are mutable by design -- re-planning overwrites one -- so a draft is
   * never trusted as an authority. The approval path re-hashes what it loads and
   * compares it against the hash the approver saw, which is what makes an
   * approval stale when the plan changed underneath it.
   */
  public loadDraft(planId: string, revision: number): DraftRunPlan | undefined {
    const path = resolveSafeChild(this.revisionDirectory(planId, revision), "draft.json");
    if (!existsSync(path)) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isDraftRunPlan(parsed)) throw new Error("Invalid draft RunPlan schema");
    if (
      parsed.clientId !== this.layout.clientId ||
      parsed.workspaceId !== this.layout.workspaceId
    ) {
      throw new Error("Draft RunPlan ownership check failed");
    }
    return immutableClone(parsed);
  }

  public loadApproved(planId: string, revision: number): ApprovedRunPlan {
    const path = resolveSafeChild(this.revisionDirectory(planId, revision), "approved.json");
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isApprovedRunPlan(parsed)) throw new Error("Invalid approved RunPlan schema");
    if (
      parsed.clientId !== this.layout.clientId ||
      parsed.workspaceId !== this.layout.workspaceId ||
      !verifyApprovedRunPlan(immutableClone(parsed))
    ) {
      throw new Error("Approved RunPlan ownership or integrity check failed");
    }
    return immutableClone(parsed);
  }

  public storeCompleted(plan: CompletedRunPlan): string {
    this.assertTerminalIntegrity(plan);
    const directory = this.revisionDirectory(plan.planId, plan.revision);
    const supersededPath = resolveSafeChild(directory, "superseded.json");
    if (existsSync(supersededPath)) throw new Error("A superseded RunPlan cannot be completed");
    const path = resolveSafeChild(directory, "completed.json");
    if (!existsSync(path)) writeJsonOnceAtomically(path, plan);
    return path;
  }

  public storeSuperseded(plan: SupersededRunPlan): string {
    this.assertTerminalIntegrity(plan);
    const directory = this.revisionDirectory(plan.planId, plan.revision);
    const completedPath = resolveSafeChild(directory, "completed.json");
    if (existsSync(completedPath)) throw new Error("A completed RunPlan cannot be superseded");
    const path = resolveSafeChild(directory, "superseded.json");
    if (!existsSync(path)) writeJsonOnceAtomically(path, plan);
    return path;
  }

  public terminalStatus(planId: string, revision: number): "COMPLETED" | "SUPERSEDED" | undefined {
    const directory = this.revisionDirectory(planId, revision);
    if (existsSync(resolveSafeChild(directory, "completed.json"))) return "COMPLETED";
    if (existsSync(resolveSafeChild(directory, "superseded.json"))) return "SUPERSEDED";
    return undefined;
  }

  private revisionDirectory(planId: string, revision: number): string {
    assertSafeId(planId, "plan");
    if (!Number.isInteger(revision) || revision < 1) throw new Error("revision must be >= 1");
    return resolveSafeChild(
      resolveSafeChild(this.plansRoot, planId),
      `revision-${String(revision)}`,
    );
  }

  private assertOwnership(plan: DraftRunPlan | ApprovedRunPlan): void {
    if (plan.clientId !== this.layout.clientId || plan.workspaceId !== this.layout.workspaceId) {
      throw new Error("RunPlan belongs to a different client/workspace");
    }
  }

  private assertTerminalIntegrity(plan: CompletedRunPlan | SupersededRunPlan): void {
    if (plan.clientId !== this.layout.clientId || plan.workspaceId !== this.layout.workspaceId) {
      throw new Error("RunPlan belongs to a different client/workspace");
    }
    const approved = this.loadApproved(plan.planId, plan.revision);
    if (approved.approval.planHash !== plan.approval.planHash) {
      throw new Error("Terminal RunPlan does not match the independently persisted approval");
    }
  }
}
