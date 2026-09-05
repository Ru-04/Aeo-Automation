import assert from "node:assert/strict";
import test from "node:test";

import { CompletionObserver } from "../src/application/completion-observer.js";
import { InteractionStrategyRunner } from "../src/application/interaction-strategy-runner.js";
import type {
  CompletionObservation,
  CompletionObservationSource,
} from "../src/domain/completion.js";
import type { InteractionObservation, InteractionStrategy } from "../src/domain/interaction.js";

function observation(overrides: Partial<CompletionObservation> = {}): CompletionObservation {
  return {
    observedAt: "2026-08-25T00:00:00.000Z",
    answerHash: "answer-hash",
    answerLength: 120,
    scrollerHeight: 900,
    generationActive: false,
    generationSignalObserved: true,
    terminalAffordancePresent: true,
    citationsState: "present",
    ...overrides,
  };
}

function source(values: readonly CompletionObservation[]): CompletionObservationSource {
  let index = 0;
  return {
    next(): Promise<CompletionObservation | undefined> {
      const value = values[index];
      index += 1;
      return Promise.resolve(value);
    },
  };
}

const policy = { version: "completion-v1", stablePollsRequired: 2, maximumPolls: 3 } as const;

test("CompletionObserver emits a stable COMPLETE trace", async () => {
  const trace = await new CompletionObserver().observe(
    source([observation(), observation({ observedAt: "2026-08-25T00:00:01.000Z" })]),
    policy,
  );
  assert.equal(trace.verdict, "COMPLETE");
  assert.equal(trace.samples.length, 2);
  assert.equal(trace.reasons.includes("citation/source state settled"), true);
  assert.equal(Object.isFrozen(trace), true);
});

test("CompletionObserver reports timeout when the completion quorum never stabilizes", async () => {
  const trace = await new CompletionObserver().observe(
    source([
      observation({ answerHash: "one" }),
      observation({ answerHash: "two" }),
      observation({ answerHash: "three" }),
    ]),
    policy,
  );
  assert.equal(trace.verdict, "TIMEOUT");
});

test("CompletionObserver requires review when citation settlement remains unknown", async () => {
  const trace = await new CompletionObserver().observe(
    source([
      observation({ citationsState: "unknown" }),
      observation({ citationsState: "unknown" }),
    ]),
    policy,
  );
  assert.equal(trace.verdict, "REVIEW");
});

function strategy(
  id: string,
  value: InteractionObservation,
  calls: string[],
): InteractionStrategy<Record<string, never>> {
  return {
    id,
    execute(): Promise<InteractionObservation> {
      calls.push(id);
      return Promise.resolve(value);
    },
  };
}

const evidence = {
  observedAt: "2026-08-25T00:00:00.000Z",
  observationHash: "observation-hash",
  summary: "verified effect count",
} as const;

test("InteractionStrategyRunner changes strategy only after zero-effect evidence", async () => {
  const calls: string[] = [];
  const result = await new InteractionStrategyRunner().run(
    [
      strategy("first", { effect: "CONFIRMED_ZERO", evidence }, calls),
      strategy("second", { effect: "CONFIRMED_ONE", evidence }, calls),
    ],
    {},
  );
  assert.equal(result.status, "SUCCEEDED");
  assert.deepEqual(calls, ["first", "second"]);
});

test("InteractionStrategyRunner rejects blind retries and unknown UI conditions", async () => {
  const calls: string[] = [];
  const blind = await new InteractionStrategyRunner().run(
    [
      strategy("first", { effect: "CONFIRMED_ZERO" }, calls),
      strategy("second", { effect: "CONFIRMED_ONE", evidence }, calls),
    ],
    {},
  );
  assert.equal(blind.status, "UI_CONTRACT_CHANGED");
  assert.deepEqual(calls, ["first"]);

  const unknown = await new InteractionStrategyRunner().run(
    [strategy("unknown", { effect: "UNKNOWN", evidence }, [])],
    {},
  );
  assert.equal(unknown.status, "UI_CONTRACT_CHANGED");
});

test("InteractionStrategyRunner executes each named strategy at most once", async () => {
  const calls: string[] = [];
  await assert.rejects(
    new InteractionStrategyRunner().run(
      [
        strategy("same", { effect: "CONFIRMED_ZERO", evidence }, calls),
        strategy("same", { effect: "CONFIRMED_ONE", evidence }, calls),
      ],
      {},
    ),
    /Repeated interaction strategy/u,
  );
  assert.deepEqual(calls, ["same"]);
});

test("a missing generation signal degrades evidence without changing the verdict", async () => {
  // The stop control's absence is consistent with a finished answer *and* with a
  // renamed selector, so completion never rests on it alone: the quorum still
  // required stable text, a stable scroller, a terminal affordance and settled
  // citations. The trace records that the lifecycle was not fully observed.
  const samples = [
    observation({ generationSignalObserved: false }),
    observation({ generationSignalObserved: false }),
    observation({ generationSignalObserved: false }),
  ];
  const trace = await new CompletionObserver().observe(source(samples), {
    version: "test",
    stablePollsRequired: 2,
    maximumPolls: 3,
  });
  assert.equal(trace.verdict, "COMPLETE");
  assert.equal(trace.evidenceStrength, "DEGRADED_NO_GENERATION_SIGNAL");
  assert.ok(trace.reasons.some((reason) => reason.includes("evidence strength is degraded")));
});

test("an observed generation signal reports full evidence strength", async () => {
  const samples = [
    observation({ generationActive: true, generationSignalObserved: true, answerHash: "a" }),
    observation({ generationSignalObserved: false }),
    observation({ generationSignalObserved: false }),
  ];
  const trace = await new CompletionObserver().observe(source(samples), {
    version: "test",
    stablePollsRequired: 2,
    maximumPolls: 3,
  });
  assert.equal(trace.verdict, "COMPLETE");
  assert.equal(trace.evidenceStrength, "FULL");
});

test("a stop control that vanished mid-generation still fails the quorum on its own", async () => {
  // Generation inactive, but the answer is still growing and no terminal control
  // has appeared: exactly the HANDOFF.md 4.2 defect, where a capture was taken
  // while the answer had 549 of its eventual 3810 characters.
  const samples = [
    observation({ answerHash: "one", answerLength: 549, terminalAffordancePresent: false }),
    observation({ answerHash: "two", answerLength: 1800, terminalAffordancePresent: false }),
    observation({ answerHash: "three", answerLength: 3810, terminalAffordancePresent: false }),
  ];
  const trace = await new CompletionObserver().observe(source(samples), {
    version: "test",
    stablePollsRequired: 2,
    maximumPolls: 3,
  });
  assert.notEqual(trace.verdict, "COMPLETE");
});
