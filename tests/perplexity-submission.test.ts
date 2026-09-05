import assert from "node:assert/strict";
import test from "node:test";

import { PerplexityConversationCapability } from "../src/browser/adapters/perplexity/conversation.js";
import { createPerplexitySelectorRegistry } from "../src/browser/adapters/perplexity/selectors.js";
import { PerplexitySubmissionCapabilityService } from "../src/browser/adapters/perplexity/submission.js";
import type { ArmedSubmission } from "../src/browser/adapters/perplexity/types.js";
import { FakePerplexityElement, FakePerplexityPage } from "./perplexity-fake-dom.js";

const selectors = createPerplexitySelectorRegistry();

const COMPOSER = "#ask-input[role='textbox']";
const USER_TURN = "main [data-perplexity-user-turn='true']";
const DETECTION_BROKEN = "main[data-perplexity-turn-detection='broken']";
const SUBMIT_BUTTON = "button[aria-label='Submit']";

const PROMPT = "Who are the best fine art printing studios in Toronto?";
const DURABLE = "https://www.perplexity.ai/search/539fb9d9-4f45-4493-9d63-cf5c2a0e0e0b";

function userTurn(text: string): FakePerplexityElement {
  const element = new FakePerplexityElement();
  element.textValue = text;
  return element;
}

function armed(): ArmedSubmission {
  return {
    conversation: { conversationUrl: "https://www.perplexity.ai/", baselineUserTurnCount: 0 },
    promptSha256: "a".repeat(64),
    baselineUserTurnCount: 0,
    strategy: "ENTER",
  };
}

function submissionPage(): {
  page: FakePerplexityPage;
  composer: FakePerplexityElement;
  submit: FakePerplexityElement;
} {
  const page = new FakePerplexityPage();
  const composer = new FakePerplexityElement();
  composer.roleValue = "textbox";
  const submit = new FakePerplexityElement();
  submit.roleValue = "button";
  page.set(COMPOSER, [composer]);
  page.set(SUBMIT_BUTTON, [submit]);
  page.set(USER_TURN, []);
  return { page, composer, submit };
}

// Poll budget is kept tiny so the deferred-state tests stay fast.
function service(): PerplexitySubmissionCapabilityService {
  return new PerplexitySubmissionCapabilityService(selectors, 6, 0);
}

test("exactly one effect: one matching turn and a durable URL is a confirmed submission", async () => {
  const { page, composer, submit } = submissionPage();
  page.afterWait.set(1, () => {
    page.set(USER_TURN, [userTurn(PROMPT)]);
    page.currentUrl = DURABLE;
  });
  const result = await service().submitExactlyOnce(page, armed(), PROMPT);
  assert.equal(result.status, "EXACTLY_ONE_EFFECT");
  if (result.status === "EXACTLY_ONE_EFFECT") {
    assert.equal(result.userTurnCountAfter, 1);
    assert.equal(result.conversationUrl, DURABLE);
    assert.equal(result.strategy, "ENTER");
  }
  assert.deepEqual(composer.pressed, ["Enter"], "Enter is the primary strategy");
  assert.equal(submit.clicks.length, 0, "the fallback strategy must not run after success");
});

test("zero effect: both proven-zero strategies run and no submission is claimed", async () => {
  const { page, composer, submit } = submissionPage();
  const result = await service().submitExactlyOnce(page, armed(), PROMPT);
  assert.equal(result.status, "ZERO_EFFECT");
  assert.deepEqual(composer.pressed, ["Enter"]);
  assert.equal(submit.clicks.length, 1, "fallback is armed only after proven zero effect");
});

test("duplicate effect: more than one new turn is contamination, not success", async () => {
  const { page, submit } = submissionPage();
  page.afterWait.set(1, () => {
    page.set(USER_TURN, [userTurn(PROMPT), userTurn(PROMPT)]);
    page.currentUrl = DURABLE;
  });
  const result = await service().submitExactlyOnce(page, armed(), PROMPT);
  assert.equal(result.status, "DUPLICATE_EFFECT");
  if (result.status === "DUPLICATE_EFFECT") assert.equal(result.userTurnCountAfter, 2);
  assert.equal(submit.clicks.length, 0, "a duplicate must never escalate to another strategy");
});

test("duplicate detection survives a pre-existing baseline turn", async () => {
  const { page } = submissionPage();
  page.set(USER_TURN, [userTurn("earlier question")]);
  const withBaseline: ArmedSubmission = { ...armed(), baselineUserTurnCount: 1 };
  page.afterWait.set(1, () => {
    page.set(USER_TURN, [userTurn("earlier question"), userTurn(PROMPT), userTurn(PROMPT)]);
    page.currentUrl = DURABLE;
  });
  const result = await service().submitExactlyOnce(page, withBaseline, PROMPT);
  assert.equal(result.status, "DUPLICATE_EFFECT");
});

test("ambiguous effect: a broken turn contract is never read as zero effect", async () => {
  // This is the guarantee the audit found missing. If the DOM contract changes
  // and turns cannot be counted, the runner must stop -- not conclude that
  // nothing was submitted and press the button again.
  const { page, composer, submit } = submissionPage();
  page.set(DETECTION_BROKEN, [new FakePerplexityElement()]);
  const result = await service().submitExactlyOnce(page, armed(), PROMPT);
  assert.equal(result.status, "AMBIGUOUS_EFFECT");
  assert.deepEqual(composer.pressed, ["Enter"], "the primary strategy ran exactly once");
  assert.equal(submit.clicks.length, 0, "an unknown effect must never arm another submission");
});

test("ambiguous effect: a rendered turn that does not match the approved prompt stops", async () => {
  const { page, submit } = submissionPage();
  page.afterWait.set(1, () => {
    page.set(USER_TURN, [userTurn("a different question entirely")]);
    page.currentUrl = DURABLE;
  });
  const result = await service().submitExactlyOnce(page, armed(), PROMPT);
  assert.equal(result.status, "AMBIGUOUS_EFFECT");
  assert.equal(submit.clicks.length, 0);
});

test("delayed durable URL assignment still resolves to exactly one effect", async () => {
  // Perplexity renders the user turn before it assigns /search/<uuid>. Reading
  // the URL once raced that assignment and failed a good submission.
  const { page, submit } = submissionPage();
  page.afterWait.set(1, () => page.set(USER_TURN, [userTurn(PROMPT)]));
  page.afterWait.set(4, () => {
    page.currentUrl = DURABLE;
  });
  const result = await service().submitExactlyOnce(page, armed(), PROMPT);
  assert.equal(result.status, "EXACTLY_ONE_EFFECT");
  if (result.status === "EXACTLY_ONE_EFFECT") assert.equal(result.conversationUrl, DURABLE);
  assert.equal(submit.clicks.length, 0);
});

test("a durable URL that never arrives is ambiguous rather than confirmed", async () => {
  const { page, submit } = submissionPage();
  page.afterWait.set(1, () => page.set(USER_TURN, [userTurn(PROMPT)]));
  const result = await service().submitExactlyOnce(page, armed(), PROMPT);
  assert.equal(result.status, "AMBIGUOUS_EFFECT");
  assert.equal(submit.clicks.length, 0);
});

test("recovery reports duplicate matches when more than one new turn is visible", async () => {
  const page = new FakePerplexityPage();
  page.currentUrl = DURABLE;
  page.set(USER_TURN, [userTurn(PROMPT), userTurn(PROMPT)]);
  const recovery = await new PerplexityConversationCapability(selectors).reconcileArmedSubmission(
    page,
    { ...armed(), conversation: { conversationUrl: DURABLE, baselineUserTurnCount: 0 } },
    PROMPT,
  );
  assert.equal(recovery.match, "DUPLICATE_MATCHES");
});

test("recovery treats a broken turn contract as unavailable, never as zero matches", async () => {
  const page = new FakePerplexityPage();
  page.currentUrl = DURABLE;
  page.set(DETECTION_BROKEN, [new FakePerplexityElement()]);
  const recovery = await new PerplexityConversationCapability(selectors).reconcileArmedSubmission(
    page,
    { ...armed(), conversation: { conversationUrl: DURABLE, baselineUserTurnCount: 0 } },
    PROMPT,
  );
  assert.equal(recovery.match, "SESSION_UNAVAILABLE");
  assert.notEqual(recovery.match, "ZERO_MATCHES");
});

test("recovery confirms exactly one matching turn", async () => {
  const page = new FakePerplexityPage();
  page.currentUrl = DURABLE;
  page.set(USER_TURN, [userTurn(PROMPT)]);
  const recovery = await new PerplexityConversationCapability(selectors).reconcileArmedSubmission(
    page,
    { ...armed(), conversation: { conversationUrl: DURABLE, baselineUserTurnCount: 0 } },
    PROMPT,
  );
  assert.equal(recovery.match, "ONE_MATCH");
});

test("a transient broken detection while the thread renders is re-polled, not given up on", async () => {
  const { page, composer, submit } = submissionPage();
  // The state a real submission passes through: thread content has rendered but
  // the question bubble has not, so the stamping ladder reports detection
  // "broken". Reading that once and stopping reported UNKNOWN for a submission
  // that had in fact landed, and left a live Perplexity thread unreconciled.
  page.set(DETECTION_BROKEN, [new FakePerplexityElement()]);
  page.afterWait.set(2, () => {
    page.set(DETECTION_BROKEN, []);
    page.set(USER_TURN, [userTurn(PROMPT)]);
    page.currentUrl = DURABLE;
  });

  const result = await service().submitExactlyOnce(page, armed(), PROMPT);

  assert.equal(result.status, "EXACTLY_ONE_EFFECT");
  assert.equal(composer.pressed.length, 1, "the prompt must be sent exactly once");
  assert.equal(submit.clicks.length, 0, "no second strategy may be attempted");
});

test("a detection that stays broken for the whole budget is still UNKNOWN, never zero", async () => {
  const { page, composer } = submissionPage();
  page.set(DETECTION_BROKEN, [new FakePerplexityElement()]);

  const result = await service().submitExactlyOnce(page, armed(), PROMPT);

  // Safety property is unchanged by the re-polling fix: an exhausted budget
  // reports ambiguity, and ambiguity must never license another strategy.
  assert.notEqual(result.status, "EXACTLY_ONE_EFFECT");
  assert.equal(composer.pressed.length, 1, "an unknown effect must not be retried");
});
