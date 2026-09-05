/**
 * Creates and stores the approved RunPlan for the supervised pilot row.
 *
 * Every value here is an operator-approved fact, restated explicitly rather
 * than inferred. The script refuses to write anything unless the prompt it was
 * given hashes to the approved digest and the workbook still carries the
 * approved fingerprint, so a drifted input cannot produce a valid-looking plan.
 *
 * Model policy is `UNPINNED_FREE_TIER` by operator decision: this account
 * displays no model version anywhere, so no model is pinned, verified, recorded
 * or written. The plan's model/mode fields carry policy markers, not a model
 * name, and column D is left blank by omitting it from the write plan.
 *
 * Opens no browser and submits nothing.
 *
 * Usage:  node scripts/create-pilot-run-plan.mjs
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
const PROFILE_ID = "chatgpt-user-profile";
const PLAN_ID = "pilot1-row5-chatgpt";
const REVISION = 1;

const WORKBOOK = resolve("input", "pilot1.xlsx");
const APPROVED_FINGERPRINT = "4c6775fb0bd3deadb6c4e7b041538933ddd3606a8d87956c9f630de59017f017";
const APPROVED_PROMPT_SHA256 =
  "5823009df6d387068de6c01e3efceef7a248541ae863221df86ee38ac0eb79d6";
const APPROVED_EXECUTION_KEY =
  "421c7cfc78c897d0e00138d812ed200af6aa5835c4a34ba057d48dae09283ed3";
const EXACT_PROMPT = "Where can I get giclee prints made in Toronto?";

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

  const draft = createDraftRunPlan({
    planId: PLAN_ID,
    clientId: CLIENT,
    workspaceId: WORKSPACE,
    profileId: PROFILE_ID,
    revision: REVISION,
    createdAt: new Date().toISOString(),
    inputFingerprint: fingerprint,
    failurePolicy: "STOP",
    executions: [
      {
        // The operator-approved execution identifier, used verbatim so the run
        // records stay linked to the approved package.
        executionKey: APPROVED_EXECUTION_KEY,
        workbookFingerprint: fingerprint,
        sheet: "Sheet1",
        row: 5,
        rowId: "P2",
        platform: "chatgpt",
        profileId: PROFILE_ID,
        // Policy markers, deliberately not a model name: no model is pinned,
        // and readiness does not compare these against the page.
        model: "NOT_PINNED",
        mode: "NOT_PINNED",
        modelPolicy: "UNPINNED_FREE_TIER",
        exactPrompt: EXACT_PROMPT,
        promptSha256,
        targetHostname: "totalimageworks.com",
        requiredStages: [
          "READY",
          "SUBMISSION_ARMED",
          "SUBMITTED",
          "ANSWER_STABLE",
          "SOURCES_SETTLED",
          "EXTRACTED",
          "CAPTURED",
        ],
        // Column D is absent by operator decision; H and I remain undefined.
        outputFields: ["citation", "target-urls", "competitors", "screenshot"],
      },
    ],
  });

  const approved = approveRunPlan(draft, "operator-supervised-pilot");
  const path = repository.storeApproved(approved);

  log(`Approved RunPlan stored: ${path}`);
  log(`  planId        ${approved.planId} revision ${approved.revision}`);
  log(`  planHash      ${approved.approval.planHash}`);
  log(`  executionKey  ${APPROVED_EXECUTION_KEY}`);
  log(`  promptSha256  ${promptSha256}`);
  log(`  modelPolicy   UNPINNED_FREE_TIER (no model pinned, verified, or written)`);
  log(`  outputFields  ${approved.executions[0].outputFields.join(", ")}`);
  log(`  requiredStages ${approved.executions[0].requiredStages.join(" -> ")}`);
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error?.message ?? String(error)}\n`);
  process.exitCode = 1;
}
