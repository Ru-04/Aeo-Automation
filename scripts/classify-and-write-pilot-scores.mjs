/**
 * Classifies columns H and I for the completed row 5 pilot and writes a new
 * approved output copy.
 *
 * Works entirely from the artifacts the accepted run already produced. No
 * browser is opened, no prompt is submitted, and the already-verified pilot
 * output is left untouched -- this writes a separate copy from the pristine
 * source workbook.
 *
 * Provider mentions are located in the rendered answer text, so the position in
 * column I reflects the order a reader meets the providers rather than the
 * order the model resolved its sources.
 *
 * Usage:  node scripts/classify-and-write-pilot-scores.mjs
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { classifyAnswer } from "../.build/src/domain/answer-classification.js";
import { WorkbookWritePlanBuilder } from "../.build/src/application/workbook-write-plan-builder.js";
import { defaultRuntimeConfig } from "../.build/src/config/runtime-config.js";
import {
  assertApprovedWritePlan,
  workbookRowKey,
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
const TARGET_HOST = "totalimageworks.com";

const RECOVERY_RUN = "run-pilot1-row5-chatgpt-003-recovery";
const INSPECT_SCRIPT = resolve(".claude/skills/seo-automation/scripts/inspect_workbook.py");
const UPDATE_SCRIPT = resolve(".claude/skills/seo-automation/scripts/update_workbook.py");
const GUARD_SCRIPT = resolve("scripts/read_row_guards.py");

/** Exactly the cells this write may touch. Column D stays blank by decision. */
const PERMITTED_CELLS = new Set(["H5", "I5", "J5", "K5", "L5", "M5", "N5"]);

/**
 * Providers named in the accepted answer, with the target flagged.
 *
 * The names are the ones already accepted into column L in Phase 6, plus the
 * target itself. Their order is not asserted here: it is measured from the
 * answer text below.
 */
const PROVIDERS = [
  { name: "Colour Systems", isTarget: false },
  { name: "Colourgenics Fine Art Imaging", isTarget: false },
  { name: "QSQ Giclee Boutique", isTarget: false },
  { name: "Fine Art Print Studio", isTarget: false },
  { name: "Total Image Works", isTarget: true },
];

const NOTE =
  "Submitted once (verified: exactly 1 user turn matching the approved prompt). " +
  "Completion detection timed out; answer, citations and screenshot were recovered " +
  "from the same durable conversation without resubmission. Model version not " +
  "recorded: this account displays none. Columns H and I classified from the " +
  "recorded answer artifacts without reopening the browser.";

const log = (line) => process.stdout.write(`${line}\n`);

function readArtifact(runId, kind) {
  const root = resolve("artifacts", CLIENT, WORKSPACE, runId, kind);
  if (!existsSync(root)) throw new Error(`ARTIFACT_KIND_MISSING: ${root}`);
  for (const entry of readdirSync(root)) {
    const directory = join(root, entry);
    for (const file of readdirSync(directory)) {
      if (file === "metadata.json") continue;
      return { path: join(directory, file), data: JSON.parse(readFileSync(join(directory, file), "utf8")) };
    }
  }
  throw new Error(`ARTIFACT_MISSING: ${root}`);
}

/** Normalises a cited URL the way the citation rules require before matching. */
function normaliseUrl(raw) {
  const url = new URL(raw);
  url.hash = "";
  url.searchParams.delete("utm_source");
  url.searchParams.delete("utm_medium");
  url.searchParams.delete("utm_campaign");
  return url.toString();
}

function main() {
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, CLIENT, WORKSPACE);
  initializeClientWorkspaceStorage(layout);

  log("[1/6] Reading the accepted run's extraction artifact...");
  const extraction = readArtifact(RECOVERY_RUN, "extraction");
  const answerText = String(extraction.data.answerText ?? "");
  if (answerText === "") throw new Error("ANSWER_TEXT_UNAVAILABLE");
  log(`      answer length ${String(answerText.length)}`);

  log("[2/6] Locating provider mentions in the rendered answer...");
  const mentions = PROVIDERS.map((provider) => {
    const firstIndex = answerText.indexOf(provider.name);
    if (firstIndex < 0) throw new Error(`PROVIDER_NOT_FOUND_IN_ANSWER: ${provider.name}`);
    return {
      name: provider.name,
      normalizedName: provider.name.toLowerCase(),
      isTarget: provider.isTarget,
      firstIndex,
      // Every one of these is presented as a recommended option in the answer's
      // shortlist, which is what "meaningfully named" means for column H.
      meaningful: true,
    };
  });
  for (const mention of [...mentions].sort((a, b) => a.firstIndex - b.firstIndex)) {
    log(`      ${String(mention.firstIndex).padStart(5)}  ${mention.name}${mention.isTarget ? "  <- target" : ""}`);
  }

  log("[3/6] Classifying columns H and I...");
  const citedTargetUrls = [
    ...new Set(
      (extraction.data.links ?? [])
        .map((link) => normaliseUrl(link.href))
        .filter((href) => new URL(href).hostname.replace(/^www\./u, "") === TARGET_HOST),
    ),
  ];
  const classification = classifyAnswer({
    // The links and answer text came from the answer container itself, not from
    // navigation, sidebar or history.
    association: "ESTABLISHED",
    mentions,
    citedTargetUrls,
  });
  if (classification.status !== "CLASSIFIED") {
    throw new Error(`ANSWER_CLASSIFICATION_REVIEW: ${classification.reasons.join(", ")}`);
  }
  log(`      H5 = ${String(classification.score)}  I5 = ${String(classification.namedPosition)}`);
  log(`      order: ${classification.orderedProviders.join(" > ")}`);
  log(`      ${classification.rationale}`);

  const plan = new RunPlanRepository(layout).loadApproved(PLAN_ID, REVISION);
  const spec = plan.executions.find((candidate) => candidate.executionKey === EXECUTION_KEY);
  if (spec === undefined) throw new Error("APPROVED_EXECUTION_NOT_FOUND");

  const runner = new PythonToolRunner(config.python.command, 120_000);
  return { layout, spec, runner, classification, citedTargetUrls, answerText };
}

async function write({ layout, spec, runner, classification, citedTargetUrls }) {
  log("[4/6] Revalidating the source row before writing...");
  const guards = new WorkbookRowGuardReader(runner, GUARD_SCRIPT);
  const read = await guards.read(INPUT, SHEET, [ROW], APPROVED_FINGERPRINT);
  const rowGuard = read.guards[0];
  if (rowGuard === undefined) throw new Error("ROW_GUARD_UNAVAILABLE");

  const screenshot =
    "artifacts/user/main/run-pilot1-row5-chatgpt-003-recovery/evidence/" +
    "fb0b2974-93f9-4177-98b5-2496b50f571f/" +
    "421c7cfc78c897d0e00138d812ed200af6aa5835c4a34ba057d48dae09283ed3-conversation-fullpage.png";

  const built = new WorkbookWritePlanBuilder().build({
    sourceFingerprint: read.fingerprint,
    sheet: SHEET,
    row: ROW,
    outputFields: ["score", "named-position", "citation", "target-urls", "competitors", "screenshot"],
    outputs: {
      score: classification.score,
      namedPosition: classification.namedPosition,
      citation: "Y",
      targetUrls: citedTargetUrls,
      competitors: classification.orderedProviders.filter(
        (name) => name !== "Total Image Works",
      ),
      screenshotFile: screenshot,
      // observedModel omitted: column D stays blank by operator decision.
    },
    rowGuard,
    exactPrompt: spec.exactPrompt,
  });
  if (built.status !== "PLANNED") throw new Error(`WRITE_PLAN_REJECTED: ${built.reasons.join(", ")}`);

  const writePlan = Object.freeze({
    ...built.plan,
    updates: Object.freeze([
      ...built.plan.updates,
      { sheet: SHEET, cell: `M${ROW}`, value: NOTE, replaceNonEmpty: false },
    ]),
  });

  log("[5/6] Confirming every proposed cell is permitted...");
  for (const update of writePlan.updates) {
    if (!PERMITTED_CELLS.has(update.cell)) throw new Error(`CELL_NOT_PERMITTED: ${update.cell}`);
    log(`      ${update.cell.padEnd(4)} <- ${JSON.stringify(String(update.value)).slice(0, 90)}`);
  }
  if (writePlan.updates.some((update) => update.cell === `D${ROW}`)) {
    throw new Error("COLUMN_D_MUST_REMAIN_BLANK");
  }
  assertApprovedWritePlan(writePlan, {
    [workbookRowKey(SHEET, ROW)]: { ...rowGuard.protectedValues, G: spec.exactPrompt },
  });

  log("[6/6] Writing a NEW output copy from the pristine source...");
  const gateway = new WorkbookGateway(runner, INSPECT_SCRIPT, UPDATE_SCRIPT);
  mkdirSync(layout.outputs, { recursive: true });
  const planPath = join(layout.outputs, ".write-plan-row5-scored.json");
  writeFileSync(planPath, `${JSON.stringify(gateway.toPythonPlan(writePlan), null, 2)}\n`, "utf8");

  const output = join(layout.outputs, "pilot1-row5-chatgpt-scored.xlsx");
  if (existsSync(output)) throw new Error(`OUTPUT_ALREADY_EXISTS: ${output}`);
  const envelope = await gateway.writeCopy(INPUT, output, planPath, APPROVED_FINGERPRINT);

  const after = createHash("sha256").update(readFileSync(INPUT)).digest("hex");
  if (after !== APPROVED_FINGERPRINT) throw new Error(`SOURCE_MODIFIED: ${after}`);

  log(`      status        ${envelope.status}`);
  log(`      output        ${output}`);
  log(`      output sha256 ${envelope.output_sha256}`);
  log(`      source sha256 ${after} (unchanged)`);
}

try {
  await write(main());
} catch (error) {
  process.stderr.write(`${error?.message ?? String(error)}\n`);
  process.exitCode = 1;
}
