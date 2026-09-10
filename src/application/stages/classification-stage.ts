import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { classifyAnswer } from "../../domain/answer-classification.js";
import type { AnswerClassification, WorkbookScore } from "../../domain/answer-classification.js";
import type { Blocker, BlockerCode } from "../../domain/blockers.js";
import type { StageExecutionContext, StageExecutionResult } from "../../domain/execution.js";
import type { ArtifactRepository } from "../../persistence/artifact-repository.js";
import type { PythonToolExecutor } from "../../infrastructure/python-tool-runner.js";
import { findExecutionArtifact, readJsonArtifact } from "./execution-artifacts.js";
import type { ProviderCandidate, ProviderJudgmentSource } from "./provider-judgment.js";

/** The extraction artifact an adapter writes at EXTRACTED. */
export interface ExtractionArtifact {
  readonly citationState: "PRESENT" | "ABSENT" | "UNKNOWN";
  readonly links: readonly string[];
  readonly answerText: string;
}

/** The deterministic classifier's envelope (`classify_citations.py`). */
interface CitationEnvelope {
  readonly schema_version: string;
  readonly status: "CLASSIFIED" | "EXTRACTION_REVIEW";
  readonly citation: "Y" | "N" | null;
  readonly target_urls: readonly string[];
  /** Cited domains, each marked `requires_judgment` by the tool's own contract. */
  readonly other_provider_candidates?: readonly ProviderCandidate[];
  /** False when links could not be resolved, so the candidate list may be short. */
  readonly other_providers_complete?: boolean;
}

export interface ClassificationArtifact {
  readonly schemaVersion: "1";
  readonly executionKey: string;
  readonly runId: string;
  /** Digest of the extraction artifact this classification was derived from. */
  readonly extractionSha256: string;
  readonly citationState: ExtractionArtifact["citationState"];
  readonly citation: "Y" | "N" | null;
  readonly citationStatus: CitationEnvelope["status"];
  readonly targetUrls: readonly string[];
  readonly score: WorkbookScore | null;
  readonly namedPosition: number | null;
  readonly competitors: readonly string[];
  readonly answerClassificationStatus: "CLASSIFIED" | "REVIEW_REQUIRED" | "NOT_ATTEMPTED";
  readonly reviewReasons: readonly string[];
  readonly classifiedAt: string;
}

export interface ClassificationStageDependencies {
  readonly artifacts: ArtifactRepository;
  readonly python: PythonToolExecutor;
  readonly classifyScript: string;
  /** Production source is `DeterministicProviderJudgmentSource`. */
  readonly providerJudgments?: ProviderJudgmentSource;
}

/**
 * Names the fields an extraction artifact is missing, in the caller's terms.
 *
 * Every adapter must present the same three: which citation state was observed,
 * the answer-associated links, and the answer text.
 */
/**
 * Reads an extraction artifact written before the adapters shared a contract.
 *
 * Extraction artifacts are durable: they outlive the adapter version that wrote
 * them, and a run blocked at CLASSIFIED replays `EXTRACTED` from its checkpoint
 * rather than re-executing it, so the stored bytes are never rewritten. Fixing
 * the producer therefore does nothing for work already captured -- which is
 * exactly what happened to the Perplexity row: the adapter was corrected, the
 * resume re-ran classification, and it read the same pre-contract artifact and
 * refused it again.
 *
 * The contract fields are recoverable without touching a page, because the
 * legacy shape holds the same facts under different names: `state` is the
 * citation state, and the answer-associated entries of `deduplicated` are the
 * links. Nothing is inferred or defaulted -- an artifact that does not carry
 * them still fails the check that follows.
 *
 * Keyed on the absence of `schemaVersion`, which every contract-shaped artifact
 * carries.
 */
export function migrateLegacyExtraction(
  stored: Record<string, unknown>,
): Partial<ExtractionArtifact> {
  if (typeof stored["schemaVersion"] === "string") {
    return stored;
  }
  const migrated: Record<string, unknown> = { ...stored };
  const state = stored["state"];
  if (
    migrated["citationState"] === undefined &&
    (state === "PRESENT" || state === "ABSENT" || state === "UNKNOWN")
  ) {
    migrated["citationState"] = state;
  }
  const deduplicated = stored["deduplicated"];
  if (migrated["links"] === undefined && Array.isArray(deduplicated)) {
    migrated["links"] = Object.freeze(
      deduplicated
        .filter(
          (entry): entry is { href: string } =>
            typeof entry === "object" &&
            entry !== null &&
            (entry as { answerAssociated?: unknown }).answerAssociated === true &&
            typeof (entry as { href?: unknown }).href === "string",
        )
        .map((entry) => entry.href),
    );
  }
  return migrated;
}

export function describeExtractionGaps(value: Partial<ExtractionArtifact>): readonly string[] {
  const gaps: string[] = [];
  if (
    value.citationState !== "PRESENT" &&
    value.citationState !== "ABSENT" &&
    value.citationState !== "UNKNOWN"
  ) {
    gaps.push("citationState is absent or not one of PRESENT/ABSENT/UNKNOWN");
  }
  if (!Array.isArray(value.links)) gaps.push("links is absent or not an array");
  else if (value.links.some((link) => typeof link !== "string"))
    gaps.push("links holds a non-string entry");
  if (typeof value.answerText !== "string") gaps.push("answerText is absent or not a string");
  return Object.freeze(gaps);
}

function blocker(code: BlockerCode, safeMessage: string): Blocker {
  return Object.freeze({
    code,
    disposition: "REVIEW" as const,
    observedAt: new Date().toISOString(),
    safeMessage,
  });
}

function artifactOf(name: string, data: unknown) {
  return {
    kind: "classification" as const,
    logicalName: name,
    contentType: "application/json",
    data: JSON.stringify(data),
  };
}

/**
 * Turns one execution's stored evidence into workbook-ready values.
 *
 * It opens no browser and submits nothing, which is what makes it safe to run
 * on resume: everything it needs is already durable. Re-running it cannot
 * resubmit a prompt because it has no path to the platform at all.
 */
export class ClassificationStageExecutor {
  public constructor(private readonly dependencies: ClassificationStageDependencies) {}

  public async execute(context: StageExecutionContext): Promise<StageExecutionResult> {
    const lookup = findExecutionArtifact(context.priorArtifacts, this.dependencies.artifacts, {
      runId: context.runId,
      executionKey: context.executionKey,
      kind: "extraction",
    });
    if (lookup.status === "ABSENT") {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "MISSING_DURABLE_ARTIFACT",
          "No extraction artifact belongs to this execution, so there is nothing to classify",
        ),
      };
    }
    if (lookup.status === "AMBIGUOUS") {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "EXTRACTION_REVIEW",
          `This execution has ${String(lookup.count)} indistinguishable extraction artifacts; which answer to classify is not established`,
        ),
      };
    }
    if (lookup.status === "INTEGRITY_FAILURE") {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "MISSING_DURABLE_ARTIFACT",
          `The extraction artifact failed its integrity check (${lookup.reason})`,
        ),
      };
    }

    const stored = readJsonArtifact<Record<string, unknown>>(
      this.dependencies.artifacts,
      lookup.reference,
    );
    // An artifact already on disk may predate the shared contract.
    const parsed = migrateLegacyExtraction(stored);
    // Checked, not asserted.
    //
    // `readJsonArtifact<T>` is a cast over parsed JSON: the interface is a claim
    // about the file, not a check of it. One adapter wrote a different shape,
    // every field came back `undefined`, and the failure surfaced as a generic
    // "classifier returned nothing" rather than "this artifact is missing
    // `links`". Naming the missing field is the difference between a five-minute
    // diagnosis and a long one.
    const missing = describeExtractionGaps(parsed);
    if (missing.length > 0) {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "EXTRACTION_REVIEW",
          `The extraction artifact does not satisfy the classification contract: ${missing.join(", ")}`,
        ),
      };
    }
    const extraction = parsed as ExtractionArtifact;

    const citation = await this.classifyCitations(extraction, context.spec.targetHostname);
    if (citation === undefined) {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "EXTRACTION_REVIEW",
          `The deterministic citation classifier did not return a usable result${
            this.#lastClassifierFailure === undefined ? "" : `: ${this.#lastClassifierFailure}`
          }`,
        ),
      };
    }

    const answer = this.classifyAnswerFromJudgments(context, extraction, citation);
    const reviewReasons = [...answer.reasons];
    if (citation.status === "EXTRACTION_REVIEW") reviewReasons.push("CITATION_EXTRACTION_REVIEW");

    const artifact: ClassificationArtifact = Object.freeze({
      schemaVersion: "1",
      executionKey: context.executionKey,
      runId: context.runId,
      extractionSha256: lookup.reference.sha256,
      citationState: extraction.citationState,
      // A review outcome is recorded as null. It is never rounded to Y or N:
      // the workbook builder refuses a null citation rather than writing either.
      citation: citation.status === "EXTRACTION_REVIEW" ? null : citation.citation,
      citationStatus: citation.status,
      targetUrls: Object.freeze([...citation.target_urls]),
      score: answer.score,
      namedPosition: answer.namedPosition,
      competitors: answer.competitors,
      answerClassificationStatus: answer.status,
      reviewReasons: Object.freeze([...new Set(reviewReasons)]),
      classifiedAt: new Date().toISOString(),
    });

    const draft = artifactOf(`${context.executionKey}-classification.json`, artifact);

    // A citation the run cannot settle stops here for review, but the artifact
    // travels with the stop: the evidence for a review decision is exactly what
    // a reviewer needs, and a failing path that writes nothing was the defect
    // pattern of the last two sessions.
    const requiresCitation = context.spec.outputFields.includes("citation");
    if (requiresCitation && artifact.citation === null) {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "EXTRACTION_REVIEW",
          "The citation could not be established deterministically and must not be recorded as Y or N",
        ),
        artifact: draft,
      };
    }
    // Every field the answer classification produces is gated together. A null
    // position is legitimate once the answer settled -- the target can be absent,
    // or named without being recommended -- so the gate is the classification
    // status, not the value. Silently omitting an approved field would leave a
    // blank cell that reads as a measured result.
    const answerDerivedFields = ["score", "named-position", "competitors"] as const;
    const requiredAnswerFields = answerDerivedFields.filter((field) =>
      context.spec.outputFields.includes(field),
    );
    if (requiredAnswerFields.length > 0 && artifact.answerClassificationStatus !== "CLASSIFIED") {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "COMPETITOR_REVIEW",
          `The approved scope writes ${requiredAnswerFields.join(", ")}, but the answer classification did not settle: ${artifact.reviewReasons.join(", ")}`,
        ),
        artifact: draft,
      };
    }

    return { outcome: "SUCCESS", artifact: draft };
  }

  /**
   * Runs the deterministic citation classifier over this execution's links.
   *
   * Reuses `classify_citations.py` rather than reimplementing hostname
   * normalisation, redirector resolution and the opaque-redirector rules in
   * TypeScript -- the Python tool is the tested authority for all of it.
   */
  /** Why the last classifier invocation produced nothing. Diagnostic only. */
  #lastClassifierFailure: string | undefined;

  private async classifyCitations(
    extraction: ExtractionArtifact,
    targetHostname: string,
  ): Promise<CitationEnvelope | undefined> {
    const directory = mkdtempSync(join(tmpdir(), "seo-classify-"));
    const urlsPath = join(directory, "urls.json");
    try {
      writeFileSync(urlsPath, JSON.stringify(extraction.links), "utf8");
      const rendered =
        extraction.citationState === "PRESENT"
          ? "yes"
          : extraction.citationState === "ABSENT"
            ? "no"
            : "unknown";
      const result = await this.dependencies.python.run<CitationEnvelope>(
        this.dependencies.classifyScript,
        ["--target", targetHostname, "--urls-json", urlsPath, "--citations-rendered", rendered],
      );
      if (result.exitCode !== 0 && result.stdout.status === undefined) {
        this.#lastClassifierFailure = `the classifier exited ${String(result.exitCode)} without a status`;
        return undefined;
      }
      return result.stdout;
    } catch (error) {
      // Swallowing this is what turned a missing field into an unexplained
      // failure. The message is the tool's own, never page or prompt content.
      this.#lastClassifierFailure = error instanceof Error ? error.message : "unknown failure";
      return undefined;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  /**
   * Applies the approved H and I rules to providers proven to be in the answer.
   *
   * Names are never invented here. They arrive from this execution's own
   * evidence -- the citation classifier's anchor text, plus the operator's
   * approved target names -- and the judgment source has already confirmed each
   * one appears verbatim in the answer. What this method adds is the approved
   * rule set, unchanged, applied to that measured input.
   */
  private classifyAnswerFromJudgments(
    context: StageExecutionContext,
    extraction: ExtractionArtifact,
    citation: CitationEnvelope,
  ): {
    readonly status: ClassificationArtifact["answerClassificationStatus"];
    readonly score: WorkbookScore | null;
    readonly namedPosition: number | null;
    readonly competitors: readonly string[];
    readonly reasons: readonly string[];
  } {
    const source = this.dependencies.providerJudgments;
    if (source === undefined) {
      return {
        status: "NOT_ATTEMPTED",
        score: null,
        namedPosition: null,
        competitors: Object.freeze([]),
        reasons: Object.freeze(["NO_PROVIDER_JUDGMENT_SOURCE_CONFIGURED"]),
      };
    }

    const derived = source.judgmentsFor({
      runId: context.runId,
      executionKey: context.executionKey,
      answerText: extraction.answerText,
      targetHostname: context.spec.targetHostname,
      targetUrls: citation.target_urls,
      candidates: citation.other_provider_candidates ?? [],
      // Absent means the tool did not report completeness; treated as incomplete
      // because an unknown-completeness list cannot support a position claim.
      otherProvidersComplete: citation.other_providers_complete ?? false,
    });
    if (derived.status === "REVIEW_REQUIRED") {
      return {
        status: "REVIEW_REQUIRED",
        score: null,
        namedPosition: null,
        competitors: Object.freeze([]),
        reasons: derived.reasons,
      };
    }

    // Every mention was located verbatim in THIS execution's answer text by the
    // judgment source, so nothing unverified reaches the approved rules.
    const classification: AnswerClassification = classifyAnswer({
      association: "ESTABLISHED",
      mentions: derived.mentions,
      citedTargetUrls: Object.freeze([...citation.target_urls]),
    });
    if (classification.status === "REVIEW_REQUIRED") {
      return {
        status: "REVIEW_REQUIRED",
        score: null,
        namedPosition: null,
        competitors: Object.freeze([]),
        reasons: classification.reasons,
      };
    }
    const targetNames = new Set(
      derived.judgments.filter((judgment) => judgment.isTarget).map((judgment) => judgment.name),
    );
    return {
      status: "CLASSIFIED",
      score: classification.score,
      namedPosition: classification.namedPosition,
      // Competitors are the meaningfully named providers other than the target,
      // in rendered answer order.
      competitors: Object.freeze(
        classification.orderedProviders.filter((name) => !targetNames.has(name)),
      ),
      reasons: Object.freeze([]),
    };
  }
}
