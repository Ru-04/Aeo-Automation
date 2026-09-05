/**
 * Ensures a managed profile holds a signed-in session, waiting only if it must.
 *
 * The flow is the operator's rule, and it exists because guessing from a landing
 * page got it wrong twice: Screencast's marketing page shows "Sign In" and
 * "Create an Account" to signed-in visitors as well, so reading it reported
 * signed-out against an account that was signed in the whole time. The account
 * had been established through Google SSO, which leaves no password to observe.
 *
 *   1. Open the profile and go to the platform.
 *   2. Check the verification page directly. If it resolves, the session exists
 *      and the browser closes immediately -- no operator time is spent.
 *   3. Otherwise click the sign-in control and look again, because an existing
 *      SSO session usually redirects straight through to the signed-in app.
 *   4. Only if that still lands on a login form is the window HELD OPEN for the
 *      operator to sign in by hand.
 *
 * Authentication is never automated. This clicks a sign-in link, which is
 * navigation; it never types a credential, submits a login form, or touches an
 * OTP, CAPTCHA or consent control.
 *
 * Usage:
 *   node scripts/ensure-signed-in.mjs --profile screencast-profile
 *   node scripts/ensure-signed-in.mjs --profile gemini-user-profile
 */

import { closeSync, mkdirSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { chromium } from "playwright";

/**
 * Per-profile verification, using markers observed live rather than assumed.
 *
 * `verifyUrl` must be a page a signed-OUT visitor cannot reach -- that is what
 * makes it a discriminator. A marketing or landing page is not one.
 */
const PLATFORMS = {
  "screencast-profile": {
    homeUrl: "https://www.screencast.com/",
    verifyUrl: "https://app.screencast.com/myprofile",
    verifyTitle: /my library/iu,
    signInName: /^sign in$/iu,
  },
  "gemini-user-profile": {
    homeUrl: "https://gemini.google.com/app",
    verifyUrl: "https://gemini.google.com/app",
    // Confirmed live 2026-08-31: the account chip renders only when signed in.
    verifySelector: 'a[aria-label^="Google Account:"]',
    signInName: /^sign in$/iu,
  },
};

const index = process.argv.indexOf("--profile");
const profileId = index >= 0 ? process.argv[index + 1] : undefined;
const platform = profileId === undefined ? undefined : PLATFORMS[profileId];
if (platform === undefined) {
  process.stdout.write(
    `Usage: node scripts/ensure-signed-in.mjs --profile <${Object.keys(PLATFORMS).join("|")}>\n`,
  );
  process.exit(2);
}

const profileDir = resolve("profiles", "user", "main", profileId);
const leasePath = resolve(profileDir, ".lease.json");
const log = (line) => process.stdout.write(`${line}\n`);

mkdirSync(profileDir, { recursive: true });
let descriptor;
try {
  descriptor = openSync(leasePath, "wx", 0o600);
} catch {
  log(`REFUSED: ${profileId} is already leased (${leasePath}).`);
  process.exit(2);
}
writeFileSync(
  descriptor,
  JSON.stringify({
    schemaVersion: "1",
    profileId,
    clientId: "user",
    workspaceId: "main",
    activeRunId: "ensure-signed-in",
    owner: "ensure-signed-in",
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
let signedIn = false;
try {
  context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    channel: "chrome",
    viewport: { width: 1400, height: 900 },
  });
  const page = context.pages()[0] ?? (await context.newPage());

  const check = async (label) => {
    await page.goto(platform.verifyUrl, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(7000);
    const url = page.url();
    const title = await page.title();
    let ok = !/signin|login|accounts\.google\.com/iu.test(url);
    if (ok && platform.verifyTitle !== undefined) ok = platform.verifyTitle.test(title);
    if (ok && platform.verifySelector !== undefined) {
      ok = (await page.locator(platform.verifySelector).count()) > 0;
    }
    log(`  [${label}] url=${url}`);
    log(`  [${label}] title=${title}`);
    log(`  [${label}] signed in: ${ok}`);
    return ok;
  };

  log(`Profile: ${profileDir}`);
  log("\nStep 1 - checking whether a session already exists...");
  signedIn = await check("initial");

  if (!signedIn) {
    log("\nStep 2 - clicking Sign In (an existing SSO session redirects straight through)...");
    await page.goto(platform.homeUrl, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(5000);
    const control = page.getByRole("link", { name: platform.signInName }).first();
    const count = await control.count();
    log(`  sign-in controls found: ${count}`);
    if (count > 0) {
      await control.click({ force: true }).catch((error) => log(`  click failed: ${error?.message}`));
      await page.waitForTimeout(8000);
      log(`  landed on ${page.url()}`);
    }
    signedIn = await check("after sign-in click");
  }

  if (signedIn) {
    log("\nSESSION PRESENT - nothing for you to do. Closing.");
  } else {
    log("");
    log("========================================================");
    log("  NOT SIGNED IN. The window is being held open.");
    log("");
    log("  Sign in yourself -- password, Google, whichever you");
    log("  use. This script types nothing and submits nothing.");
    log("  Then CLOSE the window.");
    log("========================================================");
    log("");
    await new Promise((done) => {
      context.on("close", done);
      page.on("close", () => {
        if (context.pages().filter((candidate) => !candidate.isClosed()).length === 0) done();
      });
    });
    log("Window closed. Re-open this script to confirm the session took.");
  }
} catch (error) {
  log(`Error: ${error?.message ?? String(error)}`);
  process.exitCode = 1;
} finally {
  if (context !== undefined) await context.close().catch(() => undefined);
  releaseLease();
  log("Lease released.");
}
process.exitCode = signedIn ? 0 : 1;
