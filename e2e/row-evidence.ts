import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Page } from "@playwright/test";

/**
 * Answer-side evidence for one workbook row.
 *
 * The three live specs already submit a prompt, wait for a genuinely complete
 * answer and capture validated screenshot evidence. What none of them did was
 * record the answer itself, so a run produced a picture and nothing a citation
 * classifier could read. This module adds that recording without touching the
 * submission or completion logic those specs already prove.
 *
 * The file is written in `classify_citations.py`'s own input shape -- `urls` of
 * `{url, anchor_text}` plus `citations_rendered` -- so a captured row feeds the
 * deterministic classifier with no intermediate transformation step.
 */
export interface RowEvidenceLink {
  readonly url: string;
  readonly anchor_text: string | null;
}

export interface RowEvidence {
  readonly schemaVersion: "1";
  readonly capturedAt: string;
  readonly rowId: string;
  readonly row: number | null;
  readonly platform: "chatgpt" | "gemini" | "perplexity";
  readonly prompt: string;
  readonly promptSha256: string;
  readonly answerText: string;
  readonly urls: readonly RowEvidenceLink[];
  /**
   * Whether the answer rendered a citation/source area at all. The classifier
   * needs this to tell "no sources shown" apart from "sources shown, target
   * absent" -- only the second is a confident `N`.
   */
  readonly citations_rendered: "yes" | "no" | "unknown";
  readonly screenshot: string | null;
  readonly durableUrl: string | null;
  readonly observedModel: string | null;
  readonly observedMode: string | null;
}

/**
 * Collects hrefs from the given selectors in order, de-duplicated by href.
 *
 * Order and de-duplication mirror `ChatGPTCitationExtractionCapability`: the
 * citation rules require first-occurrence order, so a source cited both as a
 * pill and inline is recorded once, at its first position.
 */
export async function collectLinks(
  page: Page,
  selectorsInOrder: readonly string[],
): Promise<RowEvidenceLink[]> {
  const links: RowEvidenceLink[] = [];
  const seen = new Set<string>();
  for (const selector of selectorsInOrder) {
    const found = await page.locator(selector).evaluateAll((nodes) =>
      nodes.map((node) => ({
        url: node.getAttribute("href") ?? "",
        anchor_text: (node.textContent ?? "").trim() || null,
      })),
    );
    for (const link of found) {
      if (link.url.trim() === "" || !/^https?:/iu.test(link.url)) continue;
      if (seen.has(link.url)) continue;
      seen.add(link.url);
      links.push(link);
    }
  }
  return links;
}

/**
 * Writes row evidence when a destination is given, either explicitly or via
 * `ROW_EVIDENCE_JSON`. A spec that runs more than one prompt per invocation
 * must pass its own per-row path, or the second row overwrites the first.
 *
 * Absent that variable the specs behave exactly as before, so their existing
 * use as standalone live validations is unchanged.
 */
export function writeRowEvidence(
  evidence: Omit<RowEvidence, "schemaVersion" | "promptSha256">,
  explicitDestination?: string | undefined,
): { written: string } | null {
  const destination = explicitDestination ?? process.env["ROW_EVIDENCE_JSON"];
  if (destination === undefined || destination.trim() === "") return null;
  const payload: RowEvidence = {
    schemaVersion: "1",
    promptSha256: createHash("sha256").update(evidence.prompt, "utf8").digest("hex"),
    ...evidence,
  };
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return { written: destination };
}
