import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";

import {
  executeRegisterProfileCommand,
  parseRegisterProfileArgs,
} from "../src/cli/register-profile-command.js";
import { defaultRuntimeConfig, validateRuntimeConfig } from "../src/config/runtime-config.js";
import { ProfileRegistry } from "../src/persistence/profile-registry.js";
import { resolveClientWorkspaceStorage } from "../src/persistence/storage-layout.js";
import { createTestLayout } from "./test-layout.js";

test("register-profile parses all explicit development-only inputs", () => {
  const parsed = parseRegisterProfileArgs([
    "--client",
    "test",
    "--workspace",
    "chatgpt-smoke",
    "--profile",
    "chatgpt-dev-profile",
    "--account-label",
    "local development account",
    "--profile-path",
    "D:\\Seo-playwright\\profiles\\test\\chatgpt-smoke\\chatgpt-dev-profile",
  ]);
  assert.equal(parsed.clientId, "test");
  assert.equal(parsed.workspaceId, "chatgpt-smoke");
  assert.equal(parsed.profileId, "chatgpt-dev-profile");
});

test("register-profile writes only registry metadata and the managed profile directory", () => {
  const fixture = createTestLayout("test", "chatgpt-smoke");
  const config = validateRuntimeConfig(defaultRuntimeConfig(fixture.root));
  const layout = resolveClientWorkspaceStorage(config, "test", "chatgpt-smoke");
  const expectedPath = resolve(layout.profiles, "chatgpt-dev-profile");
  try {
    const result = executeRegisterProfileCommand(config, {
      clientId: "test",
      workspaceId: "chatgpt-smoke",
      profileId: "chatgpt-dev-profile",
      accountLabel: "local development account",
      profilePath: expectedPath,
      json: false,
    });
    assert.deepEqual(result, {
      profileId: "chatgpt-dev-profile",
      profilePath: expectedPath,
      health: "NEW",
    });
    const profile = new ProfileRegistry(layout).get("chatgpt-dev-profile");
    assert.equal(profile?.expectedAccounts[0]?.platform, "chatgpt");
    assert.equal(profile?.expectedAccounts[0]?.accountLabel, "local development account");
  } finally {
    fixture.cleanup();
  }
});

test("register-profile rejects a path outside the managed client/workspace profile boundary", () => {
  const fixture = createTestLayout("test", "chatgpt-smoke");
  const config = validateRuntimeConfig(defaultRuntimeConfig(fixture.root));
  try {
    assert.throws(
      () =>
        executeRegisterProfileCommand(config, {
          clientId: "test",
          workspaceId: "chatgpt-smoke",
          profileId: "chatgpt-dev-profile",
          accountLabel: "local development account",
          profilePath: resolve(fixture.root, "unmanaged-profile"),
          json: false,
        }),
      /profile-path/u,
    );
  } finally {
    fixture.cleanup();
  }
});
