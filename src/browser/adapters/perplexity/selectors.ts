import { SelectorRegistry, type VersionedSelectorEntry } from "../../selector-registry.js";

export const PERPLEXITY_ADAPTER_VERSION = "perplexity-phase5-v3";
export const PERPLEXITY_HOME_URL = "https://www.perplexity.ai/";
const observation = "live discovery validated 2026-08-27";
/**
 * Confirmed by the read-only live diagnostic on 2026-08-27 across three
 * conversations (npm run diagnose:perplexity). That run also disproved an
 * earlier tab-strip-based turn heuristic, which is why these anchors are the
 * question bubble and answer-prose containers rather than the tab strip.
 */
const confirmed = "live selector diagnostic confirmed 2026-08-27 (3 conversations)";

function entry(
  semantic: string,
  primary: string,
  fallbacks: readonly string[],
  cardinality: VersionedSelectorEntry["cardinality"],
  absence: VersionedSelectorEntry["absence"],
  expectedRole?: string,
  validatedAs: string = observation,
): VersionedSelectorEntry {
  return {
    semantic,
    primary,
    fallbacks,
    cardinality,
    absence,
    adapterVersion: PERPLEXITY_ADAPTER_VERSION,
    lastValidatedObservation: validatedAs,
    ...(expectedRole === undefined ? {} : { expectedRole }),
  };
}

const entries: readonly VersionedSelectorEntry[] = [
  entry("app.root", "main", [], "EXACTLY_ONE", "UI_CONTRACT_CHANGED"),
  entry(
    "auth.signedOut",
    "a:has-text('Sign in')",
    ["button:has-text('Sign in')", "button:has-text('Log in')"],
    "AT_LEAST_ONE",
    "OPTIONAL",
  ),
  entry(
    "auth.accountControl",
    "button[aria-label*='account' i]",
    ["button[aria-label*='profile' i]"],
    "AT_LEAST_ONE",
    "OPTIONAL",
    "button",
  ),
  entry(
    "security.cloudflareFrame",
    "iframe[src*='challenges.cloudflare.com']",
    ["iframe[src*='turnstile']"],
    "AT_LEAST_ONE",
    "OPTIONAL",
  ),
  entry(
    "security.challengeText",
    "text=/^(Verify you are human|Performing security verification|Checking your browser)$/i",
    [],
    "AT_LEAST_ONE",
    "OPTIONAL",
  ),
  entry(
    "consent.dialog",
    "[role='dialog']:has-text('consent')",
    ["[role='dialog']:has-text('privacy')"],
    "AT_LEAST_ONE",
    "OPTIONAL",
  ),
  entry(
    "usage.limit",
    "main :text-matches('usage limit|limit reached|try again later', 'i')",
    [],
    "AT_LEAST_ONE",
    "OPTIONAL",
  ),
  entry(
    "service.unavailable",
    "main :text-matches('service unavailable|temporarily unavailable', 'i')",
    [],
    "AT_LEAST_ONE",
    "OPTIONAL",
  ),
  entry(
    "response.retry",
    "main button:has-text('Retry')",
    ["main button:has-text('Try again')"],
    "AT_LEAST_ONE",
    "OPTIONAL",
    "button",
  ),
  entry(
    "mode.search",
    "button:has-text('Search')",
    ["[data-testid='ask-input-mode-toggle-width-wrapper']:has-text('Search')"],
    "AT_LEAST_ONE",
    "UI_CONTRACT_CHANGED",
  ),
  entry(
    "mode.computer",
    "button:has-text('Computer')",
    ["[data-testid='ask-input-mode-toggle-width-wrapper']:has-text('Computer')"],
    "AT_LEAST_ONE",
    "OPTIONAL",
  ),
  entry(
    "model.control",
    "button[aria-label='Model']",
    [],
    "EXACTLY_ONE",
    "UI_CONTRACT_CHANGED",
    "button",
  ),
  // Any option the platform positively marks as the current selection. Live
  // diagnostic 2026-08-27: Perplexity marks none of these, so this resolves
  // ABSENT and readiness must report MODEL_STATE_UNKNOWN rather than guess.
  entry(
    "model.selected",
    "[role='menuitemradio'][aria-checked='true']",
    [
      "[role='option'][aria-selected='true']",
      "[role='menuitem'][aria-current]:not([aria-current='false'])",
      "[role='menuitem'][data-state='checked']",
      "[role='menuitem'][data-state='active']",
    ],
    "AT_LEAST_ONE",
    "VALID_ABSENCE",
    undefined,
    confirmed,
  ),
  // Presence of the open menu itself, used to tell "menu never opened" apart
  // from "menu open but nothing is marked selected".
  entry(
    "model.option",
    "[role='menu'] [role='menuitem']",
    ["[role='menu'] [role='menuitemradio']", "[role='listbox'] [role='option']"],
    "AT_LEAST_ONE",
    "VALID_ABSENCE",
    undefined,
    confirmed,
  ),
  entry(
    "conversation.new",
    "a[aria-label='New'][href='/']",
    [],
    "EXACTLY_ONE",
    "UI_CONTRACT_CHANGED",
  ),
  entry(
    "conversation.historyLink",
    "a[href^='/search/'][aria-label]",
    [],
    "AT_LEAST_ONE",
    "VALID_ABSENCE",
  ),
  entry("conversation.main", "main", [], "EXACTLY_ONE", "UI_CONTRACT_CHANGED"),
  entry(
    "conversation.scroller",
    "main [data-perplexity-conversation-scroller='true']",
    ["main .scrollable-container", "main"],
    "EXACTLY_ONE",
    "UI_CONTRACT_CHANGED",
  ),
  entry(
    "composer.visible",
    "#ask-input[role='textbox']",
    [],
    "EXACTLY_ONE",
    "UI_CONTRACT_CHANGED",
    "textbox",
  ),
  entry(
    "submit.button",
    "button[aria-label='Submit']",
    [],
    "EXACTLY_ONE",
    "UI_CONTRACT_CHANGED",
    "button",
  ),
  entry(
    "user.turn",
    "main [data-perplexity-user-turn='true']",
    ["main [class*='group/user-bubble']", "main [aria-label='User query']"],
    "AT_LEAST_ONE",
    "VALID_ABSENCE",
    undefined,
    confirmed,
  ),
  // Present only when the user-turn contract could NOT be established. Its
  // presence must degrade submission observation to ambiguous, never to zero.
  entry(
    "user.turnDetectionBroken",
    "main[data-perplexity-turn-detection='broken']",
    [],
    "AT_LEAST_ONE",
    "OPTIONAL",
    undefined,
    confirmed,
  ),
  entry(
    "answer.container",
    "[data-perplexity-answer='true']",
    ["main [class*='group/final-text']", "main [aria-label='Answer']"],
    "EXACTLY_ONE",
    "UI_CONTRACT_CHANGED",
    undefined,
    confirmed,
  ),
  // Set when no bounded answer subtree could be found and <main> was stamped as
  // a fallback. Citation extraction must return UNKNOWN while this is present.
  entry(
    "answer.degraded",
    "main[data-perplexity-answer-degraded='true']",
    [],
    "AT_LEAST_ONE",
    "OPTIONAL",
    undefined,
    confirmed,
  ),
  entry(
    "answer.tabs",
    "[role='tablist'][aria-label='Answer mode tabs']",
    [],
    "EXACTLY_ONE",
    "UI_CONTRACT_CHANGED",
  ),
  entry(
    "answer.linksTab",
    "[role='tablist'][aria-label='Answer mode tabs'] button:has-text('Links')",
    [],
    "AT_LEAST_ONE",
    "OPTIONAL",
  ),
  entry(
    "answer.imagesTab",
    "[role='tablist'][aria-label='Answer mode tabs'] button:has-text('Images')",
    [],
    "AT_LEAST_ONE",
    "OPTIONAL",
  ),
  entry(
    "generation.stop",
    "main button[aria-label*='stop' i]",
    ["main button:has-text('Stop')"],
    "AT_LEAST_ONE",
    "OPTIONAL",
    "button",
  ),
  entry(
    "terminal.copy",
    "main button[aria-label='Copy']",
    [],
    "AT_LEAST_ONE",
    "VALID_ABSENCE",
    "button",
  ),
  entry(
    "terminal.feedback",
    "main button[aria-label='Helpful']",
    ["main button[aria-label='Not helpful']"],
    "AT_LEAST_ONE",
    "VALID_ABSENCE",
    "button",
  ),
  entry(
    "terminal.moreActions",
    "main button[aria-label='More actions']",
    [],
    "AT_LEAST_ONE",
    "OPTIONAL",
    "button",
  ),
  entry(
    "citation.inline",
    "[data-perplexity-inline-citation='true']",
    [],
    "AT_LEAST_ONE",
    "VALID_ABSENCE",
    undefined,
    confirmed,
  ),
  entry(
    "citation.trustedMarker",
    "main [data-testid='trusted-citation-check']",
    [],
    "AT_LEAST_ONE",
    "VALID_ABSENCE",
  ),
  entry(
    "sources.expand",
    "main button:text-matches('^\\d+\\s+sources$', 'i')",
    ["main button:text-matches('^Sources\\s*\\d+$', 'i')"],
    "EXACTLY_ONE",
    "VALID_ABSENCE",
    "button",
  ),
  entry(
    "sources.pane",
    "[data-perplexity-sources-pane='true']",
    ["[aria-label='Sources']"],
    "EXACTLY_ONE",
    "VALID_ABSENCE",
  ),
  entry(
    "sources.card",
    "[data-perplexity-source-card='true']",
    ["[aria-label='Sources'] article"],
    "AT_LEAST_ONE",
    "VALID_ABSENCE",
    undefined,
    confirmed,
  ),
  entry(
    "sources.link",
    "[data-perplexity-source-card='true'] a[href^='http']",
    ["[aria-label='Sources'] a[href^='http']"],
    "AT_LEAST_ONE",
    "VALID_ABSENCE",
    undefined,
    confirmed,
  ),
  entry("capture.sidebar", "nav", ["aside"], "AT_LEAST_ONE", "OPTIONAL"),
  entry(
    "capture.sidebarCollapse",
    "button[aria-label='Collapse sidebar']",
    [],
    "EXACTLY_ONE",
    "OPTIONAL",
    "button",
  ),
  entry(
    "capture.stickyComposer",
    "main [data-perplexity-sticky-composer='true']",
    ["main #ask-input"],
    "EXACTLY_ONE",
    "UI_CONTRACT_CHANGED",
  ),
  entry(
    "capture.floatingOverlay",
    "main [data-perplexity-floating-overlay='true']",
    [],
    "AT_LEAST_ONE",
    "OPTIONAL",
  ),
  // Marked for the duration of a capture transaction so DOM annotation cannot
  // re-derive geometry from mutated styles mid-capture.
  entry("capture.root", "html", [], "EXACTLY_ONE", "UI_CONTRACT_CHANGED", undefined, confirmed),
  entry("capture.body", "body", [], "EXACTLY_ONE", "UI_CONTRACT_CHANGED", undefined, confirmed),
  entry(
    "capture.ancestor",
    "[data-perplexity-capture-ancestor='true']",
    [],
    "AT_LEAST_ONE",
    "OPTIONAL",
    undefined,
    confirmed,
  ),
];

export function createPerplexitySelectorRegistry(): SelectorRegistry {
  return new SelectorRegistry(entries);
}
