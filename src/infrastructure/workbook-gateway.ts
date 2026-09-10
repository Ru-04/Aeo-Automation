import { existsSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";

import { parseWorkbookCell, workbookRowKey } from "../domain/workbook.js";
import type { WorkbookWritePlan } from "../domain/workbook.js";
import type { PythonToolExecutor } from "./python-tool-runner.js";

interface ToolEnvelope {
  readonly schema_version: string;
  readonly status?: string;
  readonly output_sha256?: string | null;
}

export interface InspectOptions {
  /** Flags prompts that name the target brand, and resolves the target-domain source. */
  readonly targetDomain?: string;
}

/** Row detail as returned with `--include-prompts`. Prompt text is local-only. */
export interface PromptInspectionRow {
  readonly row: number;
  readonly row_id: string | null;
  readonly classification: string;
  readonly platform: string | null;
  readonly prompt_sha256: string | null;
  readonly hygiene: readonly string[];
  readonly prompt?: string;
}

export interface PromptInspection {
  readonly schema_version: string;
  readonly sha256: string;
  readonly proposed: { readonly sheet: string; readonly row: number };
  readonly rows: { readonly detail: readonly PromptInspectionRow[] };
}

function inspectArguments(input: string, options?: InspectOptions): string[] {
  const args = [resolve(input)];
  if (options?.targetDomain !== undefined && options.targetDomain.trim() !== "") {
    args.push("--target-domain", options.targetDomain);
  }
  return args;
}

function sanitizeInspection(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeInspection);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      // `path` is useful to the local Python CLI, but is the server's absolute
      // payload location and must never cross the MCP boundary. Strip it here,
      // alongside prompt material, so the boundary sanitizer remains a
      // fail-closed backstop rather than the normal projection mechanism.
      .filter(([key]) => key !== "path" && key !== "prompt" && key !== "prompt_preview")
      .map(([key, child]) => [key, sanitizeInspection(child)]),
  );
}

export class WorkbookGateway {
  public constructor(
    private readonly runner: PythonToolExecutor,
    private readonly inspectScript: string,
    private readonly updateScript: string,
  ) {}

  public async inspect(input: string, options?: InspectOptions): Promise<unknown> {
    const result = await this.runner.run<ToolEnvelope & Record<string, unknown>>(
      this.inspectScript,
      inspectArguments(input, options),
    );
    if (result.exitCode !== 0 || result.stdout.schema_version !== "1.2.0")
      throw new Error("WORKBOOK_INSPECTION_FAILED");
    return sanitizeInspection(result.stdout);
  }

  /**
   * Reads only where each field sits: logical name -> column letter.
   *
   * A separate method rather than a read of `inspect`'s result, for two
   * reasons. `sanitizeInspection` strips every key named `prompt`, which is
   * correct for prompt text and would silently remove the prompt *column* from
   * a mapping -- the one field the write guard depends on. And the header text
   * is dropped here, so nothing but column letters can reach a caller that only
   * needs to know where to write.
   *
   * No prompt text is read, so this is not the `inspectWithPrompts` path.
   */
  public async readColumnMapping(input: string): Promise<Record<string, { column: string }>> {
    const result = await this.runner.run<
      ToolEnvelope & {
        readonly proposed?: { readonly mapping?: Record<string, { readonly column?: unknown }> };
      }
    >(this.inspectScript, inspectArguments(input));
    if (result.exitCode !== 0 || result.stdout.schema_version !== "1.2.0")
      throw new Error("WORKBOOK_INSPECTION_FAILED");
    const mapping = result.stdout.proposed?.mapping;
    if (mapping === undefined) throw new Error("WORKBOOK_INSPECTION_FAILED");
    const projected: Record<string, { column: string }> = {};
    for (const [logical, entry] of Object.entries(mapping)) {
      if (typeof entry?.column === "string") projected[logical] = { column: entry.column };
    }
    return projected;
  }

  /**
   * Reads the inspection report **including exact prompt text**.
   *
   * This is the one path that is deliberately not sanitized, because building a
   * RunPlan requires the exact prompt the row will submit. Its result is
   * local-execution-plane data (DECISIONS.md decision 2): it may be written into
   * a local RunPlan record and it must never reach a transport response, an
   * audit entry, an artifact, or a Python argument. Callers that only need to
   * describe a workbook must use `inspect` instead.
   */
  public async inspectWithPrompts(
    input: string,
    options?: InspectOptions,
  ): Promise<PromptInspection> {
    const result = await this.runner.run<ToolEnvelope & PromptInspection>(this.inspectScript, [
      ...inspectArguments(input, options),
      "--include-prompts",
    ]);
    if (result.exitCode !== 0 || result.stdout.schema_version !== "1.2.0")
      throw new Error("WORKBOOK_INSPECTION_FAILED");
    return result.stdout;
  }

  public async writeCopy(
    input: string,
    output: string,
    planPath: string,
    expectedFingerprint: string,
  ): Promise<ToolEnvelope> {
    const source = resolve(input);
    const destination = resolve(output);
    if (source === destination) throw new Error("OUTPUT_SAME_AS_INPUT");
    if (extname(source).toLowerCase() !== extname(destination).toLowerCase())
      throw new Error("SUFFIX_MISMATCH");
    if (existsSync(destination)) throw new Error("OUTPUT_ALREADY_EXISTS");
    const inspection = await this.runner.run<ToolEnvelope & { readonly sha256?: string }>(
      this.inspectScript,
      [source],
    );
    if (inspection.exitCode !== 0 || inspection.stdout.schema_version !== "1.2.0")
      throw new Error("WORKBOOK_INSPECTION_FAILED");
    if (inspection.stdout.sha256 !== expectedFingerprint)
      throw new Error("WORKBOOK_FINGERPRINT_CHANGED");
    const staging = resolve(dirname(destination), `.tmp-${randomUUID()}${extname(destination)}`);
    try {
      const result = await this.runner.run<ToolEnvelope>(this.updateScript, [
        "--input",
        source,
        "--output",
        staging,
        "--plan",
        resolve(planPath),
      ]);
      if (
        result.exitCode !== 0 ||
        result.stdout.status !== "WRITE_VERIFIED" ||
        !result.stdout.output_sha256
      )
        throw new Error(
          result.stdout.status === "PLAN_REJECTED"
            ? "WRITE_PLAN_REJECTED"
            : "WRITE_VALIDATION_FAILED",
        );
      const stagedHash = createHash("sha256").update(readFileSync(staging)).digest("hex");
      if (stagedHash !== result.stdout.output_sha256.toLowerCase())
        throw new Error("WRITE_VALIDATION_FAILED");
      renameSync(staging, destination);
      return result.stdout;
    } finally {
      if (existsSync(staging)) unlinkSync(staging);
    }
  }

  /**
   * Projects an approved plan into the Python tool's guard format.
   *
   * Guards are emitted for every approved row, not just the first. The previous
   * single-row derivation meant a multi-row plan revalidated one row's identity
   * and wrote the remainder positionally.
   */
  public toPythonPlan(plan: WorkbookWritePlan): object {
    if (plan.rowGuards.length === 0) throw new Error("WRITE_PLAN_REJECTED");
    if (plan.promptColumn.trim() === "") throw new Error("WRITE_PLAN_REJECTED");
    const guardedRows = new Set(
      plan.rowGuards.map((guard) => workbookRowKey(guard.sheet, guard.row)),
    );
    for (const update of plan.updates) {
      const parsed = parseWorkbookCell(update.cell);
      if (parsed === undefined) throw new Error("WRITE_PLAN_REJECTED");
      if (!guardedRows.has(workbookRowKey(update.sheet, parsed.row))) {
        throw new Error("WRITE_PLAN_REJECTED");
      }
    }
    const expectedCells: Record<string, unknown> = {};
    for (const guard of plan.rowGuards) {
      for (const [column, value] of Object.entries(guard.protectedValues)) {
        // The prompt column stays a hash: exact prompts are local-only records
        // and must not be copied into a plan file (DECISIONS.md decision 2).
        //
        // Which column that is comes from the plan. It was hard-coded to G,
        // which is the standard workbook's prompt column and nothing more: for
        // any other layout that hashed an unrelated cell and, worse, copied the
        // real prompt into the plan file verbatim.
        expectedCells[`${guard.sheet}!${column}${String(guard.row)}`] =
          column === plan.promptColumn && typeof value === "string"
            ? { sha256: createHash("sha256").update(value).digest("hex") }
            : value;
      }
    }
    return {
      guards: {
        protected_columns: plan.protectedColumns,
        header_row: 1,
        allowed_columns: plan.writableColumns,
        expected_cells: expectedCells,
      },
      updates: plan.updates.map(({ sheet, cell, value }) => ({ sheet, cell, value })),
    };
  }
}
