/**
 * Read-only probe: does a Gemini answer expose its sources as real anchors?
 *
 * Row 30 of the 2026-08-31 benchmark rendered "totalimageworks.com" four times
 * as an inline source attribution, yet the run's link extraction
 * (`model-response a[href^='http']`) captured nothing. If those attributions
 * are anchors this probe finds them, and ten Gemini rows recorded as "no link"
 * would need reclassifying. If they are plain text, the N verdicts stand.
 *
 * Uploads nothing, submits nothing, types nothing: it opens one existing
 * conversation and reads the DOM.
 *
 * Usage:  GEMINI_DIAGNOSTIC_URL=<durable /app/ url> \
 *         node scripts/diagnose-gemini-answer-links.mjs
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
const OUT = resolve("artifacts", "gemini-answer-links-diagnostic.json");
const log = (line) => process.stdout.write(`${line}\n`);

async function main() {
  if (TARGET === undefined) throw new Error("GEMINI_DIAGNOSTIC_URL is required");
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, "user", "main");
  initializeClientWorkspaceStorage(layout);
  const profiles = new ProfileRegistry(layout);
  const leases = new ProfileLeaseManager(profiles);
  const sessions = new PlaywrightBrowserSessionManager(profiles, config.browser);
  const lease = leases.acquire("gemini-user-profile", "gemini-answer-links", "prober");

  const report = { observedAt: new Date().toISOString(), url: TARGET };
  let session;
  try {
    session = await sessions.openSession({
      clientId: "user",
      workspaceId: "main",
      runId: "gemini-answer-links",
      profileId: "gemini-user-profile",
      profileLease: lease,
    });
    const page = await sessions.pageForSession(session.sessionId);
    await page.goto(TARGET, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(9000);

    report.findings = await page.evaluate(() => {
      const answer = document.querySelector("model-response");
      if (answer === null) return { answerFound: false };
      // EVERY anchor, not just http ones: a grounding chip may use a relative
      // href, a redirect host, or no href at all.
      const anchors = [...answer.querySelectorAll("a")].map((a) => ({
        href: a.getAttribute("href"),
        text: (a.textContent ?? "").trim().slice(0, 80),
      }));
      // Anything that merely renders the domain, anchor or not.
      const mentions = [...answer.querySelectorAll("*")]
        .filter((el) => el.children.length === 0)
        .map((el) => ({ tag: el.tagName.toLowerCase(), text: (el.textContent ?? "").trim() }))
        .filter((el) => /totalimageworks/iu.test(el.text))
        .slice(0, 12);
      return {
        answerFound: true,
        anchorCount: anchors.length,
        anchors: anchors.slice(0, 40),
        domainMentions: mentions,
        answerHtmlSample: answer.innerHTML.slice(0, 1500),
      };
    });

    log(`answer found: ${report.findings.answerFound}`);
    log(`anchors inside model-response: ${report.findings.anchorCount ?? 0}`);
    for (const anchor of report.findings.anchors ?? [])
      log(`   href=${JSON.stringify(anchor.href)} text=${JSON.stringify(anchor.text)}`);
    log(`\nleaf elements mentioning the domain: ${(report.findings.domainMentions ?? []).length}`);
    for (const mention of report.findings.domainMentions ?? [])
      log(`   <${mention.tag}> ${JSON.stringify(mention.text.slice(0, 90))}`);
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
