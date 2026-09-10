import type { WorkbookScore } from "../domain/answer-classification.js";
import type { OutputField } from "../domain/run-plan.js";
import {
  serializeWorkbookValues,
  type WorkbookCellUpdate,
  type WorkbookColumnLayout,
  type WorkbookRowGuard,
  type WorkbookWritePlan,
} from "../domain/workbook.js";
import type { ReadRowGuard } from "../infrastructure/workbook-row-guard-reader.js";

/**
 * Output fields this builder knows how to place, and the column each occupies
 * in the approved standard mapping.
 *
 * `score` and `named-position` were previously refused: ARCHITECTURE.md section
 * 17 decision gate 10 recorded their rules as undefined, and a guessed score is
 * worse than a blank one. The operator has since approved deterministic rules
 * for both (see `classifyAnswer`), so they are placed here rather than refused.
 */
/**
 * A share URL is accepted only if it is HTTPS on a Screencast host.
 *
 * The column previously held a local file path, so an unvalidated value would
 * let a path -- or an http link, or an unrelated host -- be written where a
 * reader expects openable evidence.
 */
function isApprovedShareUrl(value: string | undefined): boolean {
  if (value === undefined || value.trim() === "") return false;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return false;
    const host = url.hostname.replace(/^www\./u, "");
    return host === "screencast.com" || host.endsWith(".screencast.com");
  } catch {
    return false;
  }
}

/**
 * Output fields whose column comes from the resolved layout.
 *
 * The letters used to live here, fixed to the standard workbook. They are now
 * read from `request.layout`, which `resolveWorkbookColumnLayout` derives from
 * the sheet's own headers -- and which reproduces exactly these letters for the
 * standard workbook.
 *
 * Operator decision 2026-08-31: the evidence column carries the Screencast
 * share URL rather than a local artifact path, so a reader of the workbook can
 * open the evidence. The PNG is still retained in the run artifacts, which is
 * what lets a row be re-verified if a share link is ever lost.
 */

/**
 * Output fields whose workbook rules the operator has not yet defined.
 *
 * `screencast-url` was here until its column was approved; nothing remains.
 */
export const UNDEFINED_OUTPUT_RULES: readonly OutputField[] = Object.freeze([]);

export interface ExecutionOutputs {
  /** `Y` or `N`, or null when classification returned review. */
  readonly citation: "Y" | "N" | null;
  /** 0-3, or null when answer classification returned review. */
  readonly score?: WorkbookScore | null;
  /** 1-based position, or null when the target was absent or under review. */
  readonly namedPosition?: number | null;
  readonly targetUrls: readonly string[];
  readonly competitors: readonly string[];
  readonly screenshotFile?: string;
  /** Screencast share URL. Validated as HTTPS on the expected host before it is written. */
  readonly screencastUrl?: string;
  /** Recorded verbatim; `MODEL_STATE_UNKNOWN` under an unpinned policy. */
  readonly observedModel?: string;
}

export interface BuildWritePlanRequest {
  readonly sourceFingerprint: string;
  readonly sheet: string;
  readonly row: number;
  readonly outputFields: readonly OutputField[];
  readonly outputs: ExecutionOutputs;
  /** Protected values read from the workbook, excluding the prompt column. */
  readonly rowGuard: ReadRowGuard;
  /** The approved prompt from the RunPlan, used as the prompt column's guard value. */
  readonly exactPrompt: string;
  /** Where this workbook keeps each field, resolved from its own headers. */
  readonly layout: WorkbookColumnLayout;
  /** Only true when the operator approved overwriting existing output. */
  readonly replaceNonEmpty?: boolean;
}

export type BuildWritePlanResult =
  | { readonly status: "PLANNED"; readonly plan: WorkbookWritePlan }
  | { readonly status: "REJECTED"; readonly reasons: readonly string[] };

function cell(column: string, row: number): string {
  return `${column}${String(row)}`;
}

/**
 * Assembles the exact cell updates one approved execution may write.
 *
 * Only fields in the approved output scope are written, each row carries its own
 * identity guard, and multi-value fields are newline-joined by the Workbook
 * Gateway contract -- never semicolon or hyphen separated.
 */
export class WorkbookWritePlanBuilder {
  public build(request: BuildWritePlanRequest): BuildWritePlanResult {
    const reasons: string[] = [];
    if (request.sheet.trim() === "") reasons.push("SHEET_REQUIRED");
    if (!Number.isInteger(request.row) || request.row < 2) reasons.push("ROW_MUST_BE_A_DATA_ROW");
    if (request.rowGuard.row !== request.row || request.rowGuard.sheet !== request.sheet) {
      reasons.push("ROW_GUARD_DOES_NOT_MATCH_TARGET_ROW");
    }
    if (request.exactPrompt === "") reasons.push("PROMPT_GUARD_REQUIRED");
    if (request.outputFields.length === 0) reasons.push("OUTPUT_FIELDS_REQUIRED");

    for (const field of request.outputFields) {
      if (UNDEFINED_OUTPUT_RULES.includes(field)) {
        reasons.push(`OUTPUT_RULE_UNDEFINED: ${field}`);
      } else if (request.layout.outputColumns[field] === undefined) {
        reasons.push(`OUTPUT_FIELD_UNMAPPED: ${field}`);
      }
    }
    // A citation of `N` is only meaningful once absence was positively
    // established. A null classification is a review outcome and must not be
    // written as either value.
    if (request.outputFields.includes("citation") && request.outputs.citation === null) {
      reasons.push("CITATION_REVIEW_REQUIRED");
    }
    // A score is only meaningful once the answer classification settled. A
    // review outcome is never written as a number.
    if (request.outputFields.includes("score") && (request.outputs.score ?? null) === null) {
      reasons.push("SCORE_REVIEW_REQUIRED");
    }
    // Position may legitimately be blank -- the target can be absent, or
    // mentioned without being recommended -- so only an out-of-range value is
    // rejected here.
    const position = request.outputs.namedPosition ?? null;
    if (position !== null && (!Number.isInteger(position) || position < 1)) {
      reasons.push("NAMED_POSITION_INVALID");
    }
    if (
      request.outputFields.includes("screenshot") &&
      (request.outputs.screenshotFile ?? "") === ""
    ) {
      reasons.push("SCREENSHOT_EVIDENCE_MISSING");
    }
    // Both evidence fields resolve to the sheet's single evidence column.
    // Requesting both would produce two updates for one cell, so it is refused
    // here rather than leaving whichever ran last to decide what the row says.
    if (
      request.outputFields.includes("screenshot") &&
      request.outputFields.includes("screencast-url")
    ) {
      reasons.push("CONFLICTING_EVIDENCE_FIELDS");
    }
    if (
      request.outputFields.includes("screencast-url") &&
      !isApprovedShareUrl(request.outputs.screencastUrl)
    ) {
      reasons.push("SCREENCAST_URL_INVALID");
    }
    if (reasons.length > 0) return { status: "REJECTED", reasons: Object.freeze(reasons) };

    const replaceNonEmpty = request.replaceNonEmpty ?? false;
    const updates: WorkbookCellUpdate[] = [];
    const add = (column: string, value: string | number | null): void => {
      updates.push({
        sheet: request.sheet,
        cell: cell(column, request.row),
        // An empty string is written as a blank cell and reads back as null, so
        // an update intending `""` can never verify: the writer compares what it
        // intended against what it observes and reports WRITE_VALIDATION_FAILED
        // for a cell it wrote exactly as asked. A field with nothing to say means
        // a blank cell, and null is what a blank cell is.
        value: value === "" ? null : value,
        replaceNonEmpty,
      });
    };

    if (request.outputs.observedModel !== undefined && request.layout.modelColumn !== undefined)
      add(request.layout.modelColumn, request.outputs.observedModel);
    for (const field of request.outputFields) {
      const column = request.layout.outputColumns[field];
      if (column === undefined) continue;
      if (field === "citation") add(column, request.outputs.citation);
      else if (field === "score") add(column, request.outputs.score ?? null);
      else if (field === "named-position") add(column, request.outputs.namedPosition ?? null);
      else if (field === "target-urls")
        add(column, serializeWorkbookValues(request.outputs.targetUrls));
      else if (field === "competitors")
        add(column, serializeWorkbookValues(request.outputs.competitors));
      else if (field === "screenshot") add(column, request.outputs.screenshotFile ?? "");
      else if (field === "screencast-url") add(column, request.outputs.screencastUrl ?? "");
    }

    const guard: WorkbookRowGuard = {
      sheet: request.sheet,
      row: request.row,
      protectedValues: Object.freeze({
        ...request.rowGuard.protectedValues,
        // The prompt guard comes from the approved RunPlan, never from a
        // separate read of the workbook.
        [request.layout.promptColumn]: request.exactPrompt,
      }),
    };

    return {
      status: "PLANNED",
      plan: Object.freeze({
        schemaVersion: "1",
        sourceFingerprint: request.sourceFingerprint,
        promptColumn: request.layout.promptColumn,
        protectedColumns: request.layout.protectedColumns,
        writableColumns: request.layout.writableColumns,
        rowGuards: Object.freeze([guard]),
        updates: Object.freeze(updates),
      }),
    };
  }
}
