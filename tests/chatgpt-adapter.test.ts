import assert from "node:assert/strict";
import test from "node:test";

import { ChatGPTPlatformAdapter } from "../src/browser/adapters/chatgpt/chatgpt-adapter.js";
import { ChatGPTCaptureLayoutCapability } from "../src/browser/adapters/chatgpt/capture-layout.js";
import { ChatGPTCitationExtractionCapability } from "../src/browser/adapters/chatgpt/citations.js";
import { ChatGPTCompletionCapabilityService } from "../src/browser/adapters/chatgpt/completion.js";
import { ChatGPTPromptComposerCapability } from "../src/browser/adapters/chatgpt/composer.js";
import { ChatGPTConversationCapability } from "../src/browser/adapters/chatgpt/conversation.js";
import { ChatGPTReadinessCapability } from "../src/browser/adapters/chatgpt/readiness.js";
import { createChatGPTSelectorRegistry } from "../src/browser/adapters/chatgpt/selectors.js";
import { ChatGPTSubmissionCapabilityService } from "../src/browser/adapters/chatgpt/submission.js";
import type { ArmedSubmission } from "../src/browser/adapters/chatgpt/types.js";
import type { StageExecutionContext } from "../src/domain/execution.js";
import { FakeChatGPTPage, StaticFakeChatGPTPageResolver } from "./chatgpt-fake-dom.js";
import { createExecutionFixture } from "./execution-fixture.js";

const selectors = createChatGPTSelectorRegistry();
const policy = {
  version: "chatgpt-completion-v1",
  stablePollsRequired: 2,
  maximumPolls: 2,
} as const;

function armed(): ArmedSubmission {
  return {
    conversation: {
      conversationUrl: "https://chatgpt.com/c/fresh-conversation",
      baselineUserTurnCount: 0,
      historyBaseline: [],
    },
    promptSha256: "a".repeat(64),
    baselineUserTurnCount: 0,
    strategy: "JAVASCRIPT_CLICK",
  };
}

function context(stage: StageExecutionContext["stage"]): StageExecutionContext {
  return {
    runId: "run-one",
    executionKey: "execution-one",
    browserSessionId: "session-one",
    stage,
    attempt: 1,
    spec: {
      executionKey: "execution-one",
      workbookFingerprint: "a".repeat(64),
      sheet: "Prompts",
      row: 2,
      platform: "chatgpt",
      model: "ChatGPT",
      mode: "ChatGPT",
      exactPrompt: "Approved prompt",
      promptSha256: "b".repeat(64),
      targetHostname: "example.com",
      requiredStages: ["READY", "SUBMISSION_ARMED", "SUBMITTED"],
      outputFields: ["citation"],
    },
  };
}

test("ChatGPT readiness validates a visible approved mode", async () => {
  const page = new FakeChatGPTPage({ mode: "ChatGPT Consumer" });
  const result = await new ChatGPTReadinessCapability(selectors).assertReady(page, {
    expectedModel: "ChatGPT",
    expectedMode: "Consumer",
  });
  assert.deepEqual(result, { status: "READY", visibleMode: "ChatGPT Consumer" });
});

test("ChatGPT readiness stops on a security warning", async () => {
  const page = new FakeChatGPTPage({ security: true });
  const result = await new ChatGPTReadinessCapability(selectors).assertReady(page, {
    expectedModel: "ChatGPT",
    expectedMode: "ChatGPT",
  });
  assert.equal(result.status, "BLOCKED");
  if (result.status === "BLOCKED") assert.equal(result.blocker.code, "BLOCKED_SECURITY_CHALLENGE");
});

test("ChatGPT readiness returns a blocker when the visible approved model or mode mismatches", async () => {
  const page = new FakeChatGPTPage({ mode: "ChatGPT Fast" });
  const result = await new ChatGPTReadinessCapability(selectors).assertReady(page, {
    expectedModel: "ChatGPT",
    expectedMode: "Reasoning",
  });
  assert.equal(result.status, "BLOCKED");
  if (result.status === "BLOCKED") assert.equal(result.blocker.code, "OPERATOR_REVIEW_REQUIRED");
});

test("ChatGPT composer uses a selector fallback and verifies exact read-back", async () => {
  const page = new FakeChatGPTPage({ fallbackComposerOnly: true });
  const composer = new ChatGPTPromptComposerCapability(selectors);
  const resolved = await selectors.resolve(page, "composer.visible");
  assert.equal(resolved.status, "RESOLVED");
  if (resolved.status === "RESOLVED") assert.equal(resolved.value.fallbackUsed, true);
  await composer.enterAndVerifyPrompt(page, "Approved prompt");
  assert.equal(page.composer.input, "Approved prompt");
});

test("ChatGPT composer blocks a failed prompt verification", async () => {
  const page = new FakeChatGPTPage();
  page.composer.readBackOverride = "different prompt";
  await assert.rejects(
    new ChatGPTPromptComposerCapability(selectors).enterAndVerifyPrompt(page, "Approved prompt"),
    /PROMPT_VERIFICATION_FAILED/u,
  );
});

test("ChatGPT submission verifies one matching user turn after guarded JavaScript click", async () => {
  const page = new FakeChatGPTPage({ submissionEffects: ["ONE"] });
  await new ChatGPTPromptComposerCapability(selectors).enterAndVerifyPrompt(
    page,
    "Approved prompt",
  );
  const result = await new ChatGPTSubmissionCapabilityService(selectors, 1, 0).submitExactlyOnce(
    page,
    armed(),
    "Approved prompt",
  );
  assert.equal(result.status, "SUBMITTED");
  if (result.status !== "SUBMITTED") return;
  assert.equal(result.userTurnCountAfter, 1);
  assert.equal(result.strategy, "JAVASCRIPT_CLICK");
  // The submit control that was actually clicked is recorded, sanitized, so a
  // live run can validate the selector tier it resolved through.
  assert.equal(result.control.resolved, true);
  assert.equal(result.control.tier, "PRIMARY");
  assert.equal(result.control.matchedSelector, "#composer-submit-button");
  assert.deepEqual(page.submit.clicks, ["JAVASCRIPT"]);
});

test("ChatGPT submission stops on duplicate user turns", async () => {
  const page = new FakeChatGPTPage({ submissionEffects: ["DUPLICATE"] });
  await new ChatGPTPromptComposerCapability(selectors).enterAndVerifyPrompt(
    page,
    "Approved prompt",
  );
  const result = await new ChatGPTSubmissionCapabilityService(selectors, 1, 0).submitExactlyOnce(
    page,
    armed(),
    "Approved prompt",
  );
  assert.deepEqual(result, { status: "DUPLICATE", userTurnCountAfter: 2 });
  assert.deepEqual(page.submit.clicks, ["JAVASCRIPT"]);
});

test("ChatGPT zero-effect submission performs only the evidenced fallback then stops", async () => {
  const page = new FakeChatGPTPage({ submissionEffects: ["ZERO", "ZERO"] });
  await new ChatGPTPromptComposerCapability(selectors).enterAndVerifyPrompt(
    page,
    "Approved prompt",
  );
  const result = await new ChatGPTSubmissionCapabilityService(selectors, 1, 0).submitExactlyOnce(
    page,
    armed(),
    "Approved prompt",
  );
  assert.deepEqual(result, { status: "ZERO_EFFECT", strategy: "LOCATOR_CLICK" });
  assert.deepEqual(page.submit.clicks, ["JAVASCRIPT", "LOCATOR"]);
});

test("ChatGPT conversation recovery reports an ambiguous mismatched prompt", async () => {
  const page = new FakeChatGPTPage({ submissionEffects: ["MISMATCH"] });
  await new ChatGPTPromptComposerCapability(selectors).enterAndVerifyPrompt(
    page,
    "Approved prompt",
  );
  await page.submit.click("JAVASCRIPT");
  const result = await new ChatGPTConversationCapability(selectors).reconcileArmedSubmission(
    page,
    armed(),
    "Approved prompt",
  );
  assert.equal(result.match, "AMBIGUOUS");
});

test("ChatGPT completion observations feed the shared completion trace", async () => {
  const page = new FakeChatGPTPage({
    citations: [{ href: "https://example.com", label: "Example" }],
  });
  const citations = new ChatGPTCitationExtractionCapability(selectors);
  const completion = new ChatGPTCompletionCapabilityService(selectors, citations);
  const trace = await completion.observe(page, policy);
  assert.equal(trace.verdict, "COMPLETE");
  assert.equal(trace.samples.length, 2);
  assert.equal(trace.samples[0]?.citationsState, "present");
});

test("ChatGPT citation extraction preserves structured links and records positive absence", async () => {
  const extractor = new ChatGPTCitationExtractionCapability(selectors);
  const present = await extractor.extract(
    new FakeChatGPTPage({
      citations: [{ href: "https://example.com", label: "Example" }],
      answer: "A complete answer",
    }),
  );
  // The answer body travels with the citations so competitor classification
  // never pairs one turn's prose with another turn's sources.
  assert.deepEqual(present, {
    state: "PRESENT",
    links: [{ href: "https://example.com", label: "Example" }],
    answerText: "A complete answer",
  });
  const absent = await extractor.extract(
    new FakeChatGPTPage({ citations: [], answer: "No sources here" }),
  );
  assert.deepEqual(absent, { state: "ABSENT", links: [], answerText: "No sources here" });
});

test("ChatGPT returns UI contract change rather than guessing when the composer disappears", async () => {
  const page = new FakeChatGPTPage();
  page.set("#prompt-textarea", []);
  const adapter = new ChatGPTPlatformAdapter(new StaticFakeChatGPTPageResolver(page), {
    expectedModel: "ChatGPT",
    expectedMode: "ChatGPT",
    completionPolicy: policy,
  });
  assert.equal((await adapter.executeStage(context("READY"))).outcome, "SUCCESS");
  const result = await adapter.executeStage(context("SUBMISSION_ARMED"));
  assert.equal(result.outcome, "REVIEW_REQUIRED");
  if (result.outcome === "REVIEW_REQUIRED")
    assert.equal(result.blocker.code, "UI_CONTRACT_CHANGED");
});

test("ChatGPT capture layout uses reversible style mutations and verifies restoration", async () => {
  const page = new FakeChatGPTPage();
  const navigation = page.queried.get("nav")?.[0];
  const panel = page.queried.get("[role='complementary']")?.[0];
  const strategy = new ChatGPTCaptureLayoutCapability(selectors);
  const handle = await strategy.prepareForCapture(page);
  assert.equal(handle.mutations.length, 3);
  assert.match((await navigation?.attribute("style")) ?? "", /display:none/u);
  const restored = await handle.restore();
  assert.equal(restored.restored, true);
  assert.equal(await navigation?.attribute("style"), "width:240px");
  assert.equal(await panel?.attribute("style"), "display:block");
});

test("ChatGPT adapter implements StageExecutor effectively-once stages without checkpoint writes", async () => {
  const page = new FakeChatGPTPage({ submissionEffects: ["ONE"] });
  const adapter = new ChatGPTPlatformAdapter(new StaticFakeChatGPTPageResolver(page), {
    expectedModel: "ChatGPT",
    expectedMode: "ChatGPT",
    completionPolicy: policy,
    submissionObservationPolls: 1,
    submissionObservationPollIntervalMs: 0,
  });
  assert.equal((await adapter.executeStage(context("READY"))).outcome, "SUCCESS");
  assert.equal((await adapter.executeStage(context("SUBMISSION_ARMED"))).outcome, "SUCCESS");
  const submitted = await adapter.executeStage(context("SUBMITTED"));
  assert.equal(submitted.outcome, "SUCCESS");
  assert.deepEqual(page.submit.clicks, ["JAVASCRIPT"]);
  const repeated = await adapter.executeStage(context("SUBMITTED"));
  assert.equal(repeated.outcome, "REVIEW_REQUIRED");
});

test("ChatGPT adapter completes the Phase 2 execution engine's approved submission stages", async () => {
  const page = new FakeChatGPTPage({ submissionEffects: ["ONE"] });
  const adapter = new ChatGPTPlatformAdapter(new StaticFakeChatGPTPageResolver(page), {
    expectedModel: "ChatGPT",
    expectedMode: "ChatGPT",
    completionPolicy: policy,
    submissionObservationPolls: 1,
    submissionObservationPollIntervalMs: 0,
  });
  const fixture = createExecutionFixture({
    requiredStages: ["READY", "SUBMISSION_ARMED", "SUBMITTED"],
    stageExecutor: adapter,
  });
  try {
    const result = await fixture.orchestrator.execute({
      planId: "plan-one",
      revision: 1,
      runId: "run-one",
      executionKey: "execution-one",
    });
    assert.equal(result.status, "COMPLETED");
    assert.deepEqual(page.submit.clicks, ["JAVASCRIPT"]);
    assert.equal(result.artifacts.length, 3);
    for (const artifact of result.artifacts) {
      const content = fixture.artifacts.read(artifact).toString("utf8");
      assert.equal(content.includes("local prompt never passed"), false);
      assert.equal(content.includes("local account label"), false);
    }
  } finally {
    fixture.cleanup();
  }
});
