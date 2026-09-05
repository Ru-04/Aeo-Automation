/**
 * Opens the Screencast sign-in form and hands the window to the operator.
 *
 * Playwright drives the browser only as far as the login form: it navigates to
 * Screencast and clicks the "Sign In" control. That is navigation, not
 * authentication. The operator types the credentials, completes any verification
 * step, and closes the window. This script never types into a credential field,
 * never submits a login form, and never touches an OTP, CAPTCHA or consent
 * control.
 *
 * It exists because the detached-Chrome seeder gave no feedback: the window was
 * closed after 8 seconds twice, and nothing reported where the flow had reached.
 * Here every step is logged, and the window is held open until it is closed.
 *
 * Usage:  node scripts/open-screencast-signin.mjs
 */

import { closeSync, mkdirSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { chromium } from "playwright";

const PROFILE_ID = "screencast-profile";
const profileDir = resolve("profiles", "user", "main", PROFILE_ID);
const leasePath = resolve(profileDir, ".lease.json");
const log = (line) => process.stdout.write(`${line}\n`);

mkdirSync(profileDir, { recursive: true });

let descriptor;
try {
  descriptor = openSync(leasePath, "wx", 0o600);
} catch {
  log(`REFUSED: ${PROFILE_ID} is already leased (${leasePath}).`);
  process.exit(2);
}
writeFileSync(
  descriptor,
  JSON.stringify({
    schemaVersion: "1",
    profileId: PROFILE_ID,
    clientId: "user",
    workspaceId: "main",
    activeRunId: "screencast-manual-signin",
    owner: "open-screencast-signin",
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
const startedAt = Date.now();
try {
  log(`Profile: ${profileDir}`);
  // channel "chrome" because this profile is recorded as Chrome-owned; opening
  // it with bundled Chromium could reset the session it is meant to hold.
  context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    channel: "chrome",
    viewport: { width: 1400, height: 900 },
  });
  const page = context.pages()[0] ?? (await context.newPage());

  log("Navigating to screencast.com ...");
  await page.goto("https://www.screencast.com/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(5000);
  log(`  landed on ${page.url()}`);

  const signIn = page.getByRole("link", { name: /^sign in$/iu }).first();
  const count = await signIn.count();
  log(`  "Sign In" controls found: ${count}`);
  if (count > 0) {
    await signIn.click({ force: true }).catch((error) => log(`  click failed: ${error?.message}`));
    await page.waitForTimeout(6000);
    log(`  after click, now on ${page.url()}`);
    log(`  page title: ${await page.title()}`);
  } else {
    log("  no Sign In control -- the profile may already hold a session.");
  }

  log("");
  log("========================================================");
  log("  The sign-in form should now be open.");
  log("");
  log("  1. Enter your TechSmith / Screencast credentials");
  log("     yourself. This script types nothing and submits");
  log("     nothing.");
  log("  2. Complete any verification step.");
  log("  3. Wait until your LIBRARY is visible.");
  log("  4. Create or confirm a folder named exactly:  seo test");
  log("  5. CLOSE the window.");
  log("");
  log("  The window stays open until you close it.");
  log("========================================================");
  log("");

  await new Promise((done) => {
    context.on("close", done);
    page.on("close", () => {
      if (context.pages().filter((candidate) => !candidate.isClosed()).length === 0) done();
    });
  });

  const seconds = Math.round((Date.now() - startedAt) / 1000);
  log(`Window closed after ${seconds}s.`);
  if (seconds < 30) {
    log("WARNING: that is too fast for a sign-in to have completed.");
    log("If you did not see a Chrome window, it may have opened behind others.");
  }
  log("Next: node scripts/diagnose-screencast.mjs");
} catch (error) {
  log(`Error: ${error?.message ?? String(error)}`);
  process.exitCode = 1;
} finally {
  if (context !== undefined) await context.close().catch(() => undefined);
  releaseLease();
  log("Lease released.");
}
