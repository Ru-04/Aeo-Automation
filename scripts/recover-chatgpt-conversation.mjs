/**
 * Supervised recovery of an already-submitted ChatGPT execution.
 *
 * Run `run-pilot1-row5-chatgpt-002` submitted the approved prompt exactly once
 * and then blocked at ANSWER_STABLE, because citation extraction could not read
 * a URL off the pill `<span>` and the completion quorum never saw the citation
 * state settle. The answer itself completed and lives at a durable address.
 *
 * A prompt is never blindly resubmitted, so the remaining stages are completed
 * against that existing conversation instead. This script therefore:
 *
 *   - NEVER resolves the composer or the submit control, and never types;
 *   - refuses to continue unless the conversation contains exactly ONE user
 *     turn whose text equals the approved prompt byte for byte, which is what
 *     proves it recovered the right conversation and that nothing duplicated;
 *   - runs the production ANSWER_STABLE, EXTRACTED and CAPTURED stages through
 *     the real adapter, so the evidence is produced by the same code a normal
 *     run would use;
 *   - persists every stage artifact through the real ArtifactRepository;
 *   - closes the browser, then releases the lease.
 *
 * Usage:  node scripts/recover-chatgpt-conversation.mjs
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { ChatGPTPlatformAdapter } from "../.build/src/browser/adapters/chatgpt/chatgpt-adapter.js";
import { PlaywrightChatGPTPageResolver } from "../.build/src/browser/adapters/chatgpt/playwright-page-resolver.js";
import { createChatGPTSelectorRegistry } from "../.build/src/browser/adapters/chatgpt/selectors.js";
import { PlaywrightBrowserSessionManager } from "../.build/src/browser/playwright-session-manager.js";
import { defaultRuntimeConfig } from "../.build/src/config/runtime-config.js";
import { ProfileLeaseManager } from "../.build/src/infrastructure/profile-lease-manager.js";
import { ArtifactRepository } from "../.build/src/persistence/artifact-repository.js";
import { ProfileRegistry } from "../.build/src/persistence/profile-registry.js";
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
const EXECUTION_KEY = "421c7cfc78c897d0e00138d812ed200af6aa5835c4a34ba057d48dae09283ed3";
const RUN_ID = "run-pilot1-row5-chatgpt-003-recovery";
const SUBMITTED_BY_RUN = "run-pilot1-row5-chatgpt-002";
const DURABLE_URL =
  process.env.CHATGPT_RECOVERY_URL ??
  "https://chatgpt.com/c/6a9010cf-14dc-83ee-8f64-c206eb1fc0df";

const OUT = resolve("artifacts", "pilot-row5-recovery-summary.json");
const log = (line) => process.stdout.write(`${line}\n`);

async function main() {
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, CLIENT, WORKSPACE);
  initializeClientWorkspaceStorage(layout);
  const profiles = new ProfileRegistry(layout);
  const leases = new ProfileLeaseManager(profiles);
  const sessions = new PlaywrightBrowserSessionManager(profiles, config.browser);
  const artifacts = new ArtifactRepository(layout);
  const selectors = createChatGPTSelectorRegistry();

  const plan = new RunPlanRepository(layout).loadApproved(PLAN_ID, REVISION);
  const spec = plan.executions.find((candidate) => candidate.executionKey === EXECUTION_KEY);
  if (spec === undefined) throw new Error("APPROVED_EXECUTION_NOT_FOUND");

  const summary = {
    schemaVersion: "1",
    recoveredAt: new Date().toISOString(),
    planId: PLAN_ID,
    revision: REVISION,
    executionKey: EXECUTION_KEY,
    runId: RUN_ID,
    submittedByRun: SUBMITTED_BY_RUN,
    durableConversationUrl: DURABLE_URL,
    stages: [],
  };

  log(`[1/6] Acquiring exclusive lease on ${PROFILE_ID}...`);
  const lease = leases.acquire(PROFILE_ID, RUN_ID, "supervised-recovery");
  let session;
  try {
    log("[2/6] Launching the persistent context (headed)...");
    session = await sessions.openSession({
      clientId: CLIENT,
      workspaceId: WORKSPACE,
      runId: RUN_ID,
      profileId: PROFILE_ID,
      profileLease: lease,
    });
    const rawPage = await sessions.pageForSession(session.sessionId);

    log(`[3/6] Opening the durable conversation (no submission)...`);
    await rawPage.goto(DURABLE_URL, { waitUntil: "domcontentloaded" });
    await rawPage.waitForTimeout(9000);

    const pages = new PlaywrightChatGPTPageResolver(sessions);
    const page = await pages.resolve(session.sessionId);

    log("[4/6] Verifying conversation identity before any extraction...");
    const turns = await selectors.resolve(page, "user.turn");
    if (turns.status !== "RESOLVED") throw new Error("USER_TURN_CONTRACT_UNAVAILABLE");
    const turnTexts = [];
    for (const turn of turns.value.candidates) turnTexts.push((await turn.text()).trim());
    summary.userTurnCount = turnTexts.length;
    if (turnTexts.length !== 1) {
      throw new Error(
        `CONTAMINATED_CONVERSATION: expected exactly one user turn, observed ${turnTexts.length}`,
      );
    }
    if (turnTexts[0] !== spec.exactPrompt) {
      throw new Error("RECOVERED_TURN_DOES_NOT_MATCH_APPROVED_PROMPT");
    }
    summary.promptMatchesApproved = true;
    summary.conversationUrl = page.url();
    log("      exactly one user turn, matching the approved prompt exactly");

    const adapter = new ChatGPTPlatformAdapter(pages, {
      expectedModel: spec.model,
      expectedMode: spec.mode ?? "",
      modelPolicy: spec.modelPolicy,
      completionPolicy: {
        version: "chatgpt-completion-v1",
        stablePollsRequired: 3,
        maximumPolls: 40,
      },
      captureDirectory: layout.artifacts,
    });

    const context = (stage) => ({
      runId: RUN_ID,
      executionKey: EXECUTION_KEY,
      browserSessionId: session.sessionId,
      spec,
      stage,
      attempt: 1,
    });

    log("[5/6] Running ANSWER_STABLE, EXTRACTED and CAPTURED (never SUBMITTED)...");
    for (const stage of ["ANSWER_STABLE", "EXTRACTED", "CAPTURED"]) {
      const result = await adapter.executeStage(context(stage));
      const entry = { stage, outcome: result.outcome };
      if (result.outcome === "SUCCESS" && result.artifact !== undefined) {
        const reference = artifacts.write({ runId: RUN_ID, ...result.artifact });
        entry.artifact = {
          kind: reference.kind,
          logicalName: reference.logicalName,
          bytes: reference.bytes,
          sha256: reference.sha256,
          relativePath: reference.relativePath,
        };
      } else if (result.outcome !== "SUCCESS") {
        entry.blocker = result.blocker;
      }
      summary.stages.push(entry);
      log(`      ${stage.padEnd(15)} ${result.outcome}${entry.blocker ? ` (${entry.blocker.code})` : ""}`);
      if (result.outcome !== "SUCCESS") break;
    }

    const capture = adapter.captureOutcome(EXECUTION_KEY);
    if (capture !== undefined) {
      summary.capture = {
        valid: capture.report.valid,
        width: capture.report.width,
        height: capture.report.height,
        bytes: capture.report.bytes,
        viewportHeight: capture.report.viewportHeight,
        measuredConversationHeight: capture.observations.measuredConversationHeight,
        restored: capture.restore.restored,
        restoreFailures: capture.restore.failures,
        preparationFindings: capture.preparationFindings,
        checks: capture.report.checks,
      };
      log("\n   Capture validation:");
      for (const check of capture.report.checks) {
        log(`      ${check.passed ? "PASS" : "FAIL"}  ${check.name}: ${check.note}`);
      }
      log(`   layout restored: ${capture.restore.restored}`);
    }
  } finally {
    log("\n[6/6] Closing the browser, then releasing the lease...");
    if (session !== undefined) await session.close().catch(() => undefined);
    lease.release();
  }

  mkdirSync(resolve("artifacts"), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  log(`Recovery summary written to ${OUT}`);
}

main().catch((error) => {
  process.stderr.write(`${error?.message ?? String(error)}\n`);
  process.exitCode = 1;
});
