import type { SelectorRegistry } from "../../selector-registry.js";
import { resolveOne } from "./helpers.js";
import type { ChatGPTDomPage } from "./dom.js";
import type { ChatGPTPromptComposer } from "./types.js";

export class ChatGPTPromptComposerCapability implements ChatGPTPromptComposer {
  public constructor(private readonly selectors: SelectorRegistry) {}

  public async enterAndVerifyPrompt(page: ChatGPTDomPage, exactPrompt: string): Promise<void> {
    const composer = await resolveOne(this.selectors, page, "composer.visible");
    if (composer === undefined) {
      throw new Error("UI_CONTRACT_CHANGED: ChatGPT composer is unavailable");
    }
    await composer.fill(exactPrompt);
    const readBack = await composer.inputValue();
    if (readBack !== exactPrompt) {
      throw new Error(
        "PROMPT_VERIFICATION_FAILED: composer read-back differs from approved prompt",
      );
    }
  }
}
