import type { Blocker } from "../../../domain/blockers.js";
import type { ModelPolicy } from "../../../domain/run-plan.js";
import type {
  CompletionObservationSource,
  CompletionPolicy,
  CompletionTrace,
} from "../../../domain/completion.js";
import type { SubmissionRecoveryResult } from "../../../domain/submission.js";
import type { ChatGPTDomPage } from "./dom.js";
import type { SanitizedControlObservation, StreamingLifecycleObservation } from "./observation.js";

export interface ChatGPTReadinessExpectation {
  readonly expectedModel: string;
  readonly expectedMode: string;
  /**
   * Defaults to PINNED at the plan layer. `UNPINNED_FREE_TIER` is an explicit,
   * recorded operator decision that the model is neither pinned nor verified,
   * taken because this account displays no model version at all.
   */
  readonly modelPolicy?: ModelPolicy;
}

/** `visibleMode` is absent under an unpinned policy: nothing was observed. */
export type ChatGPTReadinessResult =
  | { readonly status: "READY"; readonly visibleMode?: string }
  | { readonly status: "BLOCKED"; readonly blocker: Blocker };

export interface ConversationIdentity {
  readonly conversationUrl: string;
  readonly baselineUserTurnCount: number;
  /**
   * Conversation links present before submission.
   *
   * The durable identity is reconciled by difference against this set. Matching
   * on ChatGPT's generated conversation title cannot work: the title is a
   * summary the model writes, not the prompt, so it identifies nothing.
   */
  readonly historyBaseline: readonly string[];
}

/**
 * How confidently the conversation's durable address was established.
 *
 * A fresh ChatGPT conversation has no durable identity: it lives at
 * `https://chatgpt.com/` until the first submission, after which the client
 * rewrites the URL. That rewrite is not immediate, and it passes through an
 * optimistic client-side identifier of the form `/c/WEB:<uuid>` which resolves
 * to an empty conversation -- recording it would point at nothing.
 */
export type DurableIdentityState =
  | "DURABLE_IDENTITY_CONFIRMED"
  | "DURABLE_IDENTITY_RECOVERED"
  | "DURABLE_IDENTITY_UNRESOLVED"
  | "DURABLE_IDENTITY_AMBIGUOUS";

/**
 * `conversationUrl` is present only when the identity was confirmed or
 * recovered. An unresolved or ambiguous identity reports no URL at all rather
 * than a plausible-looking guess: a wrong durable identity is worse than a
 * missing one, because everything downstream would trust it.
 */
export interface DurableConversationIdentity {
  readonly state: DurableIdentityState;
  readonly conversationUrl?: string;
  readonly conversationId?: string;
  readonly polls: number;
  readonly reason: string;
  /** New conversation links observed since the pre-submission baseline. */
  readonly candidatesConsidered: number;
}

export interface ArmedSubmission {
  readonly conversation: ConversationIdentity;
  readonly promptSha256: string;
  readonly baselineUserTurnCount: number;
  readonly strategy: "JAVASCRIPT_CLICK" | "LOCATOR_CLICK";
}

export type ChatGPTSubmissionResult =
  | {
      readonly status: "SUBMITTED";
      readonly userTurnCountAfter: number;
      readonly strategy: "JAVASCRIPT_CLICK" | "LOCATOR_CLICK";
      /** Sanitized record of which submit control tier actually resolved. */
      readonly control: SanitizedControlObservation;
    }
  | { readonly status: "ZERO_EFFECT"; readonly strategy: "JAVASCRIPT_CLICK" | "LOCATOR_CLICK" }
  | { readonly status: "DUPLICATE"; readonly userTurnCountAfter: number }
  | { readonly status: "AMBIGUOUS"; readonly reason: string };

export interface CitationLink {
  readonly href: string;
  readonly label: string;
}

export type CitationExtraction =
  | {
      readonly state: "PRESENT";
      readonly links: readonly CitationLink[];
      readonly answerText: string;
    }
  | { readonly state: "ABSENT"; readonly links: readonly []; readonly answerText: string }
  | {
      readonly state: "UNKNOWN";
      readonly links: readonly [];
      readonly answerText: string;
      readonly reason: string;
    };

export interface CaptureMutationObservation {
  readonly semantic: string;
  readonly originalStyle?: string;
  readonly appliedStyle?: string;
}

export interface RestoreVerification {
  readonly restored: boolean;
  readonly failures: readonly string[];
}

export interface CaptureRestoreHandle {
  readonly mutations: readonly CaptureMutationObservation[];
  readonly preparationFindings: readonly string[];
  restore(): Promise<RestoreVerification>;
}

export interface ChatGPTReadinessProbe {
  assertReady(
    page: ChatGPTDomPage,
    expectation: ChatGPTReadinessExpectation,
  ): Promise<ChatGPTReadinessResult>;
}

export interface ChatGPTConversationDriver {
  open(page: ChatGPTDomPage): Promise<void>;
  startFreshConversation(page: ChatGPTDomPage): Promise<ConversationIdentity>;
  /**
   * Establishes the post-submission `/c/<id>` address. Never fabricates one and
   * never submits: recovery only reads existing conversations.
   */
  awaitDurableIdentity(
    page: ChatGPTDomPage,
    conversation: ConversationIdentity,
    exactPrompt: string,
  ): Promise<DurableConversationIdentity>;
  reconcileArmedSubmission(
    page: ChatGPTDomPage,
    armed: ArmedSubmission,
    exactPrompt: string,
  ): Promise<SubmissionRecoveryResult>;
}

export interface ChatGPTPromptComposer {
  enterAndVerifyPrompt(page: ChatGPTDomPage, exactPrompt: string): Promise<void>;
}

export interface ChatGPTSubmissionCapability {
  submitExactlyOnce(
    page: ChatGPTDomPage,
    armed: ArmedSubmission,
    exactPrompt: string,
  ): Promise<ChatGPTSubmissionResult>;
}

export interface ChatGPTCompletionObservationResult {
  readonly trace: CompletionTrace;
  /** Sanitized selector evidence gathered while the answer settled. */
  readonly lifecycle: StreamingLifecycleObservation;
}

export interface ChatGPTCompletionCapability {
  observationSource(page: ChatGPTDomPage): CompletionObservationSource;
  observe(page: ChatGPTDomPage, policy: CompletionPolicy): Promise<CompletionTrace>;
  /** Observes completion and records which streaming controls were seen. */
  observeWithLifecycle(
    page: ChatGPTDomPage,
    policy: CompletionPolicy,
  ): Promise<ChatGPTCompletionObservationResult>;
}

export interface ChatGPTCitationExtractor {
  extract(page: ChatGPTDomPage): Promise<CitationExtraction>;
}

export interface ChatGPTCaptureLayoutStrategy {
  prepareForCapture(page: ChatGPTDomPage): Promise<CaptureRestoreHandle>;
}

/**
 * DOM-side evidence observations taken while the capture layout is applied.
 *
 * These are the semantic half of capture validation: the decoded PNG proves the
 * image is a real, complete, non-blank render, while these prove the image
 * actually contains the prompt, the whole answer and a terminal affordance.
 * Both halves are required (HANDOFF.md section 7).
 */
export interface CaptureRegionObservations {
  readonly documentHeight: number;
  readonly viewportHeight: number;
  readonly measuredConversationHeight: number;
  readonly promptWithinBounds: boolean;
  readonly answerStartWithinBounds: boolean;
  readonly answerEndWithinBounds: boolean;
  readonly terminalAffordanceWithinBounds: boolean;
}
