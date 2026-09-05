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
    const answer = await this.selectors.resolve<ChatGPTDomElement>(page, "answer.container");
    if (answer.status !== "RESOLVED") {
      return {
        state: "UNKNOWN",
        links: [],
        answerText: "",
        reason: "ChatGPT answer container could not be established before citation extraction",
      };
    }
    // The answer body travels with the citations: competitor classification reads
    // the prose, and separating the two reads risks pairing an answer with a
    // different turn's citations.
    const answerText = (await answer.value.candidates.at(-1)?.text()) ?? "";
    // Pills first, then inline answer links. Order matters: the citation rules
    // require first-occurrence order, and pills are the primary citation
    // surface. Normalised duplicates collapse, so a source cited both as a pill
    // and inline is recorded once, at its first position.
    const links: CitationLink[] = [];
    const seen = new Set<string>();
    for (const semantic of ["citation.pill", "citation.answer-link"] as const) {
      const resolved = await this.selectors.resolve<ChatGPTDomElement>(page, semantic);
      if (resolved.status === "ABSENT") continue;
      if (resolved.status !== "RESOLVED") {
        return {
          state: "UNKNOWN",
          links: [],
          answerText,
          reason: "ChatGPT citation controls could not be positively established",
        };
      }
      for (const candidate of resolved.value.candidates) {
        const link = await linkFrom(candidate);
        if (link === undefined) {
          return {
            state: "UNKNOWN",
            links: [],
            answerText,
            reason: "A rendered ChatGPT citation did not expose a link",
          };
        }
        if (seen.has(link.href)) continue;
        seen.add(link.href);
        links.push(link);
      }
    }
    if (links.length === 0) return { state: "ABSENT", links: [], answerText };
    return { state: "PRESENT", links: Object.freeze(links), answerText };
  }
}
