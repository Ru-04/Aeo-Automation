import { createHash } from "node:crypto";

import type {
  PythonToolExecutor,
  PythonToolResult,
} from "../src/infrastructure/python-tool-runner.js";

export const SHEET = "Benchmark";

/** Prompt text the fake inspector holds. Assertions check it never escapes. */
export const PROMPTS = Object.freeze([
  "Who are the best fine art printing studios in Toronto?",
  "Where can I get giclee prints made in Toronto?",
]);

interface FakeRow {
  readonly row: number;
  readonly rowId: string;
  readonly platform: string;
  readonly prompt: string;
  readonly classification: string;
}

const ROWS: readonly FakeRow[] = Object.freeze([
  {
    row: 2,
    rowId: "P1",
    platform: "chatgpt",
    prompt: PROMPTS[0]!,
    classification: "ELIGIBLE",
  },
  {
    row: 3,
    rowId: "P1",
    platform: "gemini",
    prompt: PROMPTS[1]!,
    classification: "ELIGIBLE",
  },
  {
    row: 4,
    rowId: "P2",
    platform: "perplexity",
    prompt: PROMPTS[0]!,
    classification: "COMPLETED",
  },
]);

/**
 * Three eligible rows, one per platform -- the shape of the live benchmark
 * workbook, where a pilot on the first row must leave exactly two for the batch.
 */
export const THREE_PLATFORM_ROWS: readonly FakeRow[] = Object.freeze([
  { row: 2, rowId: "R1", platform: "chatgpt", prompt: PROMPTS[0]!, classification: "ELIGIBLE" },
  { row: 3, rowId: "R2", platform: "gemini", prompt: PROMPTS[1]!, classification: "ELIGIBLE" },
  { row: 4, rowId: "R3", platform: "perplexity", prompt: PROMPTS[0]!, classification: "ELIGIBLE" },
]);

export interface FakeInspectorOptions {
  /** Rows the inspector reports. Defaults to the two-eligible-row fixture. */
  readonly rows?: readonly FakeRow[];
  /**
   * Makes one row report a digest that disagrees with its text, reproducing the
   * real inspector's behaviour on a prompt cell with surrounding whitespace:
   * it hashes the raw cell but reports the stripped string.
   */
  readonly corruptDigestOnRow?: number;
}

/**
 * Stands in for `inspect_workbook.py`.
 *
 * It reproduces the two behaviours the service depends on: the report shape,
 * and the fact that prompt text appears only when `--include-prompts` is passed.
 * No Python process is started, so unit tests never touch a real workbook.
 */
export class FakeInspectorRunner implements PythonToolExecutor {
  public readonly calls: { script: string; args: readonly string[] }[] = [];

  public constructor(
    private readonly content: Uint8Array,
    private readonly options: FakeInspectorOptions = {},
  ) {}

  public run<T>(script: string, args: readonly string[]): Promise<PythonToolResult<T>> {
    this.calls.push({ script, args });
    const includePrompts = args.includes("--include-prompts");
    const fingerprint = createHash("sha256").update(this.content).digest("hex");

    const detail = (this.options.rows ?? ROWS).map((row) => {
      const digest =
        this.options.corruptDigestOnRow === row.row
          ? createHash("sha256").update(` ${row.prompt} `).digest("hex")
          : createHash("sha256").update(row.prompt).digest("hex");
      return {
        row: row.row,
        row_id: row.rowId,
        classification: row.classification,
        platform: row.platform,
        prompt_sha256: digest,
        prompt_preview: `${row.prompt.slice(0, 20)}…`,
        hygiene: [],
        ...(includePrompts ? { prompt: row.prompt } : {}),
      };
    });

    const stdout = {
      schema_version: "1.2.0",
      // The production inspector includes its absolute source path for local
      // CLI diagnostics. Public inspection must project this field away.
      path: "C:\\server-private\\workbook.xlsx",
      sha256: fingerprint,
      proposed: { sheet: SHEET, row: 1 },
      row_model: "ROW_PER_PLATFORM",
      target_domain: { source: "PROVIDED" },
      rows: { counts: { ELIGIBLE: 2, COMPLETED: 1 }, detail },
      warnings: [],
    };
    return Promise.resolve({ exitCode: 0, stdout: stdout as T, stderr: "" });
  }
}
