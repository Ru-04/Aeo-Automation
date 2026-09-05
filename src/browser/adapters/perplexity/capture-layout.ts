import type { SelectorRegistry } from "../../selector-registry.js";
import type { PerplexityDomElement, PerplexityDomPage } from "./dom.js";
import { resolveAll, resolveOne } from "./helpers.js";
import type {
  CaptureMutationObservation,
  CaptureRestoreHandle,
  PerplexityCaptureLayoutStrategy,
  RestoreVerification,
} from "./types.js";

interface Mutation {
  readonly semantic: string;
  readonly element: PerplexityDomElement;
  readonly originalStyle?: string;
  readonly appliedStyle: string;
}
async function mutate(
  semantic: string,
  element: PerplexityDomElement,
  suffix: string,
  mutations: Mutation[],
): Promise<void> {
  const originalStyle = await element.attribute("style");
  const appliedStyle = `${originalStyle ?? ""};${suffix}`;
  await element.setAttribute("style", appliedStyle);
  mutations.push({
    semantic,
    element,
    ...(originalStyle === undefined ? {} : { originalStyle }),
    appliedStyle,
  });
}
export class PerplexityCaptureLayoutCapability implements PerplexityCaptureLayoutStrategy {
  public constructor(private readonly selectors: SelectorRegistry) {}
  public async prepareForCapture(page: PerplexityDomPage): Promise<CaptureRestoreHandle> {
    const mutations: Mutation[] = [];
    const findings: string[] = [];
    // Mark the document so DOM annotation stops re-deriving geometry while
    // inline styles are mutated; otherwise a later query would stamp different
    // elements than the ones this transaction has to restore.
    const captureRoot = await resolveOne(this.selectors, page, "capture.root");
    await captureRoot?.setAttribute("data-perplexity-capture-active", "true");
    const sources = await resolveOne(this.selectors, page, "sources.expand");
    if (sources !== undefined) {
      await sources.click("JAVASCRIPT");
      await page.wait(300);
    }
    const collapse = await resolveOne(this.selectors, page, "capture.sidebarCollapse");
    if (collapse !== undefined) {
      await collapse.click("JAVASCRIPT");
      await page.wait(200);
    }
    const scroller = await resolveOne(this.selectors, page, "conversation.scroller");
    const pane = await resolveOne(this.selectors, page, "sources.pane");
    const sticky = await resolveOne(this.selectors, page, "capture.stickyComposer");
    if (scroller === undefined || pane === undefined || sticky === undefined)
      throw new Error(
        "CAPTURE_LAYOUT_NOT_READY: confirmed Perplexity conversation, Sources, or sticky-composer container is unavailable",
      );
    // Release the document chain before the scroller.
    //
    // Expanding only the scroller left the page 1280x720 -- exactly the
    // viewport -- because Perplexity is a full-height app whose <html> and
    // <body> clip their content, so `fullPage` had nothing beyond the viewport
    // to capture even though the scroller reported a 1890px conversation.
    const body = await resolveOne(this.selectors, page, "capture.body");
    // `overflow:visible` matters as much as the heights: one ancestor uses
    // `overflow-clip`, which crops the expanded conversation on its own.
    const RELEASE =
      "height:auto !important;max-height:none !important;min-height:0 !important;overflow:visible !important";
    if (captureRoot !== undefined) await mutate("capture.root", captureRoot, RELEASE, mutations);
    if (body !== undefined) await mutate("capture.body", body, RELEASE, mutations);
    const ancestors = (await resolveAll(this.selectors, page, "capture.ancestor")) ?? [];
    for (const ancestor of ancestors)
      await mutate("capture.ancestor", ancestor, RELEASE, mutations);
    await mutate(
      "conversation.scroller",
      scroller,
      "height:auto !important;max-height:none !important;overflow:visible !important",
      mutations,
    );
    await mutate(
      "sources.pane",
      pane,
      "height:auto !important;max-height:none !important;overflow:visible !important",
      mutations,
    );
    await mutate("capture.stickyComposer", sticky, "position:static !important", mutations);
    const overlays = await resolveAll(this.selectors, page, "capture.floatingOverlay");
    if (overlays === undefined)
      throw new Error("CAPTURE_LAYOUT_NOT_READY: floating-overlay contract is ambiguous");
    for (const overlay of overlays)
      await mutate("capture.floatingOverlay", overlay, "display:none !important", mutations);
    const observations: readonly CaptureMutationObservation[] = Object.freeze(
      mutations.map(({ semantic, originalStyle, appliedStyle }) => ({
        semantic,
        ...(originalStyle === undefined ? {} : { originalStyle }),
        appliedStyle,
      })),
    );
    return {
      mutations: observations,
      preparationFindings: Object.freeze(findings),
      restore: async () => this.restore(mutations),
    };
  }
  private async restore(mutations: readonly Mutation[]): Promise<RestoreVerification> {
    const failures: string[] = [];
    for (const mutation of [...mutations].reverse()) {
      try {
        await mutation.element.setAttribute("style", mutation.originalStyle);
        if ((await mutation.element.attribute("style")) !== mutation.originalStyle)
          failures.push(`${mutation.semantic}: restoration verification failed`);
      } catch {
        failures.push(`${mutation.semantic}: restoration failed`);
      }
    }
    return { restored: failures.length === 0, failures: Object.freeze(failures) };
  }
}
