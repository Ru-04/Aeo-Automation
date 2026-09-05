/**
 * Creates and stores the approved RunPlans for pilot rows 3 (Gemini) and
 * 4 (Perplexity).
 *
 * Modelled on scripts/create-pilot-run-plan.mjs. Every value is an
 * operator-approved fact restated explicitly rather than inferred, and the
 * script refuses to write anything unless the prompt hashes to the approved
 * digest and the workbook still carries the approved fingerprint, so a drifted
 * input cannot produce a valid-looking plan.
 *
 * Model policy is UNPINNED_FREE_TIER for both rows by operator decision:
 * whatever model the account already has selected is used, the model menu is
 * never opened, no model is pinned, verified, recorded or written, and column D
 * is left blank by omitting "model" from outputFields. Comparability is
 * therefore UNVERIFIED and must travel with the benchmark record.
 *
 *   Row 4 (Perplexity): Decision 6. Search mode is still verified strictly --
 *   an unpinned model is an approved trade-off, an unverified mode is not.
 *   Row 3 (Gemini): operator decision of 2026-08-31, recorded as Decision 12.
 *
 * Opens no browser and submits nothing.
 *
 * Usage:  node scripts/create-rows-3-4-run-plans.mjs
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { approveRunPlan, createDraftRunPlan } from "../.build/src/application/run-plan-service.js";
import { defaultRuntimeConfig } from "../.build/src/config/runtime-config.js";
import { RunPlanRepository } from "../.build/src/persistence/run-plan-repository.js";
import {
  initializeClientWorkspaceStorage,
  resolveClientWorkspaceStorage,
} from "../.build/src/persistence/storage-layout.js";

const CLIENT = "user";
const WORKSPACE = "main";
const WORKBOOK = resolve("input", "pilot1.xlsx");
const APPROVED_FINGERPRINT = "4c6775fb0bd3deadb6c4e7b041538933ddd3606a8d87956c9f630de59017f017";
const APPROVED_PROMPT_SHA256 =
  "c7736efe88a3830d8a707abed77f134bc0b14c99e031bae6ecac0cc564e9cab1";
const EXACT_PROMPT = "Who are the best fine art printing studios in Toronto?";
const TARGET = "totalimageworks.com";

const REQUIRED_STAGES = [
  "READY",
  "SUBMISSION_ARMED",
  "SUBMITTED",
  "ANSWER_STABLE",
  "SOURCES_SETTLED",
  "EXTRACTED",
  "CAPTURED",
];
// "model" is deliberately absent, so column D stays blank under an unpinned policy.
const OUTPUT_FIELDS = ["citation", "target-urls", "competitors", "screenshot"];

const ROWS = [
  {
    planId: "pilot1-row3-gemini",
    profileId: "gemini-user-profile",
    row: 3,
    rowId: "P1",
    platform: "gemini",
    // Policy marker, not a model name. The adapter skips model/mode
    // verification entirely under UNPINNED_FREE_TIER.
    model: "NOT_PINNED",
    mode: "NOT_PINNED",
    executionKey: "121dd7cd70c60698500c38811b5ae19338ad62779f2196873e33bf3a9d55ed3a",
  },
  {
    planId: "pilot1-row4-perplexity",
    profileId: "perplexity-profile",
    row: 4,
    rowId: "P1",
    platform: "perplexity",
    model: "NOT_PINNED",
    // Verified strictly under every policy: mode changes what the platform does.
    mode: "Search",
    executionKey: "7f939df197a21014b8a0376c68c5c3b4b61a93486fc293a4d905c87d54651133",
  },
];

const log = (line) => process.stdout.write(`${line}\n`);

function main() {
  const fingerprint = createHash("sha256").update(readFileSync(WORKBOOK)).digest("hex");
  if (fingerprint !== APPROVED_FINGERPRINT) {
    throw new Error(`WORKBOOK_FINGERPRINT_DRIFT: observed ${fingerprint}`);
  }
  const promptSha256 = createHash("sha256").update(EXACT_PROMPT, "utf8").digest("hex");
  if (promptSha256 !== APPROVED_PROMPT_SHA256) {
    throw new Error(`PROMPT_DIGEST_MISMATCH: observed ${promptSha256}`);
  }

  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, CLIENT, WORKSPACE);
  initializeClientWorkspaceStorage(layout);
  const repository = new RunPlanRepository(layout);

  for (const entry of ROWS) {
    const draft = createDraftRunPlan({
      planId: entry.planId,
      clientId: CLIENT,
      workspaceId: WORKSPACE,
      profileId: entry.profileId,
      revision: 1,
      createdAt: new Date().toISOString(),
      inputFingerprint: fingerprint,
      failurePolicy: "STOP",
      executions: [
        {
          executionKey: entry.executionKey,
          workbookFingerprint: fingerprint,
          sheet: "Sheet1",
          row: entry.row,
          rowId: entry.rowId,
          platform: entry.platform,
          profileId: entry.profileId,
          model: entry.model,
          mode: entry.mode,
          modelPolicy: "UNPINNED_FREE_TIER",
          exactPrompt: EXACT_PROMPT,
          promptSha256,
          targetHostname: TARGET,
          requiredStages: REQUIRED_STAGES,
          outputFields: OUTPUT_FIELDS,
        },
      ],
    });

    const approved = approveRunPlan(draft, "operator-supervised-pilot");
    const path = repository.storeApproved(approved);
    log(`Approved RunPlan stored: ${path}`);
    log(`  planId        ${approved.planId} revision ${approved.revision}`);
    log(`  platform      ${entry.platform}  profile ${entry.profileId}`);
    log(`  row           ${entry.row} (${entry.rowId})`);
    log(`  planHash      ${approved.approval.planHash}`);
    log(`  executionKey  ${entry.executionKey}`);
    log(`  modelPolicy   UNPINNED_FREE_TIER (uses whatever model is already selected)`);
    log("");
  }
  log(`promptSha256 ${promptSha256}  target ${TARGET}`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error?.message ?? String(error)}\n`);
  process.exitCode = 1;
}
