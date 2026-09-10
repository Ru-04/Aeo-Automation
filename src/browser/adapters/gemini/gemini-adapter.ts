import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { InteractionStrategyRunner } from "../../../application/interaction-strategy-runner.js";
import type { Blocker, BlockerCode, BlockerDisposition } from "../../../domain/blockers.js";
import type { CompletionPolicy } from "../../../domain/completion.js";
import type {
  StageExecutionContext,
  StageExecutionResult,
  StageExecutor,
} from "../../../domain/execution.js";
import { resolveModelPolicy, type ModelPolicy } from "../../../domain/run-plan.js";
import {
  validateScreenshotEvidence,
  type ScreenshotEvidenceReport,
} from "../../../evidence/screenshot-evidence.js";
import { sha256 } from "../../../security/canonical-json.js";
import {
  CaptureLayoutCapability,
  CitationExtractionCapability,
  CompletionCapabilityService,
  describeControl,
  type SanitizedControlObservation,
  type StreamingSelectorObservation,
} from "../../capabilities.js";
import {
  PlatformPageStateError,
  type PlatformDomElement,
  type PlatformDomPage,
  type PlatformElementBounds,
  type PlatformPageResolver,
} from "../../platform-dom.js";
import type { SelectorRegistry } from "../../selector-registry.js";
import {
  createGeminiSelectorRegistry,
  GEMINI_ADAPTER_VERSION,
  GEMINI_HOME_URL,
  isDurableGeminiConversationUrl,
} from "./selectors.js";

export class GeminiAuthenticationRequiredError extends Error {
  public constructor(
    message = "Gemini authentication is required; stop for manual authentication",
  ) {
    super(message);
    this.name = "GeminiAuthenticationRequiredError";
  }
}

export interface GeminiConversationIdentity {
  readonly conversationUrl: string;
  readonly baselineUserTurnCount: number;
  readonly historyBaseline: readonly string[];
}

export type GeminiDurableIdentityState =
  | "DURABLE_IDENTITY_CONFIRMED"
  | "DURABLE_IDENTITY_RECOVERED"
  | "DURABLE_IDENTITY_UNRESOLVED"
  | "DURABLE_IDENTITY_AMBIGUOUS";

export interface GeminiDurableIdentity {
  readonly state: GeminiDurableIdentityState;
  readonly conversationUrl?: string;
  readonly polls: number;
  readonly reason: string;
  readonly candidatesConsidered: number;
}

export interface GeminiCaptureOutcome {
  readonly report: ScreenshotEvidenceReport;
  readonly restored: boolean;
  readonly restoreFailures: readonly string[];
}

export interface GeminiAdapterConfiguration {
  readonly expectedModel: string;
  readonly expectedMode: string;
  readonly modelPolicy?: ModelPolicy;
  readonly completionPolicy: CompletionPolicy;
  readonly selectorRegistry?: SelectorRegistry;
  readonly captureDirectory?: string;
  readonly captureSettleMs?: number;
  readonly completionPollIntervalMs?: number;
  readonly durableIdentityPolls?: number;
  readonly durableIdentityPollIntervalMs?: number;
  /**
   * How many times the history diff is sampled once the address bar has not
   * settled. Previously it was sampled exactly once, at the end.
   */
  readonly durableIdentityHistoryPolls?: number;
  /** Reads used to let the conversation list settle before it is trusted. */
  readonly historySettlePolls?: number;
  readonly freshConversationSettleMs?: number;
  readonly submissionObservationPolls?: number;
  readonly submissionObservationPollIntervalMs?: number;
}

interface PreparedExecution {
  readonly conversation: GeminiConversationIdentity;
  readonly armed: boolean;
}

function blocker(code: BlockerCode, disposition: BlockerDisposition, safeMessage: string): Blocker {
  return { code, disposition, safeMessage, observedAt: new Date().toISOString() };
}

function jsonArtifact(
  kind: "diagnostic" | "submission-observation" | "completion-trace" | "extraction",
  logicalName: string,
  data: unknown,
) {
  return {
    kind,
    logicalName,
    contentType: "application/json",
    data: JSON.stringify(data),
  } as const;
}

const CONVERSATION_PATH = /^\/app\/([A-Za-z0-9_-]+)$/u;

/**
 * Gemini stage executor.
 *
 * Brought up to the same contract as the accepted ChatGPT adapter: an
 * effectively-once submission, a durable conversation identity that is never
 * assumed, a completion quorum, citation extraction and validated evidence
 * capture. Every capability is `#`-private, so there is still no public method
 * that can submit a prompt outside the execution state machine.
 *
 * Two Gemini-specific behaviours are load-bearing and encoded here rather than
 * left to the selector layer:
 *
 *   - the prompt is typed with real keystrokes, because `fill()` populates an
 *     editor the send control never reads;
 *   - the conversation is reloaded before capture, because Gemini fades answer
 *     text in and a capture during that window renders no answer at all.
 *
 * Both are recorded in HANDOFF.md section 4.3.
 */
export class GeminiPlatformAdapter implements StageExecutor {
  public readonly platform = "gemini" as const;
  public readonly version = GEMINI_ADAPTER_VERSION;

  readonly #pages: PlatformPageResolver;
  readonly #configuration: GeminiAdapterConfiguration;
  readonly #selectors: SelectorRegistry;
  readonly #capture: CaptureLayoutCapability;
  readonly #citations: CitationExtractionCapability;
  readonly #completion: CompletionCapabilityService;
  readonly #prepared = new Map<string, PreparedExecution>();
  readonly #durable = new Map<string, GeminiDurableIdentity>();
  readonly #captures = new Map<string, GeminiCaptureOutcome>();
  readonly #streaming = new Map<string, StreamingSelectorObservation>();

  public constructor(pages: PlatformPageResolver, configuration: GeminiAdapterConfiguration) {
    this.#pages = pages;
    this.#configuration = configuration;
    this.#selectors = configuration.selectorRegistry ?? createGeminiSelectorRegistry();
    this.#capture = new CaptureLayoutCapability(this.#selectors);
    this.#citations = new CitationExtractionCapability(this.#selectors);
    this.#completion = new CompletionCapabilityService(
      this.#selectors,
      this.#citations,
      configuration.completionPollIntervalMs,
    );
  }

  public async executeStage(context: StageExecutionContext): Promise<StageExecutionResult> {
    if (context.spec.platform !== "gemini") {
      return this.#review("Gemini adapter received another platform");
    }
    try {
      const page = await this.#pages.resolve(context.browserSessionId);
      switch (context.stage) {
        case "READY":
          return await this.#ready(context, page);
        case "SUBMISSION_ARMED":
          return await this.#arm(context, page);
        case "SUBMITTED":
          return await this.#submit(context, page);
        case "ANSWER_STABLE":
          return await this.#complete(context, page);
        case "SOURCES_SETTLED":
        case "EXTRACTED":
          return await this.#extract(context, page);
        case "CAPTURED":
          return await this.#captureEvidence(context, page);
        default:
          return this.#review(
            `Gemini stage ${context.stage} belongs to a later evidence or workbook phase`,
          );
      }
    } catch (error) {
      if (error instanceof GeminiAuthenticationRequiredError) {
        return {
          outcome: "BLOCKED",
          blocker: blocker("BLOCKED_LOGIN", "HUMAN_CLEARABLE", error.message),
        };
      }
      if (error instanceof PlatformPageStateError) {
        return { outcome: "BLOCKED", blocker: error.blocker };
      }
      const message = error instanceof Error ? error.message : "Unexpected Gemini adapter error";
      if (message.startsWith("PROMPT_VERIFICATION_FAILED")) {
        return this.#review("Gemini composer prompt verification failed");
      }
      if (message.startsWith("UI_CONTRACT_CHANGED")) {
        return {
          outcome: "REVIEW_REQUIRED",
          blocker: blocker("UI_CONTRACT_CHANGED", "REVIEW", "Gemini UI contract validation failed"),
        };
      }
      return this.#review("Gemini adapter operation failed and requires operator review");
    }
  }

  // -- READY ---------------------------------------------------------------

  async #ready(
    context: StageExecutionContext,
    page: PlatformDomPage,
  ): Promise<StageExecutionResult> {
    if (!page.url().startsWith(GEMINI_HOME_URL)) await page.goto(GEMINI_HOME_URL);
    await page.wait(this.#configuration.freshConversationSettleMs ?? 3000);

    const authentication = await this.#assertAuthenticated(page);
    if (authentication !== undefined) return { outcome: "BLOCKED", blocker: authentication };

    const unpinned = resolveModelPolicy(this.#configuration) === "UNPINNED_FREE_TIER";
    let visibleMode: string | undefined;
    if (!unpinned) {
      const mode = await this.#resolveOne(page, "mode.visible");
      if (mode === undefined) {
        return {
          outcome: "BLOCKED",
          blocker: blocker(
            "UI_CONTRACT_CHANGED",
            "REVIEW",
            "Gemini mode control could not be validated",
          ),
        };
      }
      visibleMode = (await mode.text()).trim().replace(/\s+/gu, " ");
      if (
        !visibleMode.includes(this.#configuration.expectedModel) ||
        !visibleMode.includes(this.#configuration.expectedMode)
      ) {
        return {
          outcome: "BLOCKED",
          blocker: blocker(
            "OPERATOR_REVIEW_REQUIRED",
            "REVIEW",
            "Visible Gemini mode does not match the approved configuration",
          ),
        };
      }
    }

    const conversation = await this.#startFreshConversation(page);
    if (conversation.baselineUserTurnCount !== 0) {
      return {
        outcome: "BLOCKED",
        blocker: blocker(
          "SUBMISSION_REVIEW",
          "REVIEW",
          "Gemini conversation is not fresh: scoped user turns are already present",
        ),
      };
    }
    this.#prepared.set(context.executionKey, { conversation, armed: false });
    return {
      outcome: "SUCCESS",
      artifact: jsonArtifact("diagnostic", `${context.executionKey}-gemini-ready.json`, {
        schemaVersion: "1",
        adapterVersion: this.version,
        conversationUrl: conversation.conversationUrl,
        baselineUserTurnCount: conversation.baselineUserTurnCount,
        ...(visibleMode === undefined ? {} : { visibleMode }),
      }),
    };
  }

  /**
   * Establishes authentication positively.
   *
   * A visible sign-in control is a hard stop. Its absence alone is not proof of
   * a session, because Gemini lets a signed-out visitor render and use the
   * composer -- the dedicated profile did exactly that on 2026-08-27. So a
   * positive signed-in marker is required, and its absence fails closed.
   */
  async #assertAuthenticated(page: PlatformDomPage): Promise<Blocker | undefined> {
    if ((await this.#selectors.resolve(page, "auth.login")).status === "RESOLVED") {
      return blocker(
        "BLOCKED_LOGIN",
        "HUMAN_CLEARABLE",
        "Gemini is signed out; authentication must be completed manually by the operator",
      );
    }
    if ((await this.#selectors.resolve(page, "account.menu")).status !== "RESOLVED") {
      return blocker(
        "BLOCKED_LOGIN",
        "HUMAN_CLEARABLE",
        "Gemini authentication could not be positively established; no signed-in account control is visible",
      );
    }
    return undefined;
  }

  async #startFreshConversation(page: PlatformDomPage): Promise<GeminiConversationIdentity> {
    const control = await this.#resolveOne(page, "conversation.new");
    if (control === undefined) {
      throw new Error("UI_CONTRACT_CHANGED: Gemini new-chat control is unavailable");
    }
    try {
      await control.click("JAVASCRIPT");
    } catch {
      // Navigation below is the recovery; a failed dispatch is not a contract
      // failure. Playwright actionability is never depended on here.
    }
    await page.wait(this.#configuration.freshConversationSettleMs ?? 3000);

    let turns = await this.#userTurns(page);
    if (turns === undefined || turns.length !== 0) {
      await page.goto(GEMINI_HOME_URL);
      await page.wait(this.#configuration.freshConversationSettleMs ?? 3000);
      turns = await this.#userTurns(page);
    }
    if (turns === undefined) {
      throw new Error("UI_CONTRACT_CHANGED: Gemini user-turn contract is unavailable");
    }
    return {
      conversationUrl: page.url(),
      baselineUserTurnCount: turns.length,
      historyBaseline: await this.#settledConversationLinks(page),
    };
  }

  // -- SUBMISSION_ARMED ----------------------------------------------------

  async #arm(context: StageExecutionContext, page: PlatformDomPage): Promise<StageExecutionResult> {
    const prepared = this.#prepared.get(context.executionKey);
    if (prepared === undefined) {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "SUBMISSION_REVIEW",
          "REVIEW",
          "Fresh Gemini conversation identity is unavailable; no new conversation was created",
        ),
      };
    }
    const composer = await this.#resolveOne(page, "composer.visible");
    if (composer === undefined) {
      // EXACTLY_ONE with visibility filtering: neither a hidden-only match nor
      // two visible editors is an acceptable place to type an approved prompt.
      throw new Error(
        "UI_CONTRACT_CHANGED: the approved Gemini composer is unavailable or ambiguous",
      );
    }
    await composer.click("LOCATOR");
    await composer.type(context.spec.exactPrompt);
    const readBack = (await composer.inputValue()).replace(/\r\n/gu, "\n");
    if (readBack !== context.spec.exactPrompt.replace(/\r\n/gu, "\n")) {
      throw new Error("PROMPT_VERIFICATION_FAILED: Gemini composer read-back differs");
    }
    this.#prepared.set(context.executionKey, { ...prepared, armed: true });
    return {
      outcome: "SUCCESS",
      artifact: jsonArtifact(
        "submission-observation",
        `${context.executionKey}-gemini-submission-armed.json`,
        {
          schemaVersion: "1",
          adapterVersion: this.version,
          conversationUrl: prepared.conversation.conversationUrl,
          baselineUserTurnCount: prepared.conversation.baselineUserTurnCount,
          promptSha256: context.spec.promptSha256,
          entryMethod: "REAL_KEYSTROKES",
        },
      ),
    };
  }

  // -- SUBMITTED -----------------------------------------------------------

  async #submit(
    context: StageExecutionContext,
    page: PlatformDomPage,
  ): Promise<StageExecutionResult> {
    const prepared = this.#prepared.get(context.executionKey);
    if (prepared === undefined || !prepared.armed) {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "SUBMISSION_REVIEW",
          "REVIEW",
          "No Gemini armed-submission state is available",
        ),
      };
    }
    // Polled, not read once. Gemini renders the send control in response to the
    // composer having content, so a single read straight after typing races
    // that render and reports the control missing on a page that is about to
    // show it. Observed directly: the same run resolved it as PRIMARY tier with
    // one visible candidate, and a later run found nothing at all.
    let button = await this.#resolveOne(page, "submit.button");
    for (
      let poll = 1;
      button === undefined && poll < (this.#configuration.submissionObservationPolls ?? 12);
      poll += 1
    ) {
      await page.wait(this.#configuration.submissionObservationPollIntervalMs ?? 500);
      button = await this.#resolveOne(page, "submit.button");
    }
    const control = await describeControl(this.#selectors, page, "submit.button");
    if (button === undefined) {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "SUBMISSION_REVIEW",
          "REVIEW",
          "Gemini submit control could not be validated",
        ),
      };
    }
    if (
      (await button.attribute("disabled")) !== undefined ||
      (await button.attribute("aria-disabled")) === "true"
    ) {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker("SUBMISSION_REVIEW", "REVIEW", "Gemini submit control is disabled"),
      };
    }

    const baseline = prepared.conversation.baselineUserTurnCount;
    let after = baseline;
    // Digest only: the rendered turn is the operator's own prompt, and exact
    // prompts stay in the RunPlan. A digest makes a mismatch diagnosable
    // without copying page text into an artifact.
    let renderedSha256: string | undefined;
    let renderedShape:
      | { renderedLength: number; approvedLength: number; containsApprovedPrompt: boolean }
      | undefined;
    let effect: "CONFIRMED_ZERO" | "CONFIRMED_ONE" | "DUPLICATE" | "UNKNOWN" = "UNKNOWN";
    const observe = async (): Promise<void> => {
      // 6s of budget, and the loop keeps going while the count is unchanged OR
      // still unknowable. The old condition required `turns !== undefined`, so a
      // single transient unreadable reading -- the normal state while a fresh
      // conversation renders -- ended the loop before it ran once and reported
      // UNKNOWN. An exhausted budget still yields UNKNOWN, never zero.
      const polls = this.#configuration.submissionObservationPolls ?? 12;
      const interval = this.#configuration.submissionObservationPollIntervalMs ?? 500;
      let turns = await this.#userTurns(page);
      for (
        let poll = 1;
        (turns === undefined || turns.length === baseline) && poll < polls;
        poll += 1
      ) {
        await page.wait(interval);
        turns = await this.#userTurns(page);
      }
      if (turns === undefined) {
        effect = "UNKNOWN";
        return;
      }
      after = turns.length;
      if (turns.length === baseline) effect = "CONFIRMED_ZERO";
      else if (turns.length > baseline + 1) effect = "DUPLICATE";
      else {
        // Compared on collapsed whitespace, not raw text. Gemini re-renders the
        // query through its own markup, so the turn that is unmistakably our
        // prompt can differ from it by a newline or a non-breaking space. A raw
        // `===` therefore reported UNKNOWN for a submission that had plainly
        // landed -- one user turn, from a baseline of zero -- and the run
        // stopped without ever recording what it had seen.
        const collapse = (value: string): string => value.replace(/\s+/gu, " ").trim();
        const rendered = collapse((await turns.at(-1)?.text()) ?? "");
        const approved = collapse(context.spec.exactPrompt);
        renderedSha256 = sha256(rendered);
        // Shape, not text. Enough to tell "our prompt plus surrounding chrome"
        // from "a different turn entirely" without copying the page into an
        // artifact.
        renderedShape = {
          renderedLength: rendered.length,
          approvedLength: approved.length,
          containsApprovedPrompt: rendered.includes(approved),
        };
        // Containment, not equality. Gemini renders the query inside an element
        // that also carries its control labels: measured live, the turn was 118
        // characters against a 54-character prompt and contained it exactly. An
        // `===` therefore never matched, and every submission -- including ones
        // that plainly landed -- was reported UNKNOWN.
        //
        // Identity is still proven: the turn count moved by exactly one from a
        // verified baseline, and that one new turn carries the approved prompt
        // verbatim. A turn for any other prompt would not contain it.
        effect = rendered.includes(approved) ? "CONFIRMED_ONE" : "UNKNOWN";
      }
    };

    // The same guarded ladder the ChatGPT adapter uses: each attempt is
    // followed by verified evidence, and a second strategy runs only after the
    // first is positively evidenced as having had no effect.
    const run = await new InteractionStrategyRunner().run(
      [
        {
          id: "gemini-javascript-submit",
          execute: async () => {
            await button.click("JAVASCRIPT");
            await observe();
            return {
              effect,
              evidence: {
                observedAt: new Date().toISOString(),
                observationHash: sha256(`JAVASCRIPT_CLICK:${String(after)}`),
                summary: "verified user-turn count after JAVASCRIPT_CLICK",
              },
            };
          },
        },
        {
          id: "gemini-locator-submit-fallback",
          execute: async () => {
            await button.click("LOCATOR");
            await observe();
            return {
              effect,
              evidence: {
                observedAt: new Date().toISOString(),
                observationHash: sha256(`LOCATOR_CLICK:${String(after)}`),
                summary: "verified user-turn count after LOCATOR_CLICK",
              },
            };
          },
        },
      ],
      {},
    );

    if (run.status === "DUPLICATE") {
      return {
        outcome: "BLOCKED",
        blocker: blocker(
          "CONTAMINATED_DUPLICATE_SUBMISSION",
          "TERMINAL",
          "Gemini submission produced multiple user turns",
        ),
      };
    }
    // Sanitized evidence for every non-success path. No page text is recorded:
    // whether the rendered turn matched the approved prompt is reported as a
    // boolean, never as the text itself.
    const failureEvidence = jsonArtifact(
      "submission-observation",
      `${context.executionKey}-gemini-submission-unresolved.json`,
      {
        schemaVersion: "1",
        adapterVersion: this.version,
        runStatus: run.status,
        reason: run.status === "SUCCEEDED" ? undefined : run.reason,
        submitControl: control,
        baselineUserTurnCount: baseline,
        userTurnCountAfter: after,
        effect,
        renderedTurnSha256: renderedSha256,
        renderedTurnShape: renderedShape,
        approvedPromptSha256: context.spec.promptSha256,
        strategiesAttempted: run.attempts.map((attempt) => attempt.strategyId),
        conversationUrl: page.url(),
      },
    );

    if (run.status === "FAILED_ZERO_EFFECT") {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "FAILED_SUBMISSION_ZERO_TURNS",
          "REVIEW",
          "Gemini submission produced zero verified user turns; automatic resubmission is prohibited",
        ),
        artifact: failureEvidence,
      };
    }
    if (run.status !== "SUCCEEDED") {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker("SUBMISSION_REVIEW", "REVIEW", run.reason),
        artifact: failureEvidence,
      };
    }

    const strategy =
      run.attempts.at(-1)?.strategyId === "gemini-locator-submit-fallback"
        ? "LOCATOR_CLICK"
        : "JAVASCRIPT_CLICK";
    const durable = await this.#awaitDurableIdentity(page, prepared.conversation, context);
    this.#durable.set(context.executionKey, durable);
    this.#streaming.set(context.executionKey, {
      schemaVersion: "1",
      adapterVersion: this.version,
      submitControl: control,
      submitStrategyUsed: strategy,
      lifecycle: {
        generationControlEverAppeared: false,
        terminalControlEverAppeared: false,
        pollsObserved: 0,
        transition: "UNKNOWN",
      },
    });
    this.#prepared.set(context.executionKey, { ...prepared, armed: false });

    return {
      outcome: "SUCCESS",
      artifact: jsonArtifact(
        "submission-observation",
        `${context.executionKey}-gemini-submitted.json`,
        {
          schemaVersion: "1",
          adapterVersion: this.version,
          armedAtConversationUrl: prepared.conversation.conversationUrl,
          durableConversationState: durable.state,
          ...(durable.conversationUrl === undefined
            ? {}
            : { durableConversationUrl: durable.conversationUrl }),
          durableIdentityPolls: durable.polls,
          durableIdentityReason: durable.reason,
          promptSha256: context.spec.promptSha256,
          baselineUserTurnCount: baseline,
          userTurnCountAfter: after,
          strategy,
          submitControl: control,
        },
      ),
    };
  }

  /**
   * Establishes the `/app/<id>` address the conversation keeps.
   *
   * Polls the address bar, then reconciles from history by difference against
   * the pre-submission baseline. A delayed address is reported honestly and is
   * never a reason to submit again: the submission is already evidenced by the
   * verified user-turn count.
   */
  async #awaitDurableIdentity(
    page: PlatformDomPage,
    conversation: GeminiConversationIdentity,
    context: StageExecutionContext,
  ): Promise<GeminiDurableIdentity> {
    const polls = this.#configuration.durableIdentityPolls ?? 30;
    const interval = this.#configuration.durableIdentityPollIntervalMs ?? 500;
    for (let poll = 1; poll <= polls; poll += 1) {
      if (isDurableGeminiConversationUrl(page.url())) {
        return {
          state: "DURABLE_IDENTITY_CONFIRMED",
          conversationUrl: page.url(),
          polls: poll,
          reason: "The address bar settled on a durable Gemini conversation id",
          candidatesConsidered: 0,
        };
      }
      if (poll < polls) await page.wait(interval);
    }

    // The address bar never settled. Fall back to history, sampled repeatedly
    // rather than once.
    //
    // The URL used to get every one of the polls above and history exactly one
    // look, at the moment the budget ran out. Gemini commonly writes the history
    // entry as the answer streams, so a conversation appearing a second later
    // was missed permanently and the execution was refused attribution it could
    // have had. Sampling repeatedly applies the *same* test more often; it never
    // relaxes it -- exactly one new conversation, exactly one user turn, and the
    // turn's text equal to the approved prompt are all still required below.
    const baseline = new Set(conversation.historyBaseline);
    const historyPolls = this.#configuration.durableIdentityHistoryPolls ?? polls;
    let candidates: readonly string[] = Object.freeze([]);
    let linksSeen = 0;
    for (let attempt = 1; attempt <= historyPolls; attempt += 1) {
      const links = await this.#settledConversationLinks(page);
      linksSeen = links.length;
      candidates = links.filter((path) => !baseline.has(path));
      if (candidates.length > 0) break;
      if (attempt < historyPolls) await page.wait(interval);
    }
    if (candidates.length === 0) {
      return {
        state: "DURABLE_IDENTITY_UNRESOLVED",
        polls,
        // What was actually observed, so the next unresolved case is
        // diagnosable from the artifact instead of needing a re-run. An
        // execution that reaches here has already spent its submission.
        reason:
          `No conversation appeared in history that was not already present before submission ` +
          `(history entries visible: ${String(linksSeen)}, baseline: ${String(baseline.size)}, ` +
          `address bar: ${page.url()})`,
        candidatesConsidered: 0,
      };
    }
    if (candidates.length > 1) {
      return {
        state: "DURABLE_IDENTITY_AMBIGUOUS",
        polls,
        reason: `${String(candidates.length)} new conversations appeared since submission; the execution cannot be attributed to one`,
        candidatesConsidered: candidates.length,
      };
    }
    const candidate = candidates[0] as string;
    const url = `https://gemini.google.com${candidate}`;
    await page.goto(url);
    await page.wait(this.#configuration.freshConversationSettleMs ?? 3000);
    const turns = await this.#userTurns(page);
    if (turns === undefined || turns.length !== 1) {
      return {
        state: "DURABLE_IDENTITY_UNRESOLVED",
        polls,
        reason: `The recovered conversation holds ${String(turns?.length ?? 0)} user turns; exactly one was required`,
        candidatesConsidered: 1,
      };
    }
    if ((await turns[0]?.text())?.trim() !== context.spec.exactPrompt) {
      return {
        state: "DURABLE_IDENTITY_UNRESOLVED",
        polls,
        reason: "The recovered conversation's user turn does not match the approved prompt",
        candidatesConsidered: 1,
      };
    }
    return {
      state: "DURABLE_IDENTITY_RECOVERED",
      conversationUrl: url,
      polls,
      reason: "Exactly one new conversation matched the approved prompt with a single user turn",
      candidatesConsidered: 1,
    };
  }

  // -- ANSWER_STABLE / EXTRACTED / CAPTURED --------------------------------

  async #complete(
    context: StageExecutionContext,
    page: PlatformDomPage,
  ): Promise<StageExecutionResult> {
    const durable = this.#durable.get(context.executionKey);
    if (durable === undefined) {
      // No identity at all, which happens when SUBMITTED ran in a different
      // process: a resume replays it from its checkpoint rather than executing
      // it, so this map -- which only SUBMITTED writes -- is empty.
      //
      // This used to fall through and read whatever answer the page happened to
      // show. The guard below was therefore only ever in force within the
      // process that submitted; across a resume it silently did not apply. An
      // absent identity is not a passed check, so it stops here.
      return this.#review(
        "Gemini conversation identity is unavailable in this process; the answer cannot be " +
          "attributed to this execution without re-establishing it",
      );
    }
    if (
      durable.state === "DURABLE_IDENTITY_AMBIGUOUS" ||
      durable.state === "DURABLE_IDENTITY_UNRESOLVED"
    ) {
      return this.#review(
        `Gemini conversation identity is ${durable.state}; the answer cannot be attributed to this execution`,
      );
    }
    const { trace, lifecycle } = await this.#completion.observeWithLifecycle(
      page,
      this.#configuration.completionPolicy,
    );
    const existing = this.#streaming.get(context.executionKey);
    this.#streaming.set(context.executionKey, {
      schemaVersion: "1",
      adapterVersion: this.version,
      submitControl:
        existing?.submitControl ??
        ({
          semantic: "submit.button",
          resolved: false,
          tier: "UNRESOLVED",
          selectorIndex: -1,
          attributes: {},
          visibleCandidateCount: 0,
        } satisfies SanitizedControlObservation),
      ...(existing?.submitStrategyUsed === undefined
        ? {}
        : { submitStrategyUsed: existing.submitStrategyUsed }),
      lifecycle,
    });

    if (trace.verdict === "COMPLETE") {
      return {
        outcome: "SUCCESS",
        artifact: jsonArtifact(
          "completion-trace",
          `${context.executionKey}-gemini-completion-trace.json`,
          { ...trace, streamingSelectorObservation: this.#streaming.get(context.executionKey) },
        ),
      };
    }
    return {
      outcome: "REVIEW_REQUIRED",
      blocker: blocker(
        trace.verdict === "TIMEOUT" ? "RESPONSE_TIMEOUT" : "EXTRACTION_REVIEW",
        "REVIEW",
        "Gemini completion quorum did not produce a complete trace",
      ),
    };
  }

  async #extract(
    context: StageExecutionContext,
    page: PlatformDomPage,
  ): Promise<StageExecutionResult> {
    const extraction = await this.#citations.extract(page);
    if (extraction.state === "UNKNOWN") {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker("EXTRACTION_REVIEW", "REVIEW", extraction.reason),
      };
    }
    // The manual pilot recorded zero Gemini sources. `ABSENT` here is a positive
    // finding, not a defect, and downstream classification treats it as `N`.
    return {
      outcome: "SUCCESS",
      artifact: jsonArtifact("extraction", `${context.executionKey}-gemini-citations.json`, {
        schemaVersion: "1",
        adapterVersion: this.version,
        citationState: extraction.state,
        links: extraction.links,
        answerText: extraction.answerText,
        answerLength: extraction.answerText.length,
      }),
    };
  }

  async #captureEvidence(
    context: StageExecutionContext,
    page: PlatformDomPage,
  ): Promise<StageExecutionResult> {
    // Reload first: Gemini animates answer text in, and a capture taken during
    // that window produced an image with no answer at all.
    await page.reload();
    await page.wait(this.#configuration.captureSettleMs ?? 4000);

    const directory = mkdtempSync(
      join(this.#configuration.captureDirectory ?? tmpdir(), "gemini-capture-"),
    );
    const file = join(directory, "conversation-fullpage.png");
    const preparation = await this.#capture.prepareForCapture(page);
    let report: ScreenshotEvidenceReport | undefined;
    let bytes: Buffer | undefined;
    let restored: { restored: boolean; failures: readonly string[] };
    try {
      const documentHeight = await page.documentScrollHeight();
      const viewportHeight = await page.viewportHeight();
      const scroller = await this.#resolveOne(page, "conversation.scroller");
      const measured = (await scroller?.scrollHeight()) ?? documentHeight;
      const within = (box: PlatformElementBounds | undefined): boolean =>
        box !== undefined &&
        box.documentTop >= 0 &&
        box.documentTop + box.height <= documentHeight + 2;
      const turns = (await this.#userTurns(page)) ?? [];
      const answers = (await this.#resolveAll(page, "answer.container")) ?? [];
      const promptBox = await turns.at(-1)?.bounds();
      const answerBox = await answers.at(-1)?.bounds();

      await page.wait(700);
      await page.screenshot(file);
      report = validateScreenshotEvidence(
        file,
        { viewportHeight, measuredConversationHeight: measured },
        [
          {
            name: "prompt-visible",
            passed: within(promptBox),
            note: "submitted user turn falls inside the captured layout",
          },
          {
            name: "answer-start-visible",
            passed: answerBox !== undefined && answerBox.documentTop >= 0,
            note: "answer start falls inside the captured layout",
          },
          {
            name: "answer-end-visible",
            passed:
              answerBox !== undefined &&
              answerBox.documentTop + answerBox.height <= documentHeight + 2,
            note: "answer end falls inside the captured layout",
          },
        ],
      );
      bytes = readFileSync(file);
    } finally {
      const verification = await preparation.restore();
      restored = { restored: verification.restored, failures: verification.failures };
      rmSync(directory, { recursive: true, force: true });
    }

    if (!restored.restored) {
      return {
        outcome: "BLOCKED",
        blocker: blocker(
          "CAPTURE_VALIDATION_FAILED",
          "REVIEW",
          "Gemini capture layout mutations could not be fully restored",
        ),
      };
    }
    if (report === undefined || bytes === undefined) {
      return {
        outcome: "BLOCKED",
        blocker: blocker(
          "CAPTURE_VALIDATION_FAILED",
          "REVIEW",
          "Gemini capture produced no validated image",
        ),
      };
    }
    this.#captures.set(context.executionKey, {
      report,
      restored: restored.restored,
      restoreFailures: restored.failures,
    });
    if (!report.valid) {
      return {
        outcome: "BLOCKED",
        blocker: blocker(
          "CAPTURE_VALIDATION_FAILED",
          "REVIEW",
          "Gemini capture was rejected as conversation evidence",
        ),
      };
    }
    return {
      outcome: "SUCCESS",
      artifact: {
        kind: "evidence",
        logicalName: `${context.executionKey}-gemini-conversation-fullpage.png`,
        contentType: "image/png",
        data: bytes,
      },
    };
  }

  // -- shared helpers ------------------------------------------------------

  async #resolveOne(
    page: PlatformDomPage,
    semantic: string,
  ): Promise<PlatformDomElement | undefined> {
    const resolved = await this.#selectors.resolve<PlatformDomElement>(page, semantic);
    return resolved.status === "RESOLVED" ? resolved.value.candidates[0] : undefined;
  }

  async #resolveAll(
    page: PlatformDomPage,
    semantic: string,
  ): Promise<readonly PlatformDomElement[] | undefined> {
    const resolved = await this.#selectors.resolve<PlatformDomElement>(page, semantic);
    if (resolved.status === "RESOLVED") return resolved.value.candidates;
    if (resolved.status === "ABSENT") return [];
    return undefined;
  }

  async #userTurns(page: PlatformDomPage): Promise<readonly PlatformDomElement[] | undefined> {
    return this.#resolveAll(page, "user.turn");
  }

  /**
   * Expands the navigation rail if it is collapsed, and only then.
   *
   * Resolution is visibility-filtered and EXACTLY_ONE, so an already-expanded
   * sidebar resolves nothing and is left alone. Clicking blindly would close
   * the very list this exists to read.
   */
  async #ensureHistoryVisible(page: PlatformDomPage): Promise<void> {
    const expand = await this.#resolveOne(page, "history.expand");
    if (expand === undefined) return;
    await expand.click("JAVASCRIPT");
    await page.wait(this.#configuration.durableIdentityPollIntervalMs ?? 500);
  }

  /**
   * The conversation list, read once it has stopped changing.
   *
   * A baseline captured while the list is still filling records fewer
   * conversations than exist, and every entry that arrives afterwards then looks
   * new. That is not a missed match -- it is a wrong one, and it would attribute
   * this execution to somebody else's conversation. So the list must agree with
   * itself twice before it is trusted.
   */
  async #settledConversationLinks(page: PlatformDomPage): Promise<readonly string[]> {
    await this.#ensureHistoryVisible(page);
    const attempts = this.#configuration.historySettlePolls ?? 6;
    const interval = this.#configuration.durableIdentityPollIntervalMs ?? 500;
    let previous = await this.#conversationLinks(page);
    for (let attempt = 1; attempt < attempts; attempt += 1) {
      await page.wait(interval);
      const current = await this.#conversationLinks(page);
      if (current.length === previous.length) return current;
      previous = current;
    }
    return previous;
  }

  async #conversationLinks(page: PlatformDomPage): Promise<readonly string[]> {
    const entries = await this.#resolveAll(page, "history.entry");
    if (entries === undefined) return Object.freeze([]);
    const paths = new Set<string>();
    for (const entry of entries) {
      const href = await entry.attribute("href");
      if (href === undefined) continue;
      const path = href.startsWith("http")
        ? new URL(href).pathname
        : (href.split(/[?#]/u)[0] ?? "");
      if (CONVERSATION_PATH.test(path)) paths.add(path);
    }
    return Object.freeze([...paths]);
  }

  #review(message: string): StageExecutionResult {
    return {
      outcome: "REVIEW_REQUIRED",
      blocker: blocker("OPERATOR_REVIEW_REQUIRED", "REVIEW", message),
    };
  }

  /** The durable conversation address observed after submission. */
  public durableIdentity(executionKey: string): GeminiDurableIdentity | undefined {
    return this.#durable.get(executionKey);
  }

  /** The validated capture report for one execution. */
  public captureOutcome(executionKey: string): GeminiCaptureOutcome | undefined {
    return this.#captures.get(executionKey);
  }

  /** Sanitized streaming-selector evidence for one execution. */
  public streamingObservation(executionKey: string): StreamingSelectorObservation | undefined {
    return this.#streaming.get(executionKey);
  }
}
