import { CompletionObserver } from "../../../application/completion-observer.js";
import type {
  CompletionObservation,
  CompletionObservationSource,
  CompletionPolicy,
  CompletionTrace,
} from "../../../domain/completion.js";
import { sha256 } from "../../../security/canonical-json.js";
import type { SelectorRegistry } from "../../selector-registry.js";
import type { PerplexityDomPage } from "./dom.js";
import { resolveAll, resolveOne } from "./helpers.js";
import type { PerplexityCompletionCapability } from "./types.js";

export class PerplexityCompletionCapabilityService implements PerplexityCompletionCapability {
  public constructor(
    private readonly selectors: SelectorRegistry,
    private readonly pollIntervalMs = 1000,
  ) {
    if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 0) {
      throw new Error("pollIntervalMs must be non-negative");
    }
  }

  /**
   * Paces the completion poll, as the ChatGPT source already does.
   *
   * Without a wait, `next()` returned as fast as the DOM queries resolved, so a
   * 60-poll budget was spent in seconds. The trace showed the consequence
   * exactly: sixty samples in which the answer grew from 262 to 4038 characters
   * while generation was still active and the terminal control had not yet
   * rendered. The quorum was not wrong -- it was never given time to be met.
   */
  public observationSource(page: PerplexityDomPage): CompletionObservationSource {
    let sampled = false;
    return {
      next: async () => {
        if (sampled && this.pollIntervalMs > 0) await page.wait(this.pollIntervalMs);
        sampled = true;
        return this.observeOnce(page);
      },
    };
  }
  public observe(page: PerplexityDomPage, policy: CompletionPolicy): Promise<CompletionTrace> {
    return new CompletionObserver().observe(this.observationSource(page), policy);
  }
  private async observeOnce(page: PerplexityDomPage): Promise<CompletionObservation> {
    const observedAt = new Date().toISOString();
    if ((await resolveAll(this.selectors, page, "response.retry"))?.length)
      return {
        observedAt,
        answerHash: sha256(""),
        answerLength: 0,
        scrollerHeight: 0,
        generationActive: false,
        generationSignalObserved: false,
        terminalAffordancePresent: false,
        citationsState: "unknown",
        errorState: "Perplexity displayed a retry or response error control",
      };
    const answer = await resolveOne(this.selectors, page, "answer.container");
    const scroller = await resolveOne(this.selectors, page, "conversation.scroller");
    if (answer === undefined || scroller === undefined)
      return {
        observedAt,
        answerHash: sha256(""),
        answerLength: 0,
        scrollerHeight: 0,
        generationActive: false,
        generationSignalObserved: false,
        terminalAffordancePresent: false,
        citationsState: "settling",
      };
    // The answer boundary is a bounded subtree, so this text is the answer
    // alone. It previously covered all of <main>, which folded the prompt,
    // the sources pane and the composer into the stability hash.
    const text = (await answer.text()).trim();
    const sources = await resolveAll(this.selectors, page, "sources.expand");
    const links = await resolveAll(this.selectors, page, "citation.inline");
    // Absence of the stop control is not proof that generation finished, so the
    // observation records whether the signal was seen at all, separately from
    // what it currently reads.
    const generationActive = Boolean(
      (await resolveAll(this.selectors, page, "generation.stop"))?.length,
    );
    return {
      observedAt,
      answerHash: sha256(text),
      answerLength: text.length,
      scrollerHeight: await scroller.scrollHeight(),
      generationActive,
      generationSignalObserved: generationActive,
      terminalAffordancePresent: Boolean(
        (await resolveAll(this.selectors, page, "terminal.copy"))?.length,
      ),
      citationsState:
        sources === undefined || links === undefined
          ? "unknown"
          : sources.length || links.length
            ? "present"
            : text.length
              ? "absent"
              : "settling",
    };
  }
}
