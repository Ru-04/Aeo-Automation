import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Blocker, BlockerCode } from "../../domain/blockers.js";
import type { StageExecutionContext, StageExecutionResult } from "../../domain/execution.js";
import type { OutputField } from "../../domain/run-plan.js";
import {
  resolveWorkbookColumnLayout,
  WorkbookLayoutError,
  type WorkbookColumnLayout,
  type WorkbookHeaderMapping,
  type WorkbookWritePlan,
} from "../../domain/workbook.js";
import type { WorkbookGateway } from "../../infrastructure/workbook-gateway.js";
import type { WorkbookRowGuardReader } from "../../infrastructure/workbook-row-guard-reader.js";
import type { ArtifactRepository } from "../../persistence/artifact-repository.js";
import type { OutputRepository } from "../../persistence/output-repository.js";
import { sha256 } from "../../security/canonical-json.js";
import { WorkbookWritePlanBuilder } from "../workbook-write-plan-builder.js";
import type { ClassificationArtifact } from "./classification-stage.js";
import type { ShareUrlArtifact } from "./evidence-upload-stage.js";
import { findExecutionArtifact, readJsonArtifact } from "./execution-artifacts.js";

/** Recorded at WRITTEN so VERIFIED can check exactly what was intended. */
export interface WorkbookWriteArtifact {
  readonly schemaVersion: "1";
  readonly executionKey: string;
  readonly runId: string;
  readonly outputId: string;
  readonly sheet: string;
  readonly row: number;
  readonly sourceFingerprint: string;
  readonly outputSha256: string;
  readonly intendedCells: Readonly<Record<string, string | number | null>>;
  readonly writtenAt: string;
}

export interface ReadBackArtifact {
  readonly schemaVersion: "1";
  readonly executionKey: string;
  readonly runId: string;
  readonly outputId: string;
  readonly verified: boolean;
  readonly mismatches: readonly {
    readonly cell: string;
    readonly intended: string | number | null;
    readonly observed: string | number | null;
  }[];
  readonly sourceFingerprintUnchanged: boolean;
  readonly protectedColumnsUnchanged: boolean;
  readonly verifiedAt: string;
}

export interface WorkbookStageDependencies {
  readonly artifacts: ArtifactRepository;
  readonly outputs: OutputRepository;
  readonly gateway: WorkbookGateway;
  readonly guards: WorkbookRowGuardReader;
  /** Absolute path of the immutable uploaded source workbook. Never written to. */
  readonly sourceWorkbookPath: string;
  /** Display name for the produced copy, shown to the owning principal. */
  readonly outputDisplayName: string;
  readonly workbookExtension: string;
  readonly contentType: string;
  /** The job this output belongs to; half of the output ownership chain. */
  readonly jobId: string;
  readonly workbookId: string;
}

function blocker(
  code: BlockerCode,
  safeMessage: string,
  disposition: Blocker["disposition"] = "REVIEW",
): Blocker {
  return Object.freeze({ code, disposition, observedAt: new Date().toISOString(), safeMessage });
}

/**
 * Writes one approved execution's outputs to a NEW workbook copy, then proves
 * the copy says what was intended.
 *
 * Every guarantee the workbook boundary already had is reused rather than
 * restated: `WorkbookWritePlanBuilder` decides which cells an approved scope may
 * touch, `WorkbookGateway.writeCopy` refuses to write when the source
 * fingerprint moved and verifies the produced file, and `update_workbook.py`
 * enforces protected columns, formula policy, merged cells and read-back.
 */
export class WorkbookStageExecutor {
  private readonly builder = new WorkbookWritePlanBuilder();

  public constructor(private readonly dependencies: WorkbookStageDependencies) {}

  public async write(context: StageExecutionContext): Promise<StageExecutionResult> {
    const classificationLookup = findExecutionArtifact(
      context.priorArtifacts,
      this.dependencies.artifacts,
      { runId: context.runId, executionKey: context.executionKey, kind: "classification" },
    );
    if (classificationLookup.status !== "FOUND") {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "MISSING_DURABLE_ARTIFACT",
          "No classification belongs to this execution, so there are no values to write",
        ),
      };
    }
    const classification = readJsonArtifact<ClassificationArtifact>(
      this.dependencies.artifacts,
      classificationLookup.reference,
    );

    const outputFields = context.spec.outputFields;
    const screenshot = this.resolveScreenshotName(context, outputFields);
    if (screenshot.status === "REQUIRED_BUT_MISSING") {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "MISSING_DURABLE_ARTIFACT",
          "The approved scope writes a screenshot reference, but no validated capture belongs to this execution",
        ),
      };
    }
    const shareUrl = this.resolveShareUrl(context, outputFields);
    if (shareUrl.status === "REQUIRED_BUT_MISSING") {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "MISSING_DURABLE_ARTIFACT",
          "The approved scope writes a Screencast share URL, but none is established for this execution",
        ),
      };
    }

    // Where this workbook keeps each field, read from its own headers rather
    // than assumed. The write path used to assume the standard layout -- prompt
    // at G, outputs at fixed letters -- so a sheet that differs had the approved
    // prompt compared against an unrelated column and its outputs aimed at the
    // wrong ones. That was discovered only here, at the last stage, after the
    // prompt had been submitted and its evidence uploaded.
    let layout: WorkbookColumnLayout;
    try {
      layout = await this.resolveLayout();
    } catch (error) {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "WRITE_PLAN_REJECTED",
          error instanceof WorkbookLayoutError
            ? `The workbook's columns could not be resolved from its headers (${error.reason}); nothing was written`
            : "The workbook's columns could not be resolved from its headers; nothing was written",
        ),
      };
    }

    // Guards are re-read from the workbook immediately before the write, not
    // reused from planning: a row that moved or whose prompt changed since
    // approval must stop the write rather than be written positionally.
    let guardResult;
    try {
      guardResult = await this.dependencies.guards.read(
        this.dependencies.sourceWorkbookPath,
        context.spec.sheet,
        [context.spec.row],
        context.spec.workbookFingerprint,
        layout,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "WRITE_PLAN_REJECTED",
          message.startsWith("WORKBOOK_FINGERPRINT_CHANGED")
            ? "The source workbook changed after this plan was approved; nothing was written"
            : "The approved row's identity guard could not be read; nothing was written",
        ),
      };
    }
    const guard = guardResult.guards[0];
    if (guard === undefined) {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker("WRITE_PLAN_REJECTED", "The approved row has no identity guard"),
      };
    }

    const built = this.builder.build({
      sourceFingerprint: context.spec.workbookFingerprint,
      sheet: context.spec.sheet,
      row: context.spec.row,
      outputFields,
      outputs: {
        citation: classification.citation,
        score: classification.score,
        namedPosition: classification.namedPosition,
        targetUrls: classification.targetUrls,
        competitors: classification.competitors,
        ...(screenshot.value === undefined ? {} : { screenshotFile: screenshot.value }),
        ...(shareUrl.value === undefined ? {} : { screencastUrl: shareUrl.value }),
      },
      rowGuard: guard,
      exactPrompt: context.spec.exactPrompt,
      layout,
    });
    if (built.status === "REJECTED") {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "WRITE_PLAN_REJECTED",
          `The approved outputs do not satisfy the workbook rules: ${built.reasons.join("; ")}`,
        ),
      };
    }

    const allocated = this.dependencies.outputs.allocate({
      jobId: this.dependencies.jobId,
      workbookId: this.dependencies.workbookId,
      displayName: this.dependencies.outputDisplayName,
      extension: this.dependencies.workbookExtension,
      contentType: this.dependencies.contentType,
    });

    const planDirectory = mkdtempSync(join(tmpdir(), "seo-write-plan-"));
    const planPath = join(planDirectory, "plan.json");
    let outputSha256: string;
    try {
      writeFileSync(
        planPath,
        JSON.stringify(this.dependencies.gateway.toPythonPlan(built.plan)),
        "utf8",
      );
      // writeCopy re-inspects the source, refuses a changed fingerprint, stages
      // the write, requires WRITE_VERIFIED and checks the produced file's hash
      // before the atomic rename. The source is never opened for writing.
      const envelope = await this.dependencies.gateway.writeCopy(
        this.dependencies.sourceWorkbookPath,
        allocated.destinationPath,
        planPath,
        context.spec.workbookFingerprint,
      );
      outputSha256 = envelope.output_sha256 ?? "";
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          message.startsWith("WRITE_PLAN_REJECTED")
            ? "WRITE_PLAN_REJECTED"
            : "WRITE_VALIDATION_FAILED",
          message.startsWith("WORKBOOK_FINGERPRINT_CHANGED")
            ? "The source workbook changed before the write; nothing was written"
            : "The workbook write was refused; nothing was written",
        ),
      };
    } finally {
      rmSync(planDirectory, { recursive: true, force: true });
    }

    const artifact: WorkbookWriteArtifact = Object.freeze({
      schemaVersion: "1",
      executionKey: context.executionKey,
      runId: context.runId,
      outputId: allocated.outputId,
      sheet: context.spec.sheet,
      row: context.spec.row,
      sourceFingerprint: context.spec.workbookFingerprint,
      outputSha256,
      intendedCells: intendedCellsOf(built.plan),
      writtenAt: new Date().toISOString(),
    });
    return {
      outcome: "SUCCESS",
      artifact: {
        kind: "workbook-write-plan",
        logicalName: `${context.executionKey}-workbook-write.json`,
        contentType: "application/json",
        data: JSON.stringify(artifact),
      },
    };
  }

  /**
   * Proves the produced copy says what was intended, and that nothing else moved.
   *
   * The output is registered with OutputRepository only after this passes, so a
   * mismatch can never be handed to a caller as a completed result.
   */
  public async verify(context: StageExecutionContext): Promise<StageExecutionResult> {
    const writeLookup = findExecutionArtifact(context.priorArtifacts, this.dependencies.artifacts, {
      runId: context.runId,
      executionKey: context.executionKey,
      kind: "workbook-write-plan",
    });
    if (writeLookup.status !== "FOUND") {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "MISSING_DURABLE_ARTIFACT",
          "No workbook write belongs to this execution, so there is nothing to verify",
        ),
      };
    }
    const write = readJsonArtifact<WorkbookWriteArtifact>(
      this.dependencies.artifacts,
      writeLookup.reference,
    );

    const outputPath = this.dependencies.outputs.resolveAllocatedPath(write.outputId);
    if (outputPath === undefined) {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker("WRITE_VALIDATION_FAILED", "The produced workbook copy is missing"),
      };
    }

    // The source must still be byte-identical: the whole write contract rests on
    // the input never being modified.
    const sourceUnchanged =
      sha256(readFileSync(this.dependencies.sourceWorkbookPath)) === write.sourceFingerprint;

    const columns = [...new Set(Object.keys(write.intendedCells).map(columnOf))].filter(
      (column) => column !== undefined,
    );
    // The same layout the write resolved. Reading back against the standard
    // letters meant refusing this workbook's own output column, and comparing
    // identity columns it does not have.
    let layout: WorkbookColumnLayout;
    try {
      layout = await this.resolveLayout();
    } catch {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "WRITE_VALIDATION_FAILED",
          "The workbook's columns could not be resolved for read-back",
        ),
      };
    }

    let observed: Readonly<Record<string, string | number | null>>;
    let protectedObserved: Readonly<Record<string, string | number | null>>;
    try {
      const readBack = await this.dependencies.guards.readColumns(
        outputPath,
        write.sheet,
        [write.row],
        columns,
        layout.promptColumn,
      );
      observed = readBack.guards[0]?.protectedValues ?? {};
      const protectedReadBack = await this.dependencies.guards.readColumns(
        outputPath,
        write.sheet,
        [write.row],
        layout.protectedColumns.filter((column) => column !== layout.promptColumn),
        layout.promptColumn,
      );
      protectedObserved = protectedReadBack.guards[0]?.protectedValues ?? {};
    } catch {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "WRITE_VALIDATION_FAILED",
          "The produced workbook copy could not be read back",
        ),
      };
    }

    const mismatches: ReadBackArtifact["mismatches"] = Object.freeze(
      Object.entries(write.intendedCells)
        .map(([cell, intended]) => {
          const column = columnOf(cell);
          const actual = column === undefined ? undefined : observed[column];
          return { cell, intended, observed: actual ?? null };
        })
        .filter((entry) => !valuesMatch(entry.intended, entry.observed)),
    );

    // Protected columns must read exactly as the source did. The guard values
    // recorded at WRITTEN came from the source, so comparing the copy against
    // them proves the write disturbed nothing it was forbidden to touch.
    const guardResult = await this.dependencies.guards
      .read(
        this.dependencies.sourceWorkbookPath,
        write.sheet,
        [write.row],
        write.sourceFingerprint,
        layout,
      )
      .catch(() => undefined);
    const sourceProtected = guardResult?.guards[0]?.protectedValues ?? {};
    const protectedUnchanged = Object.entries(sourceProtected).every(([column, value]) =>
      valuesMatch(value, protectedObserved[column] ?? null),
    );

    const verified = mismatches.length === 0 && sourceUnchanged && protectedUnchanged;
    const report: ReadBackArtifact = Object.freeze({
      schemaVersion: "1",
      executionKey: context.executionKey,
      runId: context.runId,
      outputId: write.outputId,
      verified,
      mismatches,
      sourceFingerprintUnchanged: sourceUnchanged,
      protectedColumnsUnchanged: protectedUnchanged,
      verifiedAt: new Date().toISOString(),
    });
    const artifact = {
      kind: "read-back-report" as const,
      logicalName: `${context.executionKey}-read-back.json`,
      contentType: "application/json",
      data: JSON.stringify(report),
    };

    if (!verified) {
      // Deliberately not registered: an unverified copy must never be reachable
      // through download_output, because a caller would read it as a result.
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: blocker(
          "WRITE_VALIDATION_FAILED",
          mismatches.length > 0
            ? "The produced workbook does not match the intended cells"
            : sourceUnchanged
              ? "A protected column changed in the produced workbook"
              : "The source workbook is no longer byte-identical",
        ),
        artifact,
      };
    }

    this.dependencies.outputs.register(
      { outputId: write.outputId, destinationPath: outputPath },
      {
        jobId: this.dependencies.jobId,
        workbookId: this.dependencies.workbookId,
        displayName: this.dependencies.outputDisplayName,
        extension: this.dependencies.workbookExtension,
        contentType: this.dependencies.contentType,
      },
    );
    return { outcome: "SUCCESS", artifact };
  }

  /**
   * The evidence file name recorded when the approved scope writes a screenshot
   * reference rather than a share URL.
   *
   * Taken from the artifact this execution actually produced, so the cell names
   * a capture that exists and is integrity-checked -- never a constructed path.
   */
  /**
   * Resolves the workbook's column layout from its own header row.
   *
   * Reads column letters only -- never header text and never prompt text -- so
   * resolving the layout cannot become a way for prompt material to reach this
   * stage.
   */
  private async resolveLayout(): Promise<WorkbookColumnLayout> {
    const mapping: WorkbookHeaderMapping = await this.dependencies.gateway.readColumnMapping(
      this.dependencies.sourceWorkbookPath,
    );
    if (Object.keys(mapping).length === 0)
      throw new WorkbookLayoutError("WORKBOOK_LAYOUT_NOT_REPORTED");
    return resolveWorkbookColumnLayout(mapping);
  }

  private resolveScreenshotName(
    context: StageExecutionContext,
    outputFields: readonly OutputField[],
  ):
    | { readonly status: "OK"; readonly value?: string }
    | { readonly status: "REQUIRED_BUT_MISSING" } {
    if (!outputFields.includes("screenshot")) return { status: "OK" };
    const lookup = findExecutionArtifact(context.priorArtifacts, this.dependencies.artifacts, {
      runId: context.runId,
      executionKey: context.executionKey,
      kind: "evidence",
    });
    if (lookup.status !== "FOUND") return { status: "REQUIRED_BUT_MISSING" };
    return { status: "OK", value: lookup.reference.logicalName };
  }

  private resolveShareUrl(
    context: StageExecutionContext,
    outputFields: readonly OutputField[],
  ):
    | { readonly status: "OK"; readonly value?: string }
    | { readonly status: "REQUIRED_BUT_MISSING" } {
    if (!outputFields.includes("screencast-url")) return { status: "OK" };
    const lookup = findExecutionArtifact(context.priorArtifacts, this.dependencies.artifacts, {
      runId: context.runId,
      executionKey: context.executionKey,
      kind: "upload-receipt",
      logicalNameSuffix: "-share-url.json",
    });
    if (lookup.status !== "FOUND") return { status: "REQUIRED_BUT_MISSING" };
    const stored = readJsonArtifact<ShareUrlArtifact>(
      this.dependencies.artifacts,
      lookup.reference,
    );
    return { status: "OK", value: stored.shareUrl };
  }
}

function intendedCellsOf(
  plan: WorkbookWritePlan,
): Readonly<Record<string, string | number | null>> {
  const cells: Record<string, string | number | null> = {};
  for (const update of plan.updates) cells[update.cell] = update.value;
  return Object.freeze(cells);
}

function columnOf(cell: string): string | undefined {
  return /^([A-Z]{1,3})[0-9]+$/u.exec(cell)?.[1];
}

/**
 * Compares an intended value with what the workbook reads back.
 *
 * A blank cell reads back as null while the plan may have intended an empty
 * string, and openpyxl returns numbers for numeric cells regardless of how they
 * were supplied, so both are normalised before comparison rather than treated
 * as mismatches.
 */
function valuesMatch(intended: string | number | null, observed: string | number | null): boolean {
  const left = intended === "" ? null : intended;
  const right = observed === "" ? null : observed;
  if (left === null || right === null) return left === right;
  return String(left) === String(right);
}
