import { resolve } from "node:path";

import { PROTECTED_WORKBOOK_COLUMNS } from "../domain/workbook.js";
import type { PythonToolExecutor } from "./python-tool-runner.js";

/**
 * The standard workbook's readable protected columns, kept for callers that
 * still describe that layout. `G` holds its prompt and is excluded.
 *
 * A read is no longer bound to it: `read` takes the columns and the prompt
 * column of the workbook in hand, because assuming this one is what let a run
 * guard the wrong cell -- and read prompt text out of a sheet that keeps its
 * prompt somewhere else.
 */
export const READABLE_PROTECTED_COLUMNS: readonly string[] = Object.freeze(
  PROTECTED_WORKBOOK_COLUMNS.filter((column) => column !== "G"),
);

/** Protected values read from the sheet, excluding the prompt column. */
export interface ReadRowGuard {
  readonly sheet: string;
  readonly row: number;
  readonly protectedValues: Readonly<Record<string, string | number | null>>;
}

export interface RowGuardReadResult {
  readonly fingerprint: string;
  readonly guards: readonly ReadRowGuard[];
}

interface RowGuardEnvelope {
  readonly schema_version: string;
  readonly status?: string;
  readonly detail?: string;
  readonly sha256?: string;
  readonly sheet?: string;
  readonly row_guards?: readonly {
    readonly row: number;
    readonly values: Record<string, unknown>;
  }[];
}

function primitive(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  // The reader normalises every cell to a JSON primitive, so anything else is a
  // contract break rather than a value to coerce into "[object Object]".
  throw new Error(`ROW_GUARD_UNSUPPORTED_CELL_TYPE: ${typeof value}`);
}

/**
 * Reads the current protected-column values for the rows a write plan targets.
 *
 * The prompt column is deliberately never requested: the approved prompt is
 * already held in the RunPlan, and copying it out of the workbook would spread
 * a local-only record (DECISIONS.md decision 2). The caller supplies it from
 * the plan instead, and the Python writer receives it as a digest.
 */
export class WorkbookRowGuardReader {
  public constructor(
    private readonly runner: PythonToolExecutor,
    private readonly script: string,
  ) {}

  public async read(
    input: string,
    sheet: string,
    rows: readonly number[],
    expectedFingerprint: string,
    /**
     * The workbook's own layout. Omitted only by callers describing the
     * standard workbook, which is the layout these defaults name.
     */
    layout?: { readonly promptColumn: string; readonly protectedColumns: readonly string[] },
  ): Promise<RowGuardReadResult> {
    if (rows.length === 0) throw new Error("ROW_GUARDS_REQUIRE_ROWS");
    if (new Set(rows).size !== rows.length) throw new Error("ROW_GUARDS_DUPLICATE_ROW");

    const promptColumn = layout?.promptColumn ?? "G";
    const readable =
      layout === undefined
        ? READABLE_PROTECTED_COLUMNS
        : layout.protectedColumns.filter((column) => column !== promptColumn);
    if (readable.length === 0) throw new Error("ROW_GUARDS_REQUIRE_COLUMNS");

    const result = await this.runner.run<RowGuardEnvelope>(this.script, [
      "--input",
      resolve(input),
      "--sheet",
      sheet,
      "--rows",
      rows.map((row) => String(row)).join(","),
      "--columns",
      readable.join(","),
      "--prompt-column",
      promptColumn,
    ]);

    if (result.exitCode !== 0 || result.stdout.status !== "OK") {
      throw new Error(`ROW_GUARD_READ_FAILED: ${result.stdout.detail ?? "unknown"}`);
    }
    if (result.stdout.schema_version !== "1.0.0") throw new Error("ROW_GUARD_SCHEMA_UNSUPPORTED");
    // The guard values are only meaningful against the fingerprint they were
    // read from; a workbook edited since approval must not be written.
    if (result.stdout.sha256 !== expectedFingerprint)
      throw new Error("WORKBOOK_FINGERPRINT_CHANGED");

    const emitted = result.stdout.row_guards ?? [];
    if (emitted.length !== rows.length) throw new Error("ROW_GUARD_ROW_COUNT_MISMATCH");

    const guards = emitted.map((guard) => {
      if (!rows.includes(guard.row))
        throw new Error(`ROW_GUARD_UNEXPECTED_ROW: ${String(guard.row)}`);
      const protectedValues: Record<string, string | number | null> = {};
      for (const column of readable) {
        if (!(column in guard.values)) throw new Error(`ROW_GUARD_MISSING_COLUMN: ${column}`);
        protectedValues[column] = primitive(guard.values[column]);
      }
      return { sheet, row: guard.row, protectedValues };
    });

    return { fingerprint: result.stdout.sha256, guards: Object.freeze(guards) };
  }

  /**
   * Reads arbitrary columns from a workbook without binding to a fingerprint.
   *
   * Used to read an OUTPUT copy back after a write, where the fingerprint is by
   * definition different from the source's. The prompt column stays unreadable:
   * prompt text is never copied out of a workbook (DECISIONS.md decision 2), and
   * the Python tool refuses it independently.
   *
   * Which column that is must be told, not assumed. Refusing `G` outright made
   * an output column unreadable in every workbook that keeps something else
   * there -- so a verified write could not be read back at all.
   */
  public async readColumns(
    input: string,
    sheet: string,
    rows: readonly number[],
    columns: readonly string[],
    promptColumn = "G",
  ): Promise<RowGuardReadResult> {
    if (rows.length === 0) throw new Error("ROW_GUARDS_REQUIRE_ROWS");
    if (columns.length === 0) throw new Error("ROW_GUARDS_REQUIRE_COLUMNS");
    const forbidden = promptColumn.toUpperCase();
    if (columns.some((column) => column.toUpperCase() === forbidden)) {
      throw new Error(`ROW_GUARD_FORBIDDEN_COLUMN: ${forbidden}`);
    }

    const result = await this.runner.run<RowGuardEnvelope>(this.script, [
      "--input",
      resolve(input),
      "--sheet",
      sheet,
      "--rows",
      rows.map((row) => String(row)).join(","),
      "--columns",
      columns.join(","),
      "--prompt-column",
      forbidden,
    ]);
    if (result.exitCode !== 0 || result.stdout.status !== "OK") {
      throw new Error(`ROW_GUARD_READ_FAILED: ${result.stdout.detail ?? "unknown"}`);
    }
    if (result.stdout.schema_version !== "1.0.0") throw new Error("ROW_GUARD_SCHEMA_UNSUPPORTED");

    const emitted = result.stdout.row_guards ?? [];
    const guards = emitted.map((guard) => {
      const values: Record<string, string | number | null> = {};
      for (const column of columns) {
        if (!(column in guard.values)) throw new Error(`ROW_GUARD_MISSING_COLUMN: ${column}`);
        values[column] = primitive(guard.values[column]);
      }
      return { sheet, row: guard.row, protectedValues: values };
    });
    return { fingerprint: result.stdout.sha256 ?? "", guards: Object.freeze(guards) };
  }
}
