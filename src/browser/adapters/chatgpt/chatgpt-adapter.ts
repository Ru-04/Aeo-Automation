import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  StageExecutionContext,
  StageExecutionResult,
  StageExecutor,
} from "../../../domain/execution.js";
import type { CompletionPolicy } from "../../../domain/completion.js";
import type { ModelPolicy } from "../../../domain/run-plan.js";
import {
  validateScreenshotEvidence,
  type ScreenshotEvidenceReport,
} from "../../../evidence/screenshot-evidence.js";
import type { SelectorRegistry } from "../../selector-registry.js";
import { ChatGPTCaptureLayoutCapability } from "./capture-layout.js";
import { ChatGPTCitationExtractionCapability } from "./citations.js";
import { ChatGPTCompletionCapabilityService } from "./completion.js";
import { ChatGPTPromptComposerCapability } from "./composer.js";
import { ChatGPTConversationCapability } from "./conversation.js";
import {
  ChatGPTPageStateError,
  type ChatGPTElementBounds,
  type ChatGPTPageResolver,
} from "./dom.js";
import { blocker, resolveAll, resolveOne } from "./helpers.js";
import type { SanitizedControlObservation, StreamingSelectorObservation } from "./observation.js";
import { ChatGPTReadinessCapability } from "./readiness.js";
import { CHATGPT_ADAPTER_VERSION, createChatGPTSelectorRegistry } from "./selectors.js";
import { ChatGPTSubmissionCapabilityService } from "./submission.js";
import type {
  ArmedSubmission,
  CaptureRegionObservations,
  ChatGPTCaptureLayoutStrategy,
  ChatGPTCitationExtractor,
  ChatGPTCompletionCapability,
  ChatGPTConversationDriver,
  ChatGPTPromptComposer,
  ChatGPTReadinessExpectation,
  ChatGPTReadinessProbe,
  ChatGPTSubmissionCapability,
  ConversationIdentity,
  DurableConversationIdentity,
  RestoreVerification,
} from "./types.js";

interface PreparedExecution {
  readonly conversation: ConversationIdentity;
  readonly armed?: ArmedSubmission;
}

export interface ChatGPTAdapterConfiguration {
  readonly expectedModel: string;
  readonly expectedMode: string;
  /** Defaults to PINNED; UNPINNED_FREE_TIER skips model verification entirely. */
  readonly modelPolicy?: ModelPolicy;
  readonly completionPolicy: CompletionPolicy;
  readonly selectorRegistry?: SelectorRegistry;
  readonly submissionObservationPolls?: number;
  readonly submissionObservationPollIntervalMs?: number;
  /** Scratch directory for the capture before it is validated and persisted. */
  readonly captureDirectory?: string;
  /** Settle delay after capture layout is applied, before the screenshot. */
  readonly captureSettleMs?: number;
  /** Spacing between completion samples, so poll budget means elapsed time. */
  readonly completionPollIntervalMs?: number;
}

/** The validated capture and its restore result, kept for operator reporting. */
export interface ChatGPTCaptureOutcome {
  readonly report: ScreenshotEvidenceReport;
  readonly observations: CaptureRegionObservations;
  readonly restore: RestoreVerification;
  readonly preparationFindings: readonly string[];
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

export class ChatGPTPlatformAdapter implements StageExecutor {
  public readonly platform = "chatgpt" as const;
  public readonly version = CHATGPT_ADAPTER_VERSION;
  public readonly readiness: ChatGPTReadinessProbe;
  public readonly conversation: ChatGPTConversationDriver;
  public readonly composer: ChatGPTPromptComposer;
  public readonly submission: ChatGPTSubmissionCapability;
  public readonly completion: ChatGPTCompletionCapability;
  public readonly extraction: ChatGPTCitationExtractor;
  public readonly captureLayout: ChatGPTCaptureLayoutStrategy;

  private readonly prepared = new Map<string, PreparedExecution>();
  private readonly durableIdentities = new Map<string, DurableConversationIdentity>();
  private readonly captureOutcomes = new Map<string, ChatGPTCaptureOutcome>();
  private readonly submitControls = new Map<
    string,
    {
      readonly control: SanitizedControlObservation;
      readonly strategy: "JAVASCRIPT_CLICK" | "LOCATOR_CLICK";
    }
  >();
  private readonly streamingObservations = new Map<string, StreamingSelectorObservation>();
  private readonly expectation: ChatGPTReadinessExpectation;

  public constructor(
    private readonly pages: ChatGPTPageResolver,
    configuration: ChatGPTAdapterConfiguration,
  ) {
    const selectors = configuration.selectorRegistry ?? createChatGPTSelectorRegistry();
    this.selectors = selectors;
    this.expectation = {
      expectedModel: configuration.expectedModel,
      expectedMode: configuration.expectedMode,
      ...(configuration.modelPolicy === undefined
        ? {}
        : { modelPolicy: configuration.modelPolicy }),
    };
    this.readiness = new ChatGPTReadinessCapability(selectors);
    this.conversation = new ChatGPTConversationCapability(selectors);
    this.composer = new ChatGPTPromptComposerCapability(selectors);
    this.submission = new ChatGPTSubmissionCapabilityService(
      selectors,
      configuration.submissionObservationPolls,
      configuration.submissionObservationPollIntervalMs,
    );
    this.extraction = new ChatGPTCitationExtractionCapability(selectors);
    this.completion = new ChatGPTCompletionCapabilityService(
      selectors,
      this.extraction,
      configuration.completionPollIntervalMs,
    );
    this.captureLayout = new ChatGPTCaptureLayoutCapability(selectors);
    this.configuration = configuration;
  }

  private readonly configuration: ChatGPTAdapterConfiguration;
  private readonly selectors: SelectorRegistry;

  public async executeStage(context: StageExecutionContext): Promise<StageExecutionResult> {
    if (context.spec.platform !== "chatgpt") {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "UI_CONTRACT_CHANGED",
          "REVIEW",
          "ChatGPT adapter received another platform",
        ),
      };
    }
    try {
      const page = await this.pages.resolve(context.browserSessionId);
      switch (context.stage) {
        case "READY":
          return await this.ready(context, page);
        case "SUBMISSION_ARMED":
          return await this.arm(context, page);
        case "SUBMITTED":
          return await this.submit(context, page);
        case "ANSWER_STABLE":
          return await this.complete(context, page);
        case "SOURCES_SETTLED":
        case "EXTRACTED":
          return await this.extract(context, page);
        case "CAPTURED":
          return await this.capture(context, page);
        default:
          return {
            outcome: "REVIEW_REQUIRED",
            blocker: blocker(
              "OPERATOR_REVIEW_REQUIRED",
              "REVIEW",
              `ChatGPT stage ${context.stage} belongs to a later evidence or workbook phase`,
            ),
          };
      }
    } catch (error) {
      if (error instanceof ChatGPTPageStateError) {
        return { outcome: "BLOCKED", blocker: error.blocker };
      }
      const message = error instanceof Error ? error.message : "Unexpected ChatGPT adapter error";
      const promptFailure = message.startsWith("PROMPT_VERIFICATION_FAILED");
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          message.startsWith("UI_CONTRACT_CHANGED")
            ? "UI_CONTRACT_CHANGED"
            : "OPERATOR_REVIEW_REQUIRED",
          "REVIEW",
          promptFailure
            ? "ChatGPT composer prompt verification failed"
            : message.startsWith("UI_CONTRACT_CHANGED")
              ? "ChatGPT UI contract validation failed"
              : "ChatGPT adapter operation failed and requires operator review",
        ),
      };
    }
  }

  private async ready(
    context: StageExecutionContext,
    page: Awaited<ReturnType<ChatGPTPageResolver["resolve"]>>,
  ): Promise<StageExecutionResult> {
    const ready = await this.readiness.assertReady(page, this.expectation);
    if (ready.status === "BLOCKED") return { outcome: "BLOCKED", blocker: ready.blocker };
    const conversation = await this.conversation.startFreshConversation(page);
    // A genuinely fresh conversation has exactly zero user turns in scope. A
    // non-zero baseline means the new-conversation control did not take effect
    // and the approved prompt would be appended to somebody else's thread.
    if (conversation.baselineUserTurnCount !== 0) {
      return {
        outcome: "BLOCKED",
        blocker: blocker(
          "SUBMISSION_REVIEW",
          "REVIEW",
          "ChatGPT conversation is not fresh: scoped user turns are already present",
        ),
      };
    }
    this.prepared.set(context.executionKey, { conversation });
    return {
      outcome: "SUCCESS",
      artifact: jsonArtifact("diagnostic", `${context.executionKey}-chatgpt-ready.json`, {
        schemaVersion: "1",
        adapterVersion: this.version,
        conversationUrl: conversation.conversationUrl,
        baselineUserTurnCount: conversation.baselineUserTurnCount,
        // Recorded only when a model/mode control was actually observed. Under
        // an unpinned policy nothing is observed and nothing is claimed.
        ...(ready.visibleMode === undefined ? {} : { visibleMode: ready.visibleMode }),
      }),
    };
  }

  private async arm(
    context: StageExecutionContext,
    page: Awaited<ReturnType<ChatGPTPageResolver["resolve"]>>,
  ): Promise<StageExecutionResult> {
    const prepared = this.prepared.get(context.executionKey);
    if (prepared === undefined) {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "SUBMISSION_REVIEW",
          "REVIEW",
          "Fresh ChatGPT conversation identity is unavailable; no new conversation was created",
        ),
      };
    }
    await this.composer.enterAndVerifyPrompt(page, context.spec.exactPrompt);
    const armed: ArmedSubmission = {
      conversation: prepared.conversation,
      promptSha256: context.spec.promptSha256,
      baselineUserTurnCount: prepared.conversation.baselineUserTurnCount,
      strategy: "JAVASCRIPT_CLICK",
    };
    this.prepared.set(context.executionKey, { ...prepared, armed });
    return {
      outcome: "SUCCESS",
      artifact: jsonArtifact(
        "submission-observation",
        `${context.executionKey}-submission-armed.json`,
        {
          schemaVersion: "1",
          adapterVersion: this.version,
          conversationUrl: armed.conversation.conversationUrl,
          baselineUserTurnCount: armed.baselineUserTurnCount,
          promptSha256: armed.promptSha256,
          intendedStrategy: armed.strategy,
        },
      ),
    };
  }

  private async submit(
    context: StageExecutionContext,
    page: Awaited<ReturnType<ChatGPTPageResolver["resolve"]>>,
  ): Promise<StageExecutionResult> {
    const armed = this.prepared.get(context.executionKey)?.armed;
    if (armed === undefined) {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "SUBMISSION_REVIEW",
          "REVIEW",
          "No ChatGPT armed-submission state is available",
        ),
      };
    }
    const result = await this.submission.submitExactlyOnce(page, armed, context.spec.exactPrompt);
    if (result.status === "ZERO_EFFECT") {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "FAILED_SUBMISSION_ZERO_TURNS",
          "REVIEW",
          "ChatGPT submission produced zero verified user turns; automatic resubmission is prohibited",
        ),
      };
    }
    if (result.status === "DUPLICATE") {
      return {
        outcome: "BLOCKED",
        blocker: blocker(
          "CONTAMINATED_DUPLICATE_SUBMISSION",
          "TERMINAL",
          "ChatGPT submission produced multiple user turns",
        ),
      };
    }
    if (result.status === "AMBIGUOUS") {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker("SUBMISSION_REVIEW", "REVIEW", result.reason),
      };
    }
    // The durable `/c/<uuid>` address only exists once the submission lands, so
    // it is recorded here rather than at arming time, where the conversation
    // still had no identity of its own.
    this.submitControls.set(context.executionKey, {
      control: result.control,
      strategy: result.strategy,
    });
    const durable = await this.conversation.awaitDurableIdentity(
      page,
      armed.conversation,
      context.spec.exactPrompt,
    );
    this.durableIdentities.set(context.executionKey, durable);
    this.prepared.delete(context.executionKey);
    return {
      outcome: "SUCCESS",
      artifact: jsonArtifact("submission-observation", `${context.executionKey}-submitted.json`, {
        schemaVersion: "1",
        adapterVersion: this.version,
        armedAtConversationUrl: armed.conversation.conversationUrl,
        durableConversationState: durable.state,
        // Absent unless the identity was confirmed or recovered. An unresolved
        // or ambiguous identity records no URL rather than a plausible guess.
        ...(durable.conversationUrl === undefined
          ? {}
          : { durableConversationUrl: durable.conversationUrl }),
        ...(durable.conversationId === undefined
          ? {}
          : { durableConversationId: durable.conversationId }),
        durableIdentityPolls: durable.polls,
        durableIdentityReason: durable.reason,
        durableIdentityCandidates: durable.candidatesConsidered,
        promptSha256: armed.promptSha256,
        baselineUserTurnCount: armed.baselineUserTurnCount,
        userTurnCountAfter: result.userTurnCountAfter,
        strategy: result.strategy,
        submitControl: result.control,
      }),
    };
  }

  private async complete(
    context: StageExecutionContext,
    page: Awaited<ReturnType<ChatGPTPageResolver["resolve"]>>,
  ): Promise<StageExecutionResult> {
    // An identity this adapter could not establish means the page in front of
    // us may not be this execution's conversation, so nothing observed here
    // could be attributed to it. The submission itself is already recorded as
    // complete, so stopping here reviews an attribution problem -- it can never
    // cause the prompt to be sent again.
    const durable = this.durableIdentities.get(context.executionKey);
    if (
      durable !== undefined &&
      (durable.state === "DURABLE_IDENTITY_AMBIGUOUS" ||
        durable.state === "DURABLE_IDENTITY_UNRESOLVED")
    ) {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "OPERATOR_REVIEW_REQUIRED",
          "REVIEW",
          `ChatGPT conversation identity is ${durable.state}; the answer cannot be attributed to this execution`,
        ),
      };
    }
    const { trace, lifecycle } = await this.completion.observeWithLifecycle(
      page,
      this.configuration.completionPolicy,
    );
    const submitted = this.submitControls.get(context.executionKey);
    const streaming: StreamingSelectorObservation = {
      schemaVersion: "1",
      adapterVersion: this.version,
      submitControl: submitted?.control ?? {
        semantic: "submit.button",
        resolved: false,
        tier: "UNRESOLVED",
        selectorIndex: -1,
        attributes: {},
        visibleCandidateCount: 0,
      },
      ...(submitted === undefined ? {} : { submitStrategyUsed: submitted.strategy }),
      lifecycle,
    };
    // Recorded whatever the verdict: a timeout is exactly the case where the
    // selector evidence is most worth having.
    this.streamingObservations.set(context.executionKey, streaming);

    if (trace.verdict === "COMPLETE") {
      return {
        outcome: "SUCCESS",
        artifact: jsonArtifact(
          "completion-trace",
          `${context.executionKey}-completion-trace.json`,
          { ...trace, streamingSelectorObservation: streaming },
        ),
      };
    }
    return {
      outcome: "REVIEW_REQUIRED",
      blocker: blocker(
        trace.verdict === "TIMEOUT" ? "RESPONSE_TIMEOUT" : "EXTRACTION_REVIEW",
        "REVIEW",
        "ChatGPT completion quorum did not produce a complete trace",
      ),
    };
  }

  private async extract(
    context: StageExecutionContext,
    page: Awaited<ReturnType<ChatGPTPageResolver["resolve"]>>,
  ): Promise<StageExecutionResult> {
    const extraction = await this.extraction.extract(page);
    if (extraction.state === "UNKNOWN") {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker("EXTRACTION_REVIEW", "REVIEW", extraction.reason),
      };
    }
    return {
      outcome: "SUCCESS",
      artifact: jsonArtifact("extraction", `${context.executionKey}-citations.json`, {
        schemaVersion: "1",
        adapterVersion: this.version,
        citationState: extraction.state,
        links: extraction.links,
        answerText: extraction.answerText,
        answerLength: extraction.answerText.length,
      }),
    };
  }

  /**
   * Captures the conversation and validates the saved image before it counts as
   * evidence.
   *
   * Layout mutations are always restored, including when capture or validation
   * throws, and a failed restoration fails the stage: leaving the page in a
   * mutated state would silently corrupt anything captured after it.
   */
  private async capture(
    context: StageExecutionContext,
    page: Awaited<ReturnType<ChatGPTPageResolver["resolve"]>>,
  ): Promise<StageExecutionResult> {
    const directory = mkdtempSync(
      join(this.configuration.captureDirectory ?? tmpdir(), "chatgpt-capture-"),
    );
    const file = join(directory, "conversation-fullpage.png");
    const preparation = await this.captureLayout.prepareForCapture(page);
    let observations: CaptureRegionObservations | undefined;
    let report: ScreenshotEvidenceReport | undefined;
    let bytes: Buffer | undefined;
    let restore: RestoreVerification;
    try {
      observations = await this.observeCaptureRegions(page);
      await page.wait(this.configuration.captureSettleMs ?? 700);
      await page.screenshot(file);
      report = validateScreenshotEvidence(
        file,
        {
          viewportHeight: observations.viewportHeight,
          measuredConversationHeight: observations.measuredConversationHeight,
        },
        [
          {
            name: "prompt-visible",
            passed: observations.promptWithinBounds,
            note: "submitted user turn falls inside the captured layout",
          },
          {
            name: "answer-start-visible",
            passed: observations.answerStartWithinBounds,
            note: "answer start falls inside the captured layout",
          },
          {
            name: "answer-end-visible",
            passed: observations.answerEndWithinBounds,
            note: "answer end falls inside the captured layout",
          },
          {
            name: "terminal-affordance-visible",
            passed: observations.terminalAffordanceWithinBounds,
            note: "copy control falls inside the captured layout",
          },
        ],
      );
      bytes = readFileSync(file);
    } finally {
      restore = await preparation.restore();
      rmSync(directory, { recursive: true, force: true });
    }

    if (!restore.restored) {
      return {
        outcome: "BLOCKED",
        blocker: blocker(
          "CAPTURE_VALIDATION_FAILED",
          "REVIEW",
          "ChatGPT capture layout mutations could not be fully restored",
        ),
      };
    }
    if (report === undefined || bytes === undefined || observations === undefined) {
      return {
        outcome: "BLOCKED",
        blocker: blocker(
          "CAPTURE_VALIDATION_FAILED",
          "REVIEW",
          "ChatGPT capture produced no validated image",
        ),
      };
    }
    this.captureOutcomes.set(context.executionKey, {
      report,
      observations,
      restore,
      preparationFindings: preparation.preparationFindings,
    });
    if (!report.valid) {
      return {
        outcome: "BLOCKED",
        blocker: blocker(
          "CAPTURE_VALIDATION_FAILED",
          "REVIEW",
          "ChatGPT capture was rejected as conversation evidence",
        ),
      };
    }
    return {
      outcome: "SUCCESS",
      artifact: {
        kind: "evidence",
        logicalName: `${context.executionKey}-conversation-fullpage.png`,
        contentType: "image/png",
        data: bytes,
      },
    };
  }

  private async observeCaptureRegions(
    page: Awaited<ReturnType<ChatGPTPageResolver["resolve"]>>,
  ): Promise<CaptureRegionObservations> {
    const documentHeight = await page.documentScrollHeight();
    const viewportHeight = await page.viewportHeight();
    const scroller = await resolveOne(this.selectors, page, "conversation.scroller");
    const measuredConversationHeight = (await scroller?.scrollHeight()) ?? documentHeight;
    // The captured document runs from 0 to documentHeight. A region is present
    // in the image when its box falls entirely inside that span.
    const startsInside = (box: ChatGPTElementBounds | undefined): boolean =>
      box !== undefined && box.documentTop >= 0;
    const endsInside = (box: ChatGPTElementBounds | undefined): boolean =>
      box !== undefined && box.documentTop + box.height <= documentHeight + 2;
    const within = (box: ChatGPTElementBounds | undefined): boolean =>
      startsInside(box) && endsInside(box);

    const turns = (await resolveAll(this.selectors, page, "user.turn")) ?? [];
    const answers = (await resolveAll(this.selectors, page, "answer.container")) ?? [];
    const promptBox = await turns.at(-1)?.bounds();
    // The answer container spans the whole answer, so its top is the answer's
    // start and its bottom is the answer's end -- the two ends are checked
    // separately because a clipped answer fails only the second.
    const answerBox = await answers.at(-1)?.bounds();
    const terminalBox = await (
      await resolveOne(this.selectors, page, "terminal.affordance")
    )?.bounds();
    return {
      documentHeight,
      viewportHeight,
      measuredConversationHeight,
      promptWithinBounds: within(promptBox),
      answerStartWithinBounds: startsInside(answerBox),
      answerEndWithinBounds: endsInside(answerBox),
      terminalAffordanceWithinBounds: within(terminalBox),
    };
  }

  /** The validated capture report for one execution, for operator reporting. */
  public captureOutcome(executionKey: string): ChatGPTCaptureOutcome | undefined {
    return this.captureOutcomes.get(executionKey);
  }

  /**
   * Sanitized streaming-selector evidence for one execution.
   *
   * Available even when completion did not reach a verdict, so a timed-out run
   * still yields the observations the next selector review needs.
   */
  public streamingObservation(executionKey: string): StreamingSelectorObservation | undefined {
    return this.streamingObservations.get(executionKey);
  }

  /** The durable conversation address observed after submission. */
  public durableIdentity(executionKey: string): DurableConversationIdentity | undefined {
    return this.durableIdentities.get(executionKey);
  }
}
