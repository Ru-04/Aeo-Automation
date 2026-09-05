/**
 * Writes the approved row 5 outputs to a NEW workbook copy.
 *
 * The source workbook is never opened for mutation. The Workbook Gateway
 * re-inspects the source, refuses to proceed unless its fingerprint still
 * matches the approved one, writes through a staging file, verifies the written
 * copy by reopening and reading every cell back, and only then renames the
 * staging file into place.
 *
 * Column D is deliberately absent from the plan: the operator decided the model
 * version is not recorded, and this account displays none, so inventing one is
 * prohibited. Columns H and I remain undefined and are refused by the builder.
 *
 * Usage:  node scripts/write-pilot-row.mjs
 */

import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";

import { WorkbookWritePlanBuilder } from "../.build/src/application/workbook-write-plan-builder.js";
import { defaultRuntimeConfig } from "../.build/src/config/runtime-config.js";
import {
  assertApprovedWritePlan,
  workbookRowKey,
  PROTECTED_WORKBOOK_COLUMNS,
} from "../.build/src/domain/workbook.js";
import { PythonToolRunner } from "../.build/src/infrastructure/python-tool-runner.js";
import { WorkbookGateway } from "../.build/src/infrastructure/workbook-gateway.js";
import { WorkbookRowGuardReader } from "../.build/src/infrastructure/workbook-row-guard-reader.js";
import { RunPlanRepository } from "../.build/src/persistence/run-plan-repository.js";
import {
  initializeClientWorkspaceStorage,
  resolveClientWorkspaceStorage,
} from "../.build/src/persistence/storage-layout.js";

const CLIENT = "user";
const WORKSPACE = "main";
const PLAN_ID = "pilot1-row5-chatgpt";
const REVISION = 1;
const EXECUTION_KEY = "421c7cfc78c897d0e00138d812ed200af6aa5835c4a34ba057d48dae09283ed3";

const INPUT = resolve("input", "pilot1.xlsx");
const SHEET = "Sheet1";
const ROW = 5;
const APPROVED_FINGERPRINT = "4c6775fb0bd3deadb6c4e7b041538933ddd3606a8d87956c9f630de59017f017";

const INSPECT_SCRIPT = resolve(".claude/skills/seo-automation/scripts/inspect_workbook.py");
const UPDATE_SCRIPT = resolve(".claude/skills/seo-automation/scripts/update_workbook.py");
const GUARD_SCRIPT = resolve("scripts/read_row_guards.py");

/** Exactly the cells the operator permitted for this pilot. */
const PERMITTED_CELLS = new Set(["J5", "K5", "L5", "M5", "N5"]);

const SCREENSHOT =
  "artifacts/user/main/run-pilot1-row5-chatgpt-003-recovery/evidence/" +
  "fb0b2974-93f9-4177-98b5-2496b50f571f/" +
  "421c7cfc78c897d0e00138d812ed200af6aa5835c4a34ba057d48dae09283ed3-conversation-fullpage.png";

/** Normalised, deduplicated, first-occurrence order (classify_citations.py). */
const TARGET_URLS = [
  "https://totalimageworks.com/services/fine-art-and-photo-printing/",
  "https://totalimageworks.com/",
];

/** Meaningfully named competing providers, first-occurrence order in the answer. */
const COMPETITORS = [
  "Colour Systems",
  "Colourgenics Fine Art Imaging",
  "QSQ Giclee Boutique",
  "Fine Art Print Studio",
];

const NOTE =
  "Submitted once (verified: exactly 1 user turn matching the approved prompt). " +
  "Completion detection timed out; answer, citations and screenshot were recovered " +
  "from the same durable conversation without resubmission. Model version not " +
  "recorded: this account displays none.";

const log = (line) => process.stdout.write(`${line}\n`);

async function main() {
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, CLIENT, WORKSPACE);
  initializeClientWorkspaceStorage(layout);

  const plan = new RunPlanRepository(layout).loadApproved(PLAN_ID, REVISION);
  const spec = plan.executions.find((candidate) => candidate.executionKey === EXECUTION_KEY);
  if (spec === undefined) throw new Error("APPROVED_EXECUTION_NOT_FOUND");

  const runner = new PythonToolRunner(config.python.command, 120_000);

  log("[1/6] Re-reading protected row values and revalidating the fingerprint...");
  const guards = new WorkbookRowGuardReader(runner, GUARD_SCRIPT);
  const read = await guards.read(INPUT, SHEET, [ROW], APPROVED_FINGERPRINT);
  const rowGuard = read.guards[0];
  if (rowGuard === undefined) throw new Error("ROW_GUARD_UNAVAILABLE");
  log(`      fingerprint ${read.fingerprint}`);
  log(`      protected   ${JSON.stringify(rowGuard.protectedValues)}`);

  log("[2/6] Building the cell-level write plan...");
  const built = new WorkbookWritePlanBuilder().build({
    sourceFingerprint: read.fingerprint,
    sheet: SHEET,
    row: ROW,
    outputFields: spec.outputFields,
    outputs: {
      citation: "Y",
      targetUrls: TARGET_URLS,
      competitors: COMPETITORS,
      screenshotFile: SCREENSHOT,
      // observedModel intentionally omitted so column D is never written.
    },
    rowGuard,
    exactPrompt: spec.exactPrompt,
  });
  if (built.status !== "PLANNED") throw new Error(`WRITE_PLAN_REJECTED: ${built.reasons.join(", ")}`);

  // The review note is a genuine execution condition, so it is added explicitly
  // rather than being produced by the output-field mapping.
  const writePlan = Object.freeze({
    ...built.plan,
    updates: Object.freeze([
      ...built.plan.updates,
      { sheet: SHEET, cell: `M${ROW}`, value: NOTE, replaceNonEmpty: false },
    ]),
  });

  log("[3/6] Confirming every proposed cell is permitted...");
  for (const update of writePlan.updates) {
    if (!PERMITTED_CELLS.has(update.cell)) {
      throw new Error(`CELL_NOT_PERMITTED: ${update.cell}`);
    }
    log(`      ${update.cell.padEnd(4)} <- ${JSON.stringify(String(update.value)).slice(0, 96)}`);
  }
  if (writePlan.updates.some((update) => update.cell === `D${ROW}`)) {
    throw new Error("COLUMN_D_MUST_REMAIN_BLANK");
  }

  // Revalidate identity against the workbook as it stands right now.
  const observed = {
    [workbookRowKey(SHEET, ROW)]: { ...rowGuard.protectedValues, G: spec.exactPrompt },
  };
  assertApprovedWritePlan(writePlan, observed);
  log(`      protected columns never written: ${PROTECTED_WORKBOOK_COLUMNS.join(", ")}`);

  log("[4/6] Writing a new copy through staging, with read-back verification...");
  const gateway = new WorkbookGateway(runner, INSPECT_SCRIPT, UPDATE_SCRIPT);
  const planPath = join(layout.outputs, `.write-plan-${EXECUTION_KEY.slice(0, 12)}.json`);
  mkdirSync(layout.outputs, { recursive: true });
  writeFileSync(planPath, `${JSON.stringify(gateway.toPythonPlan(writePlan), null, 2)}\n`, "utf8");

  const output = join(layout.outputs, "pilot1-row5-chatgpt.xlsx");
  if (existsSync(output)) throw new Error(`OUTPUT_ALREADY_EXISTS: ${output}`);
  const envelope = await gateway.writeCopy(INPUT, output, planPath, APPROVED_FINGERPRINT);

  log(`[5/6] Write status: ${envelope.status}`);
  log(`      output        ${output}`);
  log(`      output sha256 ${envelope.output_sha256}`);

  log("[6/6] Confirming the source workbook is byte-identical...");
  const { createHash } = await import("node:crypto");
  const { readFileSync } = await import("node:fs");
  const after = createHash("sha256").update(readFileSync(INPUT)).digest("hex");
  if (after !== APPROVED_FINGERPRINT) throw new Error(`SOURCE_MODIFIED: ${after}`);
  log(`      source sha256 ${after} (unchanged)`);
  log(`\nwrite plan retained at ${planPath}`);
}

main().catch((error) => {
  process.stderr.write(`${error?.message ?? String(error)}\n`);
  process.exitCode = 1;
});
