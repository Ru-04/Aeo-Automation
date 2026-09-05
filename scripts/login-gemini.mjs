/**
 * Manual Gemini sign-in holder.
 *
 * Authentication is NEVER automated: this script only opens the managed
 * `gemini-user-profile` in a headed browser and holds it while the operator
 * signs in by hand. It types nothing, reads no cookies, tokens or storage
 * state, records no account identifier, and touches no auth control. The
 * session persists because the profile directory is persistent -- the same
 * directory the supervised run will later open.
 *
 * An exclusive `.lease.json` is held for the lifetime of the window, in the
 * same location and format as ProfileLeaseManager, so a run cannot open the
 * profile while a sign-in is in progress.
 *
 * Usage:  node scripts/login-gemini.mjs
 * Then:   node scripts/diagnose-gemini-auth.mjs   (read-only verification)
 */

import { closeSync, mkdirSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { chromium } from "playwright";

const PROFILE_ID = "gemini-user-profile";
const profileDir = resolve("profiles", "user", "main", PROFILE_ID);
const leasePath = resolve(profileDir, ".lease.json");
const log = (line) => process.stdout.write(`${line}\n`);

mkdirSync(profileDir, { recursive: true });

let descriptor;
try {
  // "wx" fails if the lease already exists: a held profile is never stolen.
  descriptor = openSync(leasePath, "wx", 0o600);
} catch {
  log(`REFUSED: ${PROFILE_ID} is already leased (${leasePath}).`);
  log("Close the other session or release the lease, then retry.");
  process.exit(2);
}
writeFileSync(
  descriptor,
  JSON.stringify({
    schemaVersion: "1",
    profileId: PROFILE_ID,
    clientId: "user",
    workspaceId: "main",
    activeRunId: "gemini-manual-signin",
    owner: "login-gemini",
    pid: process.pid,
    acquiredAt: new Date().toISOString(),
  }),
  "utf8",
);
closeSync(descriptor);

const releaseLease = () => {
  try {
    unlinkSync(leasePath);
  } catch {
    /* already released */
  }
};

let context;
try {
  log(`\nProfile: ${profileDir}`);
  log("Launching headed browser (lease held)...\n");
  context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    viewport: { width: 1400, height: 900 },
  });

  const page = context.pages()[0] ?? (await context.newPage());
  await page.goto("https://gemini.google.com/app", { waitUntil: "domcontentloaded" });

  log("========================================================");
  log("  Browser is OPEN. Sign in to Gemini manually.");
  log("");
  log("  1. Complete the Google sign-in yourself, including any");
  log("     2FA/OTP or consent screen. This script will not");
  log("     touch those controls.");
  log("  2. Wait until the Gemini chat screen is loaded and your");
  log("     account avatar is visible.");
  log("  3. CLOSE the browser window to save the session.");
  log("========================================================\n");

  await new Promise((done) => {
    context.on("close", done);
    page.on("close", () => {
      if (context.pages().filter((candidate) => !candidate.isClosed()).length === 0) done();
    });
  });

  log("Browser closed. Session persisted to the profile directory.");
  log("Next: node scripts/diagnose-gemini-auth.mjs\n");
} catch (error) {
  log(`Error: ${error?.message ?? String(error)}`);
  process.exitCode = 1;
} finally {
  if (context !== undefined) await context.close().catch(() => undefined);
  releaseLease();
  log("Lease released.");
}
