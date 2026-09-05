/**
 * Read-only ChatGPT readiness observation.
 *
 * The approved RunPlan must name the exact model and mode the run expects, and
 * the readiness gate blocks when the visible control does not match. Neither
 * value can be assumed: docs/DECISIONS.md Decision 7 records that this
 * account moved to the free tier since the manual pilot, which changes model
 * availability. Guessing would either block a legitimate run or, worse, pin a
 * model that is not the one actually answering.
 *
 * So this observes first. It resolves the same semantics through the same
 * SelectorRegistry and the same DOM bridge the adapter uses, so what it reports
 * is what the adapter will see.
 *
 * Safety properties:
 *   - submits nothing; it navigates and reads only;
 *   - never touches sign-in, CAPTCHA, consent or any security control -- it
 *     reports and stops instead;
 *   - holds the exclusive profile lease through the real ProfileLeaseManager
 *     and releases it in `finally`;
 *   - closes the browser before releasing the lease.
 *
 * Usage:  node scripts/observe-chatgpt-readiness.mjs
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { defaultRuntimeConfig } from "../.build/src/config/runtime-config.js";
import { PlaywrightChatGPTPage } from "../.build/src/browser/adapters/chatgpt/playwright-dom.js";
import { createChatGPTSelectorRegistry } from "../.build/src/browser/adapters/chatgpt/selectors.js";
import { PlaywrightBrowserSessionManager } from "../.build/src/browser/playwright-session-manager.js";
import { ProfileLeaseManager } from "../.build/src/infrastructure/profile-lease-manager.js";
import { ProfileRegistry } from "../.build/src/persistence/profile-registry.js";
import {
  initializeClientWorkspaceStorage,
  resolveClientWorkspaceStorage,
} from "../.build/src/persistence/storage-layout.js";

const CLIENT = "user";
const WORKSPACE = "main";
const PROFILE_ID = "chatgpt-user-profile";
const RUN_ID = "chatgpt-readiness-observation";
const OUT = resolve("artifacts", "chatgpt-readiness-observation.json");

const log = (line) => process.stdout.write(`${line}\n`);

async function describe(selectors, page, semantic) {
  const resolved = await selectors.resolve(page, semantic);
  const entry = { semantic, status: resolved.status };
  if (resolved.status === "RESOLVED") {
    entry.count = resolved.value.candidates.length;
    const first = resolved.value.candidates[0];
    if (first !== undefined) {
      entry.text = (await first.text()).trim().replace(/\s+/gu, " ").slice(0, 200);
    }
  }
  return entry;
}

async function main() {
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, CLIENT, WORKSPACE);
  initializeClientWorkspaceStorage(layout);
  const profiles = new ProfileRegistry(layout);
  const leases = new ProfileLeaseManager(profiles);
  const sessions = new PlaywrightBrowserSessionManager(profiles, config.browser);
  const selectors = createChatGPTSelectorRegistry();

  log(`[1/5] Acquiring exclusive lease on ${PROFILE_ID}...`);
  const lease = leases.acquire(PROFILE_ID, RUN_ID, "readiness-observation");
  let session;
  const observation = { schemaVersion: "1", observedAt: new Date().toISOString() };
  try {
    log("[2/5] Launching the persistent context (headed)...");
    session = await sessions.openSession({
      clientId: CLIENT,
      workspaceId: WORKSPACE,
      runId: RUN_ID,
      profileId: PROFILE_ID,
      profileLease: lease,
    });
    const rawPage = await sessions.pageForSession(session.sessionId);
    const page = new PlaywrightChatGPTPage(rawPage);

    log("[3/5] Navigating to https://chatgpt.com/ ...");
    await page.goto("https://chatgpt.com/");
    await page.wait(4000);

    log("[4/5] Reading readiness semantics (no submission)...");
    observation.url = page.url();
    observation.viewportHeight = await page.viewportHeight();
    observation.documentScrollHeight = await page.documentScrollHeight();
    observation.semantics = [];
    for (const semantic of [
      "app.root",
      "auth.login",
      "security.warning",
      "chat.unavailable",
      "account.menu",
      "mode.visible",
      "conversation.new",
      "composer.visible",
      "submit.button",
      "user.turn",
    ]) {
      const entry = await describe(selectors, page, semantic);
      observation.semantics.push(entry);
      log(
        `      ${semantic.padEnd(22)} ${entry.status}${entry.text ? ` :: ${JSON.stringify(entry.text)}` : ""}`,
      );
    }

    const byName = Object.fromEntries(observation.semantics.map((item) => [item.semantic, item]));
    observation.authenticated =
      byName["account.menu"].status === "RESOLVED" && byName["auth.login"].status !== "RESOLVED";
    observation.securityChallenge = byName["security.warning"].status === "RESOLVED";
    observation.visibleModelControlText = byName["mode.visible"].text ?? null;
    observation.readyForPlanning =
      observation.authenticated &&
      !observation.securityChallenge &&
      byName["chat.unavailable"].status !== "RESOLVED" &&
      typeof observation.visibleModelControlText === "string" &&
      observation.visibleModelControlText.length > 0;
  } finally {
    log("[5/5] Closing the browser, then releasing the lease...");
    if (session !== undefined) await session.close().catch(() => undefined);
    lease.release();
  }

  mkdirSync(resolve("artifacts"), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(observation, null, 2)}\n`, "utf8");
  log(`\nObservation written to ${OUT}`);
  log(`authenticated=${observation.authenticated} securityChallenge=${observation.securityChallenge}`);
  log(`visible model control text: ${JSON.stringify(observation.visibleModelControlText)}`);
  log(`viewportHeight=${observation.viewportHeight}`);
  log(`READY_FOR_PLANNING=${observation.readyForPlanning}`);
  process.exitCode = observation.readyForPlanning ? 0 : 1;
}

main().catch((error) => {
  process.stderr.write(`${error?.message ?? String(error)}\n`);
  process.exitCode = 1;
});
