import { sha256 } from "../../../security/canonical-json.js";
import type { SubmissionRecoveryResult } from "../../../domain/submission.js";
import type { SelectorRegistry } from "../../selector-registry.js";
import type { PerplexityDomPage } from "./dom.js";
import { isDurablePerplexityConversationUrl, resolveOne, resolveUserTurns } from "./helpers.js";
import { PERPLEXITY_HOME_URL } from "./selectors.js";
import type {
  ArmedSubmission,
  ConversationIdentity,
  PerplexityConversationDriver,
} from "./types.js";

export class PerplexityConversationCapability implements PerplexityConversationDriver {
  public constructor(private readonly selectors: SelectorRegistry) {}
  public async startFreshConversation(page: PerplexityDomPage): Promise<ConversationIdentity> {
    if (page.url() !== PERPLEXITY_HOME_URL) await page.goto(PERPLEXITY_HOME_URL);
    const fresh = await resolveOne(this.selectors, page, "conversation.new");
    if (fresh !== undefined && page.url() !== PERPLEXITY_HOME_URL) await fresh.click("LOCATOR");
    if (new URL(page.url()).pathname !== "/")
      throw new Error("FRESH_CONVERSATION_NOT_ESTABLISHED: Perplexity fresh URL is unavailable");
    const turns = await resolveUserTurns(this.selectors, page);
    if (turns === undefined || turns.length !== 0)
      throw new Error(
        "FRESH_CONVERSATION_NOT_ESTABLISHED: scoped baseline user turns are not zero",
      );
    return { conversationUrl: page.url(), baselineUserTurnCount: 0 };
  }
  public async reconcileArmedSubmission(
    page: PerplexityDomPage,
    armed: ArmedSubmission,
    exactPrompt: string,
  ): Promise<SubmissionRecoveryResult> {
    const durable = armed.conversation.conversationUrl;
    if (!isDurablePerplexityConversationUrl(durable))
      return {
        match: "SESSION_UNAVAILABLE",
        observedAt: new Date().toISOString(),
        reason: "Durable Perplexity conversation identity is unavailable",
      };
    await page.goto(durable);
    const turns = await resolveUserTurns(this.selectors, page);
    if (turns === undefined)
      return {
        match: "SESSION_UNAVAILABLE",
        observedAt: new Date().toISOString(),
        reason: "Scoped Perplexity user-turn contract is unavailable",
      };
    if (turns.length === armed.baselineUserTurnCount)
      return {
        match: "ZERO_MATCHES",
        observedAt: new Date().toISOString(),
        reason: "No new scoped Perplexity user turn is visible",
      };
    if (turns.length > armed.baselineUserTurnCount + 1)
      return {
        match: "DUPLICATE_MATCHES",
        observedAt: new Date().toISOString(),
        reason: "Multiple new scoped Perplexity user turns are visible",
      };
    const last = turns.at(-1);
    if (last === undefined || (await last.text()).trim() !== exactPrompt)
      return {
        match: "AMBIGUOUS",
        observedAt: new Date().toISOString(),
        reason: "Recovered scoped Perplexity user turn does not match the approved prompt",
      };
    return {
      match: "ONE_MATCH",
      observedAt: new Date().toISOString(),
      observationHash: sha256(`${armed.promptSha256}:${String(turns.length)}`),
      reason: "Exactly one matching scoped Perplexity user turn was recovered",
    };
  }
}
