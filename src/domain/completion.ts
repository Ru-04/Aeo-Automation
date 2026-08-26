export type CitationSettlement = "settling" | "present" | "absent" | "unknown";

export interface CompletionObservation {
  readonly observedAt: string;
  readonly answerHash: string;
  readonly answerLength: number;
  readonly scrollerHeight: number;
  readonly generationActive: boolean;
  readonly terminalAffordancePresent: boolean;
  readonly citationsState: CitationSettlement;
  readonly errorState?: string;
}

export type CompletionDecision = "COMPLETE" | "TIMEOUT" | "BLOCKED" | "REVIEW";

export interface CompletionTrace {
  readonly schemaVersion: "1";
  readonly policyVersion: string;
  readonly samples: readonly CompletionObservation[];
  readonly verdict: CompletionDecision;
  readonly reasons: readonly string[];
}

export interface CompletionPolicy {
  readonly version: string;
  readonly stablePollsRequired: number;
  readonly maximumPolls: number;
}

export interface CompletionObservationSource {
  next(): Promise<CompletionObservation | undefined>;
}
