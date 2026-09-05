import type { Blocker } from "../../../domain/blockers.js";
import type { SelectorRegistry } from "../../selector-registry.js";
import type { PerplexityDomElement, PerplexityDomPage } from "./dom.js";

import { blocker, isPerplexityUrl, resolveAll, resolveOne } from "./helpers.js";
import { MODEL_STATE_UNKNOWN } from "./types.js";
import type {
  ModeVerification,
  PerplexityReadinessExpectation,
  PerplexityReadinessProbe,
  PerplexityReadinessResult,
} from "./types.js";

/** Labels that name the control itself, never a model. */
const CONTROL_LABELS = new Set(["model", "models", "select model", "choose model"]);

/**
 * Compares a visible control label with an approved value.
 *
 * Exact after normalisation, with a trailing "New"/"Beta" badge stripped, so
 * that "Gemini 3.7 Flash New" still matches its approved name while "Research"
 * can never satisfy an approval for "Search".
 */
function equalsLabel(observed: string, approved: string): boolean {
  const normalise = (value: string): string =>
    value
      .trim()
      .replace(/\s+/gu, " ")
      .replace(/\s+(new|beta)$/iu, "")
      .toLocaleLowerCase();
  return normalise(observed) === normalise(approved);
}

export class PerplexityReadinessCapability implements PerplexityReadinessProbe {
  public constructor(private readonly selectors: SelectorRegistry) {}
  public async assertReady(
    page: PerplexityDomPage,
    expectation: PerplexityReadinessExpectation,
  ): Promise<PerplexityReadinessResult> {
    if (!isPerplexityUrl(page.url()))
      return {
        status: "BLOCKED",
        blocker: blocker(
          "UI_CONTRACT_CHANGED",
          "REVIEW",
          "Active page is not the official Perplexity application",
        ),
      };
    const frameChallenge = page
      .frameUrls()
      .some((url) => /challenges\.cloudflare\.com|turnstile/iu.test(url));
    const textChallenge =
      (await resolveAll(this.selectors, page, "security.challengeText"))?.length !== 0;
    const frameElement =
      (await resolveAll(this.selectors, page, "security.cloudflareFrame"))?.length !== 0;
    if (frameChallenge || textChallenge || frameElement)
      return {
        status: "BLOCKED",
        blocker: blocker(
          "BLOCKED_SECURITY_CHALLENGE",
          "HUMAN_CLEARABLE",
          "Perplexity displayed protected human verification",
        ),
      };
    if ((await resolveAll(this.selectors, page, "consent.dialog"))?.length)
      return {
        status: "BLOCKED",
        blocker: blocker(
          "BLOCKED_OTP_OR_CAPTCHA",
          "HUMAN_CLEARABLE",
          "Perplexity displayed a protected consent or authentication dialog",
        ),
      };
    if ((await resolveAll(this.selectors, page, "auth.signedOut"))?.length)
      return {
        status: "BLOCKED",
        blocker: blocker(
          "BLOCKED_LOGIN",
          "HUMAN_CLEARABLE",
          "Perplexity session is not authenticated",
        ),
      };
    if ((await resolveAll(this.selectors, page, "usage.limit"))?.length)
      return {
        status: "BLOCKED",
        blocker: blocker(
          "BLOCKED_USAGE_LIMIT",
          "HUMAN_CLEARABLE",
          "Perplexity displayed a usage limit",
        ),
      };
    if ((await resolveAll(this.selectors, page, "service.unavailable"))?.length)
      return {
        status: "BLOCKED",
        blocker: blocker(
          "BROWSER_SESSION_UNAVAILABLE",
          "HUMAN_CLEARABLE",
          "Perplexity is unavailable",
        ),
      };
    if ((await resolveOne(this.selectors, page, "app.root")) === undefined)
      return {
        status: "BLOCKED",
        blocker: blocker(
          "UI_CONTRACT_CHANGED",
          "REVIEW",
          "Perplexity application root is unavailable",
        ),
      };
    if ((await resolveOne(this.selectors, page, "composer.visible")) === undefined)
      return {
        status: "BLOCKED",
        blocker: blocker(
          "UI_CONTRACT_CHANGED",
          "REVIEW",
          "Exactly one visible Perplexity composer is required",
        ),
      };
    const mode = await resolveOne(this.selectors, page, "mode.search");
    // Mode is verified strictly under every policy. An unpinned model is an
    // approved trade-off; an unverified mode is not, because mode changes what
    // the platform actually does.
    if (mode === undefined) {
      return {
        status: "BLOCKED",
        blocker: blocker(
          "UI_CONTRACT_CHANGED",
          "REVIEW",
          "Perplexity mode control could not be established",
        ),
      };
    }
    const visibleMode = (await mode.text()).trim();
    // Exact match, not substring: "Research" contains "search", so a substring
    // comparison silently accepted the wrong mode.
    if (visibleMode === "" || !equalsLabel(visibleMode, expectation.expectedMode)) {
      return {
        status: "BLOCKED",
        blocker: blocker(
          "OPERATOR_REVIEW_REQUIRED",
          "REVIEW",
          "Visible Perplexity mode does not match the approved configuration",
        ),
      };
    }
    const modeVerification: ModeVerification =
      (await mode.attribute("aria-pressed")) === "true" ||
      (await mode.attribute("aria-selected")) === "true" ||
      (await mode.attribute("data-state")) === "active"
        ? "POSITIVE_MARKER"
        : "LABEL_ONLY";

    if (expectation.modelPolicy === "UNPINNED_FREE_TIER") {
      // Deliberately does NOT open the model menu. Nothing there can be read
      // safely: no option is marked, and clicking one opens an upgrade dialog.
      return {
        status: "READY",
        visibleModel: MODEL_STATE_UNKNOWN,
        visibleMode,
        modelPolicy: expectation.modelPolicy,
        observedModel: MODEL_STATE_UNKNOWN,
        mode: visibleMode,
        modeVerification,
        modelComparability: "UNVERIFIED",
      };
    }

    // PINNED: an approved model name is mandatory, and an unverifiable model
    // blocks. A pinned plan is never downgraded to unpinned execution here.
    const expectedModel = expectation.expectedModel ?? "";
    if (expectedModel.trim() === "") {
      return {
        status: "BLOCKED",
        blocker: blocker(
          "OPERATOR_REVIEW_REQUIRED",
          "REVIEW",
          "A pinned Perplexity model policy requires an approved model name",
        ),
      };
    }
    const model = await resolveOne(this.selectors, page, "model.control");
    if (model === undefined)
      return {
        status: "BLOCKED",
        blocker: blocker(
          "UI_CONTRACT_CHANGED",
          "REVIEW",
          "Perplexity model control could not be validated",
        ),
      };
    const visibleModel = await this.selectedModel(page, model);
    if (typeof visibleModel !== "string") return { status: "BLOCKED", blocker: visibleModel };
    if (!equalsLabel(visibleModel, expectedModel)) {
      return {
        status: "BLOCKED",
        blocker: blocker(
          "OPERATOR_REVIEW_REQUIRED",
          "REVIEW",
          "Visible Perplexity model does not match the approved configuration",
        ),
      };
    }
    return {
      status: "READY",
      visibleModel,
      visibleMode,
      modelPolicy: expectation.modelPolicy,
      observedModel: visibleModel,
      mode: visibleMode,
      modeVerification,
      modelComparability: "VERIFIED",
    };
  }

  /**
   * Reads the model Perplexity positively marks as selected, or a blocker.
   *
   * Never falls back to the control's own label. That label reads "Model"
   * regardless of the selection, so accepting it would let an approved-model
   * assertion pass without verifying anything -- the exact false-pass this
   * check exists to prevent.
   *
   * The menu is opened and closed with Escape; no option is ever clicked, so
   * reading the configuration cannot change it.
   */
  private async selectedModel(
    page: PerplexityDomPage,
    control: PerplexityDomElement,
  ): Promise<string | Blocker> {
    await control.click("LOCATOR");
    await page.wait(300);
    try {
      const options = await resolveAll(this.selectors, page, "model.option");
      if (options === undefined || options.length === 0) {
        return blocker(
          "UI_CONTRACT_CHANGED",
          "REVIEW",
          "The Perplexity model menu did not open or exposes no options",
        );
      }
      const marked = await this.selectors.resolve<PerplexityDomElement>(page, "model.selected");
      if (marked.status === "ABSENT") {
        return blocker(
          "MODEL_STATE_UNKNOWN",
          "REVIEW",
          "Perplexity marks no model option as selected; the approved model cannot be verified",
        );
      }
      if (marked.status !== "RESOLVED") {
        return blocker(
          "MODEL_STATE_UNKNOWN",
          "REVIEW",
          "Perplexity model selection could not be validated",
        );
      }
      if (marked.value.candidates.length > 1) {
        // Several options claim to be selected. Picking one would be a guess,
        // and the count is reported so the operator can see what was observed.
        return blocker(
          "MODEL_STATE_UNKNOWN",
          "REVIEW",
          `Perplexity model selection is ambiguous; ${String(marked.value.candidates.length)} options claim selection but exactly one is required`,
        );
      }
      const label = (await marked.value.candidates[0]?.text())?.trim() ?? "";
      if (label === "") {
        return blocker(
          "MODEL_STATE_UNKNOWN",
          "REVIEW",
          "The selected Perplexity model option carries no readable label",
        );
      }
      if (CONTROL_LABELS.has(label.toLocaleLowerCase())) {
        return blocker(
          "MODEL_STATE_UNKNOWN",
          "REVIEW",
          "The model control label was returned instead of a model name",
        );
      }
      return label;
    } finally {
      // Escape closes the menu without activating an option; clicking the
      // control again could land on a menu row instead.
      await control.press("Escape");
      await page.wait(150);
    }
  }
}
