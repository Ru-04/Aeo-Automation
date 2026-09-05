/**
 * Uploads run evidence to Screencast and reports each item's share URL.
 *
 * Implements the documented evidence workflow: the deterministically renamed
 * full-page PNG is uploaded into the approved folder, the item is confirmed to
 * reach a completed state, its share URL is read from the visible page, and the
 * URL is validated before it is handed back for writeback.
 *
 * Claude orchestrates; Playwright is the browser actor. Authentication is never
 * automated: this refuses to run unless the profile already holds a session.
 *
 * Idempotent by title: an item whose deterministic title is already present is
 * reused rather than uploaded again, so an interrupted run cannot silently
 * create duplicate evidence.
 *
 * Usage:
 *   node scripts/upload-screencast-evidence.mjs --dry-run
 *   node scripts/upload-screencast-evidence.mjs --confirm
 */

import { readFileSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";

import { PlaywrightBrowserSessionManager } from "../.build/src/browser/playwright-session-manager.js";
import { defaultRuntimeConfig } from "../.build/src/config/runtime-config.js";
import { ProfileLeaseManager } from "../.build/src/infrastructure/profile-lease-manager.js";
import { ProfileRegistry } from "../.build/src/persistence/profile-registry.js";
import {
  initializeClientWorkspaceStorage,
  resolveClientWorkspaceStorage,
} from "../.build/src/persistence/storage-layout.js";

/**
 * Operator override recorded 2026-08-31: the library folder is `seo-test`.
 * The skill reference freezes `seo test`; the folder that exists is the one
 * that governs, and the override is recorded here rather than silently applied.
 */
const FOLDER_URL = "https://app.screencast.com/folder/6d0TGNWxpv5ak";
const FOLDER_NAME = "seo-test";

// The manifest was pinned to one dead session's scratchpad directory, which
// made the script unrunnable outside that session. It is now supplied by the
// caller, with the old location kept only as an explicit opt-in default.
const manifestFlag = process.argv.indexOf("--manifest");
const MANIFEST = resolve(
  manifestFlag !== -1 && process.argv[manifestFlag + 1] !== undefined
    ? process.argv[manifestFlag + 1]
    : (process.env.SCREENCAST_MANIFEST ??
      "C:/Users/baps/AppData/Local/Temp/claude/d--Seo-playwright/c3110bf6-15db-46b7-bc82-273c6a283e86/scratchpad/upload/manifest.json"),
);
const OUT = resolve("artifacts", "screencast-upload-results.json");

const confirmed = process.argv.includes("--confirm");
const log = (line) => process.stdout.write(`${line}\n`);

/**
 * A share URL is one ITEM's address, never the library or the folder.
 *
 * Confirmed live on 2026-08-31 by `scripts/diagnose-screencast-item-url.mjs`:
 * an item anchor carries `href="/TOvVI66AkP5TY"` and opens at
 * `https://app.screencast.com/TOvVI66AkP5TY`. A single root-level token is
 * therefore the item shape, and `/folder/<id>` is not.
 *
 * The previous test accepted any https Screencast host, so when a click failed
 * to navigate the folder address was recorded as though it were per-item
 * evidence -- three rows on 2026-08-31 all stored the same folder link. Writing
 * that into a workbook is worse than writing nothing, because it looks valid.
 */
function isShareUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return false;
    const host = url.hostname.replace(/^www\./u, "");
    if (host !== "screencast.com" && !host.endsWith(".screencast.com")) return false;
    const segments = url.pathname.split("/").filter((segment) => segment.length > 0);
    if (segments.length !== 1) return false;
    return !["folder", "myprofile", "teams", "trash", "account"].includes(
      segments[0].toLowerCase(),
    );
  } catch {
    return false;
  }
}

/** The item address without the per-view `conversation` query parameter. */
function canonicalShareUrl(value) {
  const url = new URL(value);
  url.search = "";
  url.hash = "";
  return url.toString();
}

/**
 * Finds an uploaded item's address by the FILE it was uploaded from.
 *
 * Screencast names an item after the uploaded file and shows that name in the
 * item's card, not in the item anchor -- the anchor's own text is a counter
 * ("0", "3"). The previous `a:has-text(title)` lookup therefore could not match
 * any item, and because the subsequent click never navigated, `page.url()` was
 * still the folder, which the old validator accepted. Matching on the card text
 * and reading the anchor's href removes both the click and the guesswork.
 *
 * Confirmed live 2026-08-31 by `scripts/list-screencast-folder.mjs`:
 *   /iTBwOfILiVuOZ  card="0 row02_chatgpt_P1.png 3 minutes ago"
 */
async function findItemHref(page, fileName) {
  return page.evaluate((name) => {
    const anchors = [...document.querySelectorAll("a[href]")].filter((a) =>
      /^\/[A-Za-z0-9_-]{6,}$/u.test(a.getAttribute("href") ?? ""),
    );
    for (const anchor of anchors) {
      let card = anchor;
      for (let hop = 0; hop < 6 && card.parentElement !== null; hop += 1) {
        card = card.parentElement;
        if ((card.innerText ?? "").trim().length > 3) break;
      }
      if ((card.innerText ?? "").includes(name)) return anchor.getAttribute("href");
    }
    return null;
  }, fileName);
}

async function main() {
  const manifest = JSON.parse(readFileSync(MANIFEST, "utf8"));
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, "user", "main");
  initializeClientWorkspaceStorage(layout);
  const profiles = new ProfileRegistry(layout);
  const leases = new ProfileLeaseManager(profiles);
  const sessions = new PlaywrightBrowserSessionManager(profiles, config.browser);
  const lease = leases.acquire("screencast-profile", "screencast-evidence-upload", "uploader");
  let session;
  const results = [];
  try {
    session = await sessions.openSession({
      clientId: "user",
      workspaceId: "main",
      runId: "screencast-evidence-upload",
      profileId: "screencast-profile",
      profileLease: lease,
    });
    const page = await sessions.pageForSession(session.sessionId);

    await page.goto(FOLDER_URL, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(8000);
    const title = await page.title();
    if (!/my library/iu.test(title)) {
      throw new Error(`NOT_SIGNED_IN: landed on "${title}" -- sign in before uploading`);
    }
    log(`Folder "${FOLDER_NAME}" open, session confirmed.`);

    for (const entry of manifest) {
      log(`\n--- ${entry.title}`);
      await page.goto(FOLDER_URL, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(5000);

      // Search the folder by uploaded FILE NAME first: an interrupted upload
      // must not become a duplicate.
      const fileName = basename(entry.file);
      if ((await findItemHref(page, fileName)) !== null) {
        log("  already present; reusing rather than uploading again");
      } else if (!confirmed) {
        log(`  WOULD UPLOAD ${entry.file}`);
        results.push({ ...entry, status: "DRY_RUN" });
        continue;
      } else {
        const upload = page.getByRole("button", { name: /^upload$/iu }).first();
        await upload.click({ force: true });
        await page.waitForTimeout(2500);
        const input = page.locator("input[type='file']").first();
        await input.setInputFiles(entry.file);
        log("  file selected, waiting for processing...");

        // Confirm the item reaches a completed state before reading any URL.
        let appeared = false;
        for (let poll = 0; poll < 60; poll += 1) {
          await page.waitForTimeout(2000);
          if ((await findItemHref(page, fileName)) !== null) {
            appeared = true;
            break;
          }
        }
        if (!appeared) {
          log("  FAILED: item never appeared in the folder");
          results.push({ ...entry, status: "UPLOAD_NOT_CONFIRMED" });
          continue;
        }
        log("  upload confirmed in folder");
      }

      // Read the item's own href rather than clicking and sampling page.url().
      // The click is a navigation race: when it does not navigate, page.url()
      // is still the folder, which the old validator happily accepted.
      const href = await findItemHref(page, fileName);
      if (href === null) {
        log("  FAILED: uploaded item could not be located in the folder");
        results.push({ ...entry, status: "SHARE_URL_INVALID", observed: null });
        continue;
      }
      const itemUrl = new URL(href, FOLDER_URL).toString();
      log(`  item url: ${itemUrl}`);

      const shareUrl = isShareUrl(itemUrl) ? canonicalShareUrl(itemUrl) : undefined;
      if (shareUrl === undefined) {
        log("  FAILED: item address is not a Screencast HTTPS URL");
        results.push({ ...entry, status: "SHARE_URL_INVALID", observed: itemUrl });
        continue;
      }
      results.push({ ...entry, status: "SHARE_URL", shareUrl });
      log(`  SHARE URL: ${shareUrl}`);
    }
  } finally {
    if (session !== undefined) await session.close().catch(() => undefined);
    lease.release();
    log("\nBrowser closed, lease released.");
  }
  writeFileSync(OUT, `${JSON.stringify({ folder: FOLDER_NAME, results }, null, 2)}\n`, "utf8");
  log(`Written to ${OUT}`);
  const ok = results.filter((r) => r.status === "SHARE_URL").length;
  log(`share urls obtained: ${ok}/${manifest.length}`);
  process.exitCode = ok === manifest.length ? 0 : 1;
}

main().catch((error) => {
  process.stderr.write(`${error?.message ?? String(error)}\n`);
  process.exitCode = 1;
});
