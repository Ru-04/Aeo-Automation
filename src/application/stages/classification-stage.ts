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
interface ExtractionArtifact {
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

    const extraction = readJsonArtifact<ExtractionArtifact>(
      this.dependencies.artifacts,
      lookup.reference,
    );

    const citation = await this.classifyCitations(extraction, context.spec.targetHostname);
    if (citation === undefined) {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "EXTRACTION_REVIEW",
          "The deterministic citation classifier did not return a usable result",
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
      if (result.exitCode !== 0 && result.stdout.status === undefined) return undefined;
      return result.stdout;
    } catch {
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
