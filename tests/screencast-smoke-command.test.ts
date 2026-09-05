import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  executeScreencastSmokeCommand,
  parseScreencastSmokeArgs,
} from "../src/cli/screencast-smoke-command.js";
import { defaultRuntimeConfig, validateRuntimeConfig } from "../src/config/runtime-config.js";
import type { RuntimeConfig, ScreencastRuntimeConfig } from "../src/domain/runtime-config.js";
import { FakeScreencastAdapter } from "../src/testing/fake-screencast-adapter.js";
import { createTestLayout } from "./test-layout.js";

const SCREENCAST: ScreencastRuntimeConfig = Object.freeze({
  enabled: true,
  profileId: "screencast-profile",
  verificationUrl: "https://app.screencast.com/myprofile",
  folderUrl: "https://app.screencast.com/folder/abc123",
  folderName: "seo-test",
  allowedHosts: Object.freeze(["screencast.com"]),
  privacyPolicy: "ACCOUNT_ONLY",
  uploadTimeoutMs: 120_000,
  maximumArtifactBytes: 1_024,
});

function configFor(root: string, screencast?: ScreencastRuntimeConfig): RuntimeConfig {
  const base = validateRuntimeConfig(defaultRuntimeConfig(root));
  return screencast === undefined ? base : { ...base, screencast };
}

function imageIn(root: string, bytes = 64): string {
  const path = join(root, "input", "approved-evidence.png");
  writeFileSync(path, Buffer.alloc(bytes, 1));
  return path;
}

test("the smoke command requires an explicit live confirmation flag", () => {
  const parsed = parseScreencastSmokeArgs([
    "--client",
    "user",
    "--workspace",
    "main",
    "--image",
    "artifacts/evidence.png",
  ]);
  assert.equal(parsed.confirmLive, false);

  const confirmed = parseScreencastSmokeArgs([
    "--client",
    "user",
    "--workspace",
    "main",
    "--image",
    "artifacts/evidence.png",
    "--confirm-live-screencast",
  ]);
  assert.equal(confirmed.confirmLive, true);
});

test("without the flag it reports what it would do and contacts nothing", async () => {
  const fixture = createTestLayout();
  try {
    const adapter = new FakeScreencastAdapter();
    const result = await executeScreencastSmokeCommand(
      configFor(fixture.root, SCREENCAST),
      {
        clientId: "client-one",
        workspaceId: "workspace-one",
        imagePath: imageIn(fixture.root),
        confirmLive: false,
        json: true,
      },
      adapter,
    );

    assert.equal(result.status, "DRY_RUN");
    assert.equal(result.folderName, "seo-test");
    assert.match(String(result.wouldUpload), /^smoke-.*\.png$/u);
    // Nothing reached the adapter at all.
    assert.equal(adapter.uploadAttempts, 0);
    assert.equal(adapter.uploadsPerformed, 0);
  } finally {
    fixture.cleanup();
  }
});

test("missing or disabled configuration blocks before anything is contacted", async () => {
  const fixture = createTestLayout();
  try {
    const adapter = new FakeScreencastAdapter();
    const options = {
      clientId: "client-one",
      workspaceId: "workspace-one",
      imagePath: imageIn(fixture.root),
      confirmLive: true,
      json: true,
    } as const;

    const missing = await executeScreencastSmokeCommand(configFor(fixture.root), options, adapter);
    assert.equal(missing.status, "BLOCKED");
    assert.equal(missing.reason, "SCREENCAST_CONFIGURATION_MISSING");

    const disabled = await executeScreencastSmokeCommand(
      configFor(fixture.root, { ...SCREENCAST, enabled: false }),
      options,
      adapter,
    );
    assert.equal(disabled.status, "BLOCKED");
    assert.equal(disabled.reason, "SCREENCAST_DISABLED");
    assert.equal(adapter.uploadAttempts, 0);
  } finally {
    fixture.cleanup();
  }
});

test("a missing or oversized image blocks rather than uploading", async () => {
  const fixture = createTestLayout();
  try {
    const adapter = new FakeScreencastAdapter();
    const absent = await executeScreencastSmokeCommand(
      configFor(fixture.root, SCREENCAST),
      {
        clientId: "client-one",
        workspaceId: "workspace-one",
        imagePath: join(fixture.root, "input", "nope.png"),
        confirmLive: true,
        json: true,
      },
      adapter,
    );
    assert.equal(absent.status, "BLOCKED");
    assert.equal(absent.reason, "IMAGE_NOT_FOUND");

    const oversized = await executeScreencastSmokeCommand(
      configFor(fixture.root, SCREENCAST),
      {
        clientId: "client-one",
        workspaceId: "workspace-one",
        imagePath: imageIn(fixture.root, 4_096),
        confirmLive: true,
        json: true,
      },
      adapter,
    );
    assert.equal(oversized.status, "BLOCKED");
    assert.equal(oversized.reason, "IMAGE_TOO_LARGE");
    assert.equal(adapter.uploadsPerformed, 0);
  } finally {
    fixture.cleanup();
  }
});

test("a confirmed run uploads exactly one uniquely named item and validates its URL", async () => {
  const fixture = createTestLayout();
  try {
    const adapter = new FakeScreencastAdapter();
    const result = await executeScreencastSmokeCommand(
      configFor(fixture.root, SCREENCAST),
      {
        clientId: "client-one",
        workspaceId: "workspace-one",
        imagePath: imageIn(fixture.root),
        confirmLive: true,
        json: true,
      },
      adapter,
    );

    assert.equal(result.status, "PASS");
    assert.equal(adapter.uploadsPerformed, 1, "exactly one item");
    assert.equal(result.folderMatchesConfiguration, true);
    assert.match(String(result.shareUrl), /^https:\/\/app\.screencast\.com\/[A-Za-z0-9_-]+$/u);
    assert.equal(result.privacyPolicy, "ACCOUNT_ONLY");
    // Nothing is removed automatically.
    assert.match(String(result.cleanup), /Nothing was deleted/u);

    // The report carries no cookie, token, account label or profile path.
    const serialized = JSON.stringify(result);
    for (const forbidden of ["cookie", "token", "password", "profiles", "C:\\\\", "@"]) {
      assert.ok(!serialized.toLowerCase().includes(forbidden.toLowerCase()), `leaked ${forbidden}`);
    }
  } finally {
    fixture.cleanup();
  }
});

test("a signed-out profile is reported as a sanitized authentication blocker", async () => {
  const fixture = createTestLayout();
  try {
    const adapter = new FakeScreencastAdapter({ signedOut: true });
    const result = await executeScreencastSmokeCommand(
      configFor(fixture.root, SCREENCAST),
      {
        clientId: "client-one",
        workspaceId: "workspace-one",
        imagePath: imageIn(fixture.root),
        confirmLive: true,
        json: true,
      },
      adapter,
    );
    assert.equal(result.status, "BLOCKED");
    assert.equal(result.stage, "AUTHENTICATION");
    assert.equal(result.reason, "SCREENCAST_NOT_AUTHENTICATED");
    assert.match(String(result.detail), /never automated/u);
    assert.equal(adapter.uploadsPerformed, 0);
  } finally {
    fixture.cleanup();
  }
});
