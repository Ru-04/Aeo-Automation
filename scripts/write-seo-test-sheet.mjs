/**
 * Writes every eligible row of "seo test sheet.xlsx" into ONE scored copy.
 *
 * This is the full production shape: one workbook in, one workbook out, all
 * three platforms in a single write transaction against the pristine source.
 *
 * The source is never opened for mutation. Its fingerprint is revalidated, the
 * write goes through a staging file, every written cell is read back, and only
 * then is the staging file renamed into place.
 *
 * Columns H and I are decided by classifyAnswer (Decision 10) from each run's own
 * extraction artifact. Column D stays blank under Decision 12: no model is
 * pinned, verified or recorded.
 *
 * Opens no browser and submits nothing.
 *
 * Usage:  node scripts/write-seo-test-sheet.mjs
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
const INPUT = resolve("input", "seo test sheet.xlsx");
const SHEET = "Sheet1";
const APPROVED_FINGERPRINT = "5713d2dac3c50c712bc643894ccbdb07fc06c9df7268ff7412eca3a1ea4272ee";
const TARGET_HOST = "totalimageworks.com";
const OUTPUT_NAME = "seo test sheet - completed.xlsx";

const INSPECT_SCRIPT = resolve(".claude/skills/seo-automation/scripts/inspect_workbook.py");
const UPDATE_SCRIPT = resolve(".claude/skills/seo-automation/scripts/update_workbook.py");
const GUARD_SCRIPT = resolve("scripts/read_row_guards.py");

/**
 * Providers meaningfully named in each answer, with the target flagged.
 *
 * Taken from the run being written, never from another run: all three platforms
 * returned different shortlists in different orders for the same prompts. Every
 * name must appear verbatim in that run's recorded answer text, and the script
 * refuses to proceed if one does not.
 *
 * `match` locates the first mention where the display name differs from it.
 */
const ROWS = [
  {
    row: 3,
    planId: "seo-test-row3-gemini",
    executionKey: "4203eade8c4c5144ece4f5fa279903a3d68d2842efb4a3dd597ebd592f77ab27",
    runId: "run-seo-test-row3-gemini-001",
    platform: "Gemini",
    screencastUrl: "https://app.screencast.com/TOvVI66AkP5TY",
    providers: [
      { name: "Total Image Works Limited", isTarget: true },
      { name: "Colourgenics Fine Art Imaging", isTarget: false },
      { name: "QSQ Giclee Boutique", isTarget: false },
      { name: "Colour Systems - Fine Art Scanning and Giclee Printing", isTarget: false },
      { name: "GTA Imaging", isTarget: false },
    ],
    note:
      "Submitted once (verified: exactly 1 user turn containing the approved prompt). " +
      "Answer rendered as a local-business panel with no external citation links, so " +
      "column J is N. Model not recorded (Decision 12); comparability UNVERIFIED.",
  },
  {
    row: 4,
    planId: "seo-test-row4-perplexity",
    executionKey: "ce54ac5160feb2def49b5fdeb3d7c2e35b7725d9c5208be35bac84b63cdb38d0",
    runId: "run-seo-test-row4-perplexity-001",
    platform: "Perplexity",
    screencastUrl: "https://app.screencast.com/U50VzOl9YsfrU",
    providers: [
      { name: "Total Image Works", isTarget: true },
      { name: "Colourgenics", isTarget: false },
      { name: "Affranchi", isTarget: false },
    ],
    note:
      "Submitted once (verified: exactly 1 scoped user turn containing the approved " +
      "prompt). Search mode verified; model UNPINNED_FREE_TIER, comparability " +
      "UNVERIFIED (Decisions 6 and 12).",
  },
  {
    row: 5,
    planId: "seo-test-row5-chatgpt",
    executionKey: "7f831090e597f0458247b0fd3d6d5dcd95b37aaefa9ad2b2fb714eb769311a0b",
    runId: "run-seo-test-row5-chatgpt-002",
    platform: "ChatGPT",
    screencastUrl: "https://app.screencast.com/k2J7dgAAsEt7T",
    providers: [
      { name: "Colour Systems - Fine Art Scanning and Giclee Printing", isTarget: false },
      { name: "Colourgenics Fine Art Imaging", isTarget: false },
      { name: "Fine Art Print Studio - Giclee Printing", isTarget: false },
      { name: "Total Image Works Limited", isTarget: true },
      { name: "QSQ Giclee Boutique", isTarget: false },
    ],
    note:
      "Conversation identity RECOVERED: exactly one new conversation matched the " +
      "approved prompt with a single user turn and an answer. A first attempt " +
      "submitted but could not be attributed and was stopped for review; this row " +
      "records the attributed execution. Model not recorded (Decision 12).",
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
      // "target-urls" only when there are any: writing an empty string is not
      // the same as leaving the cell blank, and the read-back proves it.
      // Column N carries the Screencast share URL, not the local artifact path,
      // so a reader of the workbook can open the evidence. The PNG stays in run
      // artifacts, which is what lets a row be re-verified if a link is lost.
      outputFields: [
        "score",
        "named-position",
        "citation",
        ...(citedTargetUrls.length > 0 ? ["target-urls"] : []),
        "competitors",
        "screencast-url",
      ],
      outputs: {
        score: classification.score,
        namedPosition: classification.namedPosition,
        citation,
        targetUrls: citedTargetUrls,
        competitors: entry.providers.filter((p) => !p.isTarget).map((p) => p.name),
        screencastUrl: entry.screencastUrl,
      },
      rowGuard,
      exactPrompt: spec.exactPrompt,
    });
    if (built.status !== "PLANNED")
      throw new Error(`WRITE_PLAN_REJECTED: ${built.reasons.join(", ")}`);

    for (const column of ["H", "I", "J", "K", "L", "M", "N"]) permitted.add(`${column}${entry.row}`);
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
    log(`      ${update.cell.padEnd(4)} <- ${JSON.stringify(String(update.value)).slice(0, 80)}`);
  }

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
  const planPath = join(layout.outputs, ".write-plan-seo-test-sheet.json");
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
