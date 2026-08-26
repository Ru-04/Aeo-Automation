import { sha256 } from "../../../security/canonical-json.js";
import type { SelectorRegistry } from "../../selector-registry.js";
import { CHATGPT_HOME_URL } from "./selectors.js";
import { resolveOne, userTurns } from "./helpers.js";
import type { ChatGPTDomPage } from "./dom.js";
import type { ArmedSubmission, ChatGPTConversationDriver, ConversationIdentity } from "./types.js";
import type { SubmissionRecoveryResult } from "../../../domain/submission.js";

export class ChatGPTConversationCapability implements ChatGPTConversationDriver {
  public constructor(private readonly selectors: SelectorRegistry) {}

  public async open(page: ChatGPTDomPage): Promise<void> {
    if (!page.url().startsWith("https://chatgpt.com/")) await page.goto(CHATGPT_HOME_URL);
  }

  public async startFreshConversation(page: ChatGPTDomPage): Promise<ConversationIdentity> {
    await this.open(page);
    const freshConversation = await resolveOne(this.selectors, page, "conversation.new");
    if (freshConversation === undefined) {
      throw new Error("UI_CONTRACT_CHANGED: fresh ChatGPT conversation control is unavailable");
    }
    await freshConversation.click("LOCATOR");
    const turns = await userTurns(this.selectors, page);
    if (turns === undefined) {
      throw new Error("UI_CONTRACT_CHANGED: ChatGPT user-turn contract is unavailable");
    }
    return { conversationUrl: page.url(), baselineUserTurnCount: turns.length };
  }

  public async reconcileArmedSubmission(
    page: ChatGPTDomPage,
    armed: ArmedSubmission,
    exactPrompt: string,
  ): Promise<SubmissionRecoveryResult> {
    await page.goto(armed.conversation.conversationUrl);
    const turns = await userTurns(this.selectors, page);
    if (turns === undefined) {
      return {
        match: "SESSION_UNAVAILABLE",
        observedAt: new Date().toISOString(),
        reason: "ChatGPT user-turn contract is unavailable during recovery",
      };
    }
    if (turns.length === armed.baselineUserTurnCount) {
      return {
        match: "ZERO_MATCHES",
        observedAt: new Date().toISOString(),
        reason: "No new ChatGPT user turn is visible after recovery",
      };
    }
    if (turns.length > armed.baselineUserTurnCount + 1) {
      return {
        match: "DUPLICATE_MATCHES",
        observedAt: new Date().toISOString(),
        reason: "More than one new ChatGPT user turn is visible after recovery",
      };
    }
    const lastTurn = turns.at(-1);
    if (lastTurn === undefined || (await lastTurn.text()) !== exactPrompt) {
      return {
        match: "AMBIGUOUS",
        observedAt: new Date().toISOString(),
        reason: "Recovered ChatGPT user turn does not match the approved prompt",
      };
    }
    return {
      match: "ONE_MATCH",
      observedAt: new Date().toISOString(),
      observationHash: sha256(`${armed.promptSha256}:${String(turns.length)}`),
      reason: "Exactly one matching ChatGPT user turn was recovered",
    };
  }
}
