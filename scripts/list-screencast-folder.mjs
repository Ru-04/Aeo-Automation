/**
 * Read-only listing of the approved Screencast evidence folder.
 *
 * Uploads nothing and deletes nothing. Exists so a failed upload can be told
 * apart from an upload that succeeded under a different item name: Screencast
 * appears to name an item after the uploaded FILE, not after any title the
 * uploader intended, which makes "item never appeared" ambiguous on its own.
 *
 * Usage:  node scripts/list-screencast-folder.mjs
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
const OUT = resolve("artifacts", "screencast-folder-listing.json");
const log = (line) => process.stdout.write(`${line}\n`);

async function main() {
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, "user", "main");
  initializeClientWorkspaceStorage(layout);
  const profiles = new ProfileRegistry(layout);
  const leases = new ProfileLeaseManager(profiles);
  const sessions = new PlaywrightBrowserSessionManager(profiles, config.browser);
  const lease = leases.acquire("screencast-profile", "screencast-folder-listing", "lister");

  const report = { observedAt: new Date().toISOString(), folderUrl: FOLDER_URL };
  let session;
  try {
    session = await sessions.openSession({
      clientId: "user",
      workspaceId: "main",
      runId: "screencast-folder-listing",
      profileId: "screencast-profile",
      profileLease: lease,
    });
    const page = await sessions.pageForSession(session.sessionId);
    await page.goto(FOLDER_URL, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(9000);
    report.title = await page.title();

    // A media item is a root-level single-segment href, which is the item shape
    // confirmed by scripts/diagnose-screencast-item-url.mjs.
    report.items = await page.evaluate(() => {
      const anchors = [...document.querySelectorAll("a[href]")].filter((a) =>
        /^\/[A-Za-z0-9_-]{6,}$/u.test(a.getAttribute("href") ?? ""),
      );
      const seen = new Set();
      const items = [];
      for (const anchor of anchors) {
        const href = anchor.getAttribute("href") ?? "";
        if (seen.has(href)) continue;
        seen.add(href);
        // The anchor's own text is a counter, not a name. Walk up to the card
        // that wraps the item and harvest every candidate label it carries.
        let card = anchor;
        for (let hop = 0; hop < 6 && card.parentElement !== null; hop += 1) {
          card = card.parentElement;
          if (card.innerText !== undefined && card.innerText.trim().length > 3) break;
        }
        items.push({
          href,
          anchorText: (anchor.textContent ?? "").trim().slice(0, 60),
          anchorTitle: anchor.getAttribute("title"),
          anchorAria: anchor.getAttribute("aria-label"),
          cardText: (card.innerText ?? "").trim().replace(/\s+/gu, " ").slice(0, 160),
          imgAlt: card.querySelector("img")?.getAttribute("alt") ?? null,
        });
      }
      return items;
    });
    log(`items in folder: ${report.items.length}`);
    for (const item of report.items) log(`   ${item.href}  card=${JSON.stringify(item.cardText)} alt=${JSON.stringify(item.imgAlt)} title=${JSON.stringify(item.anchorTitle)}`);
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
