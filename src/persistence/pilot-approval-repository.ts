import { existsSync, mkdirSync, readFileSync } from "node:fs";

import { resolveSafeChild } from "../config/path-safety.js";
import { assertSafeId } from "../domain/identifiers.js";
import { immutableClone } from "../security/immutable.js";
import { writeJsonOnceAtomically } from "./atomic-json.js";
import type { ClientWorkspaceStorage } from "./storage-layout.js";

/**
 * The second approval gate: a pilot has run and a human accepted its result.
 *
 * The RunPlan model carries exactly one approval, which is the mapping gate
 * (DRAFT -> APPROVED). Pilot acceptance is a distinct fact about a distinct
 * event -- an execution that already happened -- so it is recorded separately
 * rather than by widening the approved-plan schema that
 * `verifyApprovedRunPlan` hashes.
 *
 * It binds to three things at once: the plan hash, so a re-planned workbook
 * loses the approval; the workbook fingerprint, so an edited workbook loses it
 * too; and the pilot job that produced the evidence, so approval cannot be
 * granted for a pilot that was never run.
 */
export interface PilotApproval {
  readonly schemaVersion: "1";
  readonly clientId: string;
  readonly workspaceId: string;
  readonly planId: string;
  readonly revision: number;
  readonly planHash: string;
  readonly workbookFingerprint: string;
  readonly pilotJobId: string;
  readonly approvedAt: string;
  readonly approvedBy: string;
}

export interface RecordPilotApprovalInput {
  readonly planId: string;
  readonly revision: number;
  readonly planHash: string;
  readonly workbookFingerprint: string;
  readonly pilotJobId: string;
  readonly approvedBy: string;
}

export class PilotApprovalError extends Error {
  public constructor(
    public readonly code: "ALREADY_APPROVED_DIFFERENTLY" | "INVALID_APPROVAL",
    message: string,
  ) {
    super(message);
    this.name = "PilotApprovalError";
  }
}

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

export class PilotApprovalRepository {
  private readonly plansRoot: string;

  public constructor(private readonly layout: ClientWorkspaceStorage) {
    this.plansRoot = resolveSafeChild(layout.runs, "_plans");
    mkdirSync(this.plansRoot, { recursive: true });
  }

  public record(input: RecordPilotApprovalInput): PilotApproval {
    assertSafeId(input.planId, "plan");
    assertSafeId(input.pilotJobId, "job");
    if (!SHA256_PATTERN.test(input.planHash)) {
      throw new PilotApprovalError("INVALID_APPROVAL", "planHash must be SHA-256");
    }
    if (!SHA256_PATTERN.test(input.workbookFingerprint)) {
      throw new PilotApprovalError("INVALID_APPROVAL", "workbookFingerprint must be SHA-256");
    }
    if (input.approvedBy.trim() === "") {
      throw new PilotApprovalError("INVALID_APPROVAL", "approvedBy must not be empty");
    }

    const approval: PilotApproval = {
      schemaVersion: "1",
      clientId: this.layout.clientId,
      workspaceId: this.layout.workspaceId,
      planId: input.planId,
      revision: input.revision,
      planHash: input.planHash,
      workbookFingerprint: input.workbookFingerprint,
      pilotJobId: input.pilotJobId,
      approvedAt: new Date().toISOString(),
      approvedBy: input.approvedBy,
    };

    const path = this.approvalPath(input.planId, input.revision);
    const existing = this.get(input.planId, input.revision);
    if (existing !== undefined) {
      // Re-approving the same thing is idempotent; approving a different plan
      // hash or a different pilot under the same revision is a contradiction.
      if (
        existing.planHash !== approval.planHash ||
        existing.workbookFingerprint !== approval.workbookFingerprint ||
        existing.pilotJobId !== approval.pilotJobId
      ) {
        throw new PilotApprovalError(
          "ALREADY_APPROVED_DIFFERENTLY",
          "This revision already carries a pilot approval for different evidence",
        );
      }
      return existing;
    }
    writeJsonOnceAtomically(path, approval);
    return immutableClone(approval);
  }

  public get(planId: string, revision: number): PilotApproval | undefined {
    const path = this.approvalPath(planId, revision);
    if (!existsSync(path)) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isPilotApproval(parsed)) throw new Error("Invalid pilot approval record");
    if (
      parsed.clientId !== this.layout.clientId ||
      parsed.workspaceId !== this.layout.workspaceId
    ) {
      throw new Error("Pilot approval belongs to a different client/workspace");
    }
    return immutableClone(parsed);
  }

  /**
   * Whether production execution is permitted right now.
   *
   * Every binding is re-checked at the moment of use rather than trusted from
   * when it was written, so a plan re-hashed or a workbook re-uploaded between
   * approval and batch start invalidates the gate instead of passing it.
   */
  public isApprovedFor(
    planId: string,
    revision: number,
    planHash: string,
    workbookFingerprint: string,
  ): boolean {
    const approval = this.get(planId, revision);
    return (
      approval !== undefined &&
      approval.planHash === planHash &&
      approval.workbookFingerprint === workbookFingerprint
    );
  }

  private approvalPath(planId: string, revision: number): string {
    assertSafeId(planId, "plan");
    if (!Number.isInteger(revision) || revision < 1) throw new Error("revision must be >= 1");
    const directory = resolveSafeChild(
      resolveSafeChild(this.plansRoot, planId),
      `revision-${String(revision)}`,
    );
    mkdirSync(directory, { recursive: true });
    return resolveSafeChild(directory, "pilot-approval.json");
  }
}

function isPilotApproval(value: unknown): value is PilotApproval {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.schemaVersion === "1" &&
    typeof record.clientId === "string" &&
    typeof record.workspaceId === "string" &&
    typeof record.planId === "string" &&
    typeof record.revision === "number" &&
    typeof record.planHash === "string" &&
    typeof record.workbookFingerprint === "string" &&
    typeof record.pilotJobId === "string" &&
    typeof record.approvedAt === "string" &&
    typeof record.approvedBy === "string"
  );
}
