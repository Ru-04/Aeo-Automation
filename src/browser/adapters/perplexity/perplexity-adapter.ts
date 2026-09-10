import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  validateScreenshotEvidence,
  type ScreenshotEvidenceReport,
} from "../../../evidence/screenshot-evidence.js";
import type { BlockerCode } from "../../../domain/blockers.js";
import type { CompletionPolicy } from "../../../domain/completion.js";
import type { ModelPolicy } from "../../../domain/run-plan.js";
import type {
  StageExecutionContext,
  StageExecutionResult,
  StageExecutor,
} from "../../../domain/execution.js";
import type { SelectorRegistry } from "../../selector-registry.js";
import { PerplexityCaptureLayoutCapability } from "./capture-layout.js";
import { PerplexityCitationExtractionCapability, toExtractionArtifact } from "./citations.js";
import { PerplexityCompletionCapabilityService } from "./completion.js";
import { PerplexityPromptComposerCapability } from "./composer.js";
import { PerplexityConversationCapability } from "./conversation.js";
import {
  PerplexityPageStateError,
  type PerplexityDomPage,
  type PerplexityPageResolver,
} from "./dom.js";
import {
  blocker,
  resolveAll,
  resolveOne,
  resolveUserTurns,
  isDurablePerplexityConversationUrl,
  planCaptureNavigation,
} from "./helpers.js";
import { PerplexityReadinessCapability } from "./readiness.js";
import { PERPLEXITY_ADAPTER_VERSION, createPerplexitySelectorRegistry } from "./selectors.js";
import { PerplexitySubmissionCapabilityService } from "./submission.js";
import type {
  ArmedSubmission,
  ConversationIdentity,
  PerplexityCaptureLayoutStrategy,
  PerplexityCitationExtractor,
  PerplexityCompletionCapability,
  PerplexityConversationDriver,
  PerplexityPromptComposer,
  PerplexityReadinessExpectation,
  PerplexityReadinessProbe,
  PerplexitySubmissionCapability,
} from "./types.js";

const REVIEW_CODES_BY_PREFIX: readonly (readonly [string, BlockerCode])[] = Object.freeze([
  ["UI_CONTRACT_CHANGED", "UI_CONTRACT_CHANGED"],
  ["FRESH_CONVERSATION_NOT_ESTABLISHED", "UI_CONTRACT_CHANGED"],
  // Raised at the capture container gate, before any screenshot is taken and
  // before any style is mutated, which is what makes an explicit resume of it
  // safe. Reported as OPERATOR_REVIEW_REQUIRED until now, so every resume of a
  // capture that hit the gate finalised in milliseconds without opening a
  // browser and re-emitted the stored sentence.
  ["CAPTURE_LAYOUT_NOT_READY", "CAPTURE_LAYOUT_NOT_READY"],
]);

interface Prepared {
  readonly conversation: ConversationIdentity;
  readonly armed?: ArmedSubmission;
}
export interface PerplexityAdapterConfiguration {
  readonly modelPolicy: ModelPolicy;
  readonly expectedModel?: string;
  readonly expectedMode: string;
  readonly completionPolicy: CompletionPolicy;
  readonly selectorRegistry?: SelectorRegistry;
  readonly submissionObservationPolls?: number;
  readonly submissionObservationPollIntervalMs?: number;
  /** Where capture staging directories are created; defaults to the OS temp dir. */
  readonly captureDirectory?: string;
  /** Settle time after the pre-capture reload. */
  readonly captureSettleMs?: number;
}
function artifact(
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

export class PerplexityPlatformAdapter implements StageExecutor {
  public readonly platform = "perplexity" as const;
  public readonly version = PERPLEXITY_ADAPTER_VERSION;
  public readonly readiness: PerplexityReadinessProbe;
  public readonly conversation: PerplexityConversationDriver;
  public readonly composer: PerplexityPromptComposer;
  public readonly submission: PerplexitySubmissionCapability;
  public readonly completion: PerplexityCompletionCapability;
  public readonly extraction: PerplexityCitationExtractor;
  public readonly captureLayout: PerplexityCaptureLayoutStrategy;
  private readonly prepared = new Map<string, Prepared>();
  private readonly selectors: SelectorRegistry;
  private readonly expectation: PerplexityReadinessExpectation;
  public constructor(
    private readonly pages: PerplexityPageResolver,
    private readonly configuration: PerplexityAdapterConfiguration,
  ) {
    const selectors = configuration.selectorRegistry ?? createPerplexitySelectorRegistry();
    this.selectors = selectors;
    this.expectation = {
      modelPolicy: configuration.modelPolicy,
      ...(configuration.expectedModel === undefined
        ? {}
        : { expectedModel: configuration.expectedModel }),
      expectedMode: configuration.expectedMode,
    };
    this.readiness = new PerplexityReadinessCapability(selectors);
    this.conversation = new PerplexityConversationCapability(selectors);
    this.composer = new PerplexityPromptComposerCapability(selectors);
    this.submission = new PerplexitySubmissionCapabilityService(
      selectors,
      configuration.submissionObservationPolls,
      configuration.submissionObservationPollIntervalMs,
    );
    this.completion = new PerplexityCompletionCapabilityService(selectors);
    this.extraction = new PerplexityCitationExtractionCapability(selectors);
    this.captureLayout = new PerplexityCaptureLayoutCapability(selectors);
  }
  public async executeStage(context: StageExecutionContext): Promise<StageExecutionResult> {
    if (context.spec.platform !== "perplexity")
      return this.review("Perplexity adapter received another platform");
    try {
      const page = await this.pages.resolve(context.browserSessionId);
      switch (context.stage) {
        case "READY": {
          const ready = await this.readiness.assertReady(page, this.expectation);
          if (ready.status === "BLOCKED") return { outcome: "BLOCKED", blocker: ready.blocker };
          const conversation = await this.conversation.startFreshConversation(page);
          this.prepared.set(context.executionKey, { conversation });
          return {
            outcome: "SUCCESS",
            artifact: artifact("diagnostic", `${context.executionKey}-perplexity-ready.json`, {
              schemaVersion: "1",
              adapterVersion: this.version,
              conversationUrl: conversation.conversationUrl,
              baselineUserTurnCount: conversation.baselineUserTurnCount,
              visibleModel: ready.visibleModel,
              visibleMode: ready.visibleMode,
              modelPolicy: ready.modelPolicy,
              observedModel: ready.observedModel,
              mode: ready.mode,
              modeVerification: ready.modeVerification,
              modelComparability: ready.modelComparability,
              modelComparabilityNote:
                ready.modelComparability === "UNVERIFIED"
                  ? "Cross-run model comparability is NOT guaranteed: the platform does not expose the active model under this plan."
                  : "The approved model was positively verified for this execution.",
            }),
          };
        }
        case "SUBMISSION_ARMED": {
          const prepared = this.prepared.get(context.executionKey);
          if (prepared === undefined) return this.review("FRESH_CONVERSATION_NOT_ESTABLISHED");
          await this.composer.enterAndVerifyPrompt(page, context.spec.exactPrompt);
          const armed: ArmedSubmission = {
            conversation: prepared.conversation,
            promptSha256: context.spec.promptSha256,
            baselineUserTurnCount: prepared.conversation.baselineUserTurnCount,
            strategy: "ENTER",
          };
          this.prepared.set(context.executionKey, { ...prepared, armed });
          return {
            outcome: "SUCCESS",
            artifact: artifact(
              "submission-observation",
              `${context.executionKey}-perplexity-armed.json`,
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
        case "SUBMITTED": {
          const armed = this.prepared.get(context.executionKey)?.armed;
          if (armed === undefined)
            return this.review("No Perplexity armed-submission state is available");
          const result = await this.submission.submitExactlyOnce(
            page,
            armed,
            context.spec.exactPrompt,
          );
          if (result.status === "ZERO_EFFECT")
            return this.review("Perplexity submission produced zero scoped user turns");
          if (result.status === "AMBIGUOUS_EFFECT") {
            // Evidence on the path that stops the run: an ambiguous submission
            // is exactly when the observation is most worth having.
            return {
              ...this.review(result.reason),
              artifact: artifact(
                "submission-observation",
                `${context.executionKey}-perplexity-submission-unresolved.json`,
                {
                  schemaVersion: "1",
                  adapterVersion: this.version,
                  reason: result.reason,
                  diagnostics: result.diagnostics,
                },
              ),
            };
          }
          if (result.status === "DUPLICATE_EFFECT")
            return {
              outcome: "BLOCKED",
              blocker: blocker(
                "CONTAMINATED_DUPLICATE_SUBMISSION",
                "TERMINAL",
                "Perplexity submission produced multiple scoped user turns",
              ),
            };
          this.prepared.delete(context.executionKey);
          return {
            outcome: "SUCCESS",
            artifact: artifact(
              "submission-observation",
              `${context.executionKey}-perplexity-submitted.json`,
              result,
            ),
          };
        }
        case "ANSWER_STABLE": {
          const trace = await this.completion.observe(page, this.configuration.completionPolicy);
          if (trace.verdict !== "COMPLETE")
            // The trace is written whatever the verdict. A timeout is exactly
            // when it is most worth having: it records every sample's quorum
            // fields, so which member never settled is visible instead of being
            // guessed at from a bare "quorum did not complete".
            return {
              outcome: "REVIEW_REQUIRED",
              blocker: blocker(
                trace.verdict === "TIMEOUT" ? "RESPONSE_TIMEOUT" : "EXTRACTION_REVIEW",
                "REVIEW",
                "Perplexity completion quorum did not complete",
              ),
              artifact: artifact(
                "completion-trace",
                `${context.executionKey}-perplexity-completion-unresolved.json`,
                trace,
              ),
            };
          return {
            outcome: "SUCCESS",
            artifact: artifact(
              "completion-trace",
              `${context.executionKey}-perplexity-completion.json`,
              trace,
            ),
          };
        }
        case "SOURCES_SETTLED":
        case "EXTRACTED": {
          const extraction = await this.extraction.extract(page, true);
          if (extraction.state === "UNKNOWN")
            return {
              outcome: "REVIEW_REQUIRED",
              blocker: blocker("EXTRACTION_REVIEW", "REVIEW", extraction.reason),
            };
          // Projected into the shared extraction contract that
          // `ClassificationStageExecutor` reads, exactly as the ChatGPT and
          // Gemini adapters do.
          //
          // This adapter used to persist its own observation verbatim --
          // `state`, `raw`, `deduplicated` -- and the classification stage reads
          // `citationState` and `links`. Both were therefore `undefined`, the
          // classifier was handed nothing and never ran, and the stage reported
          // that it "did not return a usable result" for an extraction that was
          // in fact complete.
          //
          // The observation is kept alongside: `raw` and `deduplicated` carry
          // the control type and answer association per link, which is evidence
          // the flat `links` list cannot express.
          return {
            outcome: "SUCCESS",
            artifact: artifact(
              "extraction",
              `${context.executionKey}-perplexity-citations.json`,
              toExtractionArtifact(extraction, this.version),
            ),
          };
        }
        case "CAPTURED":
          return await this.captureEvidence(context, page);
        default:
          return this.review(`Perplexity stage ${context.stage} belongs to a later evidence phase`);
      }
    } catch (error) {
      if (error instanceof PerplexityPageStateError)
        return { outcome: "BLOCKED", blocker: error.blocker };
      return this.review(
        error instanceof Error ? error.message : "Unexpected Perplexity adapter error",
      );
    }
  }
  /**
   * Full-page conversation evidence.
   *
   * Mirrors the Gemini implementation: reload first because Perplexity streams
   * the answer in and keeps the sources pane transient, apply the capture layout
   * transaction, measure the turn and answer in document space, then validate
   * the saved file rather than trusting it. The layout mutations are always
   * restored, and a capture whose mutations could not be restored is refused
   * even if the image itself looks fine.
   */
  private async captureEvidence(
    context: StageExecutionContext,
    page: PerplexityDomPage,
  ): Promise<StageExecutionResult> {
    // Be on the conversation this execution created before capturing anything.
    //
    // A resume replays READY..EXTRACTED from checkpoints rather than executing
    // them, so a fresh browser session never navigated to the conversation and
    // the reload below would have captured whatever page was open. The address
    // comes from this execution's own SUBMITTED observation, read by the
    // application layer.
    const settle = this.configuration.captureSettleMs ?? 4000;
    const navigation = planCaptureNavigation(page.url(), context.recoveredConversationUrl);
    if (navigation.action === "REFUSE") return this.review(navigation.reason);
    if (navigation.action === "NAVIGATE") {
      await page.goto(navigation.url);
      await page.wait(settle);
      // Verified after landing, not before navigating: a conversation that has
      // been removed redirects to the home page, and capturing that would file
      // an unrelated screenshot as this execution's evidence.
      if (!isDurablePerplexityConversationUrl(page.url())) {
        return this.review(
          `CAPTURE_IDENTITY_UNAVAILABLE: the recorded conversation did not open; the page settled at ${page.url()}`,
        );
      }
    } else {
      await page.reload();
      await page.wait(settle);
    }

    const directory = mkdtempSync(
      join(this.configuration.captureDirectory ?? tmpdir(), "perplexity-capture-"),
    );
    const file = join(directory, "conversation-fullpage.png");
    const preparation = await this.captureLayout.prepareForCapture(page);
    let report: ScreenshotEvidenceReport | undefined;
    let bytes: Buffer | undefined;
    let restored: { restored: boolean; failures: readonly string[] };
    try {
      const documentHeight = await page.documentScrollHeight();
      const viewportHeight = await page.viewportHeight();
      const scroller = await resolveOne(this.selectors, page, "conversation.scroller");
      const measured = (await scroller?.scrollHeight()) ?? documentHeight;
      const within = (box: { documentTop: number; height: number } | undefined): boolean =>
        box !== undefined &&
        box.documentTop >= 0 &&
        box.documentTop + box.height <= documentHeight + 2;
      const turns = (await resolveUserTurns(this.selectors, page)) ?? [];
      const answers = (await resolveAll(this.selectors, page, "answer.container")) ?? [];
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

    if (!restored.restored)
      return {
        outcome: "BLOCKED",
        blocker: blocker(
          "CAPTURE_VALIDATION_FAILED",
          "REVIEW",
          "Perplexity capture layout mutations could not be fully restored",
        ),
      };
    if (report === undefined || bytes === undefined)
      return {
        outcome: "BLOCKED",
        blocker: blocker(
          "CAPTURE_VALIDATION_FAILED",
          "REVIEW",
          "Perplexity capture produced no validated image",
        ),
      };
    if (!report.valid)
      return {
        outcome: "BLOCKED",
        blocker: blocker(
          "CAPTURE_VALIDATION_FAILED",
          "REVIEW",
          "Perplexity capture was rejected as conversation evidence",
        ),
        artifact: artifact(
          "diagnostic",
          `${context.executionKey}-perplexity-capture-rejected.json`,
          report,
        ),
      };
    return {
      outcome: "SUCCESS",
      artifact: {
        kind: "evidence",
        logicalName: `${context.executionKey}-perplexity-conversation-fullpage.png`,
        contentType: "image/png",
        data: bytes,
      },
    };
  }

  /**
   * A REVIEW blocker, coded by what the message says went wrong.
   *
   * The code carries weight the message does not: `RESUMABLE_REVIEW_BLOCKERS`
   * keys on it, and only codes whose own contract proves nothing landed may be
   * re-attempted by an explicit resume. Anything unrecognised stays in the
   * OPERATOR_REVIEW_REQUIRED bucket, which no resume may clear.
   */
  private review(safeMessage: string): StageExecutionResult {
    const code = REVIEW_CODES_BY_PREFIX.find(([prefix]) => safeMessage.startsWith(prefix))?.[1];
    return {
      outcome: "REVIEW_REQUIRED",
      blocker: blocker(code ?? "OPERATOR_REVIEW_REQUIRED", "REVIEW", safeMessage),
    };
  }
}
