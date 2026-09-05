import { SelectorRegistry, type VersionedSelectorEntry } from "../../selector-registry.js";

export const CHATGPT_ADAPTER_VERSION = "chatgpt-phase6-v2";
export const CHATGPT_HOME_URL = "https://chatgpt.com/";

/**
 * Live-confirmed on 2026-08-27 against the signed-in pilot account, on both the
 * home page and an existing conversation, by the read-only diagnostics in
 * `scripts/diagnose-chatgpt-dom.mjs` and `scripts/diagnose-chatgpt-answer-dom.mjs`.
 */
const observation = "live diagnostic confirmed 2026-08-27";

/**
 * Entries that could not be observed read-only, because they exist only while a
 * submission is armed or a response is generating. They are carried forward
 * from the manual pilot and must be treated as unconfirmed until a supervised
 * run exercises them.
 */
const unconfirmed = "carried from manual pilot 2026-08-25; not observable read-only";

const entries: readonly VersionedSelectorEntry[] = [
  {
    semantic: "app.root",
    primary: "#root",
    fallbacks: ["main"],
    cardinality: "AT_LEAST_ONE",
    absence: "UI_CONTRACT_CHANGED",
    adapterVersion: CHATGPT_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    semantic: "auth.login",
    primary: "a[href*='/auth/login']",
    fallbacks: ["button:has-text('Log in')"],
    cardinality: "AT_LEAST_ONE",
    absence: "OPTIONAL",
    adapterVersion: CHATGPT_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    // A bare `[role='alert']` fallback used to sit here and matched ChatGPT's
    // permanently present *empty* live region, so every run reported a security
    // challenge that did not exist. Fallbacks are text-scoped instead: a real
    // warning carries words, an empty live region does not.
    semantic: "security.warning",
    primary: "[data-testid*='security']",
    fallbacks: [
      "[role='alert']:has-text('suspicious')",
      "[role='alert']:has-text('unusual activity')",
      "[role='alert']:has-text('verify you are human')",
    ],
    cardinality: "AT_LEAST_ONE",
    absence: "OPTIONAL",
    adapterVersion: CHATGPT_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    // Same empty-live-region false positive as security.warning: the previous
    // `[role='alert'][aria-live='assertive']` fallback matched the very same
    // empty div, so ChatGPT was reported unavailable on every healthy page.
    semantic: "chat.unavailable",
    primary: "[data-testid*='unavailable']",
    fallbacks: [
      "[role='alert']:has-text('unavailable')",
      "[role='alert']:has-text('try again later')",
      "[role='alert']:has-text('at capacity')",
    ],
    cardinality: "AT_LEAST_ONE",
    absence: "OPTIONAL",
    adapterVersion: CHATGPT_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    // The signed-in marker. It is a `div[data-testid="accounts-profile-button"]`,
    // not a button, and the collapsed and expanded sidebars each render one, so
    // it is neither role-constrained nor EXACTLY_ONE.
    semantic: "account.menu",
    primary: "[data-testid='accounts-profile-button']",
    fallbacks: ["[aria-label*='profile menu']"],
    cardinality: "AT_LEAST_ONE",
    absence: "UI_CONTRACT_CHANGED",
    adapterVersion: CHATGPT_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    semantic: "mode.visible",
    primary: "button[data-testid*='model']",
    fallbacks: ["button[aria-label*='Model']"],
    cardinality: "EXACTLY_ONE",
    expectedRole: "button",
    absence: "UI_CONTRACT_CHANGED",
    adapterVersion: CHATGPT_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    // `a[href='/']` matched four unrelated links, so EXACTLY_ONE never held.
    // The dedicated test id is stable and renders once per sidebar state.
    semantic: "conversation.new",
    primary: "a[data-testid='create-new-chat-button']",
    fallbacks: ["a[aria-label='New chat']", "button:has-text('New chat')"],
    cardinality: "AT_LEAST_ONE",
    absence: "UI_CONTRACT_CHANGED",
    adapterVersion: CHATGPT_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    // Sidebar conversation links. Used only to reconcile a durable identity the
    // address bar failed to settle, by difference against a baseline captured
    // before submission -- never by matching ChatGPT's generated title, which
    // is not the prompt and cannot identify an execution.
    semantic: "history.entry",
    primary: "a[href^='/c/']",
    fallbacks: [],
    cardinality: "AT_LEAST_ONE",
    absence: "VALID_ABSENCE",
    adapterVersion: CHATGPT_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    semantic: "composer.visible",
    primary: "#prompt-textarea",
    fallbacks: ["[contenteditable='true'][data-testid*='composer']"],
    cardinality: "EXACTLY_ONE",
    absence: "UI_CONTRACT_CHANGED",
    adapterVersion: CHATGPT_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    // Absent while the composer is empty, so it cannot be confirmed without
    // arming a submission. Arming validates it before anything is clicked.
    semantic: "submit.button",
    primary: "#composer-submit-button",
    fallbacks: ["button[data-testid='send-button']", "button[aria-label*='Send']"],
    cardinality: "EXACTLY_ONE",
    expectedRole: "button",
    absence: "UI_CONTRACT_CHANGED",
    adapterVersion: CHATGPT_ADAPTER_VERSION,
    lastValidatedObservation: unconfirmed,
  },
  {
    semantic: "user.turn",
    primary: "[data-message-author-role='user']",
    fallbacks: [],
    cardinality: "AT_LEAST_ONE",
    absence: "VALID_ABSENCE",
    adapterVersion: CHATGPT_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    semantic: "answer.container",
    primary: "[data-message-author-role='assistant']",
    fallbacks: [],
    cardinality: "AT_LEAST_ONE",
    absence: "VALID_ABSENCE",
    adapterVersion: CHATGPT_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    // Only present while a response is generating, so it is not observable by a
    // read-only diagnostic.
    semantic: "generation.stop",
    primary: "button[data-testid='stop-button']",
    fallbacks: ["button[data-testid*='stop']", "button[aria-label*='Stop']"],
    cardinality: "AT_LEAST_ONE",
    expectedRole: "button",
    absence: "OPTIONAL",
    adapterVersion: CHATGPT_ADAPTER_VERSION,
    lastValidatedObservation: unconfirmed,
  },
  {
    // `copy-turn-action-button` renders once for the user turn and once for the
    // response; either proves the turn finished rendering its actions.
    semantic: "terminal.affordance",
    primary: "button[data-testid='copy-turn-action-button']",
    fallbacks: ["button[data-testid*='copy']", "button[aria-label*='Copy']"],
    cardinality: "AT_LEAST_ONE",
    expectedRole: "button",
    absence: "VALID_ABSENCE",
    adapterVersion: CHATGPT_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    // The pill itself is a `<span>` and carries no href; the URL lives on an
    // anchor nested inside it. Resolving the pill meant every citation read as
    // "no link", which made extraction UNKNOWN and stopped the completion
    // quorum from ever seeing the citation state settle. Resolve the anchor.
    semantic: "citation.pill",
    primary: "[data-testid='webpage-citation-pill'] a[href]",
    fallbacks: [],
    cardinality: "AT_LEAST_ONE",
    absence: "VALID_ABSENCE",
    adapterVersion: CHATGPT_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    // ChatGPT also renders inline source links in the answer body that never
    // become pills, so pills alone under-report what the answer actually cited.
    semantic: "citation.answer-link",
    primary: "[data-message-author-role='assistant'] a[href]",
    fallbacks: [],
    cardinality: "AT_LEAST_ONE",
    absence: "VALID_ABSENCE",
    adapterVersion: CHATGPT_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    // The third instance of the empty-live-region false positive, and the most
    // damaging: the completion observer treats a resolved response.error as an
    // error state on every poll, so a healthy conversation could never reach a
    // COMPLETE verdict. Fallbacks are text-scoped for the same reason as
    // security.warning.
    semantic: "response.error",
    primary: "[data-testid*='error']",
    fallbacks: [
      "[role='alert']:has-text('error')",
      "[role='alert']:has-text('something went wrong')",
      "[role='alert']:has-text('rate limit')",
    ],
    cardinality: "AT_LEAST_ONE",
    absence: "OPTIONAL",
    adapterVersion: CHATGPT_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    semantic: "conversation.scroller",
    primary: "main",
    fallbacks: ["[data-testid*='conversation']"],
    cardinality: "EXACTLY_ONE",
    absence: "UI_CONTRACT_CHANGED",
    adapterVersion: CHATGPT_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    semantic: "capture.navigation",
    primary: "nav",
    fallbacks: ["[data-testid*='sidebar']"],
    cardinality: "AT_LEAST_ONE",
    absence: "OPTIONAL",
    adapterVersion: CHATGPT_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
  {
    semantic: "capture.panel",
    primary: "[role='complementary']",
    fallbacks: ["[data-testid*='drawer']"],
    cardinality: "AT_LEAST_ONE",
    absence: "OPTIONAL",
    adapterVersion: CHATGPT_ADAPTER_VERSION,
    lastValidatedObservation: observation,
  },
];

export function createChatGPTSelectorRegistry(): SelectorRegistry {
  return new SelectorRegistry(entries);
}
