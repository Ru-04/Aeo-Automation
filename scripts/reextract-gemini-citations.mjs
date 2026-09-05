/**
 * Re-extract Gemini citations from already-completed conversations.
 *
 * Gemini does not render sources as anchors. Each citation is a
 * `source-inline-chip` button whose aria-label names the cited DOMAIN, and the
 * cited PAGE url only exists once that chip's sources dialogue is opened. The
 * original run queried `model-response a[href]`, found nothing, and recorded
 * ten confident "no link" verdicts that were wrong.
 *
 * This revisits each Gemini row's durable conversation, opens every chip, and
 * rewrites that row's evidence file with the real `urls`. It submits no prompt
 * and creates no conversation: opening a citation panel is a read of an answer
 * that already exists.
 *
 * Usage:  node scripts/reextract-gemini-citations.mjs --run-dir <dir>
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { glob } from "node:fs/promises";

import { PlaywrightBrowserSessionManager } from "../.build/src/browser/playwright-session-manager.js";
import { defaultRuntimeConfig } from "../.build/src/config/runtime-config.js";
import { ProfileLeaseManager } from "../.build/src/infrastructure/profile-lease-manager.js";
import { ProfileRegistry } from "../.build/src/persistence/profile-registry.js";
import {
  initializeClientWorkspaceStorage,
  resolveClientWorkspaceStorage,
} from "../.build/src/persistence/storage-layout.js";

function flag(name, fallback) {
  const index = process.argv.indexOf(name);
  return index !== -1 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback;
}

const RUN_DIR = flag("--run-dir", "runs/user/llm-brand-2026-08-31");
const log = (line) => process.stdout.write(`${line}\n`);

/** Ignore Google's own chrome; only real cited sites count. */
function isCitedSite(href) {
  return (
    /^https?:/iu.test(href ?? "") &&
    !/(^|\.)google\.[a-z.]+\/|gstatic|youtube\.com|accounts\.google/iu.test(href)
  );
}

async function collectRowCitations(page, url) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(8000);

  const chips = page.locator("source-inline-chip button, button[aria-label*='citation from']");
  const chipCount = await chips.count();
  const labels = [];
  for (let index = 0; index < chipCount; index += 1) {
    labels.push((await chips.nth(index).getAttribute("aria-label")) ?? "");
  }

  const seen = new Set();
  const urls = [];
  for (let index = 0; index < chipCount; index += 1) {
    try {
      await chips.nth(index).click({ timeout: 5000 });
      await page.waitForTimeout(1600);
      const found = await page.evaluate(() =>
        [...document.querySelectorAll("a[href^='http']")].map((a) => ({
          url: a.getAttribute("href") ?? "",
          anchor_text: (a.textContent ?? "").trim().replace(/\s+/gu, " ").slice(0, 120) || null,
        })),
      );
      for (const link of found) {
        if (!isCitedSite(link.url) || seen.has(link.url)) continue;
        seen.add(link.url);
        urls.push(link);
      }
      await page.keyboard.press("Escape");
      await page.waitForTimeout(500);
    } catch {
      // A chip that will not open is recorded by its label rather than guessed at.
    }
  }

  // The domain each chip names, even when its dialogue never yielded an anchor.
  const chipDomains = [
    ...new Set(
      labels
        .map((label) => /citation from ([^.\s]+(?:\.[^.\s]+)+)/iu.exec(label)?.[1] ?? "")
        .filter(Boolean),
    ),
  ];
  return { chipCount, chipDomains, urls };
}

async function main() {
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, "user", "main");
  initializeClientWorkspaceStorage(layout);
  const profiles = new ProfileRegistry(layout);
  const leases = new ProfileLeaseManager(profiles);
  const sessions = new PlaywrightBrowserSessionManager(profiles, config.browser);
  const lease = leases.acquire("gemini-user-profile", "gemini-citation-reextract", "reextractor");

  const paths = [];
  for await (const entry of glob(`${RUN_DIR.replaceAll("\\", "/")}/rows/row*-gemini-*.json`)) {
    paths.push(entry);
  }
  paths.sort((left, right) => Number(/row(\d+)/u.exec(left)[1]) - Number(/row(\d+)/u.exec(right)[1]));

  let session;
  const summary = [];
  try {
    session = await sessions.openSession({
      clientId: "user",
      workspaceId: "main",
      runId: "gemini-citation-reextract",
      profileId: "gemini-user-profile",
      profileLease: lease,
    });
    const page = await sessions.pageForSession(session.sessionId);

    for (const path of paths) {
      const evidence = JSON.parse(readFileSync(path, "utf8"));
      if (typeof evidence.durableUrl !== "string" || evidence.durableUrl === "") {
        log(`row ${evidence.row}: no durable url, skipped`);
        continue;
      }
      const { chipCount, chipDomains, urls } = await collectRowCitations(page, evidence.durableUrl);
      evidence.urls = urls;
      // Chips ARE a rendered citation surface, whether or not the target is
      // among them. Recording "no" here previously made every Gemini N look
      // like an answer that cited nothing at all.
      evidence.citations_rendered = chipCount > 0 ? "yes" : "no";
      evidence.geminiChipDomains = chipDomains;
      evidence.geminiChipCount = chipCount;
      writeFileSync(path, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
      log(
        `row ${String(evidence.row).padStart(2)} ${evidence.rowId.padEnd(4)} chips=${String(chipCount).padStart(2)} urls=${String(urls.length).padStart(2)}  domains: ${chipDomains.join(", ")}`,
      );
      summary.push({ row: evidence.row, chipCount, urls: urls.length, chipDomains });
    }
  } finally {
    if (session !== undefined) await session.close();
    lease.release();
    log("\nBrowser closed, lease released.");
  }

  writeFileSync(
    resolve(RUN_DIR, "gemini-reextraction.json"),
    `${JSON.stringify(summary, null, 2)}\n`,
    "utf8",
  );
}

main().catch((error) => {
  process.stderr.write(`${String(error?.stack ?? error)}\n`);
  process.exitCode = 1;
});
