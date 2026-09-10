import { SelectorRegistry, type VersionedSelectorEntry } from "../../selector-registry.js";

export const GEMINI_ADAPTER_VERSION = "gemini-phase7-v2";
export const GEMINI_HOME_URL = "https://gemini.google.com/app";

/**
 * Confirmed live on 2026-08-27 by `scripts/diagnose-gemini-dom.mjs` against the
 * dedicated Gemini profile. That session was signed out, which is itself the
 * finding that blocks row 3 -- but the pre-conversation surface (composer,
 * new-chat control, history container, mode picker, sign-in controls) renders
 * identically either way and was observed directly.
 */
const observation = "live diagnostic confirmed 2026-08-27 (signed-out surface)";

/**
 * Entries that exist only inside a conversation.
 *
 * The dedicated profile holds no conversation history, so no answer, citation,
 * generation or terminal control could be observed at all. These are carried
 * forward from the 2026-08-24 manual pilot and must be treated as unconfirmed
 * until a supervised execution exercises them. The ChatGPT manifest was badly
 * stale two days after it was validated; nothing here is assumed to be current.
 */
const unconfirmed = "carried from manual pilot 2026-08-24; requires a signed-in conversation";

/**
 * Confirmed live on 2026-08-31 against the same profile once it was signed in.
 *
 * The 2026-08-27 pass only ever saw the signed-OUT surface, which is how the
 * sign-in selector came to match the signed-IN account chip: nobody had a
 * signed-in page to check it against.
 */
const signedInObservation = "live diagnostic confirmed 2026-08-31 (signed-in surface)";

const entries: readonly VersionedSelectorEntry[] = [
  {
    semantic: "app.root",
    primary: "main",
    fallbacks: ["body"],
    cardinality: "AT_LEAST_ONE",
    absence: "UI_CONTRACT_CHANGED",
    adapterVersion: GEMINI_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    // Observed as three visible controls on the signed-out profile. Their
    // presence is what proves the session is not usable for a benchmark run.
    semantic: "auth.login",
    primary: "button[aria-label='Sign in']",
    // `a[href*='accounts.google.com']` was validated only against the signed-OUT
    // page. On a signed-IN page the account chip links to
    // accounts.google.com/SignOutOptions, so that fallback matched and readiness
    // reported BLOCKED_LOGIN on a healthy authenticated session -- Gemini could
    // never run precisely because it was signed in. Narrowed to sign-in
    // destinations, which cannot match the sign-out link.
    fallbacks: [
      "a[href*='accounts.google.com/v3/signin']",
      "a[href*='accounts.google.com/ServiceLogin']",
      "a[href*='gemini.google.com/signin']",
      "button:has-text('Sign in')",
    ],
    cardinality: "AT_LEAST_ONE",
    absence: "OPTIONAL",
    adapterVersion: GEMINI_ADAPTER_VERSION,
    lastValidatedObservation: signedInObservation,
  },
  {
    // The signed-in marker. It could not be observed on a signed-out profile,
    // so readiness treats its absence as "not positively authenticated" rather
    // than as permission to continue.
    semantic: "account.menu",
    primary: "a[aria-label*='Google Account' i]",
    fallbacks: ["img[alt*='Google Account' i]", "[data-test-id='account-menu']"],
    cardinality: "AT_LEAST_ONE",
    absence: "VALID_ABSENCE",
    adapterVersion: GEMINI_ADAPTER_VERSION,
    lastValidatedObservation: unconfirmed,
  },
  {
    // Observed reading "Flash-Lite". Unlike ChatGPT's free tier, Gemini does
    // name its mode, so a pinned policy is verifiable here.
    semantic: "mode.visible",
    primary: "button[aria-label^='Open mode picker']",
    fallbacks: ["button[aria-label*='mode picker' i]"],
    cardinality: "AT_LEAST_ONE",
    absence: "UI_CONTRACT_CHANGED",
    adapterVersion: GEMINI_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    semantic: "conversation.new",
    primary: "a[aria-label='New chat']",
    fallbacks: ["a[href='/app']", "button[aria-label*='New chat' i]"],
    cardinality: "AT_LEAST_ONE",
    absence: "UI_CONTRACT_CHANGED",
    adapterVersion: GEMINI_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    // Gemini renders two `[contenteditable='true']` elements and only one is
    // the real editor; text placed in the other leaves the visible composer
    // showing its placeholder while the send control stays inert
    // (HANDOFF.md section 4.3). The visible one carries `role="textbox"` and
    // the hidden one carries no role, which is what makes them separable.
    semantic: "composer.visible",
    primary: "[contenteditable='true'][role='textbox']",
    fallbacks: ["rich-textarea [contenteditable='true']"],
    cardinality: "EXACTLY_ONE",
    absence: "UI_CONTRACT_CHANGED",
    adapterVersion: GEMINI_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    // Absent while the composer is empty, so it cannot be confirmed without
    // arming a submission.
    semantic: "submit.button",
    primary: "button[aria-label*='Send message' i]",
    fallbacks: ["button[aria-label*='Submit' i]", "button[mattooltip*='Send' i]"],
    cardinality: "EXACTLY_ONE",
    absence: "UI_CONTRACT_CHANGED",
    adapterVersion: GEMINI_ADAPTER_VERSION,
    lastValidatedObservation: unconfirmed,
  },
  {
    semantic: "user.turn",
    primary: "user-query",
    fallbacks: ["[data-test-id='user-query']"],
    cardinality: "AT_LEAST_ONE",
    absence: "VALID_ABSENCE",
    adapterVersion: GEMINI_ADAPTER_VERSION,
    lastValidatedObservation: unconfirmed,
  },
  {
    semantic: "answer.container",
    primary: "model-response",
    fallbacks: ["[data-test-id='model-response']"],
    cardinality: "AT_LEAST_ONE",
    absence: "VALID_ABSENCE",
    adapterVersion: GEMINI_ADAPTER_VERSION,
    lastValidatedObservation: unconfirmed,
  },
  {
    semantic: "generation.stop",
    primary: "button[aria-label*='Stop response' i]",
    fallbacks: ["button[aria-label*='Stop' i]"],
    cardinality: "AT_LEAST_ONE",
    absence: "OPTIONAL",
    adapterVersion: GEMINI_ADAPTER_VERSION,
    lastValidatedObservation: unconfirmed,
  },
  {
    semantic: "terminal.affordance",
    primary: "button[aria-label*='Copy' i]",
    fallbacks: ["[data-test-id='copy-button']"],
    cardinality: "AT_LEAST_ONE",
    absence: "VALID_ABSENCE",
    adapterVersion: GEMINI_ADAPTER_VERSION,
    lastValidatedObservation: unconfirmed,
  },
  {
    // The manual pilot recorded zero sources from Gemini. That is a genuine
    // `N`, not a capture defect, so absence here is valid rather than a
    // contract failure.
    semantic: "citation.pill",
    primary: "model-response a[href^='http']",
    fallbacks: ["[data-test-id='model-response'] a[href^='http']"],
    cardinality: "AT_LEAST_ONE",
    absence: "VALID_ABSENCE",
    adapterVersion: GEMINI_ADAPTER_VERSION,
    lastValidatedObservation: unconfirmed,
  },
  {
    semantic: "citation.answer-link",
    primary: "model-response a[href^='http']",
    fallbacks: [],
    cardinality: "AT_LEAST_ONE",
    absence: "VALID_ABSENCE",
    adapterVersion: GEMINI_ADAPTER_VERSION,
    lastValidatedObservation: unconfirmed,
  },
  {
    // Text-scoped so it cannot match an empty live region, which is the defect
    // that made every healthy ChatGPT page report an error on every poll.
    semantic: "response.error",
    primary: "[data-test-id='error-message']",
    fallbacks: [
      "[role='alert']:has-text('something went wrong')",
      "[role='alert']:has-text('try again')",
    ],
    cardinality: "AT_LEAST_ONE",
    absence: "OPTIONAL",
    adapterVersion: GEMINI_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    // Observed as `infinite-scroller[data-test-id="chat-history-container"]`.
    // HANDOFF.md section 4.3 records that expanding wider ancestors collapses
    // the Gemini layout below viewport height, so this is the only container
    // the capture strategy may expand.
    semantic: "conversation.scroller",
    primary: "infinite-scroller[data-test-id='chat-history-container']",
    fallbacks: [".chat-history"],
    cardinality: "EXACTLY_ONE",
    absence: "UI_CONTRACT_CHANGED",
    adapterVersion: GEMINI_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    // `mat-sidenav` matched nothing on the live page and is retained only as a
    // fallback. Absence is optional so a missing nav degrades the capture
    // rather than failing the run.
    semantic: "capture.navigation",
    primary: "[role='navigation']",
    fallbacks: ["mat-sidenav", "nav"],
    cardinality: "AT_LEAST_ONE",
    absence: "OPTIONAL",
    adapterVersion: GEMINI_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    semantic: "capture.panel",
    primary: "[role='complementary']",
    fallbacks: ["mat-sidenav-content aside"],
    cardinality: "AT_LEAST_ONE",
    absence: "OPTIONAL",
    adapterVersion: GEMINI_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    // The control that expands the collapsed navigation rail.
    //
    // Measured on the live page: with the rail collapsed the sidebar renders
    // zero `a[href^='/app/']` entries, and with it expanded, fourteen. The
    // history diff therefore saw nothing to compare on every run, whatever the
    // account actually contained.
    //
    // Both "Open sidebar" and "Close sidebar" exist in the DOM at once, so this
    // is deliberately EXACTLY_ONE: the registry filters to visible candidates
    // first, which makes resolution idempotent. Expanded, this control is
    // hidden, nothing resolves, and nothing is clicked -- an already-open
    // sidebar is never toggled shut.
    semantic: "history.expand",
    primary: "button[aria-label='Open sidebar' i]",
    fallbacks: ["button[aria-label*='Open sidebar' i]"],
    cardinality: "EXACTLY_ONE",
    absence: "VALID_ABSENCE",
    adapterVersion: GEMINI_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    // Zero matches while signed out, which is the correct signed-out state.
    semantic: "history.entry",
    primary: "a[href^='/app/']",
    fallbacks: [],
    cardinality: "AT_LEAST_ONE",
    absence: "VALID_ABSENCE",
    adapterVersion: GEMINI_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
];

export function createGeminiSelectorRegistry(): SelectorRegistry {
  return new SelectorRegistry(entries);
}

/** Retained for existing callers; the registry above is the authority. */
export const GEMINI_SELECTORS = Object.freeze({
  composer: "[contenteditable='true'][role='textbox']",
  submit: "button[aria-label*='Send message' i], button[aria-label*='Submit' i]",
  userTurn: "user-query, [data-test-id='user-query']",
  answer: "model-response, [data-test-id='model-response']",
  stop: "button[aria-label*='Stop response' i]",
  citation: "model-response a[href^='http'], [data-test-id='model-response'] a[href^='http']",
  login:
    "button[aria-label='Sign in'], a[href*='accounts.google.com/v3/signin'], a[href*='accounts.google.com/ServiceLogin'], a[href*='gemini.google.com/signin']",
  newChat: "a[aria-label='New chat'], a[href='/app']",
  sidePanel: "[role='navigation'], mat-sidenav, nav",
  sidePanelClose:
    "button[aria-label*='Close' i], button[aria-label*='Collapse' i], button[aria-label*='menu' i]",
});

export function isDurableGeminiConversationUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname === "gemini.google.com" && /^\/app\/[A-Za-z0-9_-]+$/u.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}
