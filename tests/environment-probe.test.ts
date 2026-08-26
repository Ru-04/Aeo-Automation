import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { defaultRuntimeConfig, validateRuntimeConfig } from "../src/config/runtime-config.js";
import { runEnvironmentProbe } from "../src/probes/environment-probe.js";

test("non-browser environment checks report individual results", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "seo-phase0-environment-"));
  try {
    for (const directory of ["input", "output", "runs", "artifacts", "profiles"]) {
      mkdirSync(join(workspace, directory));
    }
    const base = defaultRuntimeConfig(workspace);
    const config = validateRuntimeConfig({
      ...base,
      python: { command: process.execPath, args: ["--version"], timeoutMs: 5_000 },
    });
    const report = await runEnvironmentProbe(config, false);
    const byId = new Map(report.items.map((item) => [item.id, item]));
    for (const id of [
      "node-version",
      "typescript-runtime",
      "playwright-installation",
      "chromium-available",
      "python-available",
      "directory-input",
      "directory-output",
      "directory-runs",
      "directory-artifacts",
      "directory-profiles",
      "profile-path-safety",
      "workstation-lock",
    ]) {
      assert.equal(byId.get(id)?.status, "PASS", id);
    }
    assert.equal(byId.get("browser-runtime")?.status, "FAIL");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
