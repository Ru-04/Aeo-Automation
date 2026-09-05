export type CitationSettlement = "settling" | "present" | "absent" | "unknown";

export interface CompletionObservation {
  readonly observedAt: string;
  readonly answerHash: string;
  readonly answerLength: number;
  readonly scrollerHeight: number;
  readonly generationActive: boolean;
  /**
   * Whether the generation control was ever positively observed in this trace.
   *
   * The stop control's absence is not proof that generation finished -- it is
   * equally consistent with a renamed selector. Recording whether the signal was
   * ever seen keeps that distinction visible: a trace that never observed it is
   * weaker evidence, even when every other quorum member is satisfied. It is
   * reported, never used to justify submitting again.
   */
  readonly generationSignalObserved: boolean;
  readonly terminalAffordancePresent: boolean;
  readonly citationsState: CitationSettlement;
  readonly errorState?: string;
}

export type CompletionDecision = "COMPLETE" | "TIMEOUT" | "BLOCKED" | "REVIEW";

/**
 * `FULL` when every quorum member was positively observed at least once.
 * `DEGRADED_NO_GENERATION_SIGNAL` when the generation control was never seen,
 * so completion rested on stability and terminal signals alone.
 */
export type CompletionEvidenceStrength = "FULL" | "DEGRADED_NO_GENERATION_SIGNAL";

export interface CompletionTrace {
  readonly schemaVersion: "1";
  readonly policyVersion: string;
  readonly samples: readonly CompletionObservation[];
  readonly verdict: CompletionDecision;
  readonly reasons: readonly string[];
  readonly evidenceStrength: CompletionEvidenceStrength;
}

export interface CompletionPolicy {
  readonly version: string;
  readonly stablePollsRequired: number;
  readonly maximumPolls: number;
}

export interface CompletionObservationSource {
  next(): Promise<CompletionObservation | undefined>;
}
