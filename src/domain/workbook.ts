import type { Platform } from "./run-plan.js";

export const STANDARD_WORKBOOK_HEADERS = Object.freeze([
  "Month",
  "Date Tested",
  "Engine",
  "Model Version Seen",
  "Prompt ID",
  "Prompt Type",
  "Prompt Text",
  "Score (0–3)",
  "Named Position in Answer",
  "Link to TotalImageWorks.com (Y/N)",
  "Which Page Was Cited",
  "Competitors Named",
  "Notes",
  "Screenshot File",
] as const);

export const PROTECTED_WORKBOOK_COLUMNS = Object.freeze(["A", "B", "C", "E", "F", "G"] as const);
export const WRITABLE_WORKBOOK_COLUMNS = Object.freeze([
  "D",
  "H",
  "I",
  "J",
  "K",
  "L",
  "M",
  "N",
] as const);
export type WritableWorkbookColumn = (typeof WRITABLE_WORKBOOK_COLUMNS)[number];

/**
 * Where one workbook actually keeps each field.
 *
 * The two constants above describe the standard workbook and nothing else. They
 * were previously used as though every workbook shared that layout: the prompt
 * guard was hard-coded to column G, and every output to a fixed letter. A
 * workbook whose prompt sits elsewhere therefore had the approved prompt
 * compared against a different column entirely -- which is what refused the
 * write after the prompt had already been submitted and its evidence uploaded.
 *
 * Resolving the layout from the sheet's own headers removes the assumption. For
 * the standard workbook the resolver reproduces the constants exactly, which is
 * asserted in `tests/workbook-integration.test.ts`; they stay as the documented
 * reference layout rather than as an input to the write path.
 */
export interface WorkbookColumnLayout {
  /** Holds the exact prompt. Never read from the sheet, only ever hashed. */
  readonly promptColumn: string;
  /** Identity and prompt columns. Never a write target. */
  readonly protectedColumns: readonly string[];
  /** Every column a write may target. */
  readonly writableColumns: readonly string[];
  /** Logical output field -> column letter, for the fields this sheet carries. */
  readonly outputColumns: Readonly<Record<string, string>>;
  /** Where the observed model is recorded, when the sheet has such a column. */
  readonly modelColumn?: string;
}

/**
 * The standard workbook's layout, written out.
 *
 * Callers that genuinely describe that workbook -- the operator preflight, the
 * fixtures -- name it explicitly rather than letting the write path fall back to
 * it. `tests/workbook-integration.test.ts` asserts that resolving the standard
 * headers reproduces this exactly, so the two cannot drift.
 */
export const STANDARD_WORKBOOK_LAYOUT: WorkbookColumnLayout = Object.freeze({
  promptColumn: "G",
  protectedColumns: PROTECTED_WORKBOOK_COLUMNS,
  writableColumns: WRITABLE_WORKBOOK_COLUMNS,
  outputColumns: Object.freeze({
    score: "H",
    "named-position": "I",
    citation: "J",
    "target-urls": "K",
    competitors: "L",
    screenshot: "N",
    "screencast-url": "N",
  }),
  modelColumn: "D",
});

/** Logical field names as `inspect_workbook.py` reports them. */
export interface WorkbookHeaderMapping {
  readonly [logical: string]: { readonly column: string };
}

/**
 * Logical field -> the output field the write plan knows it by.
 *
 * `screenshot` carries both evidence fields because a sheet has one evidence
 * column: in the standard workbook it is "Screenshot File" and in others it is
 * the Screencast link. Which of the two is written is the approved scope's
 * decision, not this table's.
 */
const OUTPUT_FIELD_BY_LOGICAL: Readonly<Record<string, readonly string[]>> = Object.freeze({
  score: ["score"],
  named_position: ["named-position"],
  citation: ["citation"],
  target_url: ["target-urls"],
  other_providers: ["competitors"],
  screenshot: ["screenshot", "screencast-url"],
  notes: [],
});

/** 1-based spreadsheet column index for a letter reference. `A` is 1. */
function columnIndex(column: string): number {
  let index = 0;
  for (const character of column.toUpperCase()) {
    index = index * 26 + (character.charCodeAt(0) - 64);
  }
  return index;
}

function columnLetter(index: number): string {
  let remaining = index;
  let letters = "";
  while (remaining > 0) {
    const remainder = (remaining - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    remaining = Math.floor((remaining - 1) / 26);
  }
  return letters;
}

export class WorkbookLayoutError extends Error {
  public constructor(public readonly reason: string) {
    super(reason);
    this.name = "WorkbookLayoutError";
  }
}

/**
 * Derives the layout from the mapping `inspect_workbook.py` discovered.
 *
 * Writable is what the run may fill: the output columns, the observed-model
 * column and notes. Protected is every other mapped column, so identity fields
 * are refused as write targets by construction rather than by a list that has
 * to be kept in step with the headers.
 */
export function resolveWorkbookColumnLayout(mapping: WorkbookHeaderMapping): WorkbookColumnLayout {
  const promptColumn = mapping["prompt"]?.column;
  if (promptColumn === undefined) {
    // Without it there is nothing to bind the approved prompt to, and a write
    // that cannot prove it is on the right row must not happen at all.
    throw new WorkbookLayoutError("WORKBOOK_LAYOUT_NO_PROMPT_COLUMN");
  }

  const outputColumns: Record<string, string> = {};
  const writable = new Set<string>();
  for (const [logical, fields] of Object.entries(OUTPUT_FIELD_BY_LOGICAL)) {
    const column = mapping[logical]?.column;
    if (column === undefined) continue;
    if (column === promptColumn) {
      // A sheet whose prompt column doubles as an output column would have the
      // run overwrite the question it asked.
      throw new WorkbookLayoutError("WORKBOOK_LAYOUT_PROMPT_COLUMN_IS_WRITABLE");
    }
    writable.add(column);
    for (const field of fields) outputColumns[field] = column;
  }

  const modelColumn = mapping["model"]?.column;
  if (modelColumn !== undefined && modelColumn !== promptColumn) writable.add(modelColumn);

  // Every column up to the last one the sheet uses, minus the writable ones.
  //
  // Deliberately not "every mapped column minus the writable ones": the
  // standard workbook has two headers the alias table does not recognise, and
  // protecting only mapped columns would quietly stop verifying that those two
  // were left alone. Spanning the used range keeps the protected set identical
  // to PROTECTED_WORKBOOK_COLUMNS for that workbook.
  const lastColumn = Object.values(mapping).reduce(
    (highest, entry) => Math.max(highest, columnIndex(entry.column)),
    0,
  );
  const protectedColumns = new Set<string>([promptColumn]);
  for (let index = 1; index <= lastColumn; index += 1) {
    const column = columnLetter(index);
    if (!writable.has(column)) protectedColumns.add(column);
  }

  return Object.freeze({
    promptColumn,
    protectedColumns: Object.freeze(
      [...protectedColumns].sort((a, b) => columnIndex(a) - columnIndex(b)),
    ),
    writableColumns: Object.freeze([...writable].sort((a, b) => columnIndex(a) - columnIndex(b))),
    outputColumns: Object.freeze(outputColumns),
    ...(modelColumn === undefined || modelColumn === promptColumn ? {} : { modelColumn }),
  });
}

export interface WorkbookRowIdentity {
  readonly workbookFingerprint: string;
  readonly sheet: string;
  readonly row: number;
  readonly promptId: string;
  readonly platform: Platform;
  readonly promptSha256: string;
}

export interface WorkbookCellUpdate {
  readonly sheet: string;
  readonly cell: string;
  readonly value: string | number | null;
  readonly replaceNonEmpty: boolean;
}

/**
 * Approved identity of one target row. Every row a plan writes carries its own
 * guard: a plan that derived guards from a single row validated only that row
 * and wrote the rest positionally, which ARCHITECTURE.md section 12 forbids.
 */
export interface WorkbookRowGuard {
  readonly sheet: string;
  readonly row: number;
  readonly protectedValues: Readonly<Record<string, string | number | null>>;
}

export interface WorkbookWritePlan {
  readonly schemaVersion: "1";
  readonly sourceFingerprint: string;
  /**
   * The column holding the exact prompt, carried so the projection hashes the
   * right one. It was previously assumed to be G by every consumer.
   */
  readonly promptColumn: string;
  readonly protectedColumns: readonly string[];
  readonly writableColumns: readonly string[];
  readonly rowGuards: readonly WorkbookRowGuard[];
  readonly updates: readonly WorkbookCellUpdate[];
}

export function workbookRowKey(sheet: string, row: number): string {
  return `${sheet}!${String(row)}`;
}

export function parseWorkbookCell(cell: string): { column: string; row: number } | undefined {
  const match = /^([A-Z]{1,3})([1-9][0-9]*)$/u.exec(cell);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  return { column: match[1], row: Number(match[2]) };
}

export function normalizeWorkbookPlatform(value: string): Platform | undefined {
  const normalized = value.trim().toLowerCase();
  if (normalized === "chatgpt") return "chatgpt";
  if (normalized === "gemini") return "gemini";
  if (normalized === "perplexity") return "perplexity";
  return undefined;
}

export function assertStandardWorkbookHeaders(headers: readonly string[]): void {
  if (
    headers.length !== STANDARD_WORKBOOK_HEADERS.length ||
    headers.some((header, index) => header !== STANDARD_WORKBOOK_HEADERS[index])
  ) {
    throw new Error("WORKBOOK_MAPPING_MISMATCH");
  }
}

export function serializeWorkbookValues(values: readonly string[]): string {
  return values.join("\n");
}

/**
 * Validates a write plan against the workbook as it stands right now.
 *
 * `observedRows` is keyed by `sheet!row`. Every row the plan touches must have
 * a guard, and every guard must still match the workbook, so a row that moved
 * or whose prompt changed since approval stops the write instead of being
 * written positionally.
 */
export function assertApprovedWritePlan(
  plan: WorkbookWritePlan,
  observedRows: Readonly<Record<string, Readonly<Record<string, string | number | null>>>>,
): void {
  if (plan.schemaVersion !== "1") throw new Error("WRITE_PLAN_REJECTED");
  if (plan.rowGuards.length === 0) throw new Error("WRITE_PLAN_REJECTED");
  const protectedSet = new Set<string>(PROTECTED_WORKBOOK_COLUMNS);
  const writableSet = new Set<string>(WRITABLE_WORKBOOK_COLUMNS);

  const guards = new Map<string, WorkbookRowGuard>();
  for (const guard of plan.rowGuards) {
    const key = workbookRowKey(guard.sheet, guard.row);
    if (guards.has(key)) throw new Error("WRITE_PLAN_REJECTED");
    guards.set(key, guard);
    const observed = observedRows[key];
    if (observed === undefined) throw new Error("WORKBOOK_ROW_IDENTITY_CHANGED");
    for (const column of PROTECTED_WORKBOOK_COLUMNS) {
      if (observed[column] !== guard.protectedValues[column]) {
        throw new Error("WORKBOOK_ROW_IDENTITY_CHANGED");
      }
    }
  }

  const seen = new Set<string>();
  for (const update of plan.updates) {
    const parsed = parseWorkbookCell(update.cell);
    if (
      parsed === undefined ||
      !writableSet.has(parsed.column) ||
      protectedSet.has(parsed.column)
    ) {
      throw new Error("WRITE_PLAN_REJECTED");
    }
    const key = workbookRowKey(update.sheet, parsed.row);
    const qualified = `${update.sheet}!${update.cell}`;
    if (seen.has(qualified)) throw new Error("WRITE_PLAN_REJECTED");
    seen.add(qualified);
    // An update to a row nobody approved has no identity guarantee at all.
    if (!guards.has(key)) throw new Error("WRITE_PLAN_REJECTED");
    const prior = observedRows[key]?.[parsed.column];
    if (prior !== null && prior !== "" && prior !== undefined && !update.replaceNonEmpty) {
      throw new Error("NON_EMPTY_OUTPUT_REPLACEMENT_NOT_APPROVED");
    }
  }
}
