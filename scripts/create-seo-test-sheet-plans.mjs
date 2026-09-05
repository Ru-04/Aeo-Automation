/**
 * Creates the approved RunPlans for every eligible row of "seo test sheet.xlsx".
 *
 * This is the production-shaped entry point: one workbook in, one approved plan
 * per eligible row out, covering all three platforms.
 *
 * Every value is an operator-approved fact restated explicitly. The script
 * refuses to write anything unless each prompt hashes to the digest the
 * preparation step reported and the workbook still carries the approved
 * fingerprint, so a drifted input cannot produce a valid-looking plan.
 *
 * Model policy is UNPINNED_FREE_TIER for all three rows (Decisions 6, 7 and 12):
 * whatever model the account already has selected is used, the model menu is
 * never opened, and column D is left blank by omitting "model" from outputFields.
 * Comparability is therefore UNVERIFIED and must travel with the record.
 *
 * Opens no browser and submits nothing.
 *
 * Usage:  node scripts/create-seo-test-sheet-plans.mjs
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
const WORKBOOK = resolve("input", "seo test sheet.xlsx");
const APPROVED_FINGERPRINT = "5713d2dac3c50c712bc643894ccbdb07fc06c9df7268ff7412eca3a1ea4272ee";
const TARGET = "totalimageworks.com";
const SHEET = "Sheet1";

const REQUIRED_STAGES = [
  "READY",
  "SUBMISSION_ARMED",
  "SUBMITTED",
  "ANSWER_STABLE",
  "SOURCES_SETTLED",
  "EXTRACTED",
  "CAPTURED",
];
/** "model" is deliberately absent, so column D stays blank under an unpinned policy. */
const OUTPUT_FIELDS = ["citation", "target-urls", "competitors", "screenshot"];

const ROWS = [
  {
    planId: "seo-test-row3-gemini",
    profileId: "gemini-user-profile",
    row: 3,
    rowId: "P1",
    platform: "gemini",
    mode: "NOT_PINNED",
    prompt: "Who are the best fine art printing studios in Toronto?",
    promptSha256: "c7736efe88a3830d8a707abed77f134bc0b14c99e031bae6ecac0cc564e9cab1",
    executionKey: "4203eade8c4c5144ece4f5fa279903a3d68d2842efb4a3dd597ebd592f77ab27",
  },
  {
    planId: "seo-test-row4-perplexity",
    profileId: "perplexity-profile",
    row: 4,
    rowId: "P1",
    platform: "perplexity",
    // Verified strictly under every policy: mode changes what the platform does.
    mode: "Search",
    prompt: "Who are the best fine art printing studios in Toronto?",
    promptSha256: "c7736efe88a3830d8a707abed77f134bc0b14c99e031bae6ecac0cc564e9cab1",
    executionKey: "ce54ac5160feb2def49b5fdeb3d7c2e35b7725d9c5208be35bac84b63cdb38d0",
  },
  {
    planId: "seo-test-row5-chatgpt",
    profileId: "chatgpt-user-profile",
    row: 5,
    rowId: "P2",
    platform: "chatgpt",
    mode: "NOT_PINNED",
    prompt: "Where can I get giclee prints made in Toronto?",
    promptSha256: "5823009df6d387068de6c01e3efceef7a248541ae863221df86ee38ac0eb79d6",
    executionKey: "7f831090e597f0458247b0fd3d6d5dcd95b37aaefa9ad2b2fb714eb769311a0b",
  },
];

const log = (line) => process.stdout.write(`${line}\n`);

function main() {
  const fingerprint = createHash("sha256").update(readFileSync(WORKBOOK)).digest("hex");
  if (fingerprint !== APPROVED_FINGERPRINT) {
    throw new Error(`WORKBOOK_FINGERPRINT_DRIFT: observed ${fingerprint}`);
  }

  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, CLIENT, WORKSPACE);
  initializeClientWorkspaceStorage(layout);
  const repository = new RunPlanRepository(layout);

  for (const entry of ROWS) {
    const promptSha256 = createHash("sha256").update(entry.prompt, "utf8").digest("hex");
    if (promptSha256 !== entry.promptSha256) {
      throw new Error(`PROMPT_DIGEST_MISMATCH: row ${entry.row} observed ${promptSha256}`);
    }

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
          sheet: SHEET,
          row: entry.row,
          rowId: entry.rowId,
          platform: entry.platform,
          profileId: entry.profileId,
          // Policy markers, deliberately not model names.
          model: "NOT_PINNED",
          mode: entry.mode,
          modelPolicy: "UNPINNED_FREE_TIER",
          exactPrompt: entry.prompt,
          promptSha256,
          targetHostname: TARGET,
          requiredStages: REQUIRED_STAGES,
          outputFields: OUTPUT_FIELDS,
        },
      ],
    });

    const approved = approveRunPlan(draft, "operator-supervised-pilot");
    repository.storeApproved(approved);
    log(`APPROVED  ${entry.planId}`);
    log(`  row ${entry.row} (${entry.rowId})  platform ${entry.platform}  profile ${entry.profileId}`);
    log(`  planHash      ${approved.approval.planHash}`);
    log(`  executionKey  ${entry.executionKey}`);
    log("");
  }
  log(`workbook ${fingerprint}  target ${TARGET}`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error?.message ?? String(error)}\n`);
  process.exitCode = 1;
}
