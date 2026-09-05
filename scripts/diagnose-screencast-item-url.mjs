/**
 * Read-only Screencast item-address diagnostic.
 *
 * `upload-screencast-evidence.mjs` reads an item's share URL by clicking the
 * item and taking `page.url()`, then validates it with `isShareUrl`, which
 * accepts ANY https Screencast host. The folder URL satisfies that test, so a
 * click that fails to navigate records the folder address as though it were a
 * per-item share link. That is exactly what happened on 2026-08-31: three rows
 * all recorded https://app.screencast.com/folder/6d0TGNWxpv5ak.
 *
 * This probe establishes what a genuine per-item address looks like so the
 * validator can be tightened against real evidence rather than a guess.
 *
 * Safety properties:
 *   - uploads nothing, deletes nothing, and types nothing;
 *   - navigates and reads only;
 *   - never touches sign-in or any account control;
 *   - holds the exclusive profile lease and releases it in `finally`.
 *
 * Usage:  node scripts/diagnose-screencast-item-url.mjs
 */

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { PlaywrightBrowserSessionManager } from "../.build/src/browser/playwright-session-manager.js";
import { defaultRuntimeConfig } from "../.build/src/config/runtime-config.js";
import { ProfileLeaseManager } from "../.build/src/infrastructure/profile-lease-manager.js";
import { ProfileRegistry } from "../.build/src/persistence/profile-registry.js";
import {
  initializeClientWorkspaceStorage,
  resolveClientWorkspaceStorage,
} from "../.build/src/persistence/storage-layout.js";

const FOLDER_URL = "https://app.screencast.com/folder/6d0TGNWxpv5ak";
const OUT = resolve("artifacts", "screencast-item-url-diagnostic.json");
const log = (line) => process.stdout.write(`${line}\n`);

async function main() {
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, "user", "main");
  initializeClientWorkspaceStorage(layout);
  const profiles = new ProfileRegistry(layout);
  const leases = new ProfileLeaseManager(profiles);
  const sessions = new PlaywrightBrowserSessionManager(profiles, config.browser);
  const lease = leases.acquire("screencast-profile", "screencast-item-url-diagnostic", "prober");

  const report = { observedAt: new Date().toISOString(), folderUrl: FOLDER_URL };
  let session;
  try {
    session = await sessions.openSession({
      clientId: "user",
      workspaceId: "main",
      runId: "screencast-item-url-diagnostic",
      profileId: "screencast-profile",
      profileLease: lease,
    });
    const page = await sessions.pageForSession(session.sessionId);

    await page.goto(FOLDER_URL, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(8000);
    report.folderTitle = await page.title();
    report.signedIn = /my library/iu.test(report.folderTitle);
    log(`Folder title: ${report.folderTitle}`);
    if (!report.signedIn) throw new Error("NOT_SIGNED_IN");

    // Every anchor in the folder, so the item-link shape is visible directly
    // rather than inferred from whatever a click happens to do.
    report.anchors = await page.evaluate(() =>
      [...document.querySelectorAll("a[href]")]
        .map((a) => ({ text: a.textContent.trim().slice(0, 80), href: a.getAttribute("href") }))
        .filter((a) => /\/(media|video|image|t|share)\//iu.test(a.href ?? "")),
    );
    log(`media-shaped anchors: ${report.anchors.length}`);
    for (const anchor of report.anchors.slice(0, 15)) {
      log(`   ${JSON.stringify(anchor.text)} -> ${anchor.href}`);
    }

    // Open the first known evidence item and report where it actually lands.
    const known = "run-seo-test-row3-gemini-001_P1_gemini";
    const link = page.locator(`a:has-text("${known}")`).first();
    report.knownItemTitle = known;
    report.knownItemFound = (await link.count()) > 0;
    log(`known item "${known}" present: ${report.knownItemFound}`);
    if (report.knownItemFound) {
      report.knownItemHref = await link.getAttribute("href");
      log(`  href attribute: ${report.knownItemHref}`);
      await link.click({ force: true });
      await page.waitForTimeout(6000);
      report.urlAfterClick = page.url();
      report.navigatedAwayFromFolder = page.url() !== FOLDER_URL;
      log(`  url after click: ${report.urlAfterClick}`);
      log(`  navigated away from folder: ${report.navigatedAwayFromFolder}`);
    }
  } finally {
    // `session.close()` is the public handle; the manager's closeSession is
    // private and takes an ActiveSession, so calling it by id silently failed
    // and left the browser holding the profile lock.
    if (session !== undefined) await session.close();
    lease.release();
    log("\nBrowser closed, lease released.");
  }

  writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  log(`Written to ${OUT}`);
}

main().catch((error) => {
  process.stderr.write(`${String(error?.stack ?? error)}\n`);
  process.exitCode = 1;
});
