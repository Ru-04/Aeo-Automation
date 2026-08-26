import type {
  StageExecutionContext,
  StageExecutionResult,
  StageExecutor,
} from "../../../domain/execution.js";
import type { CompletionPolicy } from "../../../domain/completion.js";
import type { SelectorRegistry } from "../../selector-registry.js";
import { ChatGPTCaptureLayoutCapability } from "./capture-layout.js";
import { ChatGPTCitationExtractionCapability } from "./citations.js";
import { ChatGPTCompletionCapabilityService } from "./completion.js";
import { ChatGPTPromptComposerCapability } from "./composer.js";
import { ChatGPTConversationCapability } from "./conversation.js";
import { ChatGPTPageStateError, type ChatGPTPageResolver } from "./dom.js";
import { blocker } from "./helpers.js";
import { ChatGPTReadinessCapability } from "./readiness.js";
import { CHATGPT_ADAPTER_VERSION, createChatGPTSelectorRegistry } from "./selectors.js";
import { ChatGPTSubmissionCapabilityService } from "./submission.js";
import type {
  ArmedSubmission,
  ChatGPTCaptureLayoutStrategy,
  ChatGPTCitationExtractor,
  ChatGPTCompletionCapability,
  ChatGPTConversationDriver,
  ChatGPTPromptComposer,
  ChatGPTReadinessExpectation,
  ChatGPTReadinessProbe,
  ChatGPTSubmissionCapability,
  ConversationIdentity,
} from "./types.js";

interface PreparedExecution {
  readonly conversation: ConversationIdentity;
  readonly armed?: ArmedSubmission;
}

export interface ChatGPTAdapterConfiguration {
  readonly expectedModel: string;
  readonly expectedMode: string;
  readonly completionPolicy: CompletionPolicy;
  readonly selectorRegistry?: SelectorRegistry;
  readonly submissionObservationPolls?: number;
  readonly submissionObservationPollIntervalMs?: number;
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
  private readonly expectation: ChatGPTReadinessExpectation;

  public constructor(
    private readonly pages: ChatGPTPageResolver,
    configuration: ChatGPTAdapterConfiguration,
  ) {
    const selectors = configuration.selectorRegistry ?? createChatGPTSelectorRegistry();
    this.expectation = {
      expectedModel: configuration.expectedModel,
      expectedMode: configuration.expectedMode,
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
    this.completion = new ChatGPTCompletionCapabilityService(selectors, this.extraction);
    this.captureLayout = new ChatGPTCaptureLayoutCapability(selectors);
    this.configuration = configuration;
  }

  private readonly configuration: ChatGPTAdapterConfiguration;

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
    this.prepared.set(context.executionKey, { conversation });
    return {
      outcome: "SUCCESS",
      artifact: jsonArtifact("diagnostic", `${context.executionKey}-chatgpt-ready.json`, {
        schemaVersion: "1",
        adapterVersion: this.version,
        conversationUrl: conversation.conversationUrl,
        baselineUserTurnCount: conversation.baselineUserTurnCount,
        visibleMode: ready.visibleMode,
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
    this.prepared.delete(context.executionKey);
    return {
      outcome: "SUCCESS",
      artifact: jsonArtifact("submission-observation", `${context.executionKey}-submitted.json`, {
        schemaVersion: "1",
        adapterVersion: this.version,
        conversationUrl: armed.conversation.conversationUrl,
        promptSha256: armed.promptSha256,
        baselineUserTurnCount: armed.baselineUserTurnCount,
        userTurnCountAfter: result.userTurnCountAfter,
        strategy: result.strategy,
      }),
    };
  }

  private async complete(
    context: StageExecutionContext,
    page: Awaited<ReturnType<ChatGPTPageResolver["resolve"]>>,
  ): Promise<StageExecutionResult> {
    const trace = await this.completion.observe(page, this.configuration.completionPolicy);
    if (trace.verdict === "COMPLETE") {
      return {
        outcome: "SUCCESS",
        artifact: jsonArtifact(
          "completion-trace",
          `${context.executionKey}-completion-trace.json`,
          trace,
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
      }),
    };
  }
}
