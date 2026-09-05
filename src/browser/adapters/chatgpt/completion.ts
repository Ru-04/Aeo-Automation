import { CompletionObserver } from "../../../application/completion-observer.js";
import type {
  CompletionObservation,
  CompletionObservationSource,
  CompletionPolicy,
  CompletionTrace,
} from "../../../domain/completion.js";
import { sha256 } from "../../../security/canonical-json.js";
import type { SelectorRegistry } from "../../selector-registry.js";
import type { ChatGPTDomElement, ChatGPTDomPage } from "./dom.js";
import { describeControl } from "./observation.js";
import type {
  CompletionTransition,
  SanitizedControlObservation,
  StreamingLifecycleObservation,
} from "./observation.js";
import type {
  ChatGPTCitationExtractor,
  ChatGPTCompletionCapability,
  ChatGPTCompletionObservationResult,
} from "./types.js";

/**
 * Accumulates sanitized streaming evidence across one completion observation.
 *
 * Kept per-observation rather than per-service so evidence from one execution
 * can never bleed into another's record.
 */
class StreamingLifecycleRecorder {
  private polls = 0;
  private firstGenerating: number | undefined;
  private lastGenerating: number | undefined;
  private firstTerminal: number | undefined;
  private generationControl: SanitizedControlObservation | undefined;
  private terminalControl: SanitizedControlObservation | undefined;

  public record(
    generationActive: boolean,
    terminalPresent: boolean,
    generation: SanitizedControlObservation,
    terminal: SanitizedControlObservation,
  ): void {
    this.polls += 1;
    if (generationActive) {
      this.firstGenerating ??= this.polls;
      this.lastGenerating = this.polls;
      // Captured the first time it is genuinely active, which is the only
      // moment the control can be described at all.
      this.generationControl ??= generation;
    }
    if (terminalPresent) {
      this.firstTerminal ??= this.polls;
      this.terminalControl ??= terminal;
    }
  }

  private transition(): CompletionTransition {
    const generating = this.firstGenerating !== undefined;
    const terminal = this.firstTerminal !== undefined;
    if (!terminal) return generating ? "NEVER_TERMINAL" : "UNKNOWN";
    if (!generating) return "TERMINAL_WITHOUT_GENERATING";
    // A terminal control that appeared only while generation was still active
    // has not evidenced a transition.
    return (this.firstTerminal ?? 0) >= (this.lastGenerating ?? 0)
      ? "GENERATING_TO_TERMINAL"
      : "UNKNOWN";
  }

  public snapshot(): StreamingLifecycleObservation {
    return Object.freeze({
      generationControlEverAppeared: this.firstGenerating !== undefined,
      ...(this.firstGenerating === undefined ? {} : { firstGeneratingPoll: this.firstGenerating }),
      ...(this.lastGenerating === undefined ? {} : { lastGeneratingPoll: this.lastGenerating }),
      terminalControlEverAppeared: this.firstTerminal !== undefined,
      ...(this.firstTerminal === undefined ? {} : { firstTerminalPoll: this.firstTerminal }),
      pollsObserved: this.polls,
      transition: this.transition(),
      ...(this.generationControl === undefined
        ? {}
        : { generationControl: this.generationControl }),
      ...(this.terminalControl === undefined ? {} : { terminalControl: this.terminalControl }),
    });
  }
}

async function textOfLast(elements: readonly ChatGPTDomElement[]): Promise<string> {
  const last = elements.at(-1);
  return last === undefined ? "" : last.text();
}

export class ChatGPTCompletionCapabilityService implements ChatGPTCompletionCapability {
  public constructor(
    private readonly selectors: SelectorRegistry,
    private readonly citations: ChatGPTCitationExtractor,
    private readonly pollIntervalMs = 1000,
  ) {
    if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 0) {
      throw new Error("pollIntervalMs must be non-negative");
    }
  }

  /**
   * Paces the poll loop.
   *
   * The observer itself does not sleep between samples, so without pacing here
   * `maximumPolls` would count DOM round-trips rather than elapsed time, and
   * "text stable across N polls" could be satisfied within a few milliseconds
   * mid-generation -- the exact defect HANDOFF.md section 4.2 records, where a
   * capture was taken while the answer still had 549 of its eventual 3810
   * characters. Spacing the samples makes stability mean stability over time,
   * and makes the policy's poll budget a predictable duration.
   */
  public observationSource(page: ChatGPTDomPage): CompletionObservationSource {
    let sampled = false;
    return {
      next: async () => {
        if (sampled && this.pollIntervalMs > 0) await page.wait(this.pollIntervalMs);
        sampled = true;
        return this.observeOnce(page);
      },
    };
  }

  public observe(page: ChatGPTDomPage, policy: CompletionPolicy): Promise<CompletionTrace> {
    return new CompletionObserver().observe(this.observationSource(page), policy);
  }

  /**
   * Observes completion while recording which streaming controls appeared.
   *
   * `submit.button` and `generation.stop` carry `unconfirmed` provenance in the
   * selector manifest because neither can be seen by a read-only diagnostic.
   * This is how a supervised execution earns them their evidence, without
   * reading any page content.
   */
  public async observeWithLifecycle(
    page: ChatGPTDomPage,
    policy: CompletionPolicy,
  ): Promise<ChatGPTCompletionObservationResult> {
    const recorder = new StreamingLifecycleRecorder();
    let sampled = false;
    const trace = await new CompletionObserver().observe(
      {
        next: async () => {
          if (sampled && this.pollIntervalMs > 0) await page.wait(this.pollIntervalMs);
          sampled = true;
          const observation = await this.observeOnce(page);
          recorder.record(
            observation.generationActive,
            observation.terminalAffordancePresent,
            await describeControl(this.selectors, page, "generation.stop"),
            await describeControl(this.selectors, page, "terminal.affordance"),
          );
          return observation;
        },
      },
      policy,
    );
    return { trace, lifecycle: recorder.snapshot() };
  }

  private async observeOnce(page: ChatGPTDomPage): Promise<CompletionObservation> {
    const observedAt = new Date().toISOString();
    const error = await this.selectors.resolve(page, "response.error");
    if (error.status === "RESOLVED") {
      return {
        observedAt,
        answerHash: sha256(""),
        answerLength: 0,
        scrollerHeight: 0,
        generationActive: false,
        generationSignalObserved: false,
        terminalAffordancePresent: false,
        citationsState: "unknown",
        errorState: "ChatGPT response error control is visible",
      };
    }
    const answers = await this.selectors.resolve<ChatGPTDomElement>(page, "answer.container");
    if (answers.status !== "RESOLVED") {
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
    }
    const answer = await textOfLast(answers.value.candidates);
    const stop = await this.selectors.resolve(page, "generation.stop");
    const terminal = await this.selectors.resolve(page, "terminal.affordance");
    const scroller = await this.selectors.resolve<ChatGPTDomElement>(page, "conversation.scroller");
    const citation = await this.citations.extract(page);
    return {
      observedAt,
      answerHash: sha256(answer),
      answerLength: answer.length,
      scrollerHeight:
        scroller.status === "RESOLVED"
          ? ((await scroller.value.candidates[0]?.scrollHeight()) ?? 0)
          : 0,
      generationActive: stop.status === "RESOLVED",
      generationSignalObserved: stop.status === "RESOLVED",
      terminalAffordancePresent: terminal.status === "RESOLVED",
      citationsState:
        citation.state === "PRESENT"
          ? "present"
          : citation.state === "ABSENT"
            ? "absent"
            : "unknown",
      ...(scroller.status === "UI_CONTRACT_CHANGED"
        ? { errorState: "ChatGPT conversation scroller contract changed" }
        : {}),
    };
  }
}
