import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  ProfileLeaseConflictError,
  ProfileLeaseManager,
} from "../src/infrastructure/profile-lease-manager.js";
import { ProfileRegistry } from "../src/persistence/profile-registry.js";
import { createTestLayout } from "./test-layout.js";

test("ProfileRegistry maintains client/workspace ownership and readiness metadata", () => {
  const first = createTestLayout("client-one", "workspace-one");
  const second = createTestLayout("client-two", "workspace-two");
  try {
    const firstRegistry = new ProfileRegistry(first.layout);
    const secondRegistry = new ProfileRegistry(second.layout);
    const firstProfile = firstRegistry.register({
      profileId: "primary-profile",
      expectedAccounts: [{ platform: "chatgpt", accountLabel: "approved-account" }],
    });
    secondRegistry.register({ profileId: "primary-profile", expectedAccounts: [] });
    secondRegistry.register({ profileId: "second-profile", expectedAccounts: [] });

    assert.equal(firstProfile.clientId, "client-one");
    assert.equal(secondRegistry.get("primary-profile")?.clientId, "client-two");
    assert.equal(firstRegistry.get("second-profile"), undefined);

    const ready = firstRegistry.updateHealth("primary-profile", "READY", {
      checkedAt: "2026-08-25T00:00:00.000Z",
      status: "PASS",
      checks: ["manual authentication observed"],
    });
    assert.equal(ready.health, "READY");
    assert.equal(ready.readiness?.status, "PASS");
    assert.equal(Object.isFrozen(ready), true);
  } finally {
    first.cleanup();
    second.cleanup();
  }
});

test("ProfileLeaseManager prevents duplicate leases while allowing different profiles", () => {
  const fixture = createTestLayout();
  try {
    const registry = new ProfileRegistry(fixture.layout);
    registry.register({ profileId: "profile-one", expectedAccounts: [] });
    registry.register({ profileId: "profile-two", expectedAccounts: [] });
    const manager = new ProfileLeaseManager(registry);
    const first = manager.acquire("profile-one", "run-one", "worker-one");
    assert.throws(
      () => manager.acquire("profile-one", "run-two", "worker-two"),
      ProfileLeaseConflictError,
    );
    const second = manager.acquire("profile-two", "run-two", "worker-two");
    second.release();
    first.release();

    const reacquired = manager.acquire("profile-one", "run-three", "worker-three");
    reacquired.release();
  } finally {
    fixture.cleanup();
  }
});

test("an already-authenticated profile directory can still be registered", () => {
  const fixture = createTestLayout();
  try {
    const registry = new ProfileRegistry(fixture.layout);
    // The operator signs in manually before registration, so the managed
    // directory and its session data exist first. Registration must adopt it
    // rather than refuse it.
    const directory = registry.profileDataDirectory("chatgpt-user-profile");
    mkdirSync(join(directory, "Default"), { recursive: true });
    writeFileSync(join(directory, "Default", "Preferences"), "{}");

    const registered = registry.register({
      profileId: "chatgpt-user-profile",
      expectedAccounts: [{ platform: "chatgpt", accountLabel: "approved-account" }],
    });

    assert.equal(registered.profileId, "chatgpt-user-profile");
    assert.equal(registry.get("chatgpt-user-profile")?.health, "NEW");
    // The pre-existing session data is left untouched.
    assert.equal(existsSync(join(directory, "Default", "Preferences")), true);
    // Registering the same id twice is still refused.
    assert.throws(
      () => registry.register({ profileId: "chatgpt-user-profile", expectedAccounts: [] }),
      /already registered/,
    );
  } finally {
    fixture.cleanup();
  }
});

test("a profile records which browser build owns its directory", () => {
  const fixture = createTestLayout();
  try {
    const registry = new ProfileRegistry(fixture.layout);

    // Absent by default: every profile predating this field used bundled Chromium.
    registry.register({ profileId: "bundled-profile", expectedAccounts: [] });
    assert.equal(registry.get("bundled-profile")?.browserChannel, undefined);

    registry.register({
      profileId: "seeded-profile",
      expectedAccounts: [],
      browserChannel: "chrome",
    });
    assert.equal(registry.get("seeded-profile")?.browserChannel, "chrome");

    // Seeding decides the answer, so it must be recordable after registration.
    const updated = registry.setBrowserChannel("bundled-profile", "chrome");
    assert.equal(updated.browserChannel, "chrome");
    assert.equal(registry.get("bundled-profile")?.browserChannel, "chrome");

    assert.throws(
      () => registry.setBrowserChannel("no-such-profile", "chrome"),
      /Unknown profile/u,
    );
  } finally {
    fixture.cleanup();
  }
});

test("setBrowserChannel preserves the rest of the registration", () => {
  const fixture = createTestLayout();
  try {
    const registry = new ProfileRegistry(fixture.layout);
    registry.register({
      profileId: "gemini-profile",
      expectedAccounts: [{ platform: "gemini", accountLabel: "approved-gemini-account" }],
    });
    registry.updateHealth("gemini-profile", "READY", {
      checkedAt: "2026-08-31T00:00:00.000Z",
      status: "PASS",
      checks: ["manual authentication observed"],
    });

    registry.setBrowserChannel("gemini-profile", "chrome");

    const profile = registry.get("gemini-profile");
    assert.equal(profile?.browserChannel, "chrome");
    assert.equal(profile?.health, "READY");
    assert.equal(profile?.readiness?.status, "PASS");
    assert.equal(profile?.expectedAccounts[0]?.platform, "gemini");
  } finally {
    fixture.cleanup();
  }
});

test("a registry carrying an unknown browser channel is refused", () => {
  const fixture = createTestLayout();
  try {
    const registry = new ProfileRegistry(fixture.layout);
    registry.register({ profileId: "tampered-profile", expectedAccounts: [] });

    const registryPath = join(fixture.layout.profiles, "registry.json");
    const parsed = JSON.parse(readFileSync(registryPath, "utf8")) as {
      profiles: { browserChannel?: string }[];
    };
    // An unrecognised build must never be silently launched.
    parsed.profiles[0]!.browserChannel = "firefox";
    writeFileSync(registryPath, JSON.stringify(parsed), "utf8");

    assert.throws(() => registry.list(), /Invalid profile registry schema/u);
  } finally {
    fixture.cleanup();
  }
});
