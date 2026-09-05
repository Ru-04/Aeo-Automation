/**
 * Read-only Gemini conversation-history check.
 *
 * Answers one safety question: did any conversation get created in this
 * account? The DOM diagnostic reported zero conversation links, but its
 * `sidePanel` selector matched nothing, so links may simply not be rendered
 * while the history rail is collapsed. Absence of a link is not absence of a
 * conversation -- the same distinction the submission observer draws.
 *
 * Expands the history rail if a menu control is present. That is navigation
 * chrome, not an auth control and not a submission: this script types nothing
 * and submits nothing.
 *
 * Usage:  node scripts/check-gemini-history.mjs
 */

import { resolve } from "node:path";

import { defaultRuntimeConfig } from "../.build/src/config/runtime-config.js";
import { PlaywrightBrowserSessionManager } from "../.build/src/browser/playwright-session-manager.js";
import { ProfileLeaseManager } from "../.build/src/infrastructure/profile-lease-manager.js";
import { ProfileRegistry } from "../.build/src/persistence/profile-registry.js";
import {
  initializeClientWorkspaceStorage,
  resolveClientWorkspaceStorage,
} from "../.build/src/persistence/storage-layout.js";

const log = (line) => process.stdout.write(`${line}\n`);

async function main() {
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, "user", "main");
  initializeClientWorkspaceStorage(layout);
  const profiles = new ProfileRegistry(layout);
  const leases = new ProfileLeaseManager(profiles);
  const sessions = new PlaywrightBrowserSessionManager(profiles, config.browser);

  const lease = leases.acquire("gemini-user-profile", "gemini-history-check", "history-check");
  let session;
  try {
    session = await sessions.openSession({
      clientId: "user",
      workspaceId: "main",
      runId: "gemini-history-check",
      profileId: "gemini-user-profile",
      profileLease: lease,
    });
    const page = await sessions.pageForSession(session.sessionId);
    await page.goto("https://gemini.google.com/app", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(6000);

    // Expand the history rail if it is collapsed. Navigation chrome only.
    for (const label of ["Main menu", "Expand menu", "Menu", "Open sidebar"]) {
      const control = page.locator(`button[aria-label="${label}"]`).first();
      if ((await control.count()) > 0 && (await control.isVisible())) {
        await control.click().catch(() => undefined);
        await page.waitForTimeout(2500);
        break;
      }
    }

    const links = await page.evaluate(() =>
      [...document.querySelectorAll("a[href^='/app/']")].map((a) => ({
        href: a.getAttribute("href"),
        text: (a.textContent ?? "").trim().slice(0, 80),
      })),
    );
    const railText = await page.evaluate(() => {
      const rail = document.querySelector("[data-test-id='chat-history-container']");
      return rail instanceof HTMLElement ? rail.innerText.trim().slice(0, 400) : null;
    });

    log(`URL: ${page.url()}`);
    log(`\nConversation links found: ${links.length}`);
    for (const link of links) log(`   ${link.href}  ${JSON.stringify(link.text)}`);
    log(`\nHistory rail text:\n${railText ?? "(rail not found)"}`);
    log(
      links.length === 0
        ? "\nVERDICT: no conversation links rendered."
        : `\nVERDICT: ${links.length} conversation(s) exist in this account.`,
    );
  } finally {
    if (session !== undefined) await session.close().catch(() => undefined);
    lease.release();
    log("\nBrowser closed, lease released.");
  }
}

main().catch((error) => {
  process.stderr.write(`${error?.message ?? String(error)}\n`);
  process.exitCode = 1;
});
