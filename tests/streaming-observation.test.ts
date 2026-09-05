import assert from "node:assert/strict";
import test from "node:test";

import { ChatGPTPlatformAdapter } from "../src/browser/adapters/chatgpt/chatgpt-adapter.js";
import { ChatGPTCitationExtractionCapability } from "../src/browser/adapters/chatgpt/citations.js";
import { ChatGPTCompletionCapabilityService } from "../src/browser/adapters/chatgpt/completion.js";
import {
  describeControl,
  OBSERVABLE_CONTROL_ATTRIBUTES,
} from "../src/browser/adapters/chatgpt/observation.js";
import { createChatGPTSelectorRegistry } from "../src/browser/adapters/chatgpt/selectors.js";
import type { StageExecutionContext } from "../src/domain/execution.js";
import {
  FakeChatGPTElement,
  FakeChatGPTPage,
  StaticFakeChatGPTPageResolver,
} from "./chatgpt-fake-dom.js";

const selectors = createChatGPTSelectorRegistry();
const ANSWER = "Toronto has several specialist fine-art studios, including Total Image Works.";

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
      sheet: "Sheet1",
      row: 5,
      platform: "chatgpt",
      model: "NOT_PINNED",
      mode: "NOT_PINNED",
      modelPolicy: "UNPINNED_FREE_TIER",
      exactPrompt: "Approved prompt",
      promptSha256: "b".repeat(64),
      targetHostname: "totalimageworks.com",
      requiredStages: ["READY", "SUBMISSION_ARMED", "SUBMITTED", "ANSWER_STABLE"],
      outputFields: ["citation"],
    },
  };
}

test("a control observation records its tier and allowlisted attributes only", async () => {
  const page = new FakeChatGPTPage();
  page.submit.attributes.set("data-testid", "send-button");
  page.submit.attributes.set("aria-label", "Send prompt");
  // Content-bearing attributes must not travel into a selector diagnostic.
  page.submit.attributes.set("class", "flex items-center bg-token-surface");
  page.submit.textValue = "the answer text that must never be recorded";

  const observation = await describeControl(selectors, page, "submit.button");

  assert.equal(observation.resolved, true);
  assert.equal(observation.tier, "PRIMARY");
  assert.equal(observation.selectorIndex, 0);
  assert.equal(observation.matchedSelector, "#composer-submit-button");
  assert.deepEqual(Object.keys(observation.attributes).sort(), ["aria-label", "data-testid"]);
  // Nothing outside the allowlist is present, at all.
  for (const key of Object.keys(observation.attributes)) {
    assert.ok(OBSERVABLE_CONTROL_ATTRIBUTES.includes(key), `${key} is not allowlisted`);
  }
  const serialized = JSON.stringify(observation);
  assert.equal(serialized.includes("bg-token-surface"), false);
  assert.equal(serialized.includes("must never be recorded"), false);
});

test("an absent control is recorded as unresolved rather than omitted", async () => {
  const page = new FakeChatGPTPage();
  page.set("button[data-testid='stop-button']", []);
  const observation = await describeControl(selectors, page, "generation.stop");
  assert.equal(observation.resolved, false);
  assert.equal(observation.tier, "UNRESOLVED");
  assert.deepEqual(observation.attributes, {});
});

test("a generating-then-terminal run evidences the transition", async () => {
  const page = new FakeChatGPTPage({
    answer: ANSWER,
    citations: [{ href: "https://totalimageworks.com/", label: "totalimageworks.com" }],
    stopVisible: true,
    terminalVisible: false,
  });
  const stop = page.queried.get("button[data-testid='stop-button']")?.[0];
  const terminal = page.queried.get("button[data-testid='copy-turn-action-button']")?.[0];
  assert.ok(stop !== undefined && terminal !== undefined);
  stop.attributes.set("data-testid", "stop-button");
  terminal.attributes.set("data-testid", "copy-turn-action-button");

  // Generation stops after the first sample, then the copy control appears.
  page.onWait = (index): void => {
    if (index >= 1) {
      stop.visible = false;
      terminal.visible = true;
    }
  };

  // A non-zero interval so the paced wait fires, which is what advances the
  // fake from generating to terminal between samples.
  const capability = new ChatGPTCompletionCapabilityService(
    selectors,
    new ChatGPTCitationExtractionCapability(selectors),
    1,
  );
  const { trace, lifecycle } = await capability.observeWithLifecycle(page, {
    version: "test",
    stablePollsRequired: 2,
    maximumPolls: 5,
  });

  assert.equal(trace.verdict, "COMPLETE");
  assert.equal(lifecycle.generationControlEverAppeared, true);
  assert.equal(lifecycle.terminalControlEverAppeared, true);
  assert.equal(lifecycle.transition, "GENERATING_TO_TERMINAL");
  assert.equal(lifecycle.generationControl?.matchedSelector, "button[data-testid='stop-button']");
  assert.equal(trace.evidenceStrength, "FULL");
});

test("a run that never showed a generation control reports it, conservatively", async () => {
  const page = new FakeChatGPTPage({
    answer: ANSWER,
    citations: [{ href: "https://example.com/", label: "example" }],
    stopVisible: false,
    terminalVisible: true,
  });
  const capability = new ChatGPTCompletionCapabilityService(
    selectors,
    new ChatGPTCitationExtractionCapability(selectors),
    0,
  );
  const { trace, lifecycle } = await capability.observeWithLifecycle(page, {
    version: "test",
    stablePollsRequired: 2,
    maximumPolls: 4,
  });

  assert.equal(lifecycle.generationControlEverAppeared, false);
  assert.equal(lifecycle.transition, "TERMINAL_WITHOUT_GENERATING");
  assert.equal(lifecycle.generationControl, undefined);
  // Unknown generation state degrades the evidence rather than passing as proof
  // that the lifecycle was watched end to end.
  assert.equal(trace.evidenceStrength, "DEGRADED_NO_GENERATION_SIGNAL");
});

test("the streaming observation reaches the completion artifact without page content", async () => {
  const page = new FakeChatGPTPage({
    answer: ANSWER,
    citations: [{ href: "https://totalimageworks.com/", label: "totalimageworks.com" }],
  });
  const turn = new FakeChatGPTElement(undefined);
  turn.textValue = "Approved prompt";
  page.userTurnElements.push(turn);

  const adapter = new ChatGPTPlatformAdapter(new StaticFakeChatGPTPageResolver(page), {
    expectedModel: "NOT_PINNED",
    expectedMode: "NOT_PINNED",
    modelPolicy: "UNPINNED_FREE_TIER",
    completionPolicy: { version: "test", stablePollsRequired: 2, maximumPolls: 4 },
    completionPollIntervalMs: 0,
  });

  const result = await adapter.executeStage(context("ANSWER_STABLE"));
  assert.equal(result.outcome, "SUCCESS");
  const payload = result.outcome === "SUCCESS" ? String(result.artifact?.data) : "";

  const parsed = JSON.parse(payload) as { streamingSelectorObservation?: unknown };
  assert.ok(parsed.streamingSelectorObservation !== undefined);
  // The artifact carries selector evidence, never the answer it was observed on.
  assert.equal(payload.includes("Total Image Works"), false);
  assert.equal(payload.includes("fine-art studios"), false);

  const observation = adapter.streamingObservation("execution-one");
  assert.ok(observation !== undefined);
  assert.equal(observation.adapterVersion, "chatgpt-phase6-v2");
  // No submission ran in this stage, so the submit control is honestly unresolved.
  assert.equal(observation.submitControl.resolved, false);
  assert.equal(observation.submitStrategyUsed, undefined);
});

test("streaming evidence is retained even when completion times out", async () => {
  // A timeout is exactly when the selector evidence is most worth having.
  const page = new FakeChatGPTPage({ answer: ANSWER, stopVisible: true });
  const turn = new FakeChatGPTElement(undefined);
  turn.textValue = "Approved prompt";
  page.userTurnElements.push(turn);
  page.set("[data-testid='webpage-citation-pill'] a[href]", []);
  page.set("[data-message-author-role='assistant'] a[href]", []);

  const adapter = new ChatGPTPlatformAdapter(new StaticFakeChatGPTPageResolver(page), {
    expectedModel: "NOT_PINNED",
    expectedMode: "NOT_PINNED",
    modelPolicy: "UNPINNED_FREE_TIER",
    completionPolicy: { version: "test", stablePollsRequired: 2, maximumPolls: 3 },
    completionPollIntervalMs: 0,
  });

  const result = await adapter.executeStage(context("ANSWER_STABLE"));
  assert.notEqual(result.outcome, "SUCCESS");

  const observation = adapter.streamingObservation("execution-one");
  assert.ok(observation !== undefined, "evidence must survive a non-complete verdict");
  assert.equal(observation.lifecycle.generationControlEverAppeared, true);
  assert.equal(observation.lifecycle.pollsObserved, 3);
});
