import { InteractionStrategyRunner } from "../../../application/interaction-strategy-runner.js";
import { sha256 } from "../../../security/canonical-json.js";
import type { SelectorRegistry } from "../../selector-registry.js";
import { resolveOne, userTurns } from "./helpers.js";
import { describeControl } from "./observation.js";
import type { ChatGPTDomPage } from "./dom.js";
import type {
  ArmedSubmission,
  ChatGPTSubmissionCapability,
  ChatGPTSubmissionResult,
} from "./types.js";

interface SubmissionEvidence {
  readonly effect: "CONFIRMED_ZERO" | "CONFIRMED_ONE" | "DUPLICATE" | "UNKNOWN";
  readonly renderedPromptMatches?: boolean;
  readonly userTurnCountAfter: number;
}

export class ChatGPTSubmissionCapabilityService implements ChatGPTSubmissionCapability {
  public constructor(
    private readonly selectors: SelectorRegistry,
    private readonly postSubmitPolls = 3,
    private readonly postSubmitPollIntervalMs = 100,
  ) {
    if (!Number.isInteger(postSubmitPolls) || postSubmitPolls < 1) {
      throw new Error("postSubmitPolls must be at least one");
    }
    if (!Number.isInteger(postSubmitPollIntervalMs) || postSubmitPollIntervalMs < 0) {
      throw new Error("postSubmitPollIntervalMs must be non-negative");
    }
  }

  public async submitExactlyOnce(
    page: ChatGPTDomPage,
    armed: ArmedSubmission,
    exactPrompt: string,
  ): Promise<ChatGPTSubmissionResult> {
    // Described before it is used, so the record reflects the control that was
    // actually clicked rather than whatever the page holds afterwards.
    const control = await describeControl(this.selectors, page, "submit.button");
    const button = await resolveOne(this.selectors, page, "submit.button");
    if (button === undefined) {
      return { status: "AMBIGUOUS", reason: "ChatGPT submit button could not be validated" };
    }
    if (
      (await button.attribute("disabled")) !== undefined ||
      (await button.attribute("aria-disabled")) === "true"
    ) {
      return { status: "AMBIGUOUS", reason: "ChatGPT submit button is disabled" };
    }
    const baseline = armed.baselineUserTurnCount;
    let latest: SubmissionEvidence = {
      effect: "UNKNOWN",
      userTurnCountAfter: baseline,
    };
    const runner = new InteractionStrategyRunner();
    const run = await runner.run(
      [
        {
          id: "chatgpt-javascript-submit",
          execute: async () => {
            await button.click("JAVASCRIPT");
            latest = await this.observeEffect(page, baseline, exactPrompt);
            return this.interactionObservation(latest, "JAVASCRIPT_CLICK");
          },
        },
        {
          id: "chatgpt-locator-submit-fallback",
          execute: async () => {
            await button.click("LOCATOR");
            latest = await this.observeEffect(page, baseline, exactPrompt);
            return this.interactionObservation(latest, "LOCATOR_CLICK");
          },
        },
      ],
      {},
    );
    if (run.status === "SUCCEEDED") {
      const strategy =
        run.attempts.at(-1)?.strategyId === "chatgpt-locator-submit-fallback"
          ? "LOCATOR_CLICK"
          : "JAVASCRIPT_CLICK";
      return {
        status: "SUBMITTED",
        userTurnCountAfter: latest.userTurnCountAfter,
        strategy,
        control,
      };
    }
    if (run.status === "DUPLICATE") {
      return { status: "DUPLICATE", userTurnCountAfter: latest.userTurnCountAfter };
    }
    if (run.status === "FAILED_ZERO_EFFECT") {
      return { status: "ZERO_EFFECT", strategy: "LOCATOR_CLICK" };
    }
    return {
      status: "AMBIGUOUS",
      reason: run.reason,
    };
  }

  private async observeEffect(
    page: ChatGPTDomPage,
    baseline: number,
    exactPrompt: string,
  ): Promise<SubmissionEvidence> {
    let turns = await userTurns(this.selectors, page);
    for (
      let poll = 1;
      turns !== undefined && turns.length === baseline && poll < this.postSubmitPolls;
      poll += 1
    ) {
      await page.wait(this.postSubmitPollIntervalMs);
      turns = await userTurns(this.selectors, page);
    }
    if (turns === undefined) return { effect: "UNKNOWN", userTurnCountAfter: baseline };
    if (turns.length === baseline)
      return { effect: "CONFIRMED_ZERO", userTurnCountAfter: turns.length };
    if (turns.length > baseline + 1)
      return { effect: "DUPLICATE", userTurnCountAfter: turns.length };
    const rendered = turns.at(-1);
    if (rendered === undefined) return { effect: "UNKNOWN", userTurnCountAfter: turns.length };
    const renderedPromptMatches = (await rendered.text()) === exactPrompt;
    return {
      effect: renderedPromptMatches ? "CONFIRMED_ONE" : "UNKNOWN",
      renderedPromptMatches,
      userTurnCountAfter: turns.length,
    };
  }

  private interactionObservation(
    effect: SubmissionEvidence,
    strategy: "JAVASCRIPT_CLICK" | "LOCATOR_CLICK",
  ) {
    return {
      effect: effect.effect,
      evidence: {
        observedAt: new Date().toISOString(),
        observationHash: sha256(`${strategy}:${String(effect.userTurnCountAfter)}`),
        summary: `verified user-turn count after ${strategy}`,
      },
    } as const;
  }
}
