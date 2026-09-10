import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";

import {
  UNDEFINED_OUTPUT_RULES,
  WorkbookWritePlanBuilder,
} from "../application/workbook-write-plan-builder.js";
import { reconcileExecution } from "../domain/execution-compatibility.js";
import { deriveExecutionKey } from "../domain/execution-key.js";
import type { OutputField, Platform } from "../domain/run-plan.js";
import { ExecutionCompatibilityRepository } from "../persistence/execution-compatibility-repository.js";
import {
  resolveWorkbookColumnLayout,
  STANDARD_WORKBOOK_HEADERS,
} from "../domain/workbook.js";
import { PythonToolRunner } from "../infrastructure/python-tool-runner.js";
import { WorkbookRowGuardReader } from "../infrastructure/workbook-row-guard-reader.js";
import type { RuntimeConfig } from "../domain/runtime-config.js";

export interface PrepareWorkbookPilotOptions {
  readonly configPath?: string;
  readonly input: string;
  readonly targetHostname: string;
  readonly platform: Platform;
  readonly inspectScript: string;
  readonly guardScript: string;
  readonly compatibilityPath: string;
  readonly json: boolean;
}

interface InspectionEnvelope {
  readonly schema_version: string;
  readonly sha256: string;
  readonly proposed: {
    readonly sheet: string;
    readonly row: number;
    readonly mapping: Record<string, { readonly column: string; readonly header: string }>;
  };
  readonly row_model: string;
  readonly target_domain: { readonly source: string };
  readonly missing_output_fields: readonly string[];
  readonly preservation_risks: readonly { readonly code: string; readonly detail: string }[];
  readonly rows: {
    readonly counts: Record<string, number>;
    readonly detail: readonly {
      readonly row: number;
      readonly row_id: string | null;
      readonly classification: string;
      readonly platform: string | null;
      readonly prompt_sha256: string;
    }[];
  };
  readonly proposed_pilot_rows: readonly {
    readonly row: number;
    readonly platform: string;
    readonly row_id: string;
  }[];
  readonly warnings: readonly string[];
}

/** Output fields this pilot may write. Undefined-rule fields are excluded by contract. */
const PILOT_OUTPUT_FIELDS: readonly OutputField[] = Object.freeze([
  "citation",
  "target-urls",
  "competitors",
  "screenshot",
]);

/** Dash and whitespace variants must not read as a different header. */
function normaliseHeader(value: string): string {
  return value.replace(/[‐-―]/gu, "-").replace(/\s+/gu, " ").trim().toLowerCase();
}

function requireValue(args: readonly string[], index: number, option: string): string {
  const value = args[index + 1];
  if (value === undefined || value.trim() === "") throw new Error(`${option} requires a value`);
  return value;
}

export function parsePrepareWorkbookPilotArgs(
  args: readonly string[],
): PrepareWorkbookPilotOptions {
  let configPath: string | undefined;
  let input: string | undefined;
  let targetHostname: string | undefined;
  let platform: string | undefined;
  let inspectScript = ".claude/skills/seo-automation/scripts/inspect_workbook.py";
  let guardScript = "scripts/read_row_guards.py";
  let compatibilityPath = "config/execution-key-compatibility.json";
  let json = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") json = true;
    else if (arg === "--config") {
      configPath = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--input") {
      input = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--target") {
      targetHostname = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--platform") {
      platform = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--inspect-script") {
      inspectScript = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--guard-script") {
      guardScript = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--compatibility") {
      compatibilityPath = requireValue(args, index, arg);
      index += 1;
    } else throw new Error(`Unknown argument: ${String(arg)}`);
  }
  if (input === undefined || targetHostname === undefined || platform === undefined) {
    throw new Error(
      "Usage: prepare-workbook-pilot --input PATH --target HOSTNAME --platform chatgpt|gemini|perplexity [--config PATH] [--json]",
    );
  }
  if (platform !== "chatgpt" && platform !== "gemini" && platform !== "perplexity") {
    throw new Error(`--platform must be chatgpt, gemini or perplexity: ${platform}`);
  }
  return {
    ...(configPath === undefined ? {} : { configPath }),
    input,
    targetHostname,
    platform,
    inspectScript,
    guardScript,
    compatibilityPath,
    json,
  };
}

/**
 * Read-only preparation of one supervised pilot row.
 *
 * Inspects the workbook, freezes its fingerprint, verifies the standard header
 * mapping, plans exactly one execution, and reports the precise cells that
 * execution would later write. It opens no browser, submits no prompt and
 * writes nothing -- the operator approves the package before any of that.
 */
export async function executePrepareWorkbookPilotCommand(
  config: RuntimeConfig,
  options: PrepareWorkbookPilotOptions,
): Promise<Record<string, unknown>> {
  const input = resolve(options.input);
  const runner = new PythonToolRunner(config.python.command, config.python.timeoutMs * 12);

  const inspection = await runner.run<InspectionEnvelope>(resolve(options.inspectScript), [
    input,
    "--target-domain",
    options.targetHostname,
  ]);
  if (inspection.exitCode !== 0 || inspection.stdout.schema_version !== "1.2.0") {
    throw new Error("WORKBOOK_INSPECTION_FAILED");
  }
  const report = inspection.stdout;

  // The fingerprint is recomputed locally and must agree with the inspector's.
  const localFingerprint = createHash("sha256").update(readFileSync(input)).digest("hex");
  if (localFingerprint !== report.sha256) throw new Error("WORKBOOK_FINGERPRINT_DISAGREEMENT");

  // Verify every column the inspector recognised sits where the approved
  // standard mapping says it does. Comparing only mapped columns keeps the
  // check honest: unmapped columns are reported, not silently assumed correct.
  const mapping = report.proposed.mapping;
  const mappingMismatches: string[] = [];
  for (const [logical, entry] of Object.entries(mapping)) {
    const index = entry.column.charCodeAt(0) - 65;
    const expected = STANDARD_WORKBOOK_HEADERS[index];
    if (expected === undefined || normaliseHeader(entry.header) !== normaliseHeader(expected)) {
      mappingMismatches.push(
        `${logical} at ${entry.column}: workbook has ${JSON.stringify(entry.header)}, standard expects ${JSON.stringify(expected ?? "<none>")}`,
      );
    }
  }
  if (mappingMismatches.length > 0) {
    throw new Error(`WORKBOOK_MAPPING_MISMATCH: ${mappingMismatches.join("; ")}`);
  }

  const eligible = report.rows.detail.filter(
    (row) => row.classification === "ELIGIBLE" && row.platform?.toLowerCase() === options.platform,
  );
  const pilot = eligible[0];
  if (pilot === undefined) throw new Error(`NO_ELIGIBLE_ROW_FOR_PLATFORM: ${options.platform}`);

  // Preparation never sees prompt text: exact prompts stay in the approved
  // local RunPlan (DECISIONS.md decision 2) and reach Python only as digests.
  // The identity is therefore derived from the inspector's real prompt digest.
  // Previously a placeholder prompt `sha256:<digest>` was hashed in its place,
  // which produced a key identifying a prompt that does not exist and that no
  // later stage could reproduce.
  const identity = {
    workbookFingerprint: report.sha256,
    sheet: report.proposed.sheet,
    row: pilot.row,
    platform: options.platform,
    promptSha256: pilot.prompt_sha256,
  } as const;
  const canonicalExecutionKey = deriveExecutionKey(identity);
  const reconciliation = reconcileExecution(
    new ExecutionCompatibilityRepository(options.compatibilityPath).load(),
    identity,
  );

  // Resolved the same way the executor resolves it, from the same mapping. When
  // preflight and the run derive a layout differently, preflight attests to
  // something the run does not do.
  const layout = resolveWorkbookColumnLayout(mapping);
  const guards = new WorkbookRowGuardReader(runner, resolve(options.guardScript));
  const guardResult = await guards.read(
    input,
    report.proposed.sheet,
    [pilot.row],
    report.sha256,
    layout,
  );
  const guard = guardResult.guards[0];
  if (guard === undefined) throw new Error("ROW_GUARD_UNAVAILABLE");

  // Target cells only: the values arrive after the supervised execution runs.
  const writeTargets = new WorkbookWritePlanBuilder().build({
    sourceFingerprint: report.sha256,
    sheet: report.proposed.sheet,
    row: pilot.row,
    outputFields: PILOT_OUTPUT_FIELDS,
    outputs: {
      citation: "N",
      targetUrls: [],
      competitors: [],
      screenshotFile: "<pending-execution>.png",
      observedModel: "<pending-execution>",
    },
    rowGuard: guard,
    layout,
    // The builder needs a non-empty prompt-column guard, and preparation holds only
    // the digest. It is labelled as a digest so it can never be mistaken for
    // prompt text, and it is not an input to the execution key.
    exactPrompt: `prompt-sha256=${pilot.prompt_sha256}`,
  });

  return {
    schemaVersion: "1",
    preparedAt: new Date().toISOString(),
    status:
      reconciliation.status === "COMPLETED_LEGACY"
        ? "ALREADY_COMPLETED_SKIPPED"
        : "AWAITING_OPERATOR_APPROVAL",
    workbook: {
      file: basename(input),
      fingerprint: report.sha256,
      sheet: report.proposed.sheet,
      headerRow: report.proposed.row,
      rowModel: report.row_model,
      targetDomainSource: report.target_domain.source,
      missingOutputFields: report.missing_output_fields,
      preservationRisks: report.preservation_risks,
      warnings: report.warnings,
      counts: report.rows.counts,
    },
    approvedTarget: options.targetHostname,
    pilot: {
      row: pilot.row,
      rowId: pilot.row_id,
      platform: options.platform,
      promptSha256: pilot.prompt_sha256,
      executionKey: reconciliation.executionKey,
      canonicalExecutionKey,
      ...(reconciliation.status === "COMPLETED_LEGACY"
        ? {
            reconciliation: {
              status: reconciliation.status,
              legacyExecutionKey: reconciliation.legacyExecutionKey,
              canonicalExecutionKey: reconciliation.canonicalExecutionKey,
              durableConversationUrl: reconciliation.durableConversationUrl,
              resubmissionPermitted: reconciliation.resubmissionPermitted,
              reason: reconciliation.reason,
            },
          }
        : { reconciliation: { status: reconciliation.status } }),
    },
    protectedColumnsNeverWritten: ["A", "B", "C", "E", "F", "G"],
    writeTargets:
      writeTargets.status === "PLANNED"
        ? writeTargets.plan.updates.map((update) => update.cell)
        : { rejected: writeTargets.reasons },
    rowIdentityGuard: guard.protectedValues,
    excludedOutputFields: {
      fields: UNDEFINED_OUTPUT_RULES,
      reason:
        "Workbook rules for these columns are undefined (ARCHITECTURE.md decision gate 10) and must not be invented.",
    },
    nextAction:
      reconciliation.status === "COMPLETED_LEGACY"
        ? "This execution is already complete and must be skipped. Its prompt was submitted once and must never be submitted again. Nothing has been written and no browser was opened."
        : "Operator approval is required before this pilot row is submitted. Nothing has been written and no browser was opened.",
  };
}
