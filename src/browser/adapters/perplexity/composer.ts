import type { SelectorRegistry } from "../../selector-registry.js";
import type { PerplexityDomPage } from "./dom.js";
import { resolveOne } from "./helpers.js";
import type { PerplexityPromptComposer } from "./types.js";

export class PerplexityPromptComposerCapability implements PerplexityPromptComposer {
  public constructor(private readonly selectors: SelectorRegistry) {}
  public async enterAndVerifyPrompt(page: PerplexityDomPage, exactPrompt: string): Promise<void> {
    const composer = await resolveOne(this.selectors, page, "composer.visible");
    if (composer === undefined)
      throw new Error("UI_CONTRACT_CHANGED: exactly one visible Perplexity composer is required");
    await composer.click("LOCATOR");
    await composer.pressSequentially(exactPrompt);
    const readBack = (await composer.inputValue()).replace(/\r\n/gu, "\n");
    if (readBack !== exactPrompt.replace(/\r\n/gu, "\n"))
      throw new Error(
        "PROMPT_VERIFICATION_FAILED: Perplexity composer read-back differs from approved prompt",
      );
  }
}
