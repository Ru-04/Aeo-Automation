import type {
  InteractionAttempt,
  InteractionRunResult,
  InteractionStrategy,
} from "../domain/interaction.js";
import { immutableClone } from "../security/immutable.js";

export class InteractionStrategyRunner {
  public async run<TContext>(
    strategies: readonly InteractionStrategy<TContext>[],
    context: TContext,
  ): Promise<InteractionRunResult> {
    if (strategies.length === 0) throw new Error("At least one interaction strategy is required");
    const ids = new Set<string>();
    const attempts: InteractionAttempt[] = [];
    for (const strategy of strategies) {
      if (ids.has(strategy.id)) throw new Error(`Repeated interaction strategy: ${strategy.id}`);
      ids.add(strategy.id);
      const observation = await strategy.execute(context);
      attempts.push({ strategyId: strategy.id, observation: immutableClone(observation) });
      if (observation.effect === "CONFIRMED_ONE") {
        if (observation.evidence === undefined) {
          return this.failure(
            "UI_CONTRACT_CHANGED",
            attempts,
            "success lacks observation evidence",
          );
        }
        return immutableClone({ status: "SUCCEEDED", attempts });
      }
      if (observation.effect === "DUPLICATE") {
        return this.failure("DUPLICATE", attempts, "interaction produced duplicate effects");
      }
      if (observation.effect === "UNKNOWN") {
        return this.failure("UI_CONTRACT_CHANGED", attempts, "interaction effect is unknown");
      }
      if (observation.evidence === undefined) {
        return this.failure(
          "UI_CONTRACT_CHANGED",
          attempts,
          "strategy change requires confirmed zero-effect evidence",
        );
      }
    }
    return this.failure("FAILED_ZERO_EFFECT", attempts, "all strategies proved zero effect");
  }

  private failure(
    status: "FAILED_ZERO_EFFECT" | "DUPLICATE" | "UI_CONTRACT_CHANGED",
    attempts: readonly InteractionAttempt[],
    reason: string,
  ): InteractionRunResult {
    return immutableClone({ status, attempts, reason });
  }
}
