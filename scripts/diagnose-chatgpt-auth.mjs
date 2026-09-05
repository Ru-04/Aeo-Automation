/**
 * Read-only ChatGPT authentication-state diagnostic.
 *
 * The DOM diagnostic found no account control and no model control, while the
 * `a[href*='/auth/login']` selector was absent. Absence of a login anchor is
 * not proof of a signed-in session -- modern ChatGPT renders auth affordances
 * as buttons -- so authentication must be established positively before any
 * submission. Requirement: verify authenticated readiness, never infer it.
 *
 * Reads visible affordances only. It never reads cookies, tokens, storage
 * state or account identifiers, and it never interacts with an auth control.
 *
 * Usage:  node scripts/diagnose-chatgpt-auth.mjs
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
const RUN_ID = "chatgpt-auth-diagnostic";
const OUT = resolve("artifacts", "chatgpt-auth-diagnostic.json");

const log = (line) => process.stdout.write(`${line}\n`);

async function main() {
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, CLIENT, WORKSPACE);
  initializeClientWorkspaceStorage(layout);
  const profiles = new ProfileRegistry(layout);
  const leases = new ProfileLeaseManager(profiles);
  const sessions = new PlaywrightBrowserSessionManager(profiles, config.browser);

  const lease = leases.acquire(PROFILE_ID, RUN_ID, "auth-diagnostic");
  let session;
  const report = { schemaVersion: "1", observedAt: new Date().toISOString() };
  try {
    session = await sessions.openSession({
      clientId: CLIENT,
      workspaceId: WORKSPACE,
      runId: RUN_ID,
      profileId: PROFILE_ID,
      profileLease: lease,
    });
    const page = await sessions.pageForSession(session.sessionId);
    await page.goto("https://chatgpt.com/", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(6000);

    report.url = page.url();
    report.title = await page.title();

    // Every visible interactive affordance, by its accessible-ish label. This
    // is what distinguishes a signed-out landing page from a signed-in one.
    report.visibleControls = await page.evaluate(() =>
      [...document.querySelectorAll("button, a, [role='button']")]
        .filter((element) => {
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        })
        .map((element) => ({
          tag: element.tagName.toLowerCase(),
          testId: element.getAttribute("data-testid"),
          ariaLabel: element.getAttribute("aria-label"),
          href: element.getAttribute("href"),
          text: (element.textContent ?? "").trim().replace(/\s+/gu, " ").slice(0, 70),
        }))
        .filter((item) => (item.text ?? "") !== "" || item.testId || item.ariaLabel)
        .slice(0, 60),
    );

    const haystack = JSON.stringify(report.visibleControls).toLowerCase();
    report.signals = {
      logInControl: /"text":"log in"|log ?in|sign ?in/u.test(haystack),
      signUpControl: /sign ?up|create account/u.test(haystack),
      upgradeControl: /upgrade/u.test(haystack),
      sidebarHistory: /create-new-chat-button/u.test(haystack),
      profileControl: /profile|account|avatar|settings/u.test(haystack),
    };

    // The settings route is only reachable with a session; a signed-out browser
    // is redirected to the auth host. Navigation only -- nothing is clicked.
    await page.goto("https://chatgpt.com/#settings", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(4000);
    report.settingsProbeUrl = page.url();
    report.redirectedToAuth = /auth\.openai\.com|\/auth\/login/u.test(page.url());

    log(`URL:      ${report.url}`);
    log(`Title:    ${report.title}`);
    log(`Signals:  ${JSON.stringify(report.signals)}`);
    log(`Settings probe URL: ${report.settingsProbeUrl} redirectedToAuth=${report.redirectedToAuth}`);
    log("\nVisible controls:");
    for (const control of report.visibleControls) {
      log(
        `   tag=${control.tag} testId=${JSON.stringify(control.testId)} aria=${JSON.stringify(control.ariaLabel)} href=${JSON.stringify(control.href)} text=${JSON.stringify(control.text)}`,
      );
    }
  } finally {
    if (session !== undefined) await session.close().catch(() => undefined);
    lease.release();
    log("\nBrowser closed, lease released.");
  }

  mkdirSync(resolve("artifacts"), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  log(`Written to ${OUT}`);
}

main().catch((error) => {
  process.stderr.write(`${error?.message ?? String(error)}\n`);
  process.exitCode = 1;
});
