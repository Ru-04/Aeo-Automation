import type { Blocker, BlockerCode, BlockerDisposition } from "../../../domain/blockers.js";
import type { SelectorRegistry } from "../../selector-registry.js";
import type { PerplexityDomElement, PerplexityDomPage } from "./dom.js";

export function blocker(
  code: BlockerCode,
  disposition: BlockerDisposition,
  safeMessage: string,
): Blocker {
  return { code, disposition, safeMessage, observedAt: new Date().toISOString() };
}
export async function resolveOne(
  registry: SelectorRegistry,
  page: PerplexityDomPage,
  semantic: string,
): Promise<PerplexityDomElement | undefined> {
  const result = await registry.resolve<PerplexityDomElement>(page, semantic);
  return result.status === "RESOLVED" ? result.value.candidates[0] : undefined;
}
export async function resolveAll(
  registry: SelectorRegistry,
  page: PerplexityDomPage,
  semantic: string,
): Promise<readonly PerplexityDomElement[] | undefined> {
  const result = await registry.resolve<PerplexityDomElement>(page, semantic);
  if (result.status === "RESOLVED") return result.value.candidates;
  if (result.status === "ABSENT") return [];
  return undefined;
}
/**
 * Resolves the scoped user turns, or `undefined` when the user-turn contract
 * could not be positively established.
 *
 * This distinction carries the exactly-once guarantee. `resolveAll` maps a
 * VALID_ABSENCE to an empty array, which callers read as "zero turns" and
 * therefore as licence to arm the next submission strategy. A DOM whose turn
 * contract has changed must never take that path, so a `broken` detection
 * marker is reported as unknown instead.
 */
export async function resolveUserTurns(
  registry: SelectorRegistry,
  page: PerplexityDomPage,
): Promise<readonly PerplexityDomElement[] | undefined> {
  const broken = await registry.resolve<PerplexityDomElement>(page, "user.turnDetectionBroken");
  if (broken.status === "RESOLVED") return undefined;
  return resolveAll(registry, page, "user.turn");
}

export function isPerplexityUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === "www.perplexity.ai";
  } catch {
    return false;
  }
}
export function isDurablePerplexityConversationUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname === "www.perplexity.ai" &&
      /^\/search\/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        parsed.pathname,
      )
    );
  } catch {
    return false;
  }
}

/**
 * What capture must do before it photographs anything.
 *
 * Separated from the adapter so the decision can be exercised without standing
 * up a browser: it is the whole of the recovery behaviour, and a resume that
 * gets it wrong captures an unrelated page as this execution's evidence.
 */
export type CaptureNavigation =
  | { readonly action: "RELOAD" }
  | { readonly action: "NAVIGATE"; readonly url: string }
  | { readonly action: "REFUSE"; readonly reason: string };

export function planCaptureNavigation(
  currentUrl: string,
  recordedConversationUrl: string | undefined,
): CaptureNavigation {
  // Already on a conversation: reload, because Perplexity streams the answer in
  // and keeps the sources pane transient.
  if (isDurablePerplexityConversationUrl(currentUrl)) return { action: "RELOAD" };
  if (recordedConversationUrl === undefined) {
    return {
      action: "REFUSE",
      reason:
        "CAPTURE_IDENTITY_UNAVAILABLE: the page is not on a Perplexity conversation and this " +
        "execution recorded no conversation address to return to",
    };
  }
  return { action: "NAVIGATE", url: recordedConversationUrl };
}
