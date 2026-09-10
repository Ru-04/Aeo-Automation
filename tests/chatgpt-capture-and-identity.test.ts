import assert from "node:assert/strict";
import test from "node:test";

import { ChatGPTPlatformAdapter } from "../src/browser/adapters/chatgpt/chatgpt-adapter.js";
import { ChatGPTCitationExtractionCapability } from "../src/browser/adapters/chatgpt/citations.js";
import { ChatGPTCompletionCapabilityService } from "../src/browser/adapters/chatgpt/completion.js";
import { ChatGPTConversationCapability } from "../src/browser/adapters/chatgpt/conversation.js";
import { createChatGPTSelectorRegistry } from "../src/browser/adapters/chatgpt/selectors.js";
import type { StageExecutionContext } from "../src/domain/execution.js";
import {
  FakeChatGPTElement,
  FakeChatGPTPage,
  StaticFakeChatGPTPageResolver,
} from "./chatgpt-fake-dom.js";
import { buildPng, INK, WHITE } from "./png-fixture.js";

const selectors = createChatGPTSelectorRegistry();
const policy = {
  version: "chatgpt-completion-v1",
  stablePollsRequired: 2,
  maximumPolls: 2,
} as const;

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
      model: "ChatGPT",
      mode: "ChatGPT",
      exactPrompt: "Approved prompt",
      promptSha256: "b".repeat(64),
      targetHostname: "example.com",
      requiredStages: ["READY", "SUBMISSION_ARMED", "SUBMITTED", "CAPTURED"],
      outputFields: ["screenshot"],
    },
  };
}

function adapterFor(page: FakeChatGPTPage): ChatGPTPlatformAdapter {
  return new ChatGPTPlatformAdapter(new StaticFakeChatGPTPageResolver(page), {
    expectedModel: "ChatGPT",
    expectedMode: "ChatGPT",
    completionPolicy: policy,
    captureSettleMs: 0,
  });
}

/** A tall, fully inked capture: the shape a genuine conversation produces. */
function validCapture(height: number): Buffer {
  return buildPng(1400, height, () => INK);
}

/**
 * Puts the page in the state CAPTURED actually runs against: a submitted user
 * turn, an answer, and a conversation scroller of the given height.
 */
function capturablePage(conversationHeight: number): FakeChatGPTPage {
  const page = new FakeChatGPTPage();
  const turn = new FakeChatGPTElement(undefined);
  turn.textValue = "Approved prompt";
  page.userTurnElements.push(turn);
  const scroller = page.queried.get("main")?.[0];
  if (scroller === undefined) throw new Error("fake page is missing its conversation scroller");
  scroller.height = conversationHeight;
  return page;
}

test("a conversation that is not fresh blocks before the prompt is ever entered", async () => {
  const page = new FakeChatGPTPage();
  // The new-conversation control fails to clear the thread, so a prior user
  // turn is still in scope. Submitting here would append to someone else's
  // conversation.
  page.newConversation.clickHandler = (): void => {
    const stale = new FakeChatGPTElement(undefined);
    stale.textValue = "an earlier question";
    page.userTurnElements.splice(0, page.userTurnElements.length, stale);
  };
  const result = await adapterFor(page).executeStage(context("READY"));
  assert.equal(result.outcome, "BLOCKED");
  assert.equal(result.outcome === "BLOCKED" ? result.blocker.code : "", "SUBMISSION_REVIEW");
  // Nothing was typed and nothing was clicked on the composer.
  assert.equal(page.composer.input, "");
});

test("a fresh conversation with zero scoped user turns proceeds", async () => {
  const result = await adapterFor(new FakeChatGPTPage()).executeStage(context("READY"));
  assert.equal(result.outcome, "SUCCESS");
});

const REAL_ID = "6a9010cf-14dc-83ee-8f64-c206eb1fc0df";
const REAL_PATH = `/c/${REAL_ID}`;
const REAL_URL = `https://chatgpt.com${REAL_PATH}`;

/** A submitted conversation whose address has not settled yet. */
function submittedPage(historyBefore: readonly string[] = []): FakeChatGPTPage {
  const page = new FakeChatGPTPage();
  page.currentUrl = "https://chatgpt.com/";
  page.setHistory(historyBefore);
  return page;
}

function conversationIdentity(historyBaseline: readonly string[]) {
  return {
    conversationUrl: "https://chatgpt.com/",
    baselineUserTurnCount: 0,
    historyBaseline,
  } as const;
}

test("a delayed but real conversation address is confirmed once it settles", async () => {
  const page = submittedPage();
  // ChatGPT rewrites the URL shortly after the submission lands, so the durable
  // address only appears on a later poll.
  page.onWait = (): void => {
    page.currentUrl = REAL_URL;
  };
  const identity = await new ChatGPTConversationCapability(selectors, 3, 0).awaitDurableIdentity(
    page,
    conversationIdentity([]),
    "Approved prompt",
  );
  assert.equal(identity.state, "DURABLE_IDENTITY_CONFIRMED");
  assert.equal(identity.conversationId, REAL_ID);
  assert.equal(identity.conversationUrl, REAL_URL);
});

test("an optimistic WEB identifier is never accepted as a durable identity", async () => {
  const page = submittedPage();
  // `/c/WEB:<uuid>` looks durable but opens an empty conversation.
  page.currentUrl = "https://chatgpt.com/c/WEB:3a7b4e87-b20d-40ac-a5ed-108a6c2a1edc";
  const identity = await new ChatGPTConversationCapability(selectors, 2, 0).awaitDurableIdentity(
    page,
    conversationIdentity([]),
    "Approved prompt",
  );
  assert.notEqual(identity.state, "DURABLE_IDENTITY_CONFIRMED");
  assert.equal(identity.conversationUrl, undefined);
  assert.equal(identity.conversationId, undefined);
});

test("exactly one new history entry recovers the durable identity", async () => {
  const page = submittedPage(["/c/older-conversation-0000-0000-000000000000"]);
  page.setHistory([REAL_PATH, "/c/older-conversation-0000-0000-000000000000"]);
  page.conversations.set(REAL_PATH, { turns: ["Approved prompt"], answer: true });

  const identity = await new ChatGPTConversationCapability(
    selectors,
    2,
    0,
    0,
    0,
  ).awaitDurableIdentity(
    page,
    conversationIdentity(["/c/older-conversation-0000-0000-000000000000"]),
    "Approved prompt",
  );

  assert.equal(identity.state, "DURABLE_IDENTITY_RECOVERED");
  assert.equal(identity.conversationUrl, REAL_URL);
  assert.equal(identity.conversationId, REAL_ID);
  assert.equal(identity.candidatesConsidered, 1);
  // Recovery reads an existing conversation. It never types and never submits.
  assert.equal(page.composer.input, "");
  assert.deepEqual(page.submit.clicks, []);
});

test("zero new history entries leave the identity unresolved", async () => {
  const page = submittedPage([REAL_PATH]);
  page.setHistory([REAL_PATH]);
  const identity = await new ChatGPTConversationCapability(
    selectors,
    2,
    0,
    0,
    0,
  ).awaitDurableIdentity(
    page,
    // The conversation was already present before submission, so it is not this
    // execution's and must not be claimed.
    conversationIdentity([REAL_PATH]),
    "Approved prompt",
  );
  assert.equal(identity.state, "DURABLE_IDENTITY_UNRESOLVED");
  assert.equal(identity.conversationUrl, undefined);
  assert.equal(identity.candidatesConsidered, 0);
  assert.deepEqual(page.submit.clicks, []);
});

test("multiple new history entries stop for review rather than guessing", async () => {
  const second = "/c/7b1020cf-24dc-83ee-8f64-c206eb1fc0df";
  const page = submittedPage([]);
  page.setHistory([REAL_PATH, second]);
  page.conversations.set(REAL_PATH, { turns: ["Approved prompt"], answer: true });
  page.conversations.set(second, { turns: ["Approved prompt"], answer: true });

  const identity = await new ChatGPTConversationCapability(
    selectors,
    2,
    0,
    0,
    0,
  ).awaitDurableIdentity(page, conversationIdentity([]), "Approved prompt");

  assert.equal(identity.state, "DURABLE_IDENTITY_AMBIGUOUS");
  assert.equal(identity.conversationUrl, undefined);
  assert.equal(identity.candidatesConsidered, 2);
  assert.deepEqual(page.submit.clicks, []);
});

test("multiple apparent history candidates recover only the one exact prompt and answer", async () => {
  const second = "/c/7b1020cf-24dc-83ee-8f64-c206eb1fc0df";
  const page = submittedPage([]);
  page.setHistory([second, REAL_PATH]);
  page.conversations.set(second, { turns: ["an unrelated earlier prompt"], answer: true });
  page.conversations.set(REAL_PATH, { turns: ["Approved prompt"], answer: true });

  const identity = await new ChatGPTConversationCapability(
    selectors,
    2,
    0,
    0,
    0,
  ).awaitDurableIdentity(page, conversationIdentity([]), "Approved prompt");

  assert.equal(identity.state, "DURABLE_IDENTITY_RECOVERED");
  assert.equal(identity.conversationId, REAL_ID);
  assert.equal(identity.candidatesConsidered, 2);
  assert.deepEqual(page.submit.clicks, [], "history reconciliation must never submit");
});

test("a recovered conversation must hold exactly one matching user turn", async () => {
  const page = submittedPage([]);
  page.setHistory([REAL_PATH]);
  // Two turns means the conversation is not this single-prompt execution.
  page.conversations.set(REAL_PATH, {
    turns: ["Approved prompt", "a follow-up"],
    answer: true,
  });
  const identity = await new ChatGPTConversationCapability(
    selectors,
    2,
    0,
    0,
    0,
  ).awaitDurableIdentity(page, conversationIdentity([]), "Approved prompt");
  assert.equal(identity.state, "DURABLE_IDENTITY_UNRESOLVED");
  assert.match(identity.reason, /exactly one was required/u);
});

test("a recovered conversation whose turn is a different prompt is refused", async () => {
  const page = submittedPage([]);
  page.setHistory([REAL_PATH]);
  page.conversations.set(REAL_PATH, { turns: ["a different question"], answer: true });
  const identity = await new ChatGPTConversationCapability(
    selectors,
    2,
    0,
    0,
    0,
  ).awaitDurableIdentity(page, conversationIdentity([]), "Approved prompt");
  assert.equal(identity.state, "DURABLE_IDENTITY_UNRESOLVED");
  assert.match(identity.reason, /does not match the approved prompt/u);
});

test("a recovered conversation carrying no answer is refused", async () => {
  const page = submittedPage([]);
  page.setHistory([REAL_PATH]);
  page.conversations.set(REAL_PATH, { turns: ["Approved prompt"], answer: false });
  const identity = await new ChatGPTConversationCapability(
    selectors,
    2,
    0,
    0,
    0,
  ).awaitDurableIdentity(page, conversationIdentity([]), "Approved prompt");
  assert.equal(identity.state, "DURABLE_IDENTITY_UNRESOLVED");
  assert.match(identity.reason, /carries no answer/u);
});

test("a validated capture is returned as durable PNG evidence and the layout is restored", async () => {
  const page = capturablePage(4000);
  page.documentHeight = 4000;
  page.viewport = 900;
  page.screenshotBytes = validCapture(4000);

  const adapter = adapterFor(page);
  const result = await adapter.executeStage(context("CAPTURED"));

  assert.equal(result.outcome, "SUCCESS");
  assert.equal(result.outcome === "SUCCESS" ? result.artifact?.kind : undefined, "evidence");
  assert.equal(
    result.outcome === "SUCCESS" ? result.artifact?.contentType : undefined,
    "image/png",
  );

  const outcome = adapter.captureOutcome("execution-one");
  assert.ok(outcome !== undefined);
  assert.equal(outcome.report.valid, true);
  assert.equal(outcome.report.height, 4000);
  assert.equal(outcome.restore.restored, true);

  // Every mutated element is back to the style it started with.
  const navigation = page.queried.get("nav")?.[0];
  assert.equal(navigation?.attributes.get("style"), "width:240px");
  const panel = page.queried.get("[role='complementary']")?.[0];
  assert.equal(panel?.attributes.get("style"), "display:block");
});

test("a viewport-height capture is blocked as evidence rather than written", async () => {
  // The exact regression from HANDOFF.md section 7: the flag returned one
  // screenful while the conversation measured far taller.
  const page = capturablePage(4352);
  page.documentHeight = 900;
  page.viewport = 900;
  page.screenshotBytes = validCapture(900);

  const adapter = adapterFor(page);
  const result = await adapter.executeStage(context("CAPTURED"));

  assert.equal(result.outcome, "BLOCKED");
  assert.equal(
    result.outcome === "BLOCKED" ? result.blocker.code : "",
    "CAPTURE_VALIDATION_FAILED",
  );
  const outcome = adapter.captureOutcome("execution-one");
  assert.equal(outcome?.report.valid, false);
  // The layout is still restored on the failure path.
  assert.equal(outcome?.restore.restored, true);
});

test("a capture whose answer is not rendered is blocked despite correct dimensions", async () => {
  const page = capturablePage(4000);
  page.documentHeight = 4000;
  page.viewport = 900;
  // Correct geometry, blank body: the Gemini fade-in defect, which the
  // dimension check alone cannot catch.
  page.screenshotBytes = buildPng(1400, 4000, (y) => (y < 200 ? INK : WHITE));

  const result = await adapterFor(page).executeStage(context("CAPTURED"));
  assert.equal(result.outcome, "BLOCKED");
  assert.equal(
    result.outcome === "BLOCKED" ? result.blocker.code : "",
    "CAPTURE_VALIDATION_FAILED",
  );
});

test("an answer clipped by the captured layout fails the answer-end check", async () => {
  const page = capturablePage(4000);
  page.documentHeight = 4000;
  page.viewport = 900;
  page.screenshotBytes = validCapture(4000);
  // The answer container extends past the bottom of the captured document.
  const answer = page.queried.get("[data-message-author-role='assistant']")?.[0];
  assert.ok(answer !== undefined);
  answer.box = { documentTop: 3900, height: 500 };

  const adapter = adapterFor(page);
  const result = await adapter.executeStage(context("CAPTURED"));
  assert.equal(result.outcome, "BLOCKED");

  const checks = adapter.captureOutcome("execution-one")?.report.checks ?? [];
  assert.equal(checks.find((check) => check.name === "answer-start-visible")?.passed, true);
  assert.equal(checks.find((check) => check.name === "answer-end-visible")?.passed, false);
});

test("an unpinned run passes readiness without consulting any model control", async () => {
  const page = new FakeChatGPTPage();
  // This account renders no model control at all. Under an explicit unpinned
  // policy that is not a contract failure, and no model is observed or claimed.
  page.set("button[data-testid*='model']", []);
  const adapter = new ChatGPTPlatformAdapter(new StaticFakeChatGPTPageResolver(page), {
    expectedModel: "NOT_PINNED",
    expectedMode: "NOT_PINNED",
    modelPolicy: "UNPINNED_FREE_TIER",
    completionPolicy: policy,
  });

  const result = await adapter.executeStage(context("READY"));
  assert.equal(result.outcome, "SUCCESS");
  const artifact = result.outcome === "SUCCESS" ? result.artifact : undefined;
  const recorded = JSON.parse(String(artifact?.data)) as Record<string, unknown>;
  // No model is asserted anywhere in the durable record.
  assert.equal("visibleMode" in recorded, false);
});

test("a pinned run still fails when the model control is missing", async () => {
  const page = new FakeChatGPTPage();
  page.set("button[data-testid*='model']", []);
  const result = await adapterFor(page).executeStage(context("READY"));
  assert.equal(result.outcome, "BLOCKED");
  assert.equal(result.outcome === "BLOCKED" ? result.blocker.code : "", "UI_CONTRACT_CHANGED");
});

test("completion samples are spaced so a poll budget means elapsed time", async () => {
  const page = new FakeChatGPTPage({
    citations: [{ href: "https://example.com", label: "Example" }],
  });
  const capability = new ChatGPTCompletionCapabilityService(
    selectors,
    new ChatGPTCitationExtractionCapability(selectors),
    250,
  );
  const trace = await capability.observe(page, {
    version: "test",
    stablePollsRequired: 2,
    maximumPolls: 4,
  });
  assert.equal(trace.verdict, "COMPLETE");
  // The first sample is immediate; every later one waits, so N samples cost
  // N-1 intervals rather than nothing at all.
  assert.deepEqual(
    page.waits,
    Array.from({ length: trace.samples.length - 1 }, () => 250),
  );
});

test("capture expands the scroller's ancestors and restores every one of them", async () => {
  const page = capturablePage(4000);
  page.documentHeight = 4000;
  page.viewport = 900;
  page.screenshotBytes = validCapture(4000);

  const scroller = page.queried.get("main")?.[0];
  assert.ok(scroller !== undefined);
  // A clipped ancestor chain: expanding only the scroller would leave the
  // document one screenful tall.
  const html = new FakeChatGPTElement(undefined);
  const body = new FakeChatGPTElement(undefined);
  body.attributes.set("style", "overflow:hidden");
  scroller.ancestorElements = [html, body];

  const result = await adapterFor(page).executeStage(context("CAPTURED"));
  assert.equal(result.outcome, "SUCCESS");

  // Ancestors were expanded during capture...
  assert.match(page.screenshots[0] ?? "", /conversation-fullpage\.png$/u);
  // ...and every one is back to its original style afterwards.
  assert.equal(html.attributes.get("style"), undefined);
  assert.equal(body.attributes.get("style"), "overflow:hidden");
});

test("a fresh conversation is started by dispatch, never by an actionability click", async () => {
  const page = new FakeChatGPTPage();
  const conversation = new ChatGPTConversationCapability(selectors, 2, 0, 0);
  const identity = await conversation.startFreshConversation(page);

  assert.equal(identity.baselineUserTurnCount, 0);
  // A LOCATOR click is what spent a full 30s timeout against the live sidebar.
  assert.deepEqual(page.newConversation.clicks, ["JAVASCRIPT"]);
});

test("a new-chat control that does not clear the thread falls back to navigation", async () => {
  const page = new FakeChatGPTPage();
  // The dispatch lands but the SPA leaves a previous turn in scope.
  const stale = new FakeChatGPTElement(undefined);
  stale.textValue = "an earlier question";
  page.userTurnElements.push(stale);
  page.newConversation.clickHandler = (): void => {
    /* deliberately inert */
  };
  page.onWait = (): void => {
    // Navigating to the home URL is what actually yields a fresh conversation.
    if (page.currentUrl === "https://chatgpt.com/") page.userTurnElements.splice(0);
  };

  const identity = await new ChatGPTConversationCapability(
    selectors,
    2,
    0,
    0,
  ).startFreshConversation(page);
  assert.equal(identity.baselineUserTurnCount, 0);
});

test("citations merge pills and inline answer links in first-occurrence order", async () => {
  const page = new FakeChatGPTPage({
    citations: [
      {
        href: "https://totalimageworks.com/services/?utm_source=chatgpt.com",
        label: "totalimageworks.com",
      },
    ],
    answerLinks: [
      // Already recorded as a pill: the duplicate collapses.
      { href: "https://totalimageworks.com/services/?utm_source=chatgpt.com", label: "dup" },
      {
        href: "https://totalimageworks.com/?utm_source=chatgpt.com",
        label: "Total Image Works website",
      },
    ],
  });
  const extraction = await new ChatGPTCitationExtractionCapability(selectors).extract(page);
  assert.equal(extraction.state, "PRESENT");
  assert.deepEqual(
    extraction.links.map((link) => link.href),
    [
      "https://totalimageworks.com/services/?utm_source=chatgpt.com",
      "https://totalimageworks.com/?utm_source=chatgpt.com",
    ],
  );
});

test("an answer with no pills and no inline links is a positive absence", async () => {
  const extraction = await new ChatGPTCitationExtractionCapability(selectors).extract(
    new FakeChatGPTPage({ citations: [], answerLinks: [] }),
  );
  assert.equal(extraction.state, "ABSENT");
  assert.deepEqual(extraction.links, []);
});

test("a durable address already present at the first poll is confirmed immediately", async () => {
  const page = submittedPage();
  page.currentUrl = REAL_URL;
  const identity = await new ChatGPTConversationCapability(selectors, 5, 0).awaitDurableIdentity(
    page,
    conversationIdentity([]),
    "Approved prompt",
  );
  assert.equal(identity.state, "DURABLE_IDENTITY_CONFIRMED");
  assert.equal(identity.polls, 1);
  assert.equal(identity.conversationUrl, REAL_URL);
  // No history reconciliation was needed.
  assert.equal(identity.candidatesConsidered, 0);
});

test("an optimistic WEB address later replaced by the real one is confirmed", async () => {
  const page = submittedPage();
  page.currentUrl = "https://chatgpt.com/c/WEB:3a7b4e87-b20d-40ac-a5ed-108a6c2a1edc";
  // The client swaps the optimistic id for the server-assigned one.
  page.onWait = (index): void => {
    if (index >= 2) page.currentUrl = REAL_URL;
  };
  const identity = await new ChatGPTConversationCapability(selectors, 6, 1).awaitDurableIdentity(
    page,
    conversationIdentity([]),
    "Approved prompt",
  );
  assert.equal(identity.state, "DURABLE_IDENTITY_CONFIRMED");
  assert.equal(identity.conversationId, REAL_ID);
  assert.ok(identity.polls > 1, "the optimistic id must not have been accepted on the first poll");
});

test("an unresolved identity blocks review without ever resubmitting", async () => {
  const page = new FakeChatGPTPage();
  // A fresh conversation whose address never becomes durable and whose history
  // gains nothing, so the execution cannot be attributed.
  page.setHistory([]);
  const adapter = adapterFor(page);

  assert.equal((await adapter.executeStage(context("READY"))).outcome, "SUCCESS");
  assert.equal((await adapter.executeStage(context("SUBMISSION_ARMED"))).outcome, "SUCCESS");
  const submitted = await adapter.executeStage(context("SUBMITTED"));

  // The submission itself succeeded and is recorded as such: that is precisely
  // what stops the orchestrator re-entering the resubmission path.
  assert.equal(submitted.outcome, "SUCCESS");
  const submitClicks = page.submit.clicks.length;
  assert.equal(submitClicks, 1);

  const durable = adapter.durableIdentity("execution-one");
  assert.equal(durable?.state, "DURABLE_IDENTITY_UNRESOLVED");
  assert.equal(durable?.conversationUrl, undefined);

  const completion = await adapter.executeStage(context("ANSWER_STABLE"));
  assert.equal(completion.outcome, "REVIEW_REQUIRED");
  assert.equal(
    completion.outcome === "REVIEW_REQUIRED" ? completion.blocker.code : "",
    "OPERATOR_REVIEW_REQUIRED",
  );
  // Nothing was submitted a second time while reviewing the identity.
  assert.equal(page.submit.clicks.length, submitClicks);
});
