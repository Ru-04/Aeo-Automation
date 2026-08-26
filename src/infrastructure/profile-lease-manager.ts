import { randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";

import { resolveSafeChild } from "../config/path-safety.js";
import { assertSafeId } from "../domain/identifiers.js";
import type { ProfileLeaseMetadata } from "../domain/profiles.js";
import type { ProfileRegistry } from "../persistence/profile-registry.js";

export class ProfileLeaseConflictError extends Error {
  public constructor(
    public readonly profileId: string,
    public readonly existing?: ProfileLeaseMetadata,
  ) {
    super(`Profile lease is already held: ${profileId}`);
    this.name = "ProfileLeaseConflictError";
  }
}

export interface ProfileLease {
  readonly metadata: ProfileLeaseMetadata;
  assertOwnership(clientId: string, workspaceId: string, runId: string): void;
  release(): void;
}

function readExisting(path: string): ProfileLeaseMetadata | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as ProfileLeaseMetadata;
  } catch {
    return undefined;
  }
}

export class ProfileLeaseManager {
  public constructor(private readonly registry: ProfileRegistry) {}

  public acquire(profileId: string, activeRunId: string, owner: string): ProfileLease {
    assertSafeId(profileId, "profile");
    assertSafeId(activeRunId, "run");
    if (owner.trim() === "") throw new Error("Profile lease owner must not be empty");
    const profile = this.registry.get(profileId);
    if (profile === undefined) throw new Error(`Unknown profile: ${profileId}`);
    const lockPath = resolveSafeChild(this.registry.profileDataDirectory(profileId), ".lease.json");
    const metadata: ProfileLeaseMetadata = {
      schemaVersion: "1",
      leaseId: randomUUID(),
      profileId,
      clientId: profile.clientId,
      workspaceId: profile.workspaceId,
      activeRunId,
      owner,
      pid: process.pid,
      acquiredAt: new Date().toISOString(),
    };
    let descriptor: number;
    try {
      descriptor = openSync(lockPath, "wx", 0o600);
    } catch (error) {
      const code = error instanceof Error && "code" in error ? String(error.code) : "UNKNOWN";
      if (code === "EEXIST") throw new ProfileLeaseConflictError(profileId, readExisting(lockPath));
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
      assertOwnership(clientId: string, workspaceId: string, runId: string): void {
        if (released) throw new Error("Profile lease has already been released");
        if (
          clientId !== metadata.clientId ||
          workspaceId !== metadata.workspaceId ||
          runId !== metadata.activeRunId
        ) {
          throw new Error("Profile lease ownership does not match the browser session request");
        }
        const existing = readExisting(lockPath);
        if (existing?.leaseId !== metadata.leaseId) {
          throw new Error("Profile lease is no longer owned by this process");
        }
      },
      release(): void {
        if (released) return;
        const existing = readExisting(lockPath);
        if (existing?.leaseId !== metadata.leaseId) {
          throw new Error("Refusing to release a profile lease owned by another process");
        }
        unlinkSync(lockPath);
        released = true;
      },
    };
  }
}
