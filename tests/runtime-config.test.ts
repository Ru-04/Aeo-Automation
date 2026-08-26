import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  defaultRuntimeConfig,
  resolveProbeProfileDirectory,
  validateRuntimeConfig,
} from "../src/config/runtime-config.js";
import { ConfigurationError } from "../src/domain/runtime-config.js";

function withWorkspace(run: (workspace: string) => void): void {
  const workspace = mkdtempSync(join(tmpdir(), "seo-phase0-config-"));
  try {
    mkdirSync(join(workspace, "profiles"));
    run(workspace);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

test("default runtime configuration is valid and resolves a dedicated profile child", () => {
  withWorkspace((workspace) => {
    const config = validateRuntimeConfig(defaultRuntimeConfig(workspace));
    const profile = resolveProbeProfileDirectory(config);
    assert.equal(profile, join(workspace, "profiles", "phase0-session-retention"));
  });
});

test("configuration rejects managed directories outside the workspace", () => {
  withWorkspace((workspace) => {
    const base = defaultRuntimeConfig(workspace);
    const value: unknown = {
      ...base,
      directories: { ...base.directories, profiles: "..\\outside" },
    };
    assert.throws(() => validateRuntimeConfig(value), ConfigurationError);
  });
});

test("configuration rejects unsafe profile identifiers", () => {
  withWorkspace((workspace) => {
    const base = defaultRuntimeConfig(workspace);
    const value: unknown = {
      ...base,
      profile: { probeProfileId: "../shared" },
    };
    assert.throws(() => validateRuntimeConfig(value), ConfigurationError);
  });
});

test("configuration rejects headless browser operation", () => {
  withWorkspace((workspace) => {
    const value: unknown = {
      ...defaultRuntimeConfig(workspace),
      browser: { headed: false, launchTimeoutMs: 30_000 },
    };
    assert.throws(() => validateRuntimeConfig(value), ConfigurationError);
  });
});

test("configuration rejects unknown keys", () => {
  withWorkspace((workspace) => {
    const value: unknown = { ...defaultRuntimeConfig(workspace), unexpected: true };
    assert.throws(() => validateRuntimeConfig(value), ConfigurationError);
  });
});

test("configuration rejects a relative workspace path", () => {
  const value: unknown = { ...defaultRuntimeConfig(), workspaceDir: "." };
  assert.throws(() => validateRuntimeConfig(value), ConfigurationError);
});
