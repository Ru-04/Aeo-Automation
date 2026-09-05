/**
 * Sequential driver for the approved workbook benchmark batch.
 *
 * Drives the three live Playwright specs one execution at a time, exactly as
 * the supervised workflow requires: never in parallel, a fresh conversation per
 * prompt-platform pair, per-row evidence and screenshot names, and a checkpoint
 * appended after every completed execution so an interrupted batch resumes
 * without resubmitting a prompt that already ran.
 *
 * It does not classify, upload or write the workbook. Those are separate stages
 * on purpose: a failed upload must never cost a completed platform query.
 *
 * Usage:
 *   node scripts/run-benchmark-batch.mjs --plan <plan.json> --run-dir <dir>
 *                                        [--platform chatgpt|gemini|perplexity]
 *                                        [--only 5,8,11] [--dry-run]
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

function flag(name, fallback) {
  const index = process.argv.indexOf(name);
  return index !== -1 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback;
}

const PLAN = flag("--plan", "runs/user/llm-brand-2026-08-31/plan.json");
const RUN_DIR = flag("--run-dir", "runs/user/llm-brand-2026-08-31");
const ONLY_PLATFORM = flag("--platform", null);
const ONLY_ROWS = flag("--only", null);
const DRY_RUN = process.argv.includes("--dry-run");

const CHECKPOINT = resolve(RUN_DIR, "checkpoint.jsonl");
const log = (line) => process.stdout.write(`${line}\n`);

/** Rows already recorded COMPLETED, so a resumed batch never resubmits them. */
function completedRows() {
  if (!existsSync(CHECKPOINT)) return new Set();
  const done = new Set();
  for (const line of readFileSync(CHECKPOINT, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      const event = JSON.parse(line);
      if (event.stage === "COMPLETED") done.add(event.row);
    } catch {
      /* a truncated final line is not a reason to rerun everything */
    }
  }
  return done;
}

function record(event) {
  // A dry run must never write a checkpoint: doing so marked every row
  // COMPLETED without a single prompt being submitted, and the real batch then
  // found nothing to do.
  if (DRY_RUN) return;
  mkdirSync(RUN_DIR, { recursive: true });
  appendFileSync(CHECKPOINT, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
}

function runSpec(spec, env, label) {
  log(`\n=== ${label}`);
  if (DRY_RUN) {
    log(`  DRY RUN: ${spec}`);
    for (const [key, value] of Object.entries(env)) log(`    ${key}=${value}`);
    return { ok: true, dryRun: true };
  }
  const started = Date.now();
  // `shell: true` is required on Windows: Node 24 refuses to spawn a .cmd shim
  // directly, and that spawn error carries no stdout at all -- which is how 29
  // rows reported "FAIL in 0s" with nothing whatsoever to show for it.
  const result = spawnSync("npx", ["playwright", "test", spec, "--workers=1", "--reporter=line"], {
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 10 * 60 * 1000,
    shell: true,
  });
  const seconds = Math.round((Date.now() - started) / 1000);
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const ok = result.error === undefined && result.status === 0;
  log(`  ${ok ? "PASS" : "FAIL"} in ${seconds}s`);
  if (result.error !== undefined) log(`  SPAWN ERROR: ${String(result.error.message)}`);
  if (!ok && output.trim() !== "") log(output.split("\n").slice(-25).join("\n"));
  return { ok, seconds, output };
}

const plan = JSON.parse(readFileSync(resolve(PLAN), "utf8"));
const rowFilter =
  ONLY_ROWS === null ? null : new Set(ONLY_ROWS.split(",").map((value) => Number(value.trim())));
const done = completedRows();

const pending = plan.filter(
  (entry) =>
    !done.has(entry.row) &&
    (ONLY_PLATFORM === null || entry.platform === ONLY_PLATFORM) &&
    (rowFilter === null || rowFilter.has(entry.row)),
);

log(`plan rows: ${plan.length}; already completed: ${done.size}; pending now: ${pending.length}`);

const evidenceFor = (entry) =>
  resolve(RUN_DIR, "rows", `row${String(entry.row).padStart(2, "0")}-${entry.platform}-${entry.rowId}.json`);
const shotNameFor = (entry) =>
  `row${String(entry.row).padStart(2, "0")}_${entry.platform}_${entry.rowId}.png`;

let passed = 0;
let failed = 0;

// Gemini's spec submits two prompts per invocation, so its rows are paired.
const geminiPending = pending.filter((entry) => entry.platform === "gemini");
const others = pending.filter((entry) => entry.platform !== "gemini");

for (const entry of others) {
  const env = {
    ROW_EVIDENCE_JSON: evidenceFor(entry),
    ROW_ID: entry.rowId,
    ROW_NUMBER: String(entry.row),
    TEST_PROMPT: entry.prompt,
  };
  let spec;
  if (entry.platform === "chatgpt") {
    spec = "e2e/chatgpt-user-run.spec.ts";
    env.ROW_SCREENSHOT_NAME = shotNameFor(entry);
  } else {
    spec = "e2e/perplexity-user-run.spec.ts";
    env.PERPLEXITY_MODEL_POLICY = "UNPINNED_FREE_TIER";
    env.PERPLEXITY_EXPECTED_MODE = "Search";
    env.PERPLEXITY_ARTIFACT_NAME = shotNameFor(entry);
  }
  record({ row: entry.row, platform: entry.platform, rowId: entry.rowId, stage: "SUBMITTED" });
  const outcome = runSpec(spec, env, `row ${entry.row} ${entry.platform} ${entry.rowId}`);
  if (outcome.ok) {
    passed += 1;
    record({ row: entry.row, platform: entry.platform, rowId: entry.rowId, stage: "COMPLETED" });
  } else {
    failed += 1;
    record({ row: entry.row, platform: entry.platform, rowId: entry.rowId, stage: "FAILED" });
  }
}

for (let index = 0; index < geminiPending.length; index += 2) {
  const first = geminiPending[index];
  const second = geminiPending[index + 1] ?? first;
  const single = geminiPending[index + 1] === undefined;
  const env = {
    GEMINI_TEST_PROMPT_1: first.prompt,
    GEMINI_TEST_PROMPT_2: second.prompt,
    ROW_EVIDENCE_JSON_1: evidenceFor(first),
    ROW_EVIDENCE_JSON_2: evidenceFor(second),
    ROW_ID_1: first.rowId,
    ROW_NUMBER_1: String(first.row),
    ROW_ID_2: second.rowId,
    ROW_NUMBER_2: String(second.row),
    ROW_SCREENSHOT_NAME_1: shotNameFor(first),
    ROW_SCREENSHOT_NAME_2: shotNameFor(second),
  };
  if (single) {
    // The spec always runs two prompts and asserts the two conversations
    // differ, so a lone trailing row cannot be paired with itself.
    log(`\n=== row ${first.row} gemini ${first.rowId}: SKIPPED (needs a pair; run with another row)`);
    record({ row: first.row, platform: "gemini", rowId: first.rowId, stage: "SKIPPED_UNPAIRED" });
    continue;
  }
  record({ row: first.row, platform: "gemini", rowId: first.rowId, stage: "SUBMITTED" });
  record({ row: second.row, platform: "gemini", rowId: second.rowId, stage: "SUBMITTED" });
  const outcome = runSpec(
    "e2e/gemini-user-run.spec.ts",
    env,
    `rows ${first.row}+${second.row} gemini ${first.rowId}+${second.rowId}`,
  );
  for (const entry of [first, second]) {
    if (outcome.ok) {
      passed += 1;
      record({ row: entry.row, platform: "gemini", rowId: entry.rowId, stage: "COMPLETED" });
    } else {
      failed += 1;
      record({ row: entry.row, platform: "gemini", rowId: entry.rowId, stage: "FAILED" });
    }
  }
}

log(`\n=========== batch finished: ${passed} passed, ${failed} failed ===========`);
process.exitCode = failed === 0 ? 0 : 1;
