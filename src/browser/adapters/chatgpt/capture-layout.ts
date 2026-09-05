import type { SelectorRegistry } from "../../selector-registry.js";
import type { ChatGPTDomElement, ChatGPTDomPage } from "./dom.js";
import type {
  CaptureMutationObservation,
  CaptureRestoreHandle,
  ChatGPTCaptureLayoutStrategy,
  RestoreVerification,
} from "./types.js";

interface AppliedMutation {
  readonly semantic: string;
  readonly element: ChatGPTDomElement;
  readonly originalStyle: string | undefined;
  readonly appliedStyle: string;
}

async function applyStyle(
  semantic: string,
  elements: readonly ChatGPTDomElement[],
  styleSuffix: string,
  mutations: AppliedMutation[],
  findings: string[],
): Promise<void> {
  for (const element of elements) {
    try {
      const originalStyle = await element.attribute("style");
      const appliedStyle = `${originalStyle ?? ""};${styleSuffix}`;
      await element.setAttribute("style", appliedStyle);
      mutations.push({ semantic, element, originalStyle, appliedStyle });
    } catch {
      findings.push(`${semantic}: style mutation could not be applied`);
    }
  }
}

export class ChatGPTCaptureLayoutCapability implements ChatGPTCaptureLayoutStrategy {
  public constructor(private readonly selectors: SelectorRegistry) {}

  public async prepareForCapture(page: ChatGPTDomPage): Promise<CaptureRestoreHandle> {
    const mutations: AppliedMutation[] = [];
    const findings: string[] = [];
    const navigation = await this.selectors.resolve<ChatGPTDomElement>(page, "capture.navigation");
    if (navigation.status === "RESOLVED") {
      await applyStyle(
        "capture.navigation",
        navigation.value.candidates,
        "display:none !important",
        mutations,
        findings,
      );
    }
    const panel = await this.selectors.resolve<ChatGPTDomElement>(page, "capture.panel");
    if (panel.status === "RESOLVED") {
      await applyStyle(
        "capture.panel",
        panel.value.candidates,
        "display:none !important",
        mutations,
        findings,
      );
    }
    const scroller = await this.selectors.resolve<ChatGPTDomElement>(page, "conversation.scroller");
    if (scroller.status === "RESOLVED") {
      const expanded =
        "height:auto !important;max-height:none !important;overflow:visible !important";
      // Ancestors first, outermost inward: a scroller expanded inside a clipped
      // ancestor is still clipped, so expanding it alone leaves `fullPage`
      // capturing a single screenful.
      for (const candidate of scroller.value.candidates) {
        await applyStyle(
          "conversation.scroller.ancestor",
          await candidate.ancestors(),
          expanded,
          mutations,
          findings,
        );
      }
      await applyStyle(
        "conversation.scroller",
        scroller.value.candidates,
        expanded,
        mutations,
        findings,
      );
    } else {
      findings.push("conversation.scroller: capture layout contract is unavailable");
    }
    const observations: readonly CaptureMutationObservation[] = Object.freeze(
      mutations.map(({ semantic, originalStyle, appliedStyle }) => ({
        semantic,
        ...(originalStyle === undefined ? {} : { originalStyle }),
        appliedStyle,
      })),
    );
    return {
      mutations: observations,
      preparationFindings: Object.freeze([...findings]),
      restore: async (): Promise<RestoreVerification> => this.restore(mutations),
    };
  }

  private async restore(mutations: readonly AppliedMutation[]): Promise<RestoreVerification> {
    const failures: string[] = [];
    for (const mutation of [...mutations].reverse()) {
      try {
        await mutation.element.setAttribute("style", mutation.originalStyle);
        if ((await mutation.element.attribute("style")) !== mutation.originalStyle) {
          failures.push(`${mutation.semantic}: style restoration verification failed`);
        }
      } catch {
        failures.push(`${mutation.semantic}: style restoration failed`);
      }
    }
    return { restored: failures.length === 0, failures: Object.freeze(failures) };
  }
}
