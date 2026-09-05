import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { StaticPlatformExecutionPolicy } from "../src/application/platform-execution-policy.js";
import {
  scopeRequiresScreencast,
  taskScopeDefinition,
  type TaskScope,
} from "../src/application/task-scope.js";
import { validateRuntimeConfig, validateScreencastConfig } from "../src/config/runtime-config.js";
import { EXECUTION_STAGES } from "../src/domain/stages.js";
import { ConfigurationError } from "../src/domain/runtime-config.js";

const VALID = Object.freeze({
  enabled: true,
  profileId: "screencast-profile",
  verificationUrl: "https://app.screencast.com/myprofile",
  folderUrl: "https://app.screencast.com/folder/abc123",
  folderName: "seo-test",
  allowedHosts: ["screencast.com"],
  privacyPolicy: "ACCOUNT_ONLY",
  uploadTimeoutMs: 120_000,
  maximumArtifactBytes: 26_214_400,
});

function withScreencast(overrides: Record<string, unknown>): unknown {
  return { ...VALID, ...overrides };
}

/* ----------------------------- configuration ----------------------------- */

test("a complete Screencast configuration validates and is normalised", () => {
  const config = validateScreencastConfig(VALID);
  assert.equal(config.enabled, true);
  assert.equal(config.folderName, "seo-test");
  assert.equal(config.privacyPolicy, "ACCOUNT_ONLY");
  assert.deepEqual([...config.allowedHosts], ["screencast.com"]);
});

test("a non-https URL is refused so an evidence address cannot be downgraded", () => {
  assert.throws(
    () => validateScreencastConfig(withScreencast({ folderUrl: "http://app.screencast.com/f/x" })),
    ConfigurationError,
  );
  assert.throws(
    () => validateScreencastConfig(withScreencast({ verificationUrl: "file:///etc/passwd" })),
    ConfigurationError,
  );
  assert.throws(
    () => validateScreencastConfig(withScreencast({ folderUrl: "not-a-url" })),
    ConfigurationError,
  );
});

test("a URL outside the allowed hosts is refused", () => {
  assert.throws(
    () =>
      validateScreencastConfig(
        withScreencast({ folderUrl: "https://evil.example.com/folder/abc123" }),
      ),
    ConfigurationError,
  );
  // A subdomain of an allowed host is accepted; an unrelated host is not.
  assert.doesNotThrow(() =>
    validateScreencastConfig(withScreencast({ folderUrl: "https://app.screencast.com/folder/x" })),
  );
});

test("allowed hosts must be hostnames, never URLs or wildcards", () => {
  for (const bad of [[], ["https://screencast.com"], ["*.screencast.com"], ["localhost"]]) {
    assert.throws(
      () => validateScreencastConfig(withScreencast({ allowedHosts: bad })),
      ConfigurationError,
      `expected ${JSON.stringify(bad)} to be refused`,
    );
  }
});

test("a missing folder identity or profile is refused rather than defaulted", () => {
  assert.throws(
    () => validateScreencastConfig(withScreencast({ folderName: "" })),
    ConfigurationError,
  );
  assert.throws(
    () => validateScreencastConfig(withScreencast({ profileId: "" })),
    ConfigurationError,
  );
  // An unsafe profile id cannot become a path segment.
  assert.throws(
    () => validateScreencastConfig(withScreencast({ profileId: "../escape" })),
    ConfigurationError,
  );
});

test("an unknown privacy policy or stray key is refused", () => {
  assert.throws(
    () => validateScreencastConfig(withScreencast({ privacyPolicy: "WORLD_READABLE" })),
    ConfigurationError,
  );
  assert.throws(
    () => validateScreencastConfig(withScreencast({ unexpected: true })),
    ConfigurationError,
  );
});

test("a disabled section still requires complete values", () => {
  // Disabling is expressed by `enabled: false`, not by omitting where evidence
  // would go: a half-configured section is how a run uploads somewhere unapproved.
  const disabled = validateScreencastConfig(withScreencast({ enabled: false }));
  assert.equal(disabled.enabled, false);
  assert.throws(() => validateScreencastConfig({ enabled: false }), ConfigurationError);
});

/* -------------------------------- scopes --------------------------------- */

test("every scope's required stages are in canonical order", () => {
  for (const scope of ["FULL", "SCREENSHOT_ONLY", "CITATION_ONLY", "CITATION_AND_URLS"] as const) {
    const definition = taskScopeDefinition(scope);
    const canonical = EXECUTION_STAGES.filter((stage) => definition.requiredStages.includes(stage));
    assert.deepEqual(
      [...definition.requiredStages],
      canonical,
      `${scope} stages must follow EXECUTION_STAGES order`,
    );
  }
});

test("SCREENSHOT_ONLY requires neither classification nor evidence hosting", () => {
  const definition = taskScopeDefinition("SCREENSHOT_ONLY");
  assert.ok(definition.requiredStages.includes("CAPTURED"));
  for (const stage of ["CLASSIFIED", "UPLOADED", "SHARE_URL", "WRITTEN", "VERIFIED"] as const) {
    assert.ok(!definition.requiredStages.includes(stage), `${stage} must not be required`);
  }
  assert.deepEqual([...definition.outputFields], []);
  assert.equal(scopeRequiresScreencast("SCREENSHOT_ONLY"), false);
});

test("CITATION_ONLY requires no capture, upload or URL output", () => {
  const definition = taskScopeDefinition("CITATION_ONLY");
  assert.deepEqual([...definition.outputFields], ["citation"]);
  for (const stage of ["CAPTURED", "UPLOADED", "SHARE_URL"] as const) {
    assert.ok(!definition.requiredStages.includes(stage), `${stage} must not be required`);
  }
  // It still writes and verifies, because a verdict with no written cell is not
  // a delivered result.
  assert.ok(definition.requiredStages.includes("WRITTEN"));
  assert.ok(definition.requiredStages.includes("VERIFIED"));
  assert.equal(scopeRequiresScreencast("CITATION_ONLY"), false);
});

test("FULL requires every approved output dependency through VERIFIED", () => {
  const definition = taskScopeDefinition("FULL");
  assert.equal(definition.requiredStages.at(-1), "VERIFIED");
  for (const stage of [
    "CLASSIFIED",
    "CAPTURED",
    "UPLOADED",
    "SHARE_URL",
    "WRITTEN",
    "VERIFIED",
  ] as const) {
    assert.ok(definition.requiredStages.includes(stage));
  }
  for (const field of [
    "citation",
    "target-urls",
    "competitors",
    "score",
    "named-position",
  ] as const) {
    assert.ok(definition.outputFields.includes(field));
  }
  assert.equal(scopeRequiresScreencast("FULL"), true);
  assert.ok(definition.dependencies.includes("TARGET_NAMES"));
});

test("the policy takes its stages and fields from the frozen scope", () => {
  const policy = (scope: TaskScope): StaticPlatformExecutionPolicy =>
    new StaticPlatformExecutionPolicy({
      sheet: "Sheet1",
      taskScope: scope,
      targetDisplayNames: ["Total Image Works"],
      platforms: {
        chatgpt: {
          profileId: "chatgpt-profile",
          model: "NOT_PINNED",
          modelPolicy: "UNPINNED_FREE_TIER",
        },
      },
    });

  assert.equal(policy("FULL").requiredStages.at(-1), "VERIFIED");
  assert.ok(!policy("SCREENSHOT_ONLY").requiredStages.includes("WRITTEN"));
  assert.deepEqual([...policy("CITATION_ONLY").outputFields], ["citation"]);
  // Both evidence fields share column N, so a scope never selects both.
  const full = policy("FULL").outputFields;
  assert.ok(full.includes("screencast-url"));
  assert.ok(!full.includes("screenshot"));
});

test("the documented example configuration actually validates", () => {
  // The example is the operator's starting point, so a placeholder that would be
  // refused is worse than no example at all.
  const example = JSON.parse(
    readFileSync(join(process.cwd(), "config", "runtime.example.json"), "utf8"),
  ) as Record<string, unknown>;
  const config = validateRuntimeConfig({ ...example, workspaceDir: process.cwd() });

  assert.notEqual(config.screencast, undefined);
  // Shipped disabled: an operator opts in after pointing it at a real folder.
  assert.equal(config.screencast?.enabled, false);
  assert.deepEqual([...(config.screencast?.allowedHosts ?? [])], ["screencast.com"]);
  // No credential, token or account identifier appears anywhere in it.
  const serialized = JSON.stringify(example).toLowerCase();
  for (const forbidden of ["password", "token", "cookie", "secret", "@"]) {
    assert.ok(!serialized.includes(forbidden), `example must not contain ${forbidden}`);
  }
});
