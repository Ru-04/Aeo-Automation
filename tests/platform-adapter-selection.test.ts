import assert from "node:assert/strict";
import test from "node:test";

import { selectPlatformAdapter } from "../src/cli/run-chatgpt-command.js";
import type { ChatGPTApprovedConfiguration } from "../src/application/supervised-chatgpt-run.js";

const resolver = { resolve: () => Promise.reject(new Error("not used")) };

const dependencies = {
  chatgptPages: resolver,
  geminiPages: resolver,
  perplexityPages: resolver,
  completionPolicy: {
    policyVersion: "test-policy",
    stablePolls: 2,
    maximumPolls: 5,
    pollIntervalMs: 1_000,
  },
  captureDirectory: "artifacts",
} as unknown as Parameters<typeof selectPlatformAdapter>[1];

function approved(platform: string): ChatGPTApprovedConfiguration {
  return {
    platform,
    model: "a-model",
    mode: "a-mode",
    modelPolicy: "PINNED",
  } as ChatGPTApprovedConfiguration;
}

test("each platform selects its own adapter", () => {
  for (const platform of ["chatgpt", "gemini", "perplexity"] as const) {
    assert.equal(selectPlatformAdapter(approved(platform), dependencies).platform, platform);
  }
});

test("a perplexity plan is never driven by the ChatGPT adapter", () => {
  // The dispatch was a ternary on `=== "gemini"`, so every other platform fell
  // through to ChatGPT. A Perplexity run would have been driven by ChatGPT's
  // selectors and conversation instead of being refused.
  const adapter = selectPlatformAdapter(approved("perplexity"), dependencies);
  assert.equal(adapter.platform, "perplexity");
  assert.notEqual(adapter.platform, "chatgpt");
});

test("an unrecognised platform stops the run rather than falling back", () => {
  assert.throws(
    () => selectPlatformAdapter(approved("bard"), dependencies),
    /Unsupported platform in approved plan: bard/u,
  );
});
