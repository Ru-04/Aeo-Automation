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
import type { ChatGPTCitationExtractor, ChatGPTCompletionCapability } from "./types.js";

async function textOfLast(elements: readonly ChatGPTDomElement[]): Promise<string> {
  const last = elements.at(-1);
  return last === undefined ? "" : last.text();
}

export class ChatGPTCompletionCapabilityService implements ChatGPTCompletionCapability {
  public constructor(
    private readonly selectors: SelectorRegistry,
    private readonly citations: ChatGPTCitationExtractor,
  ) {}

  public observationSource(page: ChatGPTDomPage): CompletionObservationSource {
    return {
      next: async () => this.observeOnce(page),
    };
  }

  public observe(page: ChatGPTDomPage, policy: CompletionPolicy): Promise<CompletionTrace> {
    return new CompletionObserver().observe(this.observationSource(page), policy);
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
