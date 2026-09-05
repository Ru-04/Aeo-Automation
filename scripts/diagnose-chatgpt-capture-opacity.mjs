/**
 * Read-only probe: why is ChatGPT evidence washed out?
 *
 * Every captured ChatGPT screenshot in the 2026-08-31 run renders at roughly a
 * third of full contrast -- uniformly, including the sidebar, header and
 * composer, which rules out anything specific to the answer. Ink coverage on
 * row 8 measured 0.0217 against a 0.01 floor, so the existing validator passed
 * an image nobody would accept as evidence.
 *
 * This reports the computed opacity/filter chain on the real page, before and
 * after the capture layout is applied, so the cause is measured rather than
 * guessed. It opens an existing conversation and submits nothing.
 *
 * Usage:  node scripts/diagnose-chatgpt-capture-opacity.mjs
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

const OUT = resolve("artifacts", "chatgpt-capture-opacity-diagnostic.json");
const log = (line) => process.stdout.write(`${line}\n`);

const REPORT_CHAIN = () => {
  const interesting = [];
  const seen = new Set();
  const record = (element, label) => {
    if (element === null || seen.has(element)) return;
    seen.add(element);
    const style = getComputedStyle(element);
    interesting.push({
      label,
      tag: element.tagName.toLowerCase(),
      className: String(element.className ?? "").slice(0, 90),
      opacity: style.opacity,
      filter: style.filter,
      mixBlendMode: style.mixBlendMode,
      backgroundColor: style.backgroundColor,
      color: style.color,
      animationName: style.animationName,
      transition: style.transition.slice(0, 60),
      visibility: style.visibility,
    });
  };
  record(document.documentElement, "html");
  record(document.body, "body");
  record(document.querySelector("main"), "main");
  const answers = document.querySelectorAll("[data-message-author-role='assistant']");
  const answer = answers[answers.length - 1] ?? null;
  record(answer, "assistant-message");
  // Walk up from the answer: a faded ancestor is the likeliest culprit.
  let node = answer?.parentElement ?? null;
  for (let hop = 0; hop < 8 && node !== null; hop += 1) {
    record(node, `ancestor-${hop}`);
    node = node.parentElement;
  }
  // Anything that is not fully opaque anywhere on the page.
  const faded = [...document.querySelectorAll("body *")]
    .filter((element) => {
      const style = getComputedStyle(element);
      return (
        (Number(style.opacity) < 0.95 && Number(style.opacity) > 0) || style.filter !== "none"
      );
    })
    .slice(0, 15)
    .map((element) => ({
      tag: element.tagName.toLowerCase(),
      className: String(element.className ?? "").slice(0, 90),
      opacity: getComputedStyle(element).opacity,
      filter: getComputedStyle(element).filter,
    }));
  return { chain: interesting, faded };
};

async function main() {
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, "user", "main");
  initializeClientWorkspaceStorage(layout);
  const profiles = new ProfileRegistry(layout);
  const leases = new ProfileLeaseManager(profiles);
  const sessions = new PlaywrightBrowserSessionManager(profiles, config.browser);
  const lease = leases.acquire("chatgpt-user-profile", "chatgpt-capture-opacity", "prober");

  const report = { observedAt: new Date().toISOString() };
  let session;
  try {
    session = await sessions.openSession({
      clientId: "user",
      workspaceId: "main",
      runId: "chatgpt-capture-opacity",
      profileId: "chatgpt-user-profile",
      profileLease: lease,
    });
    const page = await sessions.pageForSession(session.sessionId);
    await page.goto("https://chatgpt.com", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(6000);

    // Open the most recent conversation from history rather than asking anything.
    const historyLink = page.locator("a[href^='/c/']").first();
    if ((await historyLink.count()) > 0) {
      await historyLink.click();
      await page.waitForTimeout(6000);
    }
    report.url = page.url();
    report.reducedMotionMatches = await page.evaluate(
      () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    );
    report.before = await page.evaluate(REPORT_CHAIN);

    log(`url: ${report.url}`);
    log(`prefers-reduced-motion matches: ${report.reducedMotionMatches}`);
    log("\n--- computed chain ---");
    for (const entry of report.before.chain)
      log(
        `   ${entry.label.padEnd(20)} <${entry.tag}> opacity=${entry.opacity} filter=${entry.filter} anim=${entry.animationName}`,
      );
    log(`\n--- any faded/filtered elements (${report.before.faded.length}) ---`);
    for (const entry of report.before.faded)
      log(`   <${entry.tag}> opacity=${entry.opacity} filter=${entry.filter} class=${JSON.stringify(entry.className)}`);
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
