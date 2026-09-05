/**
 * Deletes the duplicate Perplexity threads created by this session's approved
 * resubmissions of row 4.
 *
 * Deletion is irreversible, so the targets are an explicit allowlist taken from
 * each run's own submission-observation artifact -- never "every thread whose
 * prompt looks like row 4". An older thread carrying the same prompt predates
 * this session and must survive.
 *
 * KEEP_URL is the thread the written workbook cites. It is checked twice: it can
 * never appear in the target list, and the script refuses to run if it does.
 *
 * Usage:
 *   node scripts/delete-perplexity-duplicates.mjs --dry-run
 *   node scripts/delete-perplexity-duplicates.mjs --confirm
 */

import { PlaywrightBrowserSessionManager } from "../.build/src/browser/playwright-session-manager.js";
import { defaultRuntimeConfig } from "../.build/src/config/runtime-config.js";
import { ProfileLeaseManager } from "../.build/src/infrastructure/profile-lease-manager.js";
import { ProfileRegistry } from "../.build/src/persistence/profile-registry.js";
import {
  initializeClientWorkspaceStorage,
  resolveClientWorkspaceStorage,
} from "../.build/src/persistence/storage-layout.js";

/** Cited by output/user/main/pilot1-rows-3-4.xlsx (run-010). Never deleted. */
const KEEP_ID = "7aa846b1-d99a-4e67-bba1-ffa23a02c4a7";

/**
 * Threads this session created and superseded.
 *
 * Runs 004-009 recorded their conversation URL in a submission artifact, so they
 * are confirmed outright. Runs 002 and 003 blocked before writing one, and are
 * identified instead from an ordering snapshot taken immediately after run 002:
 * the library listed 85987e3a as the newest thread with e62b60d3 already below
 * it, so 85987e3a is run 002's and b10eb14b -- which appeared later -- is run
 * 003's.
 *
 * e62b60d3 carries the same prompt but predates this session entirely. It is the
 * operator's own thread and is deliberately NOT listed here: matching on the
 * prompt would have deleted it.
 */
const DELETE_IDS = [
  "08a0e766-472f-4ab0-b9c6-6c92b82370be",
  "05ea12a1-247d-4919-a250-5175a55e0251",
  "28fb1956-faa7-4e91-a529-ebf37e43f59b",
  "e6f3993c-b608-4f27-9226-a98aeaca7731",
  "b9e5a396-0ed2-4a7f-920e-2931cccb7694",
  "0064ab98-607c-4459-8b58-e6a7a6ecb755",
  "85987e3a-475f-4620-8ebd-cb40c217a143",
  "b10eb14b-5954-4b3b-abc6-270439c33378",
];

if (DELETE_IDS.includes(KEEP_ID)) throw new Error("REFUSED: the cited thread is in the delete list");

const confirmed = process.argv.includes("--confirm");
const log = (line) => process.stdout.write(`${line}\n`);

async function main() {
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, "user", "main");
  initializeClientWorkspaceStorage(layout);
  const profiles = new ProfileRegistry(layout);
  const leases = new ProfileLeaseManager(profiles);
  const sessions = new PlaywrightBrowserSessionManager(profiles, config.browser);
  const lease = leases.acquire("perplexity-profile", "perplexity-duplicate-cleanup", "cleanup");
  let session;
  const deleted = [];
  const skipped = [];
  try {
    session = await sessions.openSession({
      clientId: "user",
      workspaceId: "main",
      runId: "perplexity-duplicate-cleanup",
      profileId: "perplexity-profile",
      profileLease: lease,
    });
    const page = await sessions.pageForSession(session.sessionId);

    for (const id of DELETE_IDS) {
      if (id === KEEP_ID) throw new Error("REFUSED: attempted to delete the cited thread");
      try {
      await page.goto("https://www.perplexity.ai/library", { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(4000);

      const link = page.locator(`a[href='/search/${id}']`).first();
      if ((await link.count()) === 0) {
        log(`  SKIP    ${id}  (not present)`);
        skipped.push(id);
        continue;
      }
      if (!confirmed) {
        log(`  WOULD DELETE ${id}`);
        continue;
      }

      // Match the thread to its control by position rather than by DOM ancestry:
      // the library renders one "Session options" button per thread link, in the
      // same order, and an ancestor-based lookup did not survive the row markup.
      const hrefs = await page.evaluate(() =>
        [...document.querySelectorAll("a[href^='/search/']")].map((a) => a.getAttribute("href")),
      );
      const index = hrefs.indexOf(`/search/${id}`);
      if (index < 0) {
        log(`  SKIP    ${id}  (not indexed)`);
        skipped.push(id);
        continue;
      }
      const options = page.locator('button[aria-label="Session options"]').nth(index);
      if ((await options.count()) === 0) {
        log(`  SKIP    ${id}  (no session-options control)`);
        skipped.push(id);
        continue;
      }
      // Controls only render on row hover, and a cell overlay intercepts an
      // ordinary click, so hover first and force past the overlay.
      await link.hover().catch(() => undefined);
      await page.waitForTimeout(500);
      await options.click({ force: true });
      await page.waitForTimeout(1200);

      const del = page.getByRole("menuitem", { name: "Delete" }).first();
      if ((await del.count()) === 0) {
        log(`  SKIP    ${id}  (no Delete item)`);
        skipped.push(id);
        await page.keyboard.press("Escape");
        continue;
      }
      await del.click({ force: true });
      await page.waitForTimeout(1200);

      // Some flows ask to confirm. Accept only an explicit Delete affirmation.
      const confirm = page.getByRole("button", { name: /^Delete$/iu }).first();
      if ((await confirm.count()) > 0) {
        await confirm.click({ force: true }).catch(() => undefined);
        await page.waitForTimeout(1500);
      }

      await page.goto("https://www.perplexity.ai/library", { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(3000);
      const stillThere = (await page.locator(`a[href='/search/${id}']`).count()) > 0;
      if (stillThere) {
        log(`  FAILED  ${id}  (still listed)`);
        skipped.push(id);
      } else {
        log(`  DELETED ${id}`);
        deleted.push(id);
      }
      } catch (error) {
        // One thread failing must not abandon the rest, and must never be
        // reported as deleted.
        log(`  ERROR   ${id}  ${error?.message ?? String(error)}`);
        skipped.push(id);
      }
    }

    await page.goto("https://www.perplexity.ai/library", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(3000);
    const keepPresent = (await page.locator(`a[href='/search/${KEEP_ID}']`).count()) > 0;
    log(`\nCited thread ${KEEP_ID} still present: ${keepPresent}`);
    if (!keepPresent) log("WARNING: the thread cited by the workbook is no longer listed.");
    log(`deleted: ${deleted.length}  skipped: ${skipped.length}`);
  } finally {
    if (session !== undefined) await session.close().catch(() => undefined);
    lease.release();
    log("Browser closed, lease released.");
  }
}

main().catch((error) => {
  process.stderr.write(`${error?.message ?? String(error)}\n`);
  process.exitCode = 1;
});
