import { InteractionStrategyRunner } from "../../../application/interaction-strategy-runner.js";
import { sha256 } from "../../../security/canonical-json.js";
import type { SelectorRegistry } from "../../selector-registry.js";
import type { PerplexityDomPage } from "./dom.js";
import { isDurablePerplexityConversationUrl, resolveOne, resolveUserTurns } from "./helpers.js";
import type {
  ArmedSubmission,
  PerplexitySubmissionCapability,
  PerplexitySubmissionResult,
} from "./types.js";

interface RenderedShape {
  readonly renderedLength?: number;
  readonly approvedLength: number;
  readonly containsApprovedPrompt: boolean;
}
interface Effect {
  readonly effect: "CONFIRMED_ZERO" | "CONFIRMED_ONE" | "DUPLICATE" | "UNKNOWN";
  readonly turns: number;
  readonly url: string;
}
export class PerplexitySubmissionCapabilityService implements PerplexitySubmissionCapability {
  public constructor(
    private readonly selectors: SelectorRegistry,
    // 6s of observation budget. The previous 2s began the instant Enter was
    // pressed, while the page was still navigating to a brand-new thread, so a
    // real submission routinely outlasted its own observation window.
    private readonly polls = 24,
    private readonly intervalMs = 250,
  ) {}
  private lastShape: RenderedShape | undefined;
  public async submitExactlyOnce(
    page: PerplexityDomPage,
    armed: ArmedSubmission,
    exactPrompt: string,
  ): Promise<PerplexitySubmissionResult> {
    const composer = await resolveOne(this.selectors, page, "composer.visible");
    if (composer === undefined)
      return {
        status: "AMBIGUOUS_EFFECT",
        reason: "Perplexity composer is unavailable at submission",
      };
    let latest: Effect = { effect: "UNKNOWN", turns: armed.baselineUserTurnCount, url: page.url() };
    const runner = new InteractionStrategyRunner();
    const run = await runner.run(
      [
        {
          id: "perplexity-enter",
          execute: async () => {
            await composer.press("Enter");
            latest = await this.observe(page, armed.baselineUserTurnCount, exactPrompt);
            return this.observation(latest, "ENTER");
          },
        },
        {
          id: "perplexity-submit-button",
          execute: async () => {
            const button = await resolveOne(this.selectors, page, "submit.button");
            if (button === undefined) return { effect: "UNKNOWN" } as const;
            await button.click("JAVASCRIPT");
            latest = await this.observe(page, armed.baselineUserTurnCount, exactPrompt);
            return this.observation(latest, "SUBMIT_BUTTON");
          },
        },
      ],
      {},
    );
    if (run.status === "SUCCEEDED")
      return {
        status: "EXACTLY_ONE_EFFECT",
        userTurnCountAfter: latest.turns,
        conversationUrl: latest.url,
        strategy:
          run.attempts.at(-1)?.strategyId === "perplexity-submit-button"
            ? "SUBMIT_BUTTON"
            : "ENTER",
      };
    if (run.status === "DUPLICATE")
      return { status: "DUPLICATE_EFFECT", userTurnCountAfter: latest.turns };
    if (run.status === "FAILED_ZERO_EFFECT")
      return { status: "ZERO_EFFECT", strategy: "SUBMIT_BUTTON" };
    return {
      status: "AMBIGUOUS_EFFECT",
      reason: run.reason,
      diagnostics: {
        userTurnCountAfter: latest.turns,
        baselineUserTurnCount: armed.baselineUserTurnCount,
        conversationUrl: latest.url,
        durableUrl: isDurablePerplexityConversationUrl(latest.url),
        ...(this.lastShape ?? {}),
      },
    };
  }
  private async observe(
    page: PerplexityDomPage,
    baseline: number,
    exactPrompt: string,
  ): Promise<Effect> {
    let turns = await resolveUserTurns(this.selectors, page);
    // Keep polling while the count is unchanged OR still unknowable.
    //
    // The stamping ladder reports detection "broken" whenever thread content
    // exists but no question bubble does -- which is exactly the state a thread
    // passes through while it renders. The old condition required
    // `turns !== undefined`, so a single transient "broken" reading ended the
    // loop before it ran once and a good submission was reported UNKNOWN. This
    // is the same race the durable-URL poll below already guards against.
    //
    // Safety is unchanged: an exhausted budget still yields UNKNOWN, never zero.
    for (
      let poll = 1;
      poll < this.polls && (turns === undefined || turns.length === baseline);
      poll += 1
    ) {
      await page.wait(this.intervalMs);
      turns = await resolveUserTurns(this.selectors, page);
    }
    // Undefined means the user-turn contract could not be established. That is
    // not evidence of zero effect, so it must never license another strategy.
    if (turns === undefined) return { effect: "UNKNOWN", turns: baseline, url: page.url() };
    if (turns.length === baseline)
      return { effect: "CONFIRMED_ZERO", turns: turns.length, url: page.url() };
    if (turns.length > baseline + 1)
      return { effect: "DUPLICATE", turns: turns.length, url: page.url() };
    const last = turns.at(-1);
    // Containment on collapsed whitespace, matching the Gemini finding: the
    // platform renders the query inside an element that also carries its
    // control labels, so an `===` against the bare prompt never matches. The
    // count still had to move by exactly one from a verified baseline, so a
    // turn containing the approved prompt is a sound identity proof.
    const collapse = (value: string): string => value.replace(/\s+/gu, " ").trim();
    const renderedText = last === undefined ? undefined : collapse(await last.text());
    const approvedText = collapse(exactPrompt);
    const matches = renderedText !== undefined && renderedText.includes(approvedText);
    this.lastShape = {
      ...(renderedText === undefined ? {} : { renderedLength: renderedText.length }),
      approvedLength: approvedText.length,
      containsApprovedPrompt: matches,
    };
    // Perplexity assigns the durable /search/<uuid> URL asynchronously, after
    // the user turn has already rendered. Reading it once races that
    // assignment and turns a good submission into a review. Poll for it, and
    // only report ambiguity once the budget is genuinely exhausted.
    for (
      let poll = 0;
      poll < this.polls && !isDurablePerplexityConversationUrl(page.url());
      poll += 1
    ) {
      await page.wait(this.intervalMs);
    }
    const durable = isDurablePerplexityConversationUrl(page.url());
    return {
      effect: matches && durable ? "CONFIRMED_ONE" : "UNKNOWN",
      turns: turns.length,
      url: page.url(),
    };
  }
  private observation(effect: Effect, strategy: "ENTER" | "SUBMIT_BUTTON") {
    return {
      effect: effect.effect,
      ...(effect.effect === "UNKNOWN"
        ? {}
        : {
            evidence: {
              observedAt: new Date().toISOString(),
              observationHash: sha256(`${strategy}:${effect.url}:${String(effect.turns)}`),
              summary: `verified scoped user-turn effect after ${strategy}`,
            },
          }),
    } as const;
  }
}
