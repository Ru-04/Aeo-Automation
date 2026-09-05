/**
 * Read-only Gemini authentication-state diagnostic.
 *
 * Gemini lets a signed-out visitor use the composer, so the page looks
 * superficially usable either way. Authentication must therefore be established
 * positively before a submission is armed, never inferred from a page that
 * merely renders and never from the absence of a sign-in button.
 *
 * The positive marker is the account control (`a[aria-label^="Google Account:"]`),
 * matched as a control rather than as a substring of a text blob. Conversation
 * history is reported but NOT required: a freshly signed-in account has none,
 * and requiring it rejected a working session.
 *
 * Reads visible affordances only. It never reads cookies, tokens or storage
 * state, never interacts with an auth control, and redacts account identifiers
 * before anything is written -- an earlier version recorded the operator's name
 * and email address into the artifact.
 *
 * Usage:  node scripts/diagnose-gemini-auth.mjs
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
const PROFILE_ID = "gemini-user-profile";
const RUN_ID = "gemini-auth-diagnostic";
const OUT = resolve("artifacts", "gemini-auth-diagnostic.json");

const log = (line) => process.stdout.write(`${line}\n`);

async function main() {
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, CLIENT, WORKSPACE);
  initializeClientWorkspaceStorage(layout);
  const profiles = new ProfileRegistry(layout);
  const leases = new ProfileLeaseManager(profiles);
  const sessions = new PlaywrightBrowserSessionManager(profiles, config.browser);

  const lease = leases.acquire(PROFILE_ID, RUN_ID, "gemini-auth-diagnostic");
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
    await page.goto("https://gemini.google.com/app", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(9000);

    report.url = page.url();
    report.title = await page.title();
    report.visibleControls = await page.evaluate(() =>
      [...document.querySelectorAll("a, button, [role='button'], img")]
        .filter((element) => {
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        })
        .map((element) => ({
          tag: element.tagName.toLowerCase(),
          ariaLabel: element.getAttribute("aria-label"),
          href: element.getAttribute("href"),
          alt: element.getAttribute("alt"),
          text: (element.textContent ?? "").trim().replace(/\s+/gu, " ").slice(0, 50),
        }))
        .filter((item) => item.text !== "" || item.ariaLabel || item.alt)
        .slice(0, 45),
    );

    // Redacted before anything is recorded. The account control proves a session
    // exists; who the account belongs to is not this diagnostic's business, and
    // an earlier version wrote the operator's name and address into the artifact.
    const redact = (value) => {
      if (typeof value !== "string" || value === "") return value;
      const collapsed = value.includes("Google Account:") ? "Google Account: [redacted]" : value;
      return collapsed
        .split(" ")
        .map((token) => (token.includes("@") && token.includes(".") ? "[redacted-email]" : token))
        .join(" ");
    };
    report.visibleControls = report.visibleControls.map((control) => ({
      ...control,
      ariaLabel: redact(control.ariaLabel),
      alt: redact(control.alt),
      text: redact(control.text),
      href: redact(control.href),
    }));

    const haystack = JSON.stringify(report.visibleControls).toLowerCase();
    // Matched as a control, not as a substring of a text blob: the signed-OUT
    // page carries an "Open Google Account Help Center" link, which a loose
    // /google account/ test reads as proof of a session.
    const accountControlVisible =
      (await page.locator('a[aria-label^="Google Account:"]').count()) > 0;
    report.signals = {
      signInVisible: /sign ?in/u.test(haystack),
      accountControlVisible,
      // Informational only. A freshly signed-in account has no prior
      // conversations, so requiring history rejects a perfectly good session.
      conversationHistoryPresent: (await page.locator("a[href^='/app/']").count()) > 0,
      saveActivityPrompt: (await page.getByText("Sign in to save activity").count()) > 0,
    };

    // A signed-out Gemini is bounced to auth. Polled rather than sampled after a
    // fixed sleep, which read the URL mid-flight and reported false on a session
    // that was plainly signed out.
    await page.goto("https://gemini.google.com/app", { waitUntil: "domcontentloaded" });
    let redirected = false;
    for (let attempt = 0; attempt < 16; attempt += 1) {
      if (page.url().includes("accounts.google.com")) {
        redirected = true;
        break;
      }
      await page.waitForTimeout(500);
    }
    report.redirectedToAccounts = redirected;

    // Fails closed: a positive signed-in marker is required, never inferred from
    // the absence of a sign-in button.
    report.authenticated =
      report.signals.accountControlVisible &&
      !report.signals.signInVisible &&
      !report.redirectedToAccounts;

    log(`URL:   ${report.url}`);
    log(`Title: ${report.title}`);
    log(`Signals: ${JSON.stringify(report.signals, null, 2)}`);
    log(`redirectedToAccounts: ${report.redirectedToAccounts}`);
    log(`\nAUTHENTICATED: ${report.authenticated}`);
    log("\nVisible controls:");
    for (const control of report.visibleControls) {
      log(
        `   tag=${control.tag} aria=${JSON.stringify(control.ariaLabel)} alt=${JSON.stringify(control.alt)} text=${JSON.stringify(control.text)}`,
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
  process.exitCode = report.authenticated ? 0 : 1;
}

main().catch((error) => {
  process.stderr.write(`${error?.message ?? String(error)}\n`);
  process.exitCode = 1;
});
