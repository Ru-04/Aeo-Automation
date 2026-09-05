import { existsSync, mkdirSync, readFileSync } from "node:fs";

import { resolveSafeChild } from "../config/path-safety.js";
import { assertSafeId } from "../domain/identifiers.js";
import type {
  BrowserChannel,
  ExpectedPlatformAccount,
  ProfileHealth,
  ProfileReadinessMetadata,
  ProfileRegistration,
} from "../domain/profiles.js";
import { immutableClone } from "../security/immutable.js";
import { writeJsonAtomically } from "./atomic-json.js";
import type { ClientWorkspaceStorage } from "./storage-layout.js";

interface RegistryFile {
  readonly schemaVersion: "1";
  readonly profiles: readonly ProfileRegistration[];
}

function isRegistryFile(value: unknown): value is RegistryFile {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== "1" || !Array.isArray(record.profiles)) return false;
  return record.profiles.every((profile: unknown) => {
    if (typeof profile !== "object" || profile === null) return false;
    const candidate = profile as Record<string, unknown>;
    return (
      candidate.schemaVersion === "1" &&
      typeof candidate.profileId === "string" &&
      typeof candidate.clientId === "string" &&
      typeof candidate.workspaceId === "string" &&
      typeof candidate.createdAt === "string" &&
      typeof candidate.health === "string" &&
      Array.isArray(candidate.expectedAccounts) &&
      (candidate.browserChannel === undefined || candidate.browserChannel === "chrome")
    );
  });
}

export interface RegisterProfileInput {
  readonly profileId: string;
  readonly expectedAccounts: readonly ExpectedPlatformAccount[];
  readonly browserChannel?: BrowserChannel;
}

function validateAccountMetadata(accounts: readonly ExpectedPlatformAccount[]): void {
  const platforms = new Set<string>();
  for (const account of accounts) {
    if (account.accountLabel.trim() === "") throw new Error("Account labels must not be empty");
    if (platforms.has(account.platform))
      throw new Error(`Duplicate expected account: ${account.platform}`);
    platforms.add(account.platform);
  }
}

export class ProfileRegistry {
  private readonly registryPath: string;

  public constructor(private readonly layout: ClientWorkspaceStorage) {
    mkdirSync(layout.profiles, { recursive: true });
    this.registryPath = resolveSafeChild(layout.profiles, "registry.json");
  }

  public register(input: RegisterProfileInput): ProfileRegistration {
    assertSafeId(input.profileId, "profile");
    validateAccountMetadata(input.expectedAccounts);
    const registry = this.readRegistry();
    if (registry.profiles.some((profile) => profile.profileId === input.profileId)) {
      throw new Error(`Profile is already registered: ${input.profileId}`);
    }
    const profile: ProfileRegistration = {
      schemaVersion: "1",
      profileId: input.profileId,
      clientId: this.layout.clientId,
      workspaceId: this.layout.workspaceId,
      createdAt: new Date().toISOString(),
      health: "NEW",
      expectedAccounts: immutableClone(input.expectedAccounts),
      ...(input.browserChannel === undefined ? {} : { browserChannel: input.browserChannel }),
    };
    // Idempotent by necessity: authentication is always performed by the
    // operator in a real browser before a profile is registered, so the managed
    // directory normally already exists and holds the signed-in session.
    // Refusing it here would make an authenticated profile unregisterable.
    // Uniqueness is enforced by the duplicate-profileId check above, and the
    // path is confined to the client/workspace root by resolveSafeChild.
    mkdirSync(this.profileDataDirectory(profile.profileId), { recursive: true });
    this.writeRegistry({ schemaVersion: "1", profiles: [...registry.profiles, profile] });
    return immutableClone(profile);
  }

  public get(profileId: string): ProfileRegistration | undefined {
    assertSafeId(profileId, "profile");
    const profile = this.readRegistry().profiles.find(
      (candidate) => candidate.profileId === profileId,
    );
    return profile === undefined ? undefined : immutableClone(profile);
  }

  public list(): readonly ProfileRegistration[] {
    return immutableClone(this.readRegistry().profiles);
  }

  public updateHealth(
    profileId: string,
    health: ProfileHealth,
    readiness?: ProfileReadinessMetadata,
  ): ProfileRegistration {
    const registry = this.readRegistry();
    const index = registry.profiles.findIndex((profile) => profile.profileId === profileId);
    if (index < 0) throw new Error(`Unknown profile: ${profileId}`);
    const existing = registry.profiles[index];
    if (existing === undefined) throw new Error(`Unknown profile: ${profileId}`);
    const updated: ProfileRegistration = {
      ...existing,
      health,
      ...(readiness === undefined ? {} : { readiness: immutableClone(readiness) }),
    };
    const profiles = [...registry.profiles];
    profiles[index] = updated;
    this.writeRegistry({ schemaVersion: "1", profiles });
    return immutableClone(updated);
  }

  /**
   * Record which browser build owns this profile directory.
   *
   * Set after the profile is seeded, because seeding is what determines the
   * answer: a directory signed in through Google Chrome must be reopened by
   * Chrome, not by bundled Chromium.
   */
  public setBrowserChannel(profileId: string, channel: BrowserChannel): ProfileRegistration {
    assertSafeId(profileId, "profile");
    const registry = this.readRegistry();
    const index = registry.profiles.findIndex((profile) => profile.profileId === profileId);
    if (index < 0) throw new Error(`Unknown profile: ${profileId}`);
    const existing = registry.profiles[index];
    if (existing === undefined) throw new Error(`Unknown profile: ${profileId}`);
    const updated: ProfileRegistration = { ...existing, browserChannel: channel };
    const profiles = [...registry.profiles];
    profiles[index] = updated;
    this.writeRegistry({ schemaVersion: "1", profiles });
    return immutableClone(updated);
  }

  public profileDataDirectory(profileId: string): string {
    assertSafeId(profileId, "profile");
    return resolveSafeChild(this.layout.profiles, profileId);
  }

  private readRegistry(): RegistryFile {
    if (!existsSync(this.registryPath)) return { schemaVersion: "1", profiles: [] };
    const parsed: unknown = JSON.parse(readFileSync(this.registryPath, "utf8"));
    if (!isRegistryFile(parsed)) {
      throw new Error("Invalid profile registry schema");
    }
    for (const profile of parsed.profiles) {
      if (
        profile.clientId !== this.layout.clientId ||
        profile.workspaceId !== this.layout.workspaceId
      ) {
        throw new Error("Profile registry ownership mismatch");
      }
    }
    return parsed;
  }

  private writeRegistry(registry: RegistryFile): void {
    writeJsonAtomically(this.registryPath, registry);
  }
}
