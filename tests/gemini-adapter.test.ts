import assert from "node:assert/strict";
import test from "node:test";

import {
  GeminiPlatformAdapter,
  type GeminiAdapterConfiguration,
} from "../src/browser/adapters/gemini/gemini-adapter.js";
import {
  createGeminiSelectorRegistry,
  GEMINI_ADAPTER_VERSION,
  GEMINI_HOME_URL,
  isDurableGeminiConversationUrl,
} from "../src/browser/adapters/gemini/selectors.js";
import type { StageExecutionContext } from "../src/domain/execution.js";
import {
  FakeGeminiElement,
  FakeGeminiPage,
  StaticFakeGeminiPageResolver,
  type FakeGeminiOptions,
} from "./gemini-fake-dom.js";
import { buildPng, INK } from "./png-fixture.js";

const PROMPT = "Where can I get giclee prints made in Toronto?";
const DURABLE = "https://gemini.google.com/app/a1b2c3d4e5f6";

function context(stage: StageExecutionContext["stage"]): StageExecutionContext {
  return {
    runId: "run-gemini",
    executionKey: "execution-gemini",
    browserSessionId: "session-gemini",
    stage,
    attempt: 1,
    spec: {
      executionKey: "execution-gemini",
      workbookFingerprint: "a".repeat(64),
      sheet: "Sheet1",
      row: 3,
      platform: "gemini",
      model: "Flash",
      mode: "Flash",
      exactPrompt: PROMPT,
      promptSha256: "b".repeat(64),
      targetHostname: "totalimageworks.com",
      requiredStages: ["READY", "SUBMISSION_ARMED", "SUBMITTED", "ANSWER_STABLE"],
      outputFields: ["citation"],
    },
  };
}

function adapterFor(
  page: FakeGeminiPage,
  overrides: Partial<GeminiAdapterConfiguration> = {},
): GeminiPlatformAdapter {
  return new GeminiPlatformAdapter(new StaticFakeGeminiPageResolver(page), {
    expectedModel: "Flash",
    expectedMode: "Flash",
    completionPolicy: { version: "gemini-completion-v1", stablePollsRequired: 2, maximumPolls: 4 },
    completionPollIntervalMs: 0,
    freshConversationSettleMs: 0,
    durableIdentityPolls: 2,
    durableIdentityPollIntervalMs: 0,
    submissionObservationPolls: 1,
    submissionObservationPollIntervalMs: 0,
    captureSettleMs: 0,
    ...overrides,
  });
}

function signedIn(options: FakeGeminiOptions = {}): FakeGeminiPage {
  return new FakeGeminiPage({ signedIn: true, ...options });
}

// ---------------------------------------------------------------- contract

test("Gemini adapter exposes a versioned home contract", () => {
  assert.equal(GEMINI_ADAPTER_VERSION, "gemini-phase7-v2");
  assert.equal(GEMINI_HOME_URL, "https://gemini.google.com/app");
});

test("Gemini accepts durable conversation URLs only", () => {
  assert.equal(isDurableGeminiConversationUrl(DURABLE), true);
  assert.equal(isDurableGeminiConversationUrl(GEMINI_HOME_URL), false);
  assert.equal(isDurableGeminiConversationUrl("https://example.com/app/abc"), false);
});

test("the adapter exposes no method that can submit a prompt", () => {
  const surface = Object.getOwnPropertyNames(GeminiPlatformAdapter.prototype);
  // Submission carries the effectively-once guarantee, so it must be reachable
  // only through the execution state machine.
  assert.deepEqual(surface.sort(), [
    "captureOutcome",
    "constructor",
    "durableIdentity",
    "executeStage",
    "streamingObservation",
  ]);
});

// ---------------------------------------------------------------- readiness

test("a signed-out Gemini session is a hard authentication stop", async () => {
  // This is the live state of the dedicated profile on 2026-08-27.
  const result = await adapterFor(new FakeGeminiPage()).executeStage(context("READY"));
  assert.equal(result.outcome, "BLOCKED");
  assert.equal(result.outcome === "BLOCKED" ? result.blocker.code : "", "BLOCKED_LOGIN");
  assert.equal(result.outcome === "BLOCKED" ? result.blocker.disposition : "", "HUMAN_CLEARABLE");
});

test("authentication must be positively established, not inferred from absence", async () => {
  // Gemini renders a usable composer while signed out, so "no sign-in button"
  // is not evidence of a session.
  const page = new FakeGeminiPage({ accountMarkerMissing: true });
  const result = await adapterFor(page).executeStage(context("READY"));
  assert.equal(result.outcome, "BLOCKED");
  assert.equal(result.outcome === "BLOCKED" ? result.blocker.code : "", "BLOCKED_LOGIN");
});

test("a signed-in session with a matching mode reaches a fresh conversation", async () => {
  const page = signedIn({ mode: "Flash" });
  const result = await adapterFor(page).executeStage(context("READY"));
  assert.equal(result.outcome, "SUCCESS");
  const artifact = result.outcome === "SUCCESS" ? String(result.artifact?.data) : "";
  assert.ok(artifact.includes("Flash"));
});

test("a visible mode that does not match the approved configuration blocks", async () => {
  const page = signedIn({ mode: "Pro" });
  const result = await adapterFor(page).executeStage(context("READY"));
  assert.equal(result.outcome, "BLOCKED");
  assert.equal(result.outcome === "BLOCKED" ? result.blocker.code : "", "OPERATOR_REVIEW_REQUIRED");
});

test("an unpinned Gemini run skips mode verification entirely", async () => {
  const page = signedIn({ mode: "Pro" });
  page.set("button[aria-label^='Open mode picker']", []);
  const result = await adapterFor(page, {
    modelPolicy: "UNPINNED_FREE_TIER",
  }).executeStage(context("READY"));
  assert.equal(result.outcome, "SUCCESS");
});

test("a conversation that is not fresh blocks before the prompt is entered", async () => {
  const page = signedIn();
  page.newChat.clickHandler = (): void => {
    const stale = new FakeGeminiElement(undefined);
    stale.textValue = "an earlier question";
    page.userTurnElements.splice(0, page.userTurnElements.length, stale);
  };
  const result = await adapterFor(page).executeStage(context("READY"));
  assert.equal(result.outcome, "BLOCKED");
  assert.equal(result.outcome === "BLOCKED" ? result.blocker.code : "", "SUBMISSION_REVIEW");
  assert.equal(page.composer.input, "");
});

// ---------------------------------------------------------------- arming

test("the prompt is entered with real keystrokes, never fill", async () => {
  const page = signedIn();
  const adapter = adapterFor(page);
  assert.equal((await adapter.executeStage(context("READY"))).outcome, "SUCCESS");
  const result = await adapter.executeStage(context("SUBMISSION_ARMED"));

  assert.equal(result.outcome, "SUCCESS");
  // fill() populates an editor the send control never reads (HANDOFF 4.3).
  assert.equal(page.composer.typed, true);
  assert.equal(page.composer.filled, false);
  assert.equal(page.composer.input, PROMPT);
});

test("an ambiguous composer is refused rather than guessed", async () => {
  const page = signedIn({ ambiguousComposers: true });
  const adapter = adapterFor(page);
  assert.equal((await adapter.executeStage(context("READY"))).outcome, "SUCCESS");
  const result = await adapter.executeStage(context("SUBMISSION_ARMED"));
  assert.equal(result.outcome, "REVIEW_REQUIRED");
  assert.equal(
    result.outcome === "REVIEW_REQUIRED" ? result.blocker.code : "",
    "UI_CONTRACT_CHANGED",
  );
});

test("a hidden-only composer is refused rather than typed into", async () => {
  const page = signedIn({ hiddenComposerOnly: true });
  const adapter = adapterFor(page);
  assert.equal((await adapter.executeStage(context("READY"))).outcome, "SUCCESS");
  const result = await adapter.executeStage(context("SUBMISSION_ARMED"));
  assert.equal(result.outcome, "REVIEW_REQUIRED");
});

test("a composer read-back mismatch stops before submission", async () => {
  const page = signedIn();
  page.composer.readBackOverride = "a different prompt";
  const adapter = adapterFor(page);
  assert.equal((await adapter.executeStage(context("READY"))).outcome, "SUCCESS");
  const result = await adapter.executeStage(context("SUBMISSION_ARMED"));
  assert.equal(result.outcome, "REVIEW_REQUIRED");
  assert.deepEqual(page.submit.clicks, []);
});

test("arming without a prepared conversation is refused", async () => {
  const result = await adapterFor(signedIn()).executeStage(context("SUBMISSION_ARMED"));
  assert.equal(result.outcome, "REVIEW_REQUIRED");
  assert.equal(
    result.outcome === "REVIEW_REQUIRED" ? result.blocker.code : "",
    "SUBMISSION_REVIEW",
  );
});

// ---------------------------------------------------------------- submission

async function armed(
  page: FakeGeminiPage,
  overrides: Partial<GeminiAdapterConfiguration> = {},
): Promise<GeminiPlatformAdapter> {
  const adapter = adapterFor(page, overrides);
  assert.equal((await adapter.executeStage(context("READY"))).outcome, "SUCCESS");
  assert.equal((await adapter.executeStage(context("SUBMISSION_ARMED"))).outcome, "SUCCESS");
  return adapter;
}

test("submission verifies exactly one matching user turn", async () => {
  const page = signedIn({ submissionEffects: ["ONE"] });
  page.onWait = (): void => {
    page.currentUrl = DURABLE;
  };
  const adapter = await armed(page);
  const result = await adapter.executeStage(context("SUBMITTED"));

  assert.equal(result.outcome, "SUCCESS");
  assert.deepEqual(page.submit.clicks, ["JAVASCRIPT"]);
  const payload = JSON.parse(
    result.outcome === "SUCCESS" ? String(result.artifact?.data) : "{}",
  ) as Record<string, unknown>;
  assert.equal(payload.userTurnCountAfter, 1);
  assert.equal(payload.durableConversationState, "DURABLE_IDENTITY_CONFIRMED");
  assert.equal(payload.durableConversationUrl, DURABLE);
});

test("a duplicate submission is a terminal contamination blocker", async () => {
  const page = signedIn({ submissionEffects: ["DUPLICATE"] });
  const adapter = await armed(page);
  const result = await adapter.executeStage(context("SUBMITTED"));
  assert.equal(result.outcome, "BLOCKED");
  assert.equal(
    result.outcome === "BLOCKED" ? result.blocker.code : "",
    "CONTAMINATED_DUPLICATE_SUBMISSION",
  );
});

test("a zero-effect submission tries the evidenced fallback then stops", async () => {
  const page = signedIn({ submissionEffects: ["ZERO", "ZERO"] });
  const adapter = await armed(page);
  const result = await adapter.executeStage(context("SUBMITTED"));
  assert.equal(result.outcome, "REVIEW_REQUIRED");
  assert.equal(
    result.outcome === "REVIEW_REQUIRED" ? result.blocker.code : "",
    "FAILED_SUBMISSION_ZERO_TURNS",
  );
  // Exactly two attempts, each positively evidenced as having had no effect.
  assert.deepEqual(page.submit.clicks, ["JAVASCRIPT", "LOCATOR"]);
});

test("submitting without an armed state is refused", async () => {
  const page = signedIn();
  const adapter = adapterFor(page);
  assert.equal((await adapter.executeStage(context("READY"))).outcome, "SUCCESS");
  const result = await adapter.executeStage(context("SUBMITTED"));
  assert.equal(result.outcome, "REVIEW_REQUIRED");
  assert.deepEqual(page.submit.clicks, []);
});

// ------------------------------------------------------- durable identity

test("a durable identity is recovered from exactly one new history entry", async () => {
  const page = signedIn({ submissionEffects: ["ONE"] });
  page.conversations.set("/app/a1b2c3d4e5f6", [PROMPT]);
  const adapter = await armed(page);
  // The conversation appears in history only after the submission lands, which
  // is what makes it distinguishable from everything already there.
  page.setHistory(["/app/a1b2c3d4e5f6"]);

  const result = await adapter.executeStage(context("SUBMITTED"));
  assert.equal(result.outcome, "SUCCESS");
  const durable = adapter.durableIdentity("execution-gemini");
  assert.equal(durable?.state, "DURABLE_IDENTITY_RECOVERED");
  assert.equal(durable?.conversationUrl, DURABLE);
});

test("multiple new conversations stop for review rather than guessing", async () => {
  const page = signedIn({ submissionEffects: ["ONE"] });
  const adapter = await armed(page);
  page.setHistory(["/app/a1b2c3d4e5f6", "/app/zzz999zzz999"]);

  await adapter.executeStage(context("SUBMITTED"));
  const durable = adapter.durableIdentity("execution-gemini");
  assert.equal(durable?.state, "DURABLE_IDENTITY_AMBIGUOUS");
  assert.equal(durable?.conversationUrl, undefined);
});

test("an unresolved identity blocks review without ever resubmitting", async () => {
  const page = signedIn({ submissionEffects: ["ONE"] });
  const adapter = await armed(page);

  const submitted = await adapter.executeStage(context("SUBMITTED"));
  // The submission succeeded and is recorded as such, which is what stops any
  // resubmission path being re-entered.
  assert.equal(submitted.outcome, "SUCCESS");
  const clicks = page.submit.clicks.length;
  assert.equal(adapter.durableIdentity("execution-gemini")?.state, "DURABLE_IDENTITY_UNRESOLVED");

  const completion = await adapter.executeStage(context("ANSWER_STABLE"));
  assert.equal(completion.outcome, "REVIEW_REQUIRED");
  assert.equal(page.submit.clicks.length, clicks);
});

// ------------------------------------------------------------- extraction

test("zero Gemini sources is a positive absence, not a defect", async () => {
  // The manual pilot recorded 0 sources from Gemini; that is a genuine N.
  const page = signedIn({ citations: [] });
  const result = await adapterFor(page).executeStage(context("EXTRACTED"));
  assert.equal(result.outcome, "SUCCESS");
  const payload = JSON.parse(
    result.outcome === "SUCCESS" ? String(result.artifact?.data) : "{}",
  ) as Record<string, unknown>;
  assert.equal(payload.citationState, "ABSENT");
  assert.deepEqual(payload.links, []);
});

test("rendered Gemini sources are extracted with the answer text", async () => {
  const page = signedIn({
    citations: ["https://totalimageworks.com/services/"],
    answer: "Total Image Works is one option.",
  });
  const result = await adapterFor(page).executeStage(context("EXTRACTED"));
  assert.equal(result.outcome, "SUCCESS");
  const payload = JSON.parse(
    result.outcome === "SUCCESS" ? String(result.artifact?.data) : "{}",
  ) as { citationState: string; links: { href: string }[]; answerText: string };
  assert.equal(payload.citationState, "PRESENT");
  assert.deepEqual(
    payload.links.map((link) => link.href),
    ["https://totalimageworks.com/services/"],
  );
  assert.equal(payload.answerText, "Total Image Works is one option.");
});

// ---------------------------------------------------------------- capture

test("capture reloads first, validates the image, and restores the layout", async () => {
  const page = signedIn();
  page.documentHeight = 4000;
  page.viewport = 900;
  page.screenshotBytes = buildPng(1280, 3000, () => INK);
  const turn = new FakeGeminiElement(undefined);
  turn.textValue = PROMPT;
  page.userTurnElements.push(turn);
  const scroller = page.queried.get(
    "infinite-scroller[data-test-id='chat-history-container']",
  )?.[0];
  assert.ok(scroller !== undefined);
  scroller.height = 3000;

  const adapter = adapterFor(page);
  const result = await adapter.executeStage(context("CAPTURED"));

  assert.equal(result.outcome, "SUCCESS");
  // Gemini fades answer text in; a capture during that window renders no answer.
  assert.equal(page.reloads, 1);
  const outcome = adapter.captureOutcome("execution-gemini");
  assert.equal(outcome?.report.valid, true);
  assert.equal(outcome?.restored, true);
  const navigation = page.queried.get("[role='navigation']")?.[0];
  assert.equal(navigation?.attributes.get("style"), "width:280px");
});

test("a viewport-height Gemini capture is rejected as evidence", async () => {
  const page = signedIn();
  page.documentHeight = 900;
  page.viewport = 900;
  page.screenshotBytes = buildPng(1280, 900, () => INK);
  const turn = new FakeGeminiElement(undefined);
  turn.textValue = PROMPT;
  page.userTurnElements.push(turn);
  const scroller = page.queried.get(
    "infinite-scroller[data-test-id='chat-history-container']",
  )?.[0];
  assert.ok(scroller !== undefined);
  scroller.height = 4300;

  const adapter = adapterFor(page);
  const result = await adapter.executeStage(context("CAPTURED"));
  assert.equal(result.outcome, "BLOCKED");
  assert.equal(
    result.outcome === "BLOCKED" ? result.blocker.code : "",
    "CAPTURE_VALIDATION_FAILED",
  );
  // The layout is still restored on the failure path.
  assert.equal(adapter.captureOutcome("execution-gemini")?.restored, true);
});

// ------------------------------------------------------------- selectors

test("answer-side Gemini selectors are marked unconfirmed until a signed-in run", () => {
  const registry = createGeminiSelectorRegistry();
  for (const semantic of ["submit.button", "user.turn", "answer.container", "generation.stop"]) {
    assert.match(
      registry.entry(semantic).lastValidatedObservation,
      /requires a signed-in conversation/u,
      `${semantic} must not claim confirmation it does not have`,
    );
  }
  // The pre-conversation surface was observed directly and says so.
  for (const semantic of ["composer.visible", "conversation.new", "conversation.scroller"]) {
    assert.match(registry.entry(semantic).lastValidatedObservation, /2026-08-27/u);
  }
});

test("the Gemini sign-in selector cannot match the signed-in account chip", () => {
  const registry = createGeminiSelectorRegistry();
  const login = registry.entry("auth.login");
  const candidates = [login.primary, ...login.fallbacks];

  // On a signed-IN page the account control links to
  // accounts.google.com/SignOutOptions. A bare `accounts.google.com` substring
  // match therefore resolved as a sign-in control, and readiness reported
  // BLOCKED_LOGIN on a healthy authenticated session -- Gemini could never run
  // precisely because it was signed in.
  for (const candidate of candidates) {
    assert.equal(
      candidate.includes("accounts.google.com'"),
      false,
      `auth.login fallback ${candidate} matches every accounts.google.com link, including sign-out`,
    );
  }

  // It must still be able to see a real sign-in affordance.
  assert.ok(
    candidates.some((candidate) => candidate.includes("Sign in")),
    "auth.login must still match a visible sign-in control",
  );
  assert.ok(
    candidates.some(
      (candidate) => candidate.includes("signin") || candidate.includes("ServiceLogin"),
    ),
    "auth.login must still match a sign-in destination",
  );

  // The account control is the positive marker readiness requires, and must
  // remain distinct from the sign-in selector.
  assert.match(registry.entry("account.menu").primary, /Google Account/u);
});
