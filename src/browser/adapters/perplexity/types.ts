import type { Blocker } from "../../../domain/blockers.js";
import type { ModelPolicy } from "../../../domain/run-plan.js";
import type {
  CompletionObservationSource,
  CompletionPolicy,
  CompletionTrace,
} from "../../../domain/completion.js";
import type { SubmissionRecoveryResult } from "../../../domain/submission.js";
import type { PerplexityDomPage } from "./dom.js";

/**
 * Approved Perplexity configuration for one execution.
 *
 * `modelPolicy` decides whether the model must be verified at all. Under
 * `UNPINNED_FREE_TIER` the model menu is never opened: the account's free tier
 * exposes no selected-state marker and clicking a model opens an upgrade
 * dialog, so there is nothing to read and nothing safe to click.
 */
export interface PerplexityReadinessExpectation {
  readonly modelPolicy: ModelPolicy;
  /** Required under PINNED; ignored under UNPINNED_FREE_TIER. */
  readonly expectedModel?: string;
  readonly expectedMode: string;
}

/** How confidently the observed mode was established. */
export type ModeVerification = "POSITIVE_MARKER" | "LABEL_ONLY";

export interface PerplexityReadinessRecord {
  readonly modelPolicy: ModelPolicy;
  /** A verified model name, or the MODEL_STATE_UNKNOWN sentinel when unpinned. */
  readonly observedModel: string;
  readonly mode: string;
  readonly modeVerification: ModeVerification;
  /** Unpinned executions cannot guarantee the model is stable between runs. */
  readonly modelComparability: "VERIFIED" | "UNVERIFIED";
}

export type PerplexityReadinessResult =
  | ({
      readonly status: "READY";
      readonly visibleModel: string;
      readonly visibleMode: string;
    } & PerplexityReadinessRecord)
  | { readonly status: "BLOCKED"; readonly blocker: Blocker };

/** Recorded in place of a model name when the platform never states one. */
export const MODEL_STATE_UNKNOWN = "MODEL_STATE_UNKNOWN";
export interface ConversationIdentity {
  readonly conversationUrl: string;
  readonly baselineUserTurnCount: number;
}
export interface ArmedSubmission {
  readonly conversation: ConversationIdentity;
  readonly promptSha256: string;
  readonly baselineUserTurnCount: number;
  readonly strategy: "ENTER" | "SUBMIT_BUTTON";
}
export type PerplexitySubmissionResult =
  | {
      readonly status: "EXACTLY_ONE_EFFECT";
      readonly userTurnCountAfter: number;
      readonly conversationUrl: string;
      readonly strategy: "ENTER" | "SUBMIT_BUTTON";
    }
  | { readonly status: "ZERO_EFFECT"; readonly strategy: "ENTER" | "SUBMIT_BUTTON" }
  | { readonly status: "DUPLICATE_EFFECT"; readonly userTurnCountAfter: number }
  | {
      readonly status: "AMBIGUOUS_EFFECT";
      readonly reason: string;
      /**
       * Sanitized evidence for the path that stops a run. Shape and digests
       * only -- never page text. Without it an ambiguous submission recorded
       * nothing about what the adapter actually saw.
       */
      readonly diagnostics?: {
        readonly userTurnCountAfter: number;
        readonly baselineUserTurnCount: number;
        readonly conversationUrl: string;
        readonly durableUrl: boolean;
        readonly renderedLength?: number;
        readonly approvedLength?: number;
        readonly containsApprovedPrompt?: boolean;
      };
    };

export interface CitationOccurrence {
  readonly renderedIndex: number;
  readonly controlType: "INLINE" | "TRUSTED_MARKER" | "SOURCE_CARD" | "ANSWER_LINK";
  readonly title: string;
  readonly label: string;
  readonly href: string;
  readonly sourceCardIndex?: number;
  readonly answerAssociated: true;
}
export type CitationExtraction =
  | {
      readonly state: "PRESENT";
      readonly raw: readonly CitationOccurrence[];
      readonly deduplicated: readonly CitationOccurrence[];
      /**
       * Rendered answer prose, scoped to the answer container.
       *
       * Carried so columns H and I can be scored from the run's own artifact,
       * as the Gemini extraction already allows. Without it the provider order
       * had to be read off a screenshot by hand, which is not evidence a later
       * reviewer can re-derive.
       */
      readonly answerText?: string;
      readonly answerLength?: number;
    }
  | {
      readonly state: "ABSENT";
      readonly raw: readonly [];
      readonly deduplicated: readonly [];
      readonly answerText?: string;
      readonly answerLength?: number;
    }
  | {
      readonly state: "UNKNOWN";
      readonly raw: readonly [];
      readonly deduplicated: readonly [];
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

export interface PerplexityReadinessProbe {
  assertReady(
    page: PerplexityDomPage,
    expectation: PerplexityReadinessExpectation,
  ): Promise<PerplexityReadinessResult>;
}
export interface PerplexityConversationDriver {
  startFreshConversation(page: PerplexityDomPage): Promise<ConversationIdentity>;
  reconcileArmedSubmission(
    page: PerplexityDomPage,
    armed: ArmedSubmission,
    exactPrompt: string,
  ): Promise<SubmissionRecoveryResult>;
}
export interface PerplexityPromptComposer {
  enterAndVerifyPrompt(page: PerplexityDomPage, exactPrompt: string): Promise<void>;
}
export interface PerplexitySubmissionCapability {
  submitExactlyOnce(
    page: PerplexityDomPage,
    armed: ArmedSubmission,
    exactPrompt: string,
  ): Promise<PerplexitySubmissionResult>;
}
export interface PerplexityCompletionCapability {
  observationSource(page: PerplexityDomPage): CompletionObservationSource;
  observe(page: PerplexityDomPage, policy: CompletionPolicy): Promise<CompletionTrace>;
}
export interface PerplexityCitationExtractor {
  extract(page: PerplexityDomPage, answerComplete?: boolean): Promise<CitationExtraction>;
}
export interface PerplexityCaptureLayoutStrategy {
  prepareForCapture(page: PerplexityDomPage): Promise<CaptureRestoreHandle>;
}
