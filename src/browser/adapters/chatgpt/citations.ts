import type { SelectorRegistry } from "../../selector-registry.js";
import type { ChatGPTDomElement, ChatGPTDomPage } from "./dom.js";
import type { ChatGPTCitationExtractor, CitationExtraction, CitationLink } from "./types.js";

async function linkFrom(element: ChatGPTDomElement): Promise<CitationLink | undefined> {
  const href = await element.attribute("href");
  if (href === undefined || href.trim() === "") return undefined;
  return { href, label: await element.text() };
}

export class ChatGPTCitationExtractionCapability implements ChatGPTCitationExtractor {
  public constructor(private readonly selectors: SelectorRegistry) {}

  public async extract(page: ChatGPTDomPage): Promise<CitationExtraction> {
    const answer = await this.selectors.resolve(page, "answer.container");
    if (answer.status !== "RESOLVED") {
      return {
        state: "UNKNOWN",
        links: [],
        reason: "ChatGPT answer container could not be established before citation extraction",
      };
    }
    const citations = await this.selectors.resolve<ChatGPTDomElement>(page, "citation.pill");
    if (citations.status === "ABSENT") return { state: "ABSENT", links: [] };
    if (citations.status !== "RESOLVED") {
      return {
        state: "UNKNOWN",
        links: [],
        reason: "ChatGPT citation controls could not be positively established",
      };
    }
    const links: CitationLink[] = [];
    for (const citation of citations.value.candidates) {
      const link = await linkFrom(citation);
      if (link === undefined) {
        return {
          state: "UNKNOWN",
          links: [],
          reason: "A rendered ChatGPT citation pill did not expose a link",
        };
      }
      links.push(link);
    }
    return { state: "PRESENT", links: Object.freeze(links) };
  }
}
