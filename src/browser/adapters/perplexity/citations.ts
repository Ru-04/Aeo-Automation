import type { SelectorRegistry } from "../../selector-registry.js";
import type { PerplexityDomElement, PerplexityDomPage } from "./dom.js";
import { resolveAll, resolveOne } from "./helpers.js";
import type {
  CitationExtraction,
  CitationOccurrence,
  PerplexityCitationExtractor,
} from "./types.js";

function deduplicate(raw: readonly CitationOccurrence[]): readonly CitationOccurrence[] {
  const seen = new Set<string>();
  return Object.freeze(
    raw.filter((item) => {
      const key = `${item.controlType}:${item.href}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  );
}
async function occurrence(
  element: PerplexityDomElement,
  index: number,
  controlType: CitationOccurrence["controlType"],
  sourceCardIndex?: number,
): Promise<CitationOccurrence | undefined> {
  const href = await element.attribute("href");
  if (href === undefined || !/^https?:\/\//iu.test(href)) return undefined;
  const label = (await element.text()).trim();
  const title = (await element.attribute("title")) ?? label;
  return {
    renderedIndex: index,
    controlType,
    title,
    label,
    href,
    ...(sourceCardIndex === undefined ? {} : { sourceCardIndex }),
    answerAssociated: true,
  };
}

/**
 * Extracts citations that are genuinely associated with the current answer.
 *
 * Two rules from ARCHITECTURE.md section 8 are enforced here:
 *
 * - A citation `N` is only valid once the absence of a citation area has been
 *   positively established. Missing selectors are UNKNOWN, never ABSENT.
 * - Links are answer-associated only when they sit inside the bounded answer
 *   subtree. A page-wide link sweep previously classified navigation, footer
 *   and "More Results" links as citations.
 */
export class PerplexityCitationExtractionCapability implements PerplexityCitationExtractor {
  public constructor(
    private readonly selectors: SelectorRegistry,
    private readonly settlementMs = 300,
  ) {}
  public async extract(
    page: PerplexityDomPage,
    answerComplete = false,
  ): Promise<CitationExtraction> {
    if ((await resolveOne(this.selectors, page, "answer.container")) === undefined) {
      return {
        state: "UNKNOWN",
        raw: [],
        deduplicated: [],
        reason: "Current Perplexity answer container is unavailable",
      };
    }
    // No bounded answer subtree was found, so <main> stands in for it. Links
    // gathered under that fallback cannot be attributed to the answer, and
    // reporting them as citations would be a fabricated association.
    if ((await resolveAll(this.selectors, page, "answer.degraded"))?.length) {
      return {
        state: "UNKNOWN",
        raw: [],
        deduplicated: [],
        reason:
          "Perplexity answer boundary is degraded; citations cannot be attributed to the answer",
      };
    }
    const expand = await resolveOne(this.selectors, page, "sources.expand");
    if (expand !== undefined) {
      await expand.click("JAVASCRIPT");
      await page.wait(this.settlementMs);
    }
    const inline = await resolveAll(this.selectors, page, "citation.inline");
    const trusted = await resolveAll(this.selectors, page, "citation.trustedMarker");
    const sourceLinks = await resolveAll(this.selectors, page, "sources.link");
    const sourceCards = await resolveAll(this.selectors, page, "sources.card");
    if (
      inline === undefined ||
      trusted === undefined ||
      sourceLinks === undefined ||
      sourceCards === undefined
    )
      return {
        state: "UNKNOWN",
        raw: [],
        deduplicated: [],
        reason: "Perplexity citation or Sources surface could not be positively inspected",
      };
    const raw: CitationOccurrence[] = [];
    for (const link of inline) {
      const item = await occurrence(link, raw.length, "ANSWER_LINK");
      if (item !== undefined) raw.push(item);
    }
    for (const link of sourceLinks) {
      const item = await occurrence(link, raw.length, "SOURCE_CARD", raw.length);
      if (item !== undefined) raw.push(item);
    }
    for (const marker of trusted) {
      const parentHref = await marker.attribute("data-href");
      if (parentHref !== undefined)
        raw.push({
          renderedIndex: raw.length,
          controlType: "TRUSTED_MARKER",
          title: "Trusted domain",
          label: "Trusted domain",
          href: parentHref,
          answerAssociated: true,
        });
    }
    const answer = await resolveOne(this.selectors, page, "answer.container");
    const answerText = answer === undefined ? undefined : (await answer.text()).trim();
    if (raw.length)
      return {
        state: "PRESENT",
        raw: Object.freeze(raw),
        deduplicated: deduplicate(raw),
        ...(answerText === undefined ? {} : { answerText, answerLength: answerText.length }),
      };
    const linksTab = await resolveAll(this.selectors, page, "answer.linksTab");
    if (
      answerComplete &&
      inline.length === 0 &&
      trusted.length === 0 &&
      sourceLinks.length === 0 &&
      sourceCards.length === 0 &&
      linksTab !== undefined &&
      linksTab.length > 0
    )
      return {
        state: "ABSENT",
        raw: [],
        deduplicated: [],
        ...(answerText === undefined ? {} : { answerText, answerLength: answerText.length }),
      };
    return {
      state: "UNKNOWN",
      raw: [],
      deduplicated: [],
      reason: "Citation absence has not been positively established after answer completion",
    };
  }
}

/**
 * Projects this adapter's observation into the shared extraction contract.
 *
 * `ClassificationStageExecutor` reads `citationState`, `links` and `answerText`
 * from every adapter alike. This adapter used to persist its own observation
 * verbatim -- `state`, `raw`, `deduplicated` -- so those three were undefined,
 * the classifier was handed nothing, and a complete extraction was reported as
 * unclassifiable. Exported so a test can hold the output against the very check
 * the consumer applies.
 *
 * `raw` and `deduplicated` are carried through: they record each link's control
 * type and answer association, which a flat list cannot express.
 */
export function toExtractionArtifact(
  observation: {
    readonly state: "PRESENT" | "ABSENT" | "UNKNOWN";
    readonly raw?: readonly CitationOccurrence[];
    readonly deduplicated?: readonly CitationOccurrence[];
    readonly answerText?: string;
  },
  adapterVersion: string,
): Record<string, unknown> {
  const deduplicated = observation.deduplicated ?? [];
  const answerText = observation.answerText ?? "";
  return {
    schemaVersion: "1",
    adapterVersion,
    citationState: observation.state,
    links: Object.freeze(
      deduplicated.filter((entry) => entry.answerAssociated).map((entry) => entry.href),
    ),
    answerText,
    answerLength: answerText.length,
    raw: observation.raw ?? [],
    deduplicated,
  };
}
