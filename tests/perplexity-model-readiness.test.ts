import assert from "node:assert/strict";
import test from "node:test";

import { PerplexityReadinessCapability } from "../src/browser/adapters/perplexity/readiness.js";
import { createPerplexitySelectorRegistry } from "../src/browser/adapters/perplexity/selectors.js";
import { FakePerplexityElement, FakePerplexityPage } from "./perplexity-fake-dom.js";

const selectors = createPerplexitySelectorRegistry();
const PINNED = { modelPolicy: "PINNED", expectedModel: "Sonar 2", expectedMode: "Search" } as const;
const UNPINNED = { modelPolicy: "UNPINNED_FREE_TIER", expectedMode: "Search" } as const;

const MENU_OPTION = "[role='menu'] [role='menuitem']";
const MARKED_RADIO = "[role='menuitemradio'][aria-checked='true']";
const MARKED_CURRENT = "[role='menuitem'][aria-current]:not([aria-current='false'])";

function option(label: string): FakePerplexityElement {
  const element = new FakePerplexityElement();
  element.textValue = label;
  element.roleValue = "menuitem";
  return element;
}

/**
 * A signed-in Perplexity home page in Search mode with the model menu present.
 * Tests layer the selected-model markers on top of this baseline.
 */
function readyPage(): FakePerplexityPage {
  const page = new FakePerplexityPage();
  const composer = new FakePerplexityElement();
  composer.roleValue = "textbox";
  const control = new FakePerplexityElement();
  control.roleValue = "button";
  control.textValue = "Model";
  const search = new FakePerplexityElement();
  search.textValue = "Search";
  page.set("main", [new FakePerplexityElement()]);
  page.set("#ask-input[role='textbox']", [composer]);
  page.set("button[aria-label='Model']", [control]);
  page.set("button:has-text('Search')", [search]);
  // The menu opens with eleven plain menuitems, as observed live on 2026-08-27.
  page.set(MENU_OPTION, ["Sonar 2", "GPT-5.6 Terra", "Claude Sonnet 5"].map(option));
  return page;
}

test("Sonar 2 marked as selected passes readiness against the approved configuration", async () => {
  const page = readyPage();
  const selected = option("Sonar 2");
  selected.roleValue = "menuitemradio";
  selected.attributes.set("aria-checked", "true");
  page.set(MARKED_RADIO, [selected]);

  const result = await new PerplexityReadinessCapability(selectors).assertReady(page, PINNED);
  assert.equal(result.status, "READY");
  if (result.status === "READY") {
    assert.equal(result.visibleModel, "Sonar 2");
    assert.equal(result.visibleMode, "Search");
  }
});

test("a different selected model is blocked rather than silently accepted", async () => {
  const page = readyPage();
  const selected = option("Claude Opus 5 Max");
  selected.roleValue = "menuitemradio";
  selected.attributes.set("aria-checked", "true");
  page.set(MARKED_RADIO, [selected]);

  const result = await new PerplexityReadinessCapability(selectors).assertReady(page, PINNED);
  assert.equal(result.status, "BLOCKED");
  if (result.status === "BLOCKED") {
    assert.equal(result.blocker.code, "OPERATOR_REVIEW_REQUIRED");
    assert.match(result.blocker.safeMessage, /does not match the approved configuration/i);
  }
});

test("no selected marker returns MODEL_STATE_UNKNOWN, never a model name", async () => {
  // This is the live 2026-08-27 state: eleven plain menuitems, nothing marked.
  const page = readyPage();
  const result = await new PerplexityReadinessCapability(selectors).assertReady(page, PINNED);
  assert.equal(result.status, "BLOCKED");
  if (result.status === "BLOCKED") {
    assert.equal(result.blocker.code, "MODEL_STATE_UNKNOWN");
    assert.match(result.blocker.safeMessage, /marks no model option as selected/i);
  }
});

test("multiple selected markers are ambiguous and never resolve to a model", async () => {
  const page = readyPage();
  const first = option("Sonar 2");
  first.roleValue = "menuitemradio";
  first.attributes.set("aria-checked", "true");
  const second = option("GPT-5.6 Terra");
  second.roleValue = "menuitemradio";
  second.attributes.set("aria-checked", "true");
  page.set(MARKED_RADIO, [first, second]);

  const result = await new PerplexityReadinessCapability(selectors).assertReady(page, PINNED);
  assert.equal(result.status, "BLOCKED");
  if (result.status === "BLOCKED") {
    assert.equal(result.blocker.code, "MODEL_STATE_UNKNOWN");
    assert.match(result.blocker.safeMessage, /ambiguous|exactly one/i);
  }
});

test("an unavailable model menu is a UI contract change, not an unknown model", async () => {
  const page = readyPage();
  page.set(MENU_OPTION, []);
  const result = await new PerplexityReadinessCapability(selectors).assertReady(page, PINNED);
  assert.equal(result.status, "BLOCKED");
  if (result.status === "BLOCKED") {
    assert.equal(result.blocker.code, "UI_CONTRACT_CHANGED");
    assert.match(result.blocker.safeMessage, /did not open or exposes no options/i);
  }
});

test("the control label 'Model' is never accepted as a model name", async () => {
  // Guards the removed fallback: readiness previously reported the control's own
  // label when nothing was marked, which made the approved-model assertion
  // meaningless because "Model" is not a model.
  const page = readyPage();
  const mislabelled = option("Model");
  mislabelled.attributes.set("aria-current", "true");
  page.set(MARKED_CURRENT, [mislabelled]);

  const result = await new PerplexityReadinessCapability(selectors).assertReady(page, PINNED);
  assert.equal(result.status, "BLOCKED");
  if (result.status === "BLOCKED") {
    assert.equal(result.blocker.code, "MODEL_STATE_UNKNOWN");
    assert.match(result.blocker.safeMessage, /control label/i);
  }
});

test("a selected option with no readable label is unknown, not empty-string approved", async () => {
  const page = readyPage();
  const blank = option("   ");
  blank.roleValue = "menuitemradio";
  blank.attributes.set("aria-checked", "true");
  page.set(MARKED_RADIO, [blank]);

  const result = await new PerplexityReadinessCapability(selectors).assertReady(page, PINNED);
  assert.equal(result.status, "BLOCKED");
  if (result.status === "BLOCKED") assert.equal(result.blocker.code, "MODEL_STATE_UNKNOWN");
});

test("reading the model closes the menu with Escape and never clicks an option", async () => {
  const page = readyPage();
  const selected = option("Sonar 2");
  selected.roleValue = "menuitemradio";
  selected.attributes.set("aria-checked", "true");
  page.set(MARKED_RADIO, [selected]);

  await new PerplexityReadinessCapability(selectors).assertReady(page, PINNED);
  const control = (await page.queryAll("button[aria-label='Model']"))[0];
  assert.deepEqual(control?.pressed, ["Escape"], "the menu must be dismissed with Escape");
  assert.deepEqual(
    selected.clicks,
    [],
    "no model option may be clicked while reading the selection",
  );
});

test("the menu is dismissed even when the selection cannot be established", async () => {
  const page = readyPage();
  await new PerplexityReadinessCapability(selectors).assertReady(page, PINNED);
  const control = (await page.queryAll("button[aria-label='Model']"))[0];
  assert.deepEqual(control?.pressed, ["Escape"]);
});

// ---------------------------------------------------------------------------
// UNPINNED_FREE_TIER policy
//
// Operator decision: this Perplexity account's free tier exposes no selected
// model and clicking one opens an upgrade dialog. Search mode stays strictly
// required; the model is recorded as unknown and comparability as unverified.
// ---------------------------------------------------------------------------

test("approved unpinned policy with Search mode is ready and records unknown model", async () => {
  const result = await new PerplexityReadinessCapability(selectors).assertReady(
    readyPage(),
    UNPINNED,
  );
  assert.equal(result.status, "READY");
  if (result.status !== "READY") return;
  assert.equal(result.modelPolicy, "UNPINNED_FREE_TIER");
  assert.equal(result.observedModel, "MODEL_STATE_UNKNOWN");
  assert.equal(result.mode, "Search");
  assert.equal(result.modelComparability, "UNVERIFIED");
  assert.equal(result.visibleModel, "MODEL_STATE_UNKNOWN");
});

test("unpinned readiness never opens or touches the model menu", async () => {
  // The menu is an upgrade surface on this plan. Normal execution must not go
  // near it: no click on the control, no click on any option.
  const page = readyPage();
  const control = new FakePerplexityElement();
  control.roleValue = "button";
  control.textValue = "Model";
  page.set("button[aria-label='Model']", [control]);
  const menuOption = option("Sonar 2");
  page.set(MENU_OPTION, [menuOption]);

  const result = await new PerplexityReadinessCapability(selectors).assertReady(page, UNPINNED);
  assert.equal(result.status, "READY");
  assert.deepEqual(control.clicks, [], "the model control must not be clicked when unpinned");
  assert.deepEqual(control.pressed, [], "no keyboard interaction with the model control");
  assert.deepEqual(menuOption.clicks, [], "no model option may ever be clicked");
});

test("unpinned policy with an unavailable mode control is blocked", async () => {
  const page = readyPage();
  page.set("button:has-text('Search')", []);
  const result = await new PerplexityReadinessCapability(selectors).assertReady(page, UNPINNED);
  assert.equal(result.status, "BLOCKED");
  if (result.status === "BLOCKED") {
    assert.equal(result.blocker.code, "UI_CONTRACT_CHANGED");
    assert.match(result.blocker.safeMessage, /mode control could not be established/i);
  }
});

test("unpinned policy with a non-Search mode is blocked", async () => {
  const page = readyPage();
  const research = new FakePerplexityElement();
  research.textValue = "Research";
  page.set("button:has-text('Search')", [research]);
  const result = await new PerplexityReadinessCapability(selectors).assertReady(page, UNPINNED);
  assert.equal(result.status, "BLOCKED");
  if (result.status === "BLOCKED") {
    assert.equal(result.blocker.code, "OPERATOR_REVIEW_REQUIRED");
    assert.match(result.blocker.safeMessage, /mode does not match the approved configuration/i);
  }
});

test("a pinned policy with an unknown model stays blocked and is never downgraded", async () => {
  // The critical non-regression: an unpinned decision for one profile must not
  // leak into a plan that requires a verified model.
  const result = await new PerplexityReadinessCapability(selectors).assertReady(
    readyPage(),
    PINNED,
  );
  assert.equal(result.status, "BLOCKED");
  if (result.status === "BLOCKED") assert.equal(result.blocker.code, "MODEL_STATE_UNKNOWN");
});

test("a pinned policy without an approved model name is blocked", async () => {
  const result = await new PerplexityReadinessCapability(selectors).assertReady(readyPage(), {
    modelPolicy: "PINNED",
    expectedMode: "Search",
  });
  assert.equal(result.status, "BLOCKED");
  if (result.status === "BLOCKED") {
    assert.equal(result.blocker.code, "OPERATOR_REVIEW_REQUIRED");
    assert.match(result.blocker.safeMessage, /requires an approved model name/i);
  }
});

test("the control label 'Model' is never recorded as the observed model", async () => {
  const result = await new PerplexityReadinessCapability(selectors).assertReady(
    readyPage(),
    UNPINNED,
  );
  assert.equal(result.status, "READY");
  if (result.status !== "READY") return;
  assert.notEqual(result.observedModel.toLowerCase(), "model");
  assert.equal(result.observedModel, "MODEL_STATE_UNKNOWN");
});

test("mode verification strength is recorded rather than assumed", async () => {
  const page = readyPage();
  const marked = new FakePerplexityElement();
  marked.textValue = "Search";
  marked.attributes.set("aria-pressed", "true");
  page.set("button:has-text('Search')", [marked]);
  const positive = await new PerplexityReadinessCapability(selectors).assertReady(page, UNPINNED);
  assert.equal(positive.status, "READY");
  if (positive.status === "READY") assert.equal(positive.modeVerification, "POSITIVE_MARKER");

  const labelOnly = await new PerplexityReadinessCapability(selectors).assertReady(
    readyPage(),
    UNPINNED,
  );
  assert.equal(labelOnly.status, "READY");
  if (labelOnly.status === "READY") assert.equal(labelOnly.modeVerification, "LABEL_ONLY");
});
