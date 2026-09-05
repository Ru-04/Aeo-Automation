/**
 * Phase 7 preflight release gate.
 *
 * No live prompt may be submitted for rows 3 or 4 until this reports GO. It
 * opens no browser and submits nothing: every check is either a local
 * computation or a read-only inspection.
 *
 * The gate deliberately fails loudly on things that would otherwise pass
 * silently -- a compatibility record drifting from the derivation, a completed
 * execution presenting itself as new work, a lease left behind by an
 * interrupted run.
 *
 * Usage:  node scripts/phase7-preflight-gate.mjs
 * Exit:   0 GO, 1 STOP
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

import { reconcileExecution } from "../.build/src/domain/execution-compatibility.js";
import { deriveExecutionKey } from "../.build/src/domain/execution-key.js";
import { createChatGPTSelectorRegistry } from "../.build/src/browser/adapters/chatgpt/selectors.js";
import { createGeminiSelectorRegistry } from "../.build/src/browser/adapters/gemini/selectors.js";
import { GeminiPlatformAdapter } from "../.build/src/browser/adapters/gemini/gemini-adapter.js";
import { ExecutionCompatibilityRepository } from "../.build/src/persistence/execution-compatibility-repository.js";

const INPUT = resolve("input", "pilot1.xlsx");
const APPROVED_FINGERPRINT = "4c6775fb0bd3deadb6c4e7b041538933ddd3606a8d87956c9f630de59017f017";
const ROW5_PROMPT_SHA256 = "5823009df6d387068de6c01e3efceef7a248541ae863221df86ee38ac0eb79d6";
const ROW5_LEGACY_KEY = "421c7cfc78c897d0e00138d812ed200af6aa5835c4a34ba057d48dae09283ed3";

const checks = [];
const gate = (name, passed, detail) => checks.push({ name, passed: Boolean(passed), detail });
const log = (line) => process.stdout.write(`${line}\n`);

// --- Priority 1: execution-key consistency -------------------------------
const identity = {
  workbookFingerprint: APPROVED_FINGERPRINT,
  sheet: "Sheet1",
  row: 5,
  platform: "chatgpt",
  promptSha256: ROW5_PROMPT_SHA256,
};
const canonical = deriveExecutionKey(identity);
let reconciliation;
try {
  reconciliation = reconcileExecution(new ExecutionCompatibilityRepository().load(), identity);
  gate(
    "row5-reconciles-as-completed",
    reconciliation.status === "COMPLETED_LEGACY",
    `status ${reconciliation.status}`,
  );
  gate(
    "row5-keeps-its-approved-key",
    reconciliation.status === "COMPLETED_LEGACY" && reconciliation.executionKey === ROW5_LEGACY_KEY,
    `execution key ${reconciliation.executionKey}`,
  );
  gate(
    "row5-resubmission-prohibited",
    reconciliation.status === "COMPLETED_LEGACY" && reconciliation.resubmissionPermitted === false,
    "resubmissionPermitted is false",
  );
  gate(
    "compatibility-record-matches-derivation",
    reconciliation.status === "COMPLETED_LEGACY" &&
      reconciliation.canonicalExecutionKey === canonical,
    `canonical ${canonical}`,
  );
} catch (error) {
  gate("row5-reconciles-as-completed", false, error?.message ?? String(error));
}

// A different platform on the same row must be a different execution.
gate(
  "platform-changes-the-key",
  deriveExecutionKey({ ...identity, platform: "gemini" }) !== canonical,
  "gemini and chatgpt derive different keys for row 5",
);

// --- Priority 2 / 3: selector manifest provenance ------------------------
const registry = createChatGPTSelectorRegistry();
for (const semantic of ["submit.button", "generation.stop"]) {
  const entry = registry.entry(semantic);
  gate(
    `${semantic}-tiers-preserved`,
    entry.primary.length > 0 && entry.fallbacks.length > 0,
    `primary ${entry.primary}; ${String(entry.fallbacks.length)} fallback(s)`,
  );
  gate(
    `${semantic}-provenance-honest`,
    entry.lastValidatedObservation.includes("not observable read-only"),
    entry.lastValidatedObservation,
  );
}
// History reconciliation must exist, because a delayed address must never be a
// reason to submit again.
let historyEntry;
try {
  historyEntry = registry.entry("history.entry");
  gate("history-reconciliation-available", true, historyEntry.primary);
} catch {
  gate("history-reconciliation-available", false, "history.entry semantic is missing");
}

// --- Gemini execution support -------------------------------------------
// Row 3 is a Gemini row, so the adapter must cover every stage the run needs
// and must not expose a submit path outside the state machine.
const geminiSurface = Object.getOwnPropertyNames(GeminiPlatformAdapter.prototype).sort();
gate(
  "gemini-submission-is-state-machine-only",
  !geminiSurface.some((name) => /submit|send|arm/iu.test(name)),
  `public surface: ${geminiSurface.join(", ")}`,
);
const geminiRegistry = createGeminiSelectorRegistry();
for (const semantic of [
  "auth.login",
  "account.menu",
  "composer.visible",
  "submit.button",
  "user.turn",
  "answer.container",
  "conversation.scroller",
]) {
  let present = true;
  try {
    geminiRegistry.entry(semantic);
  } catch {
    present = false;
  }
  gate(`gemini-selector-${semantic.replace(/[.]/gu, "-")}`, present, semantic);
}
gate(
  "gemini-answer-selectors-marked-unconfirmed",
  geminiRegistry.entry("answer.container").lastValidatedObservation.includes("signed-in"),
  geminiRegistry.entry("answer.container").lastValidatedObservation,
);

// --- Priority 4: artifact repository safety ------------------------------
const gitignore = existsSync(".gitignore") ? readFileSync(".gitignore", "utf8") : "";
for (const pattern of ["runs/", "artifacts/", "output/", "profiles/", "*.lease.json"]) {
  gate(
    `gitignore-covers-${pattern.replace(/[*/.]/gu, "")}`,
    gitignore.includes(pattern),
    `pattern ${pattern}`,
  );
}

// --- Workspace integrity -------------------------------------------------
const fingerprint = existsSync(INPUT)
  ? createHash("sha256").update(readFileSync(INPUT)).digest("hex")
  : "MISSING";
gate(
  "source-workbook-unchanged",
  fingerprint === APPROVED_FINGERPRINT,
  `observed ${fingerprint}`,
);

function findFiles(root, name) {
  if (!existsSync(root)) return [];
  const found = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = resolve(root, entry.name);
    if (entry.isDirectory()) found.push(...findFiles(path, name));
    else if (entry.name === name) found.push(path);
  }
  return found;
}
const leases = findFiles(resolve("profiles"), ".lease.json");
gate("no-profile-lease-held", leases.length === 0, leases.join(", ") || "none held");
const locks = findFiles(resolve("runs"), ".execution.lock");
gate("no-workstation-lock-held", locks.length === 0, locks.join(", ") || "none held");

// --- Report ---------------------------------------------------------------
log("Phase 7 preflight release gate\n");
for (const check of checks) {
  log(`  ${check.passed ? "PASS" : "FAIL"}  ${check.name}: ${check.detail}`);
}
const failed = checks.filter((check) => !check.passed);
log(`\nOVERALL: ${failed.length === 0 ? "GO" : "STOP"}  (${String(checks.length - failed.length)}/${String(checks.length)} passed)`);

if (failed.length === 0) {
  log("\nRemaining platform constraints for rows 3 and 4 -- not gate failures,");
  log("but they decide what may actually run next:");
  log("  row 3 (Gemini)     : adapter is complete, but the dedicated profile is");
  log("                       SIGNED OUT (artifacts/gemini-auth-diagnostic.json).");
  log("                       Sign in manually; authentication is never automated.");
  log("  row 4 (Perplexity) : runs under UNPINNED_FREE_TIER; comparability UNVERIFIED.");
  log("  streaming selectors: ChatGPT submit.button/generation.stop and every Gemini");
  log("                       answer-side selector stay unconfirmed until a signed-in");
  log("                       supervised execution observes them.");
}
process.exitCode = failed.length === 0 ? 0 : 1;
