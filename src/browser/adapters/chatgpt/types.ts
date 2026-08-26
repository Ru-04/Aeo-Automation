import type { Blocker } from "../../../domain/blockers.js";
import type {
  CompletionObservationSource,
  CompletionPolicy,
  CompletionTrace,
} from "../../../domain/completion.js";
import type { SubmissionRecoveryResult } from "../../../domain/submission.js";
import type { ChatGPTDomPage } from "./dom.js";

export interface ChatGPTReadinessExpectation {
  readonly expectedModel: string;
  readonly expectedMode: string;
}

export type ChatGPTReadinessResult =
  | { readonly status: "READY"; readonly visibleMode: string }
  | { readonly status: "BLOCKED"; readonly blocker: Blocker };

export interface ConversationIdentity {
  readonly conversationUrl: string;
  readonly baselineUserTurnCount: number;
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
    }
  | { readonly status: "ZERO_EFFECT"; readonly strategy: "JAVASCRIPT_CLICK" | "LOCATOR_CLICK" }
  | { readonly status: "DUPLICATE"; readonly userTurnCountAfter: number }
  | { readonly status: "AMBIGUOUS"; readonly reason: string };

export interface CitationLink {
  readonly href: string;
  readonly label: string;
}

export type CitationExtraction =
  | { readonly state: "PRESENT"; readonly links: readonly CitationLink[] }
  | { readonly state: "ABSENT"; readonly links: readonly [] }
  | { readonly state: "UNKNOWN"; readonly links: readonly []; readonly reason: string };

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

export interface ChatGPTCompletionCapability {
  observationSource(page: ChatGPTDomPage): CompletionObservationSource;
  observe(page: ChatGPTDomPage, policy: CompletionPolicy): Promise<CompletionTrace>;
}

export interface ChatGPTCitationExtractor {
  extract(page: ChatGPTDomPage): Promise<CitationExtraction>;
}

export interface ChatGPTCaptureLayoutStrategy {
  prepareForCapture(page: ChatGPTDomPage): Promise<CaptureRestoreHandle>;
}
