export interface StrategyEvidence {
  readonly observedAt: string;
  readonly observationHash: string;
  readonly summary: string;
}

export type InteractionEffect = "CONFIRMED_ZERO" | "CONFIRMED_ONE" | "DUPLICATE" | "UNKNOWN";

export interface InteractionObservation {
  readonly effect: InteractionEffect;
  readonly evidence?: StrategyEvidence;
}

export interface InteractionStrategy<TContext> {
  readonly id: string;
  execute(context: TContext): Promise<InteractionObservation>;
}

export interface InteractionAttempt {
  readonly strategyId: string;
  readonly observation: InteractionObservation;
}

export type InteractionRunResult =
  | { readonly status: "SUCCEEDED"; readonly attempts: readonly InteractionAttempt[] }
  | {
      readonly status: "FAILED_ZERO_EFFECT" | "DUPLICATE" | "UI_CONTRACT_CHANGED";
      readonly attempts: readonly InteractionAttempt[];
      readonly reason: string;
    };
