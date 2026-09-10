import { sha256 } from "../../../security/canonical-json.js";
import type { SelectorRegistry } from "../../selector-registry.js";
import { CHATGPT_HOME_URL } from "./selectors.js";
import { resolveAll, resolveOne, userTurns } from "./helpers.js";
import type { ChatGPTDomPage } from "./dom.js";
import type {
  ArmedSubmission,
  ChatGPTConversationDriver,
  ConversationIdentity,
  DurableConversationIdentity,
} from "./types.js";
import type { SubmissionRecoveryResult } from "../../../domain/submission.js";

/** `https://chatgpt.com/c/<id>` is the only address that outlives the session. */
const CONVERSATION_URL = /^https:\/\/chatgpt\.com(\/c\/[^/?#]+)(?:[?#].*)?$/u;
const CONVERSATION_PATH = /^\/c\/([^/?#]+)$/u;

/**
 * The client-side identifier ChatGPT shows while the real one is still being
 * assigned. It looks durable and is not: opening `/c/WEB:<uuid>` yields an
 * empty conversation, so recording it would point every downstream consumer --
 * evidence, recovery, the workbook -- at nothing.
 */
const OPTIMISTIC_CONVERSATION_ID = /^WEB:/iu;

/** Server-assigned ids are hex groups joined by hyphens; nothing else qualifies. */
const SERVER_CONVERSATION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4,12}){2,}$/iu;

function conversationPathOf(url: string): string | undefined {
  const match = CONVERSATION_URL.exec(url);
  return match?.[1];
}

function isDurablePath(path: string): boolean {
  const id = CONVERSATION_PATH.exec(path)?.[1];
  if (id === undefined) return false;
  if (OPTIMISTIC_CONVERSATION_ID.test(id)) return false;
  return SERVER_CONVERSATION_ID.test(id);
}

export class ChatGPTConversationCapability implements ChatGPTConversationDriver {
  public constructor(
    private readonly selectors: SelectorRegistry,
    private readonly durableIdentityPolls = 30,
    private readonly durableIdentityPollIntervalMs = 500,
    private readonly freshConversationSettleMs = 2500,
    private readonly recoverySettleMs = 8000,
    private readonly historySettlePolls = 12,
    private readonly historySettleIntervalMs = 500,
  ) {
    if (!Number.isInteger(durableIdentityPolls) || durableIdentityPolls < 1) {
      throw new Error("durableIdentityPolls must be at least one");
    }
    if (!Number.isInteger(durableIdentityPollIntervalMs) || durableIdentityPollIntervalMs < 0) {
      throw new Error("durableIdentityPollIntervalMs must be non-negative");
    }
  }

  public async open(page: ChatGPTDomPage): Promise<void> {
    if (!page.url().startsWith("https://chatgpt.com/")) await page.goto(CHATGPT_HOME_URL);
  }

  /**
   * Puts the page on a conversation with no user turns in scope.
   *
   * The control is resolved first, so a missing one is still a UI contract
   * failure. Clicking it, however, never goes through Playwright actionability:
   * ChatGPT's animated sidebar never satisfies the visible-enabled-stable check,
   * and a `LOCATOR` click here spent its full timeout and failed the run before
   * anything was submitted (HANDOFF.md section 4.4). A JavaScript dispatch has
   * no such wait, and navigating to the home URL is the deterministic fallback
   * because that address *is* a fresh conversation.
   */
  public async startFreshConversation(page: ChatGPTDomPage): Promise<ConversationIdentity> {
    await this.open(page);
    const freshConversation = await resolveOne(this.selectors, page, "conversation.new");
    if (freshConversation === undefined) {
      throw new Error("UI_CONTRACT_CHANGED: fresh ChatGPT conversation control is unavailable");
    }
    try {
      await freshConversation.click("JAVASCRIPT");
    } catch {
      // The navigation fallback below is the recovery; a failed dispatch is not
      // itself a contract failure.
    }
    await page.wait(this.freshConversationSettleMs);

    let turns = await userTurns(this.selectors, page);
    if (turns === undefined || turns.length !== 0) {
      await page.goto(CHATGPT_HOME_URL);
      await page.wait(this.freshConversationSettleMs);
      turns = await userTurns(this.selectors, page);
    }
    if (turns === undefined) {
      throw new Error("UI_CONTRACT_CHANGED: ChatGPT user-turn contract is unavailable");
    }
    return {
      conversationUrl: page.url(),
      baselineUserTurnCount: turns.length,
      historyBaseline: await this.settledConversationLinks(page),
    };
  }

  /**
   * Sidebar history, read only once it has stopped growing.
   *
   * The sidebar loads lazily, so a single read taken straight after navigation
   * captures a partial list. Every entry that arrived afterwards then looks
   * "new" when the post-submission difference is taken: a live run reported
   * "10 new conversations appeared since submission" and refused to attribute
   * its own answer, on an account where exactly one conversation had been
   * created.
   *
   * Settling the baseline cannot make a wrong attribution: it only removes
   * pre-existing conversations from the candidate set. An unsettled list still
   * yields AMBIGUOUS, which stops the run rather than guessing.
   */
  private async settledConversationLinks(page: ChatGPTDomPage): Promise<readonly string[]> {
    let previous = await this.conversationLinks(page);
    for (let poll = 1; poll < this.historySettlePolls; poll += 1) {
      await page.wait(this.historySettleIntervalMs);
      const current = await this.conversationLinks(page);
      if (current.length === previous.length) return current;
      previous = current;
    }
    return previous;
  }

  /** Sidebar conversation paths, deduplicated. Absent history is legitimate. */
  private async conversationLinks(page: ChatGPTDomPage): Promise<readonly string[]> {
    const entries = await resolveAll(this.selectors, page, "history.entry");
    if (entries === undefined) return Object.freeze([]);
    const paths = new Set<string>();
    for (const entry of entries) {
      const href = await entry.attribute("href");
      if (href === undefined) continue;
      const path = href.startsWith("http") ? conversationPathOf(href) : href.split(/[?#]/u)[0];
      if (path !== undefined && CONVERSATION_PATH.test(path)) paths.add(path);
    }
    return Object.freeze([...paths]);
  }

  /**
   * Establishes the conversation's durable address after a submission.
   *
   * Polls the address bar first, accepting only a server-assigned id. If it
   * never settles, the identity is reconciled from conversation history by
   * difference against the pre-submission baseline -- not by matching the
   * conversation title, which ChatGPT generates as a summary and which
   * identifies no execution.
   *
   * A delayed or unrecoverable address is reported as such. It is never a
   * reason to submit again: the submission already happened and is evidenced
   * independently by the verified user-turn count.
   */
  public async awaitDurableIdentity(
    page: ChatGPTDomPage,
    conversation: ConversationIdentity,
    exactPrompt: string,
  ): Promise<DurableConversationIdentity> {
    for (let poll = 1; poll <= this.durableIdentityPolls; poll += 1) {
      const path = conversationPathOf(page.url());
      if (path !== undefined && isDurablePath(path)) {
        return {
          state: "DURABLE_IDENTITY_CONFIRMED",
          conversationUrl: page.url(),
          conversationId: CONVERSATION_PATH.exec(path)?.[1] ?? path,
          polls: poll,
          reason: "The address bar settled on a server-assigned conversation id",
          candidatesConsidered: 0,
        };
      }
      if (poll < this.durableIdentityPolls) await page.wait(this.durableIdentityPollIntervalMs);
    }
    return this.recoverFromHistory(page, conversation, exactPrompt);
  }

  private async recoverFromHistory(
    page: ChatGPTDomPage,
    conversation: ConversationIdentity,
    exactPrompt: string,
  ): Promise<DurableConversationIdentity> {
    const polls = this.durableIdentityPolls;
    const baseline = new Set(conversation.historyBaseline);
    const candidates = (await this.conversationLinks(page)).filter(
      (path) => !baseline.has(path) && isDurablePath(path),
    );

    if (candidates.length === 0) {
      return {
        state: "DURABLE_IDENTITY_UNRESOLVED",
        polls,
        reason:
          "No conversation appeared in history that was not already present before submission",
        candidatesConsidered: 0,
      };
    }
    if (candidates.length > 1) {
      // A missing/lazy sidebar baseline can make every pre-existing history
      // entry look new. Paths alone are ambiguous, but reading those existing
      // conversations is safe: accept only one that contains exactly the
      // approved prompt as its sole user turn and already has an answer.
      const matches: string[] = [];
      for (const path of candidates) {
        await page.goto(`https://chatgpt.com${path}`);
        await page.wait(this.recoverySettleMs);
        const turns = await userTurns(this.selectors, page);
        if (turns === undefined || turns.length !== 1) continue;
        if ((await turns[0]?.text())?.trim() !== exactPrompt) continue;
        const answers = await resolveAll(this.selectors, page, "answer.container");
        if (answers === undefined || answers.length === 0) continue;
        matches.push(path);
        if (matches.length > 1) break;
      }
      if (matches.length === 1) {
        const match = matches[0]!;
        return {
          state: "DURABLE_IDENTITY_RECOVERED",
          conversationUrl: `https://chatgpt.com${match}`,
          conversationId: CONVERSATION_PATH.exec(match)?.[1] ?? match,
          polls,
          reason:
            "Exactly one history candidate matched the approved prompt with a single user turn and an answer",
          candidatesConsidered: candidates.length,
        };
      }
      return {
        state: matches.length > 1 ? "DURABLE_IDENTITY_AMBIGUOUS" : "DURABLE_IDENTITY_UNRESOLVED",
        polls,
        reason:
          matches.length > 1
            ? "More than one history candidate matched the approved prompt and answer"
            : "No history candidate matched the approved prompt with a single user turn and an answer",
        candidatesConsidered: candidates.length,
      };
    }

    const candidate = candidates[0];
    if (candidate === undefined) {
      return {
        state: "DURABLE_IDENTITY_UNRESOLVED",
        polls,
        reason: "Candidate conversation path was unavailable",
        candidatesConsidered: 0,
      };
    }
    const url = `https://chatgpt.com${candidate}`;
    // Reading an existing conversation only. Nothing is typed or submitted.
    await page.goto(url);
    await page.wait(this.recoverySettleMs);

    const turns = await userTurns(this.selectors, page);
    if (turns === undefined) {
      return {
        state: "DURABLE_IDENTITY_UNRESOLVED",
        polls,
        reason: "The recovered conversation did not expose a readable user-turn contract",
        candidatesConsidered: 1,
      };
    }
    if (turns.length !== 1) {
      return {
        state: "DURABLE_IDENTITY_UNRESOLVED",
        polls,
        reason: `The recovered conversation holds ${String(turns.length)} user turns; exactly one was required`,
        candidatesConsidered: 1,
      };
    }
    if ((await turns[0]?.text())?.trim() !== exactPrompt) {
      return {
        state: "DURABLE_IDENTITY_UNRESOLVED",
        polls,
        reason: "The recovered conversation's user turn does not match the approved prompt",
        candidatesConsidered: 1,
      };
    }
    // The answer must belong to this prompt, which is what an assistant turn in
    // a single-turn conversation establishes.
    const answers = await resolveAll(this.selectors, page, "answer.container");
    if (answers === undefined || answers.length === 0) {
      return {
        state: "DURABLE_IDENTITY_UNRESOLVED",
        polls,
        reason: "The recovered conversation carries no answer for the approved prompt",
        candidatesConsidered: 1,
      };
    }
    return {
      state: "DURABLE_IDENTITY_RECOVERED",
      conversationUrl: url,
      conversationId: CONVERSATION_PATH.exec(candidate)?.[1] ?? candidate,
      polls,
      reason:
        "Exactly one new conversation matched the approved prompt with a single user turn and an answer",
      candidatesConsidered: 1,
    };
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
