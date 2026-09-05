/**
 * Read-only probe: can a Gemini citation chip yield the cited PAGE url?
 *
 * The chip itself is a <button> whose only URL-ish information is the bare
 * domain, in `.source-title` and in its aria-label. Column K needs the actual
 * page that was cited, so this opens the sources dialogue the chip advertises
 * (aria-haspopup="dialog") and reports every anchor it reveals.
 *
 * Clicking a citation chip is a read: it opens a panel that is already part of
 * the rendered answer. Nothing is submitted, uploaded or modified.
 *
 * Usage:  GEMINI_DIAGNOSTIC_URL=<durable /app/ url> \
 *         node scripts/diagnose-gemini-source-dialog.mjs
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

const TARGET = process.env.GEMINI_DIAGNOSTIC_URL;
const OUT = resolve("artifacts", "gemini-source-dialog-diagnostic.json");
const log = (line) => process.stdout.write(`${line}\n`);

async function main() {
  if (TARGET === undefined) throw new Error("GEMINI_DIAGNOSTIC_URL is required");
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, "user", "main");
  initializeClientWorkspaceStorage(layout);
  const profiles = new ProfileRegistry(layout);
  const leases = new ProfileLeaseManager(profiles);
  const sessions = new PlaywrightBrowserSessionManager(profiles, config.browser);
  const lease = leases.acquire("gemini-user-profile", "gemini-source-dialog", "prober");

  const report = { observedAt: new Date().toISOString(), url: TARGET };
  let session;
  try {
    session = await sessions.openSession({
      clientId: "user",
      workspaceId: "main",
      runId: "gemini-source-dialog",
      profileId: "gemini-user-profile",
      profileLease: lease,
    });
    const page = await sessions.pageForSession(session.sessionId);
    await page.goto(TARGET, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(9000);

    const chips = page.locator("source-inline-chip button, button[aria-label*='citation from']");
    report.chipCount = await chips.count();
    log(`chips: ${report.chipCount}`);
    report.chipLabels = [];
    for (let index = 0; index < report.chipCount; index += 1) {
      report.chipLabels.push(await chips.nth(index).getAttribute("aria-label"));
    }
    for (const label of report.chipLabels) log(`   ${label}`);

    if (report.chipCount > 0) {
      await chips.first().click();
      await page.waitForTimeout(3000);
      report.afterClick = await page.evaluate(() => ({
        anchors: [...document.querySelectorAll("a[href^='http']")]
          .map((a) => ({
            href: a.getAttribute("href"),
            text: (a.textContent ?? "").trim().replace(/\s+/gu, " ").slice(0, 90),
          }))
          .filter((a) => !/google\.com|gstatic|youtube/iu.test(a.href ?? "")),
        dialogText: (document.querySelector("[role='dialog']")?.textContent ?? "")
          .replace(/\s+/gu, " ")
          .slice(0, 400),
      }));
      log(`\nanchors after opening the dialogue: ${report.afterClick.anchors.length}`);
      for (const anchor of report.afterClick.anchors.slice(0, 20))
        log(`   ${anchor.href}\n       ${JSON.stringify(anchor.text)}`);
      log(`\ndialog text: ${JSON.stringify(report.afterClick.dialogText)}`);
    }
  } finally {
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
