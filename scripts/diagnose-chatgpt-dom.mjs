/**
 * Read-only ChatGPT DOM diagnostic.
 *
 * The readiness observation reported `security.warning` and `chat.unavailable`
 * as RESOLVED while `account.menu`, `mode.visible`, `conversation.new` and
 * `submit.button` reported UI_CONTRACT_CHANGED. Those two groups cannot both be
 * taken at face value: a real security challenge must stop the run, but a
 * `[role='alert']` fallback matching a benign live region would stop it for
 * nothing. This reports exactly which element matched each selector, so the
 * distinction is made on evidence rather than on assumption.
 *
 * Safety properties:
 *   - submits nothing; it navigates and reads only;
 *   - never touches sign-in, CAPTCHA, consent or any security control;
 *   - holds the exclusive profile lease and releases it in `finally`;
 *   - closes the browser before releasing the lease.
 *
 * Usage:  node scripts/diagnose-chatgpt-dom.mjs
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { defaultRuntimeConfig } from "../.build/src/config/runtime-config.js";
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
const RUN_ID = "chatgpt-dom-diagnostic";
const OUT = resolve("artifacts", "chatgpt-dom-diagnostic.json");

const SELECTORS = [
  "[data-testid*='security']",
  "[role='alert']",
  "[role='alert'][aria-live='assertive']",
  "[data-testid*='unavailable']",
  "button[data-testid*='account']",
  "button[aria-label*='Account']",
  "button[data-testid*='model']",
  "button[aria-label*='Model']",
  "a[href='/']",
  "button:has-text('New chat')",
  "#prompt-textarea",
  "#composer-submit-button",
  "button[data-testid='send-button']",
  "[data-message-author-role='user']",
  "[data-message-author-role='assistant']",
];

const log = (line) => process.stdout.write(`${line}\n`);

async function main() {
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, CLIENT, WORKSPACE);
  initializeClientWorkspaceStorage(layout);
  const profiles = new ProfileRegistry(layout);
  const leases = new ProfileLeaseManager(profiles);
  const sessions = new PlaywrightBrowserSessionManager(profiles, config.browser);

  log(`[1/4] Acquiring exclusive lease on ${PROFILE_ID}...`);
  const lease = leases.acquire(PROFILE_ID, RUN_ID, "dom-diagnostic");
  let session;
  const report = { schemaVersion: "1", observedAt: new Date().toISOString(), selectors: [] };
  try {
    log("[2/4] Launching the persistent context (headed)...");
    session = await sessions.openSession({
      clientId: CLIENT,
      workspaceId: WORKSPACE,
      runId: RUN_ID,
      profileId: PROFILE_ID,
      profileLease: lease,
    });
    const page = await sessions.pageForSession(session.sessionId);

    log("[3/4] Navigating to https://chatgpt.com/ ...");
    await page.goto("https://chatgpt.com/", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(5000);
    report.url = page.url();
    report.title = await page.title();

    log("[4/4] Describing each selector's matches (no submission)...");
    for (const selector of SELECTORS) {
      const locator = page.locator(selector);
      const count = await locator.count();
      const entry = { selector, count, matches: [] };
      for (let index = 0; index < Math.min(count, 6); index += 1) {
        const nth = locator.nth(index);
        const visible = await nth.isVisible().catch(() => false);
        const described = await nth
          .evaluate((element) => ({
            tag: element.tagName.toLowerCase(),
            role: element.getAttribute("role"),
            testId: element.getAttribute("data-testid"),
            ariaLabel: element.getAttribute("aria-label"),
            ariaLive: element.getAttribute("aria-live"),
            id: element.id || null,
            className:
              typeof element.className === "string" ? element.className.slice(0, 120) : null,
            text: (element.textContent ?? "").trim().replace(/\s+/gu, " ").slice(0, 160),
          }))
          .catch(() => null);
        entry.matches.push({ index, visible, ...(described ?? {}) });
      }
      report.selectors.push(entry);
      log(`   ${String(count).padStart(3)}  ${selector}`);
      for (const match of entry.matches) {
        log(
          `        [${match.index}] visible=${match.visible} tag=${match.tag} role=${JSON.stringify(match.role)} testId=${JSON.stringify(match.testId)} aria-live=${JSON.stringify(match.ariaLive)} text=${JSON.stringify(match.text)}`,
        );
      }
    }

    // The model control is the one value the RunPlan cannot be built without.
    report.candidateModelControls = await page.evaluate(() =>
      [...document.querySelectorAll("button, [role='button']")]
        .map((element) => ({
          testId: element.getAttribute("data-testid"),
          ariaLabel: element.getAttribute("aria-label"),
          text: (element.textContent ?? "").trim().replace(/\s+/gu, " ").slice(0, 80),
        }))
        .filter(
          (item) =>
            /model|gpt|thinking|auto|instant/iu.test(item.text ?? "") ||
            /model/iu.test(item.testId ?? "") ||
            /model/iu.test(item.ariaLabel ?? ""),
        )
        .slice(0, 25),
    );
    log(`\nCandidate model controls: ${JSON.stringify(report.candidateModelControls, null, 2)}`);
  } finally {
    log("\nClosing the browser, then releasing the lease...");
    if (session !== undefined) await session.close().catch(() => undefined);
    lease.release();
  }

  mkdirSync(resolve("artifacts"), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  log(`Diagnostic written to ${OUT}`);
}

main().catch((error) => {
  process.stderr.write(`${error?.message ?? String(error)}\n`);
  process.exitCode = 1;
});
