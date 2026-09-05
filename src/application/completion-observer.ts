import type {
  CompletionObservation,
  CompletionObservationSource,
  CompletionPolicy,
  CompletionTrace,
} from "../domain/completion.js";
import { immutableClone } from "../security/immutable.js";

function isStable(previous: CompletionObservation, current: CompletionObservation): boolean {
  return (
    previous.answerHash === current.answerHash &&
    previous.answerLength === current.answerLength &&
    previous.scrollerHeight === current.scrollerHeight
  );
}

function settled(observation: CompletionObservation): boolean {
  return observation.citationsState === "present" || observation.citationsState === "absent";
}

export class CompletionObserver {
  public async observe(
    source: CompletionObservationSource,
    policy: CompletionPolicy,
  ): Promise<CompletionTrace> {
    if (policy.stablePollsRequired < 2) throw new Error("stablePollsRequired must be >= 2");
    if (policy.maximumPolls < policy.stablePollsRequired) {
      throw new Error("maximumPolls must be >= stablePollsRequired");
    }
    const observations: CompletionObservation[] = [];
    let stableCount = 0;
    for (let index = 0; index < policy.maximumPolls; index += 1) {
      const observation = await source.next();
      if (observation === undefined) break;
      observations.push(immutableClone(observation));
      if (observation.errorState !== undefined) {
        return this.trace(policy, observations, "BLOCKED", [observation.errorState]);
      }
      const previous = observations.at(-2);
      stableCount = previous !== undefined && isStable(previous, observation) ? stableCount + 1 : 1;
      if (
        stableCount >= policy.stablePollsRequired &&
        !observation.generationActive &&
        observation.terminalAffordancePresent &&
        settled(observation)
      ) {
        return this.trace(policy, observations, "COMPLETE", [
          "answer and scroller stable",
          "generation inactive",
          "terminal affordance present",
          "citation/source state settled",
        ]);
      }
    }
    const last = observations.at(-1);
    if (last?.citationsState === "unknown") {
      return this.trace(policy, observations, "REVIEW", ["citation/source settlement is unknown"]);
    }
    return this.trace(policy, observations, "TIMEOUT", ["completion quorum was not reached"]);
  }

  private trace(
    policy: CompletionPolicy,
    observations: readonly CompletionObservation[],
    verdict: CompletionTrace["verdict"],
    reasons: readonly string[],
  ): CompletionTrace {
    // Completion never rests on the stop control's absence alone: the quorum
    // also requires stable text, a stable scroller, a terminal affordance and a
    // settled citation state. When the control was never observed at all the
    // verdict still stands on those, but the trace says so rather than implying
    // the generation lifecycle was watched end to end.
    const generationSignalObserved = observations.some(
      (observation) => observation.generationSignalObserved,
    );
    return immutableClone({
      schemaVersion: "1",
      policyVersion: policy.version,
      samples: observations,
      verdict,
      reasons: generationSignalObserved
        ? reasons
        : [...reasons, "generation control was never observed; evidence strength is degraded"],
      evidenceStrength: generationSignalObserved ? "FULL" : "DEGRADED_NO_GENERATION_SIGNAL",
    });
  }
}
