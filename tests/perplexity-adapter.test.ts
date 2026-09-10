import assert from "node:assert/strict";
import test from "node:test";
import { PerplexityCaptureLayoutCapability } from "../src/browser/adapters/perplexity/capture-layout.js";
import {
  PerplexityCitationExtractionCapability,
  toExtractionArtifact,
} from "../src/browser/adapters/perplexity/citations.js";
import { describeExtractionGaps } from "../src/application/stages/classification-stage.js";
import { PerplexityPromptComposerCapability } from "../src/browser/adapters/perplexity/composer.js";
import { PerplexityReadinessCapability } from "../src/browser/adapters/perplexity/readiness.js";
import {
  createPerplexitySelectorRegistry,
  PERPLEXITY_ADAPTER_VERSION,
} from "../src/browser/adapters/perplexity/selectors.js";
import {
  isDurablePerplexityConversationUrl,
  planCaptureNavigation,
} from "../src/browser/adapters/perplexity/helpers.js";
import { FakePerplexityElement, FakePerplexityPage } from "./perplexity-fake-dom.js";

const selectors = createPerplexitySelectorRegistry();
function readyPage(): FakePerplexityPage {
  const page = new FakePerplexityPage();
  const root = new FakePerplexityElement();
  const composer = new FakePerplexityElement();
  composer.roleValue = "textbox";
  const model = new FakePerplexityElement();
  model.roleValue = "button";
  model.textValue = "Model";
  // A positively marked selection, as the corrected contract requires: the
  // model menu must expose options AND mark exactly one of them.
  const selectedModel = new FakePerplexityElement();
  selectedModel.textValue = "Sonar";
  selectedModel.roleValue = "menuitemradio";
  selectedModel.attributes.set("aria-checked", "true");
  const search = new FakePerplexityElement();
  search.textValue = "Search";
  page.set("main", [root]);
  page.set("#ask-input[role='textbox']", [composer]);
  page.set("button[aria-label='Model']", [model]);
  page.set("[role='menu'] [role='menuitem']", [new FakePerplexityElement()]);
  page.set("[role='menuitemradio'][aria-checked='true']", [selectedModel]);
  page.set("button:has-text('Search')", [search]);
  return page;
}
test("Perplexity selector manifest is versioned", () =>
  assert.equal(PERPLEXITY_ADAPTER_VERSION, "perplexity-phase5-v3"));
test("Perplexity durable URL validation requires a UUID", () => {
  assert.equal(
    isDurablePerplexityConversationUrl(
      "https://www.perplexity.ai/search/539fb9d9-4f45-4493-9d63-cf5c2a0e0e0b",
    ),
    true,
  );
  assert.equal(
    isDurablePerplexityConversationUrl("https://www.perplexity.ai/search/not-a-uuid"),
    false,
  );
});
test("readiness passes with exactly one visible composer and approved Search mode", async () => {
  const result = await new PerplexityReadinessCapability(selectors).assertReady(readyPage(), {
    modelPolicy: "PINNED",
    expectedModel: "Sonar",
    expectedMode: "Search",
  });
  assert.equal(result.status, "READY");
});
test("readiness detects signed-out state", async () => {
  const page = readyPage();
  page.set("a:has-text('Sign in')", [new FakePerplexityElement()]);
  const result = await new PerplexityReadinessCapability(selectors).assertReady(page, {
    modelPolicy: "PINNED",
    expectedModel: "Sonar",
    expectedMode: "Search",
  });
  assert.equal(result.status, "BLOCKED");
  if (result.status === "BLOCKED") assert.equal(result.blocker.code, "BLOCKED_LOGIN");
});
test("readiness detects Cloudflare frame but ignores generic alerts", async () => {
  const generic = readyPage();
  generic.set("[role='alert']", [new FakePerplexityElement()]);
  assert.equal(
    (
      await new PerplexityReadinessCapability(selectors).assertReady(generic, {
        modelPolicy: "PINNED",
        expectedModel: "Sonar",
        expectedMode: "Search",
      })
    ).status,
    "READY",
  );
  const blocked = readyPage();
  blocked.frames.push("https://challenges.cloudflare.com/turnstile/v0");
  const result = await new PerplexityReadinessCapability(selectors).assertReady(blocked, {
    modelPolicy: "PINNED",
    expectedModel: "Sonar",
    expectedMode: "Search",
  });
  assert.equal(result.status, "BLOCKED");
  if (result.status === "BLOCKED") assert.equal(result.blocker.code, "BLOCKED_SECURITY_CHALLENGE");
});
test("composer uses sequential entry and verifies exact read-back", async () => {
  const page = readyPage();
  await new PerplexityPromptComposerCapability(selectors).enterAndVerifyPrompt(
    page,
    "Exact prompt",
  );
  const composer = (await page.queryAll("#ask-input[role='textbox']"))[0];
  assert.equal(await composer?.inputValue(), "Exact prompt");
});
test("citation extraction preserves raw order and derives a deduplicated view", async () => {
  const page = readyPage();
  const answer = new FakePerplexityElement();
  const link1 = new FakePerplexityElement();
  link1.textValue = "W3C";
  link1.attributes.set("href", "https://www.w3.org/WAI/");
  const link2 = new FakePerplexityElement();
  link2.textValue = "W3C duplicate";
  link2.attributes.set("href", "https://www.w3.org/WAI/");
  page.set("[data-perplexity-answer='true']", [answer]);
  page.set("[data-perplexity-inline-citation='true']", [link1, link2]);
  page.set("main [data-testid='trusted-citation-check']", []);
  page.set("[data-perplexity-sources-pane='true'] a[href^='http']", []);
  page.set("[data-perplexity-sources-pane='true'] [data-perplexity-source-card='true']", []);
  const result = await new PerplexityCitationExtractionCapability(selectors, 0).extract(page, true);
  assert.equal(result.state, "PRESENT");
  if (result.state === "PRESENT") {
    assert.equal(result.raw.length, 2);
    assert.equal(result.deduplicated.length, 1);
  }
});
test("the extraction artifact satisfies the classification contract", async () => {
  // The live failure: this adapter persisted its own observation -- `state`,
  // `raw`, `deduplicated` -- while ClassificationStageExecutor reads
  // `citationState`, `links` and `answerText`. All three were undefined, the
  // classifier was never invoked, and a complete 19-link extraction was
  // reported as unclassifiable. Held here against the consumer's own check.
  const page = readyPage();
  const answer = new FakePerplexityElement();
  const inAnswer = new FakePerplexityElement();
  inAnswer.textValue = "W3C";
  inAnswer.attributes.set("href", "https://www.w3.org/WAI/");
  page.set("[data-perplexity-answer='true']", [answer]);
  page.set("[data-perplexity-inline-citation='true']", [inAnswer]);
  page.set("main [data-testid='trusted-citation-check']", []);
  page.set("[data-perplexity-sources-pane='true'] a[href^='http']", []);
  page.set("[data-perplexity-sources-pane='true'] [data-perplexity-source-card='true']", []);

  const observation = await new PerplexityCitationExtractionCapability(selectors, 0).extract(
    page,
    true,
  );
  const persisted = toExtractionArtifact(observation, "perplexity-test");

  assert.deepEqual([...describeExtractionGaps(persisted as never)], []);
  assert.equal(persisted.citationState, "PRESENT");
  assert.deepEqual(persisted.links, ["https://www.w3.org/WAI/"]);
  // The richer observation is kept: control type and answer association are
  // evidence a flat list cannot carry.
  assert.ok(Array.isArray(persisted.raw));
  assert.ok(Array.isArray(persisted.deduplicated));
});

test("an absent citation surface still satisfies the contract", () => {
  // ABSENT is a positive finding -- it is what lets a genuine N be written
  // rather than a review -- so it must survive the projection intact.
  const persisted = toExtractionArtifact(
    { state: "ABSENT", raw: [], deduplicated: [], answerText: "an answer with no sources" },
    "perplexity-test",
  );
  assert.deepEqual([...describeExtractionGaps(persisted as never)], []);
  assert.equal(persisted.citationState, "ABSENT");
  assert.deepEqual(persisted.links, []);
});

test("citation extraction returns UNKNOWN when source contracts are missing", async () => {
  const page = readyPage();
  page.set("[data-perplexity-answer='true']", [new FakePerplexityElement()]);
  const result = await new PerplexityCitationExtractionCapability(selectors, 0).extract(page, true);
  assert.equal(result.state, "UNKNOWN");
});
test("citation extraction establishes positive absence only with an observed Links surface", async () => {
  const page = readyPage();
  page.set("[data-perplexity-answer='true']", [new FakePerplexityElement()]);
  page.set("[role='tablist'][aria-label='Answer mode tabs'] button:has-text('Links')", [
    new FakePerplexityElement(),
  ]);
  const result = await new PerplexityCitationExtractionCapability(selectors, 0).extract(page, true);
  assert.equal(result.state, "ABSENT");
});
test("capture layout mutates only confirmed containers and restores styles", async () => {
  const page = readyPage();
  const scroller = new FakePerplexityElement();
  const pane = new FakePerplexityElement();
  const sticky = new FakePerplexityElement();
  scroller.attributes.set("style", "color:red");
  page.set("main [data-perplexity-conversation-scroller='true']", [scroller]);
  page.set("[data-perplexity-sources-pane='true']", [pane]);
  page.set("main [data-perplexity-sticky-composer='true']", [sticky]);
  const handle = await new PerplexityCaptureLayoutCapability(selectors).prepareForCapture(page);
  assert.equal(handle.mutations.length, 3);
  const restored = await handle.restore();
  assert.equal(restored.restored, true);
  assert.equal(await scroller.attribute("style"), "color:red");
});

test("capture returns to the recorded conversation when the session is not on it", () => {
  // The live shape: a resume replayed READY..EXTRACTED from checkpoints, so the
  // fresh session never navigated to the conversation and capture would have
  // reloaded whatever page was open.
  const conversation = "https://www.perplexity.ai/search/1ca10eeb-bfbe-4b86-81a2-17c128df7809";
  assert.deepEqual(planCaptureNavigation("https://www.perplexity.ai/", conversation), {
    action: "NAVIGATE",
    url: conversation,
  });
});

test("capture reloads rather than navigating when already on the conversation", () => {
  // The in-session path, unchanged: Perplexity streams the answer in and keeps
  // the sources pane transient, so the page is reloaded before it is measured.
  const conversation = "https://www.perplexity.ai/search/1ca10eeb-bfbe-4b86-81a2-17c128df7809";
  assert.deepEqual(planCaptureNavigation(conversation, conversation), { action: "RELOAD" });
  // And it does not depend on a recorded address being available.
  assert.deepEqual(planCaptureNavigation(conversation, undefined), { action: "RELOAD" });
});

test("capture refuses when no conversation address was ever recorded", () => {
  const plan = planCaptureNavigation("https://www.perplexity.ai/", undefined);
  assert.equal(plan.action, "REFUSE");
  assert.match(
    plan.action === "REFUSE" ? plan.reason : "",
    /recorded no conversation address to return to/u,
  );
});

test("a home-page address is never mistaken for a conversation", () => {
  // The guard that makes the landing check meaningful: a removed conversation
  // redirects here, and capturing it would file an unrelated screenshot as this
  // execution's evidence.
  assert.equal(isDurablePerplexityConversationUrl("https://www.perplexity.ai/"), false);
  assert.equal(
    isDurablePerplexityConversationUrl(
      "https://www.perplexity.ai/search/1ca10eeb-bfbe-4b86-81a2-17c128df7809",
    ),
    true,
  );
});

test("a capture that finds no conversation names what was missing and where", async () => {
  // The live failure: a resume replays READY..EXTRACTED from checkpoints, so
  // nothing ever navigated to the conversation, and capture reloaded whatever
  // page the fresh session had open. The old message listed all three
  // containers whatever the cause, on an execution whose prompt had already
  // been submitted and could not be sent again to look.
  const page = readyPage();
  // Nothing of the conversation is present, fallbacks included: `main` is one
  // of the scroller's fallbacks, and a page that never navigated has no `main`.
  for (const selector of [
    "main [data-perplexity-conversation-scroller='true']",
    "main .scrollable-container",
    "main",
    "[data-perplexity-sources-pane='true']",
    "main [data-perplexity-sticky-composer='true']",
  ]) {
    page.set(selector, []);
  }

  await assert.rejects(
    () => new PerplexityCaptureLayoutCapability(selectors).prepareForCapture(page),
    (error: Error) => {
      assert.match(error.message, /^CAPTURE_LAYOUT_NOT_READY: /u);
      assert.match(error.message, /conversation scroller/u);
      assert.match(error.message, /sticky composer/u);
      // The Sources pane is absent here too, and is deliberately not named: it
      // is registered VALID_ABSENCE and no longer refuses a capture on its own.
      assert.doesNotMatch(error.message, /Sources pane/u);
      // The address is what distinguishes "wrong page" from "right page,
      // missing container".
      assert.match(error.message, / at https?:\/\//u);
      return true;
    },
  );
});

test("a capture missing only the Sources pane proceeds and records a finding", async () => {
  // `sources.pane` is registered VALID_ABSENCE -- an answer is allowed to carry
  // no sources -- so refusing here contradicted the registry and discarded a
  // conversation screenshot that was otherwise complete.
  const page = readyPage();
  page.set("main [data-perplexity-conversation-scroller='true']", [new FakePerplexityElement()]);
  page.set("[data-perplexity-sources-pane='true']", []);
  page.set("main [data-perplexity-sticky-composer='true']", [new FakePerplexityElement()]);

  const handle = await new PerplexityCaptureLayoutCapability(selectors).prepareForCapture(page);

  assert.ok(handle.preparationFindings.some((finding) => /sources\.pane/u.test(finding)));
  // Recorded, not mutated: there is no pane to release.
  assert.ok(!handle.mutations.some((mutation) => mutation.semantic === "sources.pane"));
  // The containers that do carry the capture are still released.
  assert.ok(handle.mutations.some((mutation) => mutation.semantic === "conversation.scroller"));
  assert.ok(handle.mutations.some((mutation) => mutation.semantic === "capture.stickyComposer"));
});

test("a capture whose scroller is missing still refuses, naming only that", async () => {
  // The scroller and the sticky composer stay fatal: without them `fullPage`
  // captures a single screenful with the composer stamped across it.
  const page = readyPage();
  for (const selector of [
    "main [data-perplexity-conversation-scroller='true']",
    "main .scrollable-container",
    "main",
  ]) {
    page.set(selector, []);
  }
  page.set("[data-perplexity-sources-pane='true']", [new FakePerplexityElement()]);
  page.set("main [data-perplexity-sticky-composer='true']", [new FakePerplexityElement()]);

  await assert.rejects(
    () => new PerplexityCaptureLayoutCapability(selectors).prepareForCapture(page),
    (error: Error) => {
      assert.match(error.message, /conversation scroller/u);
      assert.doesNotMatch(error.message, /Sources pane/u);
      assert.doesNotMatch(error.message, /sticky composer/u);
      return true;
    },
  );
});

test("Sources is expanded before the annotation freeze, not after", async () => {
  // The live failure. `annotate()` returns early once <html> carries
  // `data-perplexity-capture-active`, so the markers are whatever the last pass
  // stamped. Freezing before the expansion click stamped the conversation as it
  // stood with Sources collapsed -- which every capture sees, because it
  // reloads first -- so `sources.pane` was never addressable and the gate
  // refused a page that had the pane open in front of it.
  const page = readyPage();
  const root = new FakePerplexityElement();
  let frozenWhenClicked: string | undefined = "unset";
  const expand = new FakePerplexityElement(() => {
    frozenWhenClicked = root.attributes.get("data-perplexity-capture-active");
  });
  expand.roleValue = "button";
  page.set("html", [root]);
  page.set("main button:text-matches('^\\d+\\s+sources$', 'i')", [expand]);
  page.set("main [data-perplexity-conversation-scroller='true']", [new FakePerplexityElement()]);
  page.set("[data-perplexity-sources-pane='true']", [new FakePerplexityElement()]);
  page.set("main [data-perplexity-sticky-composer='true']", [new FakePerplexityElement()]);

  await new PerplexityCaptureLayoutCapability(selectors).prepareForCapture(page);

  assert.deepEqual(expand.clicks, ["JAVASCRIPT"]);
  assert.equal(frozenWhenClicked, undefined);
  // Still frozen by the time the styles are mutated, which is what the marker
  // is for: a re-derived stamp would name different elements than restore holds.
  assert.equal(root.attributes.get("data-perplexity-capture-active"), "true");
});

test("links outside the answer subtree are not classified as citations", () => {
  // The old manifest swept every `main a[href^='http']` into the citation set,
  // which captured navigation, footer and More Results links. Inline citations
  // are now only the links the DOM bridge stamped inside the answer.
  const entry = selectors.entry("citation.inline");
  assert.equal(entry.primary, "[data-perplexity-inline-citation='true']");
  assert.equal(entry.fallbacks.length, 0);
  assert.ok(!entry.primary.includes("main a["), "citation scope must not be page-wide");
});

test("a degraded answer boundary forces citation review instead of attribution", async () => {
  const page = readyPage();
  page.set("[data-perplexity-answer='true']", [new FakePerplexityElement()]);
  page.set("main[data-perplexity-answer-degraded='true']", [new FakePerplexityElement()]);
  const link = new FakePerplexityElement();
  link.attributes.set("href", "https://example.com/");
  page.set("[data-perplexity-inline-citation='true']", [link]);
  page.set("[role='tablist'][aria-label='Answer mode tabs'] button:has-text('Links')", [
    new FakePerplexityElement(),
  ]);
  const result = await new PerplexityCitationExtractionCapability(selectors, 0).extract(page, true);
  assert.equal(result.state, "UNKNOWN");
  if (result.state === "UNKNOWN") assert.match(result.reason, /degraded/i);
});

test("the answer container is a bounded subtree, never the whole main region", () => {
  const entry = selectors.entry("answer.container");
  assert.equal(entry.primary, "[data-perplexity-answer='true']");
  assert.equal(entry.cardinality, "EXACTLY_ONE");
});
