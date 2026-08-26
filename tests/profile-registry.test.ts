import assert from "node:assert/strict";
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
