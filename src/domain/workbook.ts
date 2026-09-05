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
