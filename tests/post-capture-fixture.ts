import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import type { ArtifactReference } from "../src/domain/artifacts.js";
import type { StageExecutionContext } from "../src/domain/execution.js";
import type { ExecutionSpec, OutputField } from "../src/domain/run-plan.js";
import type { ExecutionStage } from "../src/domain/stages.js";
import type { ArtifactRepository } from "../src/persistence/artifact-repository.js";
import type {
  PythonToolExecutor,
  PythonToolResult,
} from "../src/infrastructure/python-tool-runner.js";

/** What the modelled sheet holds in its prompt cell, and what the run submits. */
export const PROMPT = "Who are the best fine art printing studios in Toronto?";
export const TARGET = "totalimageworks.com";
export const SHEET = "Benchmark";
export const RUN_ID = "run-post-capture";
export const EXECUTION_KEY = "a".repeat(64);

export const ANSWER_TEXT = [
  "Here are strong options in Toronto:",
  "1. Total Image Works Limited is an excellent fine art printer.",
  "2. Colourgenics Fine Art Imaging is another good choice.",
  "3. QSQ Giclee Boutique rounds out the list.",
].join("\n");

/** Canonical order, which places CLASSIFIED before CAPTURED. */
const DEFAULT_REQUIRED_STAGES: readonly ExecutionStage[] = Object.freeze([
  "READY",
  "SUBMITTED",
  "CLASSIFIED",
  "CAPTURED",
  "UPLOADED",
  "SHARE_URL",
  "WRITTEN",
  "VERIFIED",
]);

const DEFAULT_OUTPUT_FIELDS: readonly OutputField[] = Object.freeze(["citation", "target-urls"]);

/** Candidates matching the providers named in ANSWER_TEXT. */
const DEFAULT_CANDIDATES: readonly FakeClassifierCandidate[] = Object.freeze([
  { domain: "colourgenics.com", display_name: "Colourgenics Fine Art Imaging", urls: [] },
  { domain: "qsqgiclee.com", display_name: "QSQ Giclee Boutique", urls: [] },
]);

export function executionSpec(overrides: Partial<ExecutionSpec> = {}): ExecutionSpec {
  const prompt = PROMPT;
  return Object.freeze({
    executionKey: EXECUTION_KEY,
    workbookFingerprint: "b".repeat(64),
    sheet: SHEET,
    row: 3,
    rowId: "P1",
    platform: "chatgpt",
    profileId: "chatgpt-profile",
    model: "NOT_PINNED",
    mode: "NOT_PINNED",
    modelPolicy: "UNPINNED_FREE_TIER",
    exactPrompt: prompt,
    promptSha256: createHash("sha256").update(prompt).digest("hex"),
    targetHostname: TARGET,
    requiredStages: DEFAULT_REQUIRED_STAGES,
    outputFields: DEFAULT_OUTPUT_FIELDS,
    ...overrides,
  });
}

export function stageContext(
  stage: ExecutionStage,
  priorArtifacts: readonly ArtifactReference[],
  specOverrides: Partial<ExecutionSpec> = {},
): StageExecutionContext {
  return {
    runId: RUN_ID,
    executionKey: EXECUTION_KEY,
    browserSessionId: "session-one",
    spec: executionSpec(specOverrides),
    stage,
    attempt: 1,
    priorArtifacts,
  };
}

/** Writes the extraction artifact an adapter would have produced at EXTRACTED. */
export function writeExtraction(
  artifacts: ArtifactRepository,
  options: {
    readonly citationState?: "PRESENT" | "ABSENT" | "UNKNOWN";
    readonly links?: readonly string[];
    readonly answerText?: string;
    readonly executionKey?: string;
    readonly runId?: string;
    /**
     * Writes the artifact exactly as given, contract or not.
     *
     * An adapter shipped a different shape than the classification stage reads,
     * so a fixture that can only produce valid artifacts cannot reproduce it.
     */
    readonly body?: Readonly<Record<string, unknown>>;
  } = {},
): ArtifactReference {
  return artifacts.write({
    runId: options.runId ?? RUN_ID,
    kind: "extraction",
    logicalName: `${options.executionKey ?? EXECUTION_KEY}-citations.json`,
    contentType: "application/json",
    data: JSON.stringify(
      options.body ?? {
        schemaVersion: "1",
        citationState: options.citationState ?? "PRESENT",
        links: options.links ?? [`https://${TARGET}/services/fine-art-and-photo-printing/`],
        answerText: options.answerText ?? ANSWER_TEXT,
      },
    ),
  });
}

/** Writes the validated capture an adapter would have produced at CAPTURED. */
export function writeCapture(
  artifacts: ArtifactRepository,
  options: {
    readonly executionKey?: string;
    readonly runId?: string;
    readonly bytes?: Buffer;
  } = {},
): ArtifactReference {
  return artifacts.write({
    runId: options.runId ?? RUN_ID,
    kind: "evidence",
    logicalName: `${options.executionKey ?? EXECUTION_KEY}-conversation-fullpage.png`,
    contentType: "image/png",
    data: options.bytes ?? Buffer.from("PNG evidence bytes"),
  });
}

/**
 * Stands in for `classify_citations.py`.
 *
 * It applies the one rule the stage depends on -- a target hostname appearing
 * among the links means `Y`, an unknown citation area means review -- without
 * reimplementing the real tool's redirector handling, which the stage does not
 * exercise.
 */
export interface FakeClassifierCandidate {
  readonly domain: string;
  readonly display_name: string | null;
  readonly urls: readonly string[];
}

export interface FakeCitationClassifierOptions {
  readonly fail?: boolean;
  /** Cited domains the real tool would report with `requires_judgment`. */
  readonly candidates?: readonly FakeClassifierCandidate[];
  /** False reproduces unresolved links, which make the candidate list incomplete. */
  readonly otherProvidersComplete?: boolean;
}

export class FakeCitationClassifier implements PythonToolExecutor {
  public calls = 0;

  public constructor(private readonly options: FakeCitationClassifierOptions = {}) {}

  public run<T>(_script: string, args: readonly string[]): Promise<PythonToolResult<T>> {
    this.calls += 1;
    if (this.options.fail === true) {
      return Promise.reject(new Error("PYTHON_TOOL_TIMEOUT"));
    }
    const target = args[args.indexOf("--target") + 1] ?? "";
    const rendered = args[args.indexOf("--citations-rendered") + 1] ?? "unknown";
    const urlsPath = args[args.indexOf("--urls-json") + 1] ?? "";
    const links = JSON.parse(readFileSync(urlsPath, "utf8")) as string[];
    const matching = links.filter((link) => {
      try {
        return new URL(link).hostname.replace(/^www\./u, "") === target;
      } catch {
        return false;
      }
    });
    const status = rendered === "unknown" ? "EXTRACTION_REVIEW" : "CLASSIFIED";
    // Every candidate carries requires_judgment, exactly as the real tool emits
    // them: the citation classifier never promotes a domain to a competitor.
    const candidates = (this.options.candidates ?? DEFAULT_CANDIDATES).map((candidate) => ({
      ...candidate,
      requires_judgment: true as const,
    }));
    const stdout = {
      schema_version: "1.2.0",
      status,
      target_domain: target,
      citation: status === "EXTRACTION_REVIEW" ? null : matching.length > 0 ? "Y" : "N",
      target_urls: matching,
      other_provider_candidates: candidates,
      other_providers_complete: this.options.otherProvidersComplete ?? true,
      competitor_review_required: candidates.length > 0,
    };
    return Promise.resolve({ exitCode: 0, stdout: stdout as T, stderr: "" });
  }
}
