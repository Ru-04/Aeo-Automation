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
    "--platform",
    "chatgpt",
    "--account-label",
    "local development account",
    "--profile-path",
    "D:\\Seo-playwright\\profiles\\test\\chatgpt-smoke\\chatgpt-dev-profile",
  ]);
  assert.equal(parsed.clientId, "test");
  assert.equal(parsed.workspaceId, "chatgpt-smoke");
  assert.equal(parsed.profileId, "chatgpt-dev-profile");
  assert.equal(parsed.platform, "chatgpt");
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
      platform: "chatgpt",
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
          platform: "chatgpt",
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

test("register-profile records the platform it was given, not a hardcoded one", () => {
  const fixture = createTestLayout("user", "main");
  const config = validateRuntimeConfig(defaultRuntimeConfig(fixture.root));
  const layout = resolveClientWorkspaceStorage(config, "user", "main");
  try {
    for (const platform of ["gemini", "perplexity"] as const) {
      const profileId = `${platform}-profile`;
      executeRegisterProfileCommand(config, {
        clientId: "user",
        workspaceId: "main",
        profileId,
        platform,
        accountLabel: `approved-${platform}-account`,
        profilePath: resolve(layout.profiles, profileId),
        json: false,
      });
      const profile = new ProfileRegistry(layout).get(profileId);
      // Previously every profile was recorded as "chatgpt", so a Gemini
      // registration carried a Gemini label under a ChatGPT platform.
      assert.equal(profile?.expectedAccounts[0]?.platform, platform);
      assert.equal(profile?.expectedAccounts[0]?.accountLabel, `approved-${platform}-account`);
    }
  } finally {
    fixture.cleanup();
  }
});

test("register-profile refuses an unknown or missing platform", () => {
  const base = [
    "--client",
    "user",
    "--workspace",
    "main",
    "--profile",
    "some-profile",
    "--account-label",
    "an account",
    "--profile-path",
    "D:/Seo-playwright/profiles/user/main/some-profile",
  ];
  assert.throws(() => parseRegisterProfileArgs([...base, "--platform", "firefox"]), /--platform/u);
  // Absent must fail rather than resolve to a guess about the account's identity.
  assert.throws(() => parseRegisterProfileArgs(base), /Usage: register-profile/u);
});
