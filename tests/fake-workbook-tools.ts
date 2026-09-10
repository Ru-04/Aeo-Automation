import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

import type {
  PythonToolExecutor,
  PythonToolResult,
} from "../src/infrastructure/python-tool-runner.js";

type CellValue = string | number | null;

export interface FakeWorkbookOptions {
  /** Protected column values as they stand in the source row. */
  readonly protectedValues?: Readonly<Record<string, CellValue>>;
  /** Reported by the inspector; drives the gateway's fingerprint check. */
  readonly sourceFingerprint: string;
  /** Simulates the workbook changing after approval. */
  readonly fingerprintAfterChange?: string;
  /** Makes the writer refuse the plan, as `update_workbook.py` exit code 3 does. */
  readonly rejectPlan?: boolean;
  /**
   * Values the output copy reads back as, overriding what the plan wrote.
   * Used to reproduce a read-back mismatch without corrupting a real file.
   */
  readonly readBackOverrides?: Readonly<Record<string, CellValue>>;
  /** Protected values the OUTPUT reads back as, to simulate a disturbed column. */
  readonly outputProtectedOverrides?: Readonly<Record<string, CellValue>>;
  /**
   * The header mapping the inspector reports, logical field -> column.
   *
   * Defaults to the standard workbook. Override it to model a sheet that keeps
   * its prompt or its outputs somewhere else -- which is what the write path
   * used to assume could never happen.
   */
  readonly mapping?: Readonly<Record<string, string>>;
  /**
   * What the prompt cell holds in the modelled sheet.
   *
   * The writer compares a digest of it against the approved prompt, so a
   * fixture whose execution submits some other text must say so here. Left
   * unset, the prompt column is read from `protectedValues` like any other.
   */
  readonly promptCellValue?: string;
}

/** The standard workbook, as `inspect_workbook.py` maps it. */
export const STANDARD_MAPPING: Readonly<Record<string, string>> = Object.freeze({
  timestamp: "B",
  platform: "C",
  model: "D",
  row_id: "E",
  prompt: "G",
  score: "H",
  named_position: "I",
  citation: "J",
  target_url: "K",
  other_providers: "L",
  notes: "M",
  screenshot: "N",
});

const DEFAULT_PROTECTED: Readonly<Record<string, CellValue>> = Object.freeze({
  A: "2026-08",
  B: null,
  C: "ChatGPT",
  E: "P1",
  F: "Discovery",
});

/**
 * Simulates `inspect_workbook.py`, `read_row_guards.py` and
 * `update_workbook.py` closely enough to exercise the real gateway.
 *
 * The gateway is NOT faked: `WorkbookGateway.writeCopy` runs for real against
 * this, so its fingerprint recheck, staging file, `WRITE_VERIFIED` requirement
 * and output-hash comparison are all genuinely exercised. That means the fake
 * must actually produce a staging file whose hash it then reports, exactly as
 * the Python writer does.
 */
export class FakeWorkbookTools implements PythonToolExecutor {
  private written: Record<string, CellValue> = {};
  public updateCalls = 0;
  private changed = false;
  private liveOverrides: Record<string, CellValue> = {};

  public constructor(private readonly options: FakeWorkbookOptions) {}

  /** Simulates the source workbook being edited after approval. */
  public simulateSourceChange(): void {
    this.changed = true;
  }

  /**
   * Changes the live row AFTER its guard was read.
   *
   * Reproduces the race the guard exists for: approval saw one row, and by the
   * time the write runs the sheet says something else.
   */
  public mutateRowAfterGuardRead(values: Readonly<Record<string, CellValue>>): void {
    this.liveOverrides = { ...this.liveOverrides, ...values };
  }

  public get writtenCells(): Readonly<Record<string, CellValue>> {
    return { ...this.written };
  }

  /** Every invocation, so a test can assert what the tools were actually asked. */
  public readonly calls: { readonly script: string; readonly args: readonly string[] }[] = [];

  /** The plan the writer was last handed, as it was projected. */
  public lastPlan?: {
    guards: { expected_cells: Record<string, unknown>; allowed_columns?: string[] };
    updates: { cell: string; value: CellValue }[];
  };

  /**
   * Refuses the plan until cleared, whatever the options said.
   *
   * Models an operator fixing whatever the writer objected to: the run stopped
   * at WRITTEN, nothing downstream of it happened, and a resume must pick up
   * from there rather than from the beginning.
   */
  public refuseWrites = false;

  /**
   * Fails the write the way a staged copy that cannot be confirmed does:
   * exit 4, `WRITE_VALIDATION_FAILED`, nothing renamed into place.
   */
  public failWriteValidation = false;

  public run<T>(script: string, args: readonly string[]): Promise<PythonToolResult<T>> {
    this.calls.push({ script, args: [...args] });
    if (script.includes("inspect")) return this.inspect<T>();
    if (script.includes("read_row_guards")) return this.readGuards<T>(args);
    if (script.includes("update")) return this.update<T>(args);
    return Promise.reject(new Error(`unexpected script: ${script}`));
  }

  private inspect<T>(): Promise<PythonToolResult<T>> {
    const sha256 = this.currentFingerprint();
    const mapping = this.options.mapping ?? STANDARD_MAPPING;
    return Promise.resolve({
      exitCode: 0,
      stdout: {
        schema_version: "1.2.0",
        sha256,
        proposed: {
          sheet: "Sheet1",
          row: 1,
          mapping: Object.fromEntries(
            Object.entries(mapping).map(([logical, column]) => [logical, { column }]),
          ),
        },
      } as T,
      stderr: "",
    });
  }

  private currentFingerprint(): string {
    return this.changed
      ? (this.options.fingerprintAfterChange ?? "f".repeat(64))
      : this.options.sourceFingerprint;
  }

  private readGuards<T>(args: readonly string[]): Promise<PythonToolResult<T>> {
    const input = args[args.indexOf("--input") + 1] ?? "";
    const sheet = args[args.indexOf("--sheet") + 1] ?? "";
    const rows = (args[args.indexOf("--rows") + 1] ?? "").split(",").map(Number);
    const columns = (args[args.indexOf("--columns") + 1] ?? "").split(",");
    // The output copy is a different file, and reads back the written values.
    const isOutput = input.includes("output.");

    const values: Record<string, CellValue> = {};
    for (const column of columns) {
      if (isOutput) {
        values[column] =
          this.options.outputProtectedOverrides?.[column] ??
          this.options.readBackOverrides?.[column] ??
          this.written[column] ??
          (this.options.protectedValues ?? DEFAULT_PROTECTED)[column] ??
          null;
      } else {
        values[column] = (this.options.protectedValues ?? DEFAULT_PROTECTED)[column] ?? null;
      }
    }
    return Promise.resolve({
      exitCode: 0,
      stdout: {
        schema_version: "1.0.0",
        status: "OK",
        sha256: isOutput ? "0".repeat(64) : this.currentFingerprint(),
        sheet,
        row_guards: rows.map((row) => ({ row, values })),
      } as T,
      stderr: "",
    });
  }

  private update<T>(args: readonly string[]): Promise<PythonToolResult<T>> {
    this.updateCalls += 1;
    if (this.options.rejectPlan === true || this.refuseWrites) {
      return Promise.resolve({
        exitCode: 3,
        stdout: { schema_version: "1.0.0", status: "PLAN_REJECTED" } as T,
        stderr: "",
      });
    }
    if (this.failWriteValidation) {
      return Promise.resolve({
        exitCode: 4,
        stdout: { schema_version: "1.0.0", status: "WRITE_VALIDATION_FAILED" } as T,
        stderr: "",
      });
    }
    const output = args[args.indexOf("--output") + 1] ?? "";
    const planPath = args[args.indexOf("--plan") + 1] ?? "";
    const plan = JSON.parse(readFileSync(planPath, "utf8")) as {
      guards: { expected_cells: Record<string, unknown>; allowed_columns?: string[] };
      updates: { cell: string; value: CellValue }[];
    };
    this.lastPlan = plan;

    // The real writer refuses a plan whose expected_cells no longer match the
    // live row. Reproduced here because it is the guarantee the WRITTEN stage
    // depends on: without it a stale guard would be written positionally.
    const live = { ...(this.options.protectedValues ?? DEFAULT_PROTECTED), ...this.liveOverrides };
    for (const [qualified, expected] of Object.entries(plan.guards.expected_cells)) {
      const column = /!([A-Z]{1,3})[0-9]+$/u.exec(qualified)?.[1];
      if (column === undefined) continue;
      const isDigest = typeof expected === "object" && expected !== null && "sha256" in expected;
      const observed =
        isDigest && this.options.promptCellValue !== undefined
          ? this.options.promptCellValue
          : (live[column] ?? null);
      // The prompt column arrives as a digest. The real tool hashes the live
      // cell and compares, and so does this: skipping it was why a plan that
      // guarded the wrong column passed here and was refused in production.
      const matched = isDigest
        ? createHash("sha256")
            .update(String(observed ?? ""))
            .digest("hex") === (expected as { sha256: string }).sha256
        : observed === (expected as CellValue);
      if (!matched) {
        return Promise.resolve({
          exitCode: 3,
          stdout: { schema_version: "1.0.0", status: "PLAN_REJECTED" } as T,
          stderr: "",
        });
      }
    }
    for (const update of plan.updates) {
      const column = /^([A-Z]{1,3})[0-9]+$/u.exec(update.cell)?.[1];
      if (column !== undefined) this.written[column] = update.value;
    }
    // A real file must exist: the gateway hashes it and renames it into place.
    const bytes = Buffer.from(`workbook-copy:${JSON.stringify(this.written)}`);
    writeFileSync(output, bytes);
    return Promise.resolve({
      exitCode: 0,
      stdout: {
        schema_version: "1.0.0",
        status: "WRITE_VERIFIED",
        output_sha256: createHash("sha256").update(bytes).digest("hex"),
      } as T,
      stderr: "",
    });
  }
}
