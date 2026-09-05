/**
 * Writes rows 3 (Gemini) and 4 (Perplexity) into a NEW workbook copy, scored.
 *
 * This is the Phase 7 batch write: both rows land in a single output produced
 * from the pristine source in one transaction, rather than one copy per row.
 *
 * The source workbook is never opened for mutation. Its fingerprint is
 * revalidated, the write goes through a staging file, every written cell is read
 * back, and only then is the staging file renamed into place.
 *
 * Columns H and I are decided by classifyAnswer (Decision 10) from each run's own
 * extraction artifact, never by hand. Column D stays blank under Decision 12: no
 * model is pinned, verified or recorded.
 *
 * Opens no browser and submits nothing.
 *
 * Usage:  node scripts/write-rows-3-4-scored.mjs
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { WorkbookWritePlanBuilder } from "../.build/src/application/workbook-write-plan-builder.js";
import { classifyAnswer } from "../.build/src/domain/answer-classification.js";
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
const INPUT = resolve("input", "pilot1.xlsx");
const SHEET = "Sheet1";
const APPROVED_FINGERPRINT = "4c6775fb0bd3deadb6c4e7b041538933ddd3606a8d87956c9f630de59017f017";
const TARGET_HOST = "totalimageworks.com";
const OUTPUT_NAME = "pilot1-rows-3-4.xlsx";

const INSPECT_SCRIPT = resolve(".claude/skills/seo-automation/scripts/inspect_workbook.py");
const UPDATE_SCRIPT = resolve(".claude/skills/seo-automation/scripts/update_workbook.py");
const GUARD_SCRIPT = resolve("scripts/read_row_guards.py");

/**
 * Providers meaningfully named in each answer, with the target flagged.
 *
 * Every name must appear verbatim in that run's recorded answer text; the script
 * refuses to proceed if one does not, so the list cannot drift from the evidence.
 */
const ROWS = [
  {
    row: 3,
    planId: "pilot1-row3-gemini",
    executionKey: "121dd7cd70c60698500c38811b5ae19338ad62779f2196873e33bf3a9d55ed3a",
    runId: "run-pilot1-row3-gemini-009",
    platform: "Gemini",
    providers: [
      { name: "Total Image Works Limited", isTarget: true },
      { name: "Colourgenics Fine Art Imaging", isTarget: false },
      { name: "QSQ Giclee Boutique", isTarget: false },
      { name: "Fine Art Print Studio - Giclee Printing", isTarget: false },
      { name: "Open Studio", isTarget: false },
    ],
    note:
      "Submitted once (verified: exactly 1 user turn containing the approved prompt). " +
      "Answer rendered as a local-business panel with no external citation links, so " +
      "column J is N. Model version not recorded (Decision 12): the run uses whatever " +
      "model the account already has selected and never opens the model menu.",
  },
  {
    row: 4,
    planId: "pilot1-row4-perplexity",
    executionKey: "7f939df197a21014b8a0376c68c5c3b4b61a93486fc293a4d905c87d54651133",
    runId: "run-pilot1-row4-perplexity-010",
    platform: "Perplexity",
    // Taken from THIS run's answer, not an earlier one. Perplexity returned a
    // different shortlist on each execution, so a list carried over from another
    // run would have put the target in the wrong position and named a studio
    // this answer never mentions.
    //
    // `match` locates the first mention when the display name differs from it:
    // the opening sentence says "Colourgenics", and only the table below gives
    // the full name, so matching on the full name alone would rank it last.
    providers: [
      { name: "Colourgenics Fine Art Imaging", match: "Colourgenics", isTarget: false },
      { name: "Colour Systems Inc.", isTarget: false },
      { name: "QSQ Giclee Boutique", isTarget: false },
      { name: "Fine Art Print Studio", isTarget: false },
      { name: "LePix", isTarget: false },
      { name: "Heliographics Print Studio", isTarget: false },
      { name: "Total Image Works", isTarget: true },
    ],
    note:
      "Submitted under operator approval to accept duplicate threads (2026-08-31); " +
      "every resubmission was deliberate, never an automatic retry. Search mode " +
      "verified; model UNPINNED_FREE_TIER, comparability UNVERIFIED (Decisions 6 and 12).",
  },
];

const log = (line) => process.stdout.write(`${line}\n`);

function readArtifact(runId, kind) {
  const root = resolve("artifacts", CLIENT, WORKSPACE, runId, kind);
  if (!existsSync(root)) throw new Error(`ARTIFACT_KIND_MISSING: ${root}`);
  for (const entry of readdirSync(root)) {
    const directory = join(root, entry);
    for (const file of readdirSync(directory)) {
      if (file === "metadata.json") continue;
      return JSON.parse(readFileSync(join(directory, file), "utf8"));
    }
  }
  throw new Error(`ARTIFACT_MISSING: ${root}`);
}

function evidencePath(runId) {
  const root = resolve("artifacts", CLIENT, WORKSPACE, runId, "evidence");
  for (const entry of readdirSync(root)) {
    for (const file of readdirSync(join(root, entry))) {
      if (file.endsWith(".png")) {
        return ["artifacts", CLIENT, WORKSPACE, runId, "evidence", entry, file].join("/");
      }
    }
  }
  throw new Error(`SCREENSHOT_MISSING: ${root}`);
}

function normaliseUrl(raw) {
  const url = new URL(raw);
  url.hash = "";
  for (const key of ["utm_source", "utm_medium", "utm_campaign"]) url.searchParams.delete(key);
  return url.toString();
}

async function main() {
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, CLIENT, WORKSPACE);
  initializeClientWorkspaceStorage(layout);
  const runner = new PythonToolRunner(config.python.command, 120_000);
  const repository = new RunPlanRepository(layout);

  log("[1/6] Revalidating the source fingerprint and reading protected row values...");
  const guards = new WorkbookRowGuardReader(runner, GUARD_SCRIPT);
  const read = await guards.read(
    INPUT,
    SHEET,
    ROWS.map((entry) => entry.row),
    APPROVED_FINGERPRINT,
  );
  log(`      fingerprint ${read.fingerprint}`);

  const updates = [];
  const rowGuards = [];
  const builtPlans = [];
  const observed = {};
  const permitted = new Set();

  for (const entry of ROWS) {
    log(`\n[2/6] Row ${entry.row} (${entry.platform}) -- scoring from its own artifacts...`);
    const plan = repository.loadApproved(entry.planId, 1);
    const spec = plan.executions.find((candidate) => candidate.executionKey === entry.executionKey);
    if (spec === undefined) throw new Error(`APPROVED_EXECUTION_NOT_FOUND: ${entry.planId}`);

    const extraction = readArtifact(entry.runId, "extraction");
    const answerText = String(extraction.answerText ?? "");
    if (answerText === "") throw new Error(`ANSWER_TEXT_UNAVAILABLE: ${entry.runId}`);
    log(`      answer length ${String(answerText.length)}`);

    const mentions = entry.providers.map((provider) => {
      const firstIndex = answerText.indexOf(provider.match ?? provider.name);
      if (firstIndex < 0) throw new Error(`PROVIDER_NOT_FOUND_IN_ANSWER: ${provider.name}`);
      return {
        name: provider.name,
        normalizedName: provider.name.toLowerCase(),
        isTarget: provider.isTarget,
        firstIndex,
        meaningful: true,
      };
    });

    const links = extraction.deduplicated ?? extraction.links ?? [];
    const citedTargetUrls = [
      ...new Set(
        links
          .map((link) => normaliseUrl(link.href))
          .filter((href) => new URL(href).hostname.replace(/^www\./u, "") === TARGET_HOST),
      ),
    ];
    const classification = classifyAnswer({ association: "ESTABLISHED", mentions, citedTargetUrls });
    if (classification.status !== "CLASSIFIED") {
      throw new Error(`ANSWER_CLASSIFICATION_REVIEW: ${classification.reasons.join(", ")}`);
    }
    const citation = citedTargetUrls.length > 0 ? "Y" : "N";
    log(
      `      H${entry.row} = ${String(classification.score)}   I${entry.row} = ${String(classification.namedPosition)}   J${entry.row} = ${citation}`,
    );
    log(`      order: ${classification.orderedProviders.join(" > ")}`);

    const rowGuard = read.guards.find((guard) => guard.row === entry.row);
    if (rowGuard === undefined) throw new Error(`ROW_GUARD_UNAVAILABLE: ${entry.row}`);

    const built = new WorkbookWritePlanBuilder().build({
      sourceFingerprint: read.fingerprint,
      sheet: SHEET,
      row: entry.row,
      // "target-urls" only when there are any. An answer that cited no target
      // URL has nothing to record there, and writing an empty string is not the
      // same as leaving the cell blank -- the read-back verification proves it,
      // since the stored value comes back as empty and mismatches the intent.
      outputFields: [
        "score",
        "named-position",
        "citation",
        ...(citedTargetUrls.length > 0 ? ["target-urls"] : []),
        "competitors",
        "screenshot",
      ],
      outputs: {
        score: classification.score,
        namedPosition: classification.namedPosition,
        citation,
        targetUrls: citedTargetUrls,
        competitors: entry.providers.filter((p) => !p.isTarget).map((p) => p.name),
        screenshotFile: evidencePath(entry.runId),
      },
      rowGuard,
      exactPrompt: spec.exactPrompt,
    });
    if (built.status !== "PLANNED")
      throw new Error(`WRITE_PLAN_REJECTED: ${built.reasons.join(", ")}`);

    for (const column of ["H", "I", "J", "K", "L", "M", "N"]) permitted.add(`${column}${entry.row}`);
    // Each row carries its own guard into the merged plan, so the batch write
    // revalidates both rows' identities rather than only the first.
    rowGuards.push(...built.plan.rowGuards);
    builtPlans.push(built.plan);
    updates.push(...built.plan.updates, {
      sheet: SHEET,
      cell: `M${entry.row}`,
      value: entry.note,
      replaceNonEmpty: false,
    });
    observed[workbookRowKey(SHEET, entry.row)] = {
      ...rowGuard.protectedValues,
      G: spec.exactPrompt,
    };
  }

  log("\n[3/6] Confirming every proposed cell is permitted...");
  for (const update of updates) {
    if (!permitted.has(update.cell)) throw new Error(`CELL_NOT_PERMITTED: ${update.cell}`);
    if (/^D\d+$/u.test(update.cell)) throw new Error("COLUMN_D_MUST_REMAIN_BLANK");
    log(`      ${update.cell.padEnd(4)} <- ${JSON.stringify(String(update.value)).slice(0, 84)}`);
  }

  // Column policy is carried from the builder's own plans rather than restated
  // here, so the merged batch plan declares exactly what a single-row plan would.
  const [firstBuilt] = builtPlans;
  if (firstBuilt === undefined) throw new Error("NO_ROWS_PLANNED");
  const writePlan = Object.freeze({
    schemaVersion: "1",
    sourceFingerprint: read.fingerprint,
    protectedColumns: firstBuilt.protectedColumns,
    writableColumns: firstBuilt.writableColumns,
    rowGuards: Object.freeze(rowGuards),
    updates: Object.freeze(updates),
  });
  assertApprovedWritePlan(writePlan, observed);
  log(`      protected columns never written: ${PROTECTED_WORKBOOK_COLUMNS.join(", ")}`);

  log("\n[4/6] Writing a new copy through staging, with read-back verification...");
  const gateway = new WorkbookGateway(runner, INSPECT_SCRIPT, UPDATE_SCRIPT);
  const planPath = join(layout.outputs, ".write-plan-rows-3-4.json");
  mkdirSync(layout.outputs, { recursive: true });
  writeFileSync(planPath, `${JSON.stringify(gateway.toPythonPlan(writePlan), null, 2)}\n`, "utf8");

  const output = join(layout.outputs, OUTPUT_NAME);
  if (existsSync(output)) throw new Error(`OUTPUT_ALREADY_EXISTS: ${output}`);
  const envelope = await gateway.writeCopy(INPUT, output, planPath, APPROVED_FINGERPRINT);

  log(`[5/6] Write status: ${envelope.status}`);
  log(`      output        ${output}`);
  log(`      output sha256 ${envelope.output_sha256}`);

  log("[6/6] Confirming the source workbook is byte-identical...");
  const after = createHash("sha256").update(readFileSync(INPUT)).digest("hex");
  if (after !== APPROVED_FINGERPRINT) throw new Error(`SOURCE_MODIFIED: ${after}`);
  log(`      source sha256 ${after} (unchanged)`);
}

main().catch((error) => {
  process.stderr.write(`${error?.message ?? String(error)}\n`);
  process.exitCode = 1;
});
