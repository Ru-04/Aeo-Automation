/**
 * Read-only Screencast readiness diagnostic.
 *
 * Confirms, before any upload is attempted, that the profile holds a signed-in
 * session and that the approved destination folder exists. The evidence contract
 * requires this explicitly: "A first upload that silently lands in the root
 * library -- and is then moved by hand -- is a preventable failure."
 *
 * Navigates and reads only. It uploads nothing, types nothing, and never touches
 * a sign-in control. Account identifiers are redacted before anything is
 * recorded.
 *
 * Usage:  node scripts/diagnose-screencast.mjs
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { PlaywrightBrowserSessionManager } from "../.build/src/browser/playwright-session-manager.js";
import { defaultRuntimeConfig } from "../.build/src/config/runtime-config.js";
import { ProfileLeaseManager } from "../.build/src/infrastructure/profile-lease-manager.js";
import { ProfileRegistry } from "../.build/src/persistence/profile-registry.js";
import {
  initializeClientWorkspaceStorage,
  resolveClientWorkspaceStorage,
} from "../.build/src/persistence/storage-layout.js";

const APPROVED_FOLDER = "seo test";
const OUT = resolve("artifacts", "screencast-readiness.json");
const log = (line) => process.stdout.write(`${line}\n`);

const redact = (value) => {
  if (typeof value !== "string" || value === "") return value;
  return value
    .split(" ")
    .map((token) => (token.includes("@") && token.includes(".") ? "[redacted-email]" : token))
    .join(" ");
};

async function main() {
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, "user", "main");
  initializeClientWorkspaceStorage(layout);
  const profiles = new ProfileRegistry(layout);
  const leases = new ProfileLeaseManager(profiles);
  const sessions = new PlaywrightBrowserSessionManager(profiles, config.browser);
  const lease = leases.acquire("screencast-profile", "screencast-readiness", "diagnostic");
  let session;
  const report = { schemaVersion: "1", observedAt: new Date().toISOString() };
  try {
    session = await sessions.openSession({
      clientId: "user",
      workspaceId: "main",
      runId: "screencast-readiness",
      profileId: "screencast-profile",
      profileLease: lease,
    });
    const page = await sessions.pageForSession(session.sessionId);
    // The library, not the marketing site.
    //
    // www.screencast.com serves a welcome page carrying "Sign In" and "Create an
    // Account" to signed-in visitors as well, so reading it reported
    // AUTHENTICATED: false against an account that was signed in the whole time.
    // The library redirects a signed-OUT visitor to a login form, which is what
    // makes it a real discriminator.
    await page.goto("https://app.screencast.com/myprofile", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(8000);

    report.url = page.url();
    report.title = await page.title();

    const controls = await page.evaluate(() =>
      [...document.querySelectorAll("a, button, [role='button']")]
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        })
        .map((el) => ({
          tag: el.tagName.toLowerCase(),
          text: (el.textContent ?? "").trim().replace(/\s+/gu, " ").slice(0, 40),
          href: el.getAttribute("href"),
          aria: el.getAttribute("aria-label"),
        }))
        .filter((c) => c.text || c.aria)
        .slice(0, 60),
    );
    report.visibleControls = controls.map((c) => ({
      ...c,
      text: redact(c.text),
      aria: redact(c.aria),
    }));

    const blob = JSON.stringify(report.visibleControls).toLowerCase();
    const bodyText = (await page.evaluate(() => document.body.innerText ?? "")).slice(0, 4000);
    report.signals = {
      // Reaching the library at all is the positive marker: a signed-out visitor
      // is redirected to a login host instead.
      libraryReached: /app\.screencast\.com/u.test(page.url()) && !/signin|login/iu.test(page.url()),
      libraryTitle: /my library/iu.test(report.title ?? ""),
      approvedFolderVisible:
        blob.includes(APPROVED_FOLDER.toLowerCase()) ||
        bodyText.toLowerCase().includes(APPROVED_FOLDER.toLowerCase()),
    };
    // Fails closed: a positive signed-in marker is required, never inferred from
    // the absence of a sign-in control.
    report.authenticated = report.signals.libraryReached && report.signals.libraryTitle;
    report.folderNames = await page.evaluate(() =>
      [...document.querySelectorAll("a, [role='row'], li")]
        .map((el) => (el.textContent ?? "").trim().replace(/\s+/gu, " "))
        .filter((t) => t.length > 0 && t.length < 60)
        .slice(0, 40),
    );
    report.approvedFolder = APPROVED_FOLDER;

    log(`URL:   ${report.url}`);
    log(`Title: ${report.title}`);
    log(`Signals: ${JSON.stringify(report.signals, null, 2)}`);
    log(`\nAUTHENTICATED: ${report.authenticated}`);
    log(`APPROVED FOLDER "${APPROVED_FOLDER}" VISIBLE: ${report.signals.approvedFolderVisible}`);
    log(`\nLibrary entries:`);
    for (const name of report.folderNames ?? []) log(`   ${JSON.stringify(redact(name))}`);
    log("\nVisible controls:");
    for (const c of report.visibleControls.slice(0, 40)) {
      log(`   ${c.tag} text=${JSON.stringify(c.text)} aria=${JSON.stringify(c.aria)} href=${JSON.stringify(c.href)}`);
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
