import assert from "node:assert/strict";
import test from "node:test";
import { PerplexityCaptureLayoutCapability } from "../src/browser/adapters/perplexity/capture-layout.js";
import { PerplexityCitationExtractionCapability } from "../src/browser/adapters/perplexity/citations.js";
import { PerplexityPromptComposerCapability } from "../src/browser/adapters/perplexity/composer.js";
import { PerplexityReadinessCapability } from "../src/browser/adapters/perplexity/readiness.js";
import {
  createPerplexitySelectorRegistry,
  PERPLEXITY_ADAPTER_VERSION,
} from "../src/browser/adapters/perplexity/selectors.js";
import { isDurablePerplexityConversationUrl } from "../src/browser/adapters/perplexity/helpers.js";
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
