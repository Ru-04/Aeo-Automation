import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";

import { assertSafeId } from "../domain/identifiers.js";

export interface WorkstationLockOwner {
  readonly owner: string;
  readonly activeRunId: string;
  readonly clientId: string;
  readonly workspaceId: string;
}

export interface WorkstationLockMetadata extends WorkstationLockOwner {
  readonly schemaVersion: "1";
  readonly token: string;
  readonly pid: number;
  readonly acquiredAt: string;
}

export type WorkstationLockAssessment =
  | { readonly state: "ABSENT" }
  | { readonly state: "ACTIVE"; readonly metadata: WorkstationLockMetadata }
  | { readonly state: "STALE_CANDIDATE"; readonly metadata: WorkstationLockMetadata }
  | { readonly state: "UNKNOWN"; readonly reason: string };

export class LockConflictError extends Error {
  public constructor(
    public readonly lockPath: string,
    public readonly existing?: WorkstationLockMetadata,
  ) {
    super(`Workstation lock is already held: ${lockPath}`);
    this.name = "LockConflictError";
  }
}

export interface WorkstationLease {
  readonly metadata: WorkstationLockMetadata;
  readonly lockPath: string;
  isValid(): boolean;
  assertOwnership(clientId: string, workspaceId: string, runId: string): void;
  release(): void;
}

function parseMetadata(lockPath: string): WorkstationLockMetadata | undefined {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as WorkstationLockMetadata;
    if (
      parsed.schemaVersion !== "1" ||
      typeof parsed.token !== "string" ||
      typeof parsed.acquiredAt !== "string"
    ) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

export function inspectWorkstationLock(
  lockPath: string,
  staleAfterMs: number,
  now = Date.now(),
): WorkstationLockAssessment {
  if (!existsSync(lockPath)) return { state: "ABSENT" };
  const metadata = parseMetadata(lockPath);
  if (metadata === undefined) return { state: "UNKNOWN", reason: "Lock metadata is unreadable" };
  const acquiredAt = Date.parse(metadata.acquiredAt);
  if (!Number.isFinite(acquiredAt))
    return { state: "UNKNOWN", reason: "Lock timestamp is invalid" };
  return now - acquiredAt > staleAfterMs
    ? { state: "STALE_CANDIDATE", metadata }
    : { state: "ACTIVE", metadata };
}

export function acquireWorkstationLock(
  lockPath: string,
  owner: WorkstationLockOwner,
): WorkstationLease {
  assertSafeId(owner.activeRunId, "run");
  assertSafeId(owner.clientId, "client");
  assertSafeId(owner.workspaceId, "workspace");
  if (owner.owner.trim() === "") throw new Error("Workstation lock owner must not be empty");

  const metadata: WorkstationLockMetadata = {
    schemaVersion: "1",
    token: randomUUID(),
    ...owner,
    pid: process.pid,
    acquiredAt: new Date().toISOString(),
  };
  let descriptor: number;
  try {
    descriptor = openSync(lockPath, "wx", 0o600);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "UNKNOWN";
    if (code === "EEXIST") throw new LockConflictError(lockPath, parseMetadata(lockPath));
    throw error;
  }

  try {
    writeFileSync(descriptor, JSON.stringify(metadata), "utf8");
  } finally {
    closeSync(descriptor);
  }
  let released = false;

  return {
    metadata: Object.freeze(metadata),
    lockPath,
    isValid(): boolean {
      return !released && parseMetadata(lockPath)?.token === metadata.token;
    },
    assertOwnership(clientId: string, workspaceId: string, runId: string): void {
      if (
        !this.isValid() ||
        metadata.clientId !== clientId ||
        metadata.workspaceId !== workspaceId ||
        metadata.activeRunId !== runId
      ) {
        throw new Error("Workstation lease does not own this client/workspace/run");
      }
    },
    release(): void {
      if (released) return;
      const stored = parseMetadata(lockPath);
      if (stored?.token !== metadata.token) {
        throw new Error("Refusing to release a workstation lock owned by another lease");
      }
      unlinkSync(lockPath);
      released = true;
    },
  };
}

// Stale locks are reported as STALE_CANDIDATE only. This service intentionally provides no
// automatic deletion operation because age alone cannot prove that an unknown owner is dead.
