/**
 * Read-only ChatGPT citation-pill structure diagnostic.
 *
 * `[data-testid='webpage-citation-pill']` resolves to a `<span>`, which carries
 * no `href`. Citation extraction reads `href` off the pill itself, so every
 * pill returned "no link", extraction reported UNKNOWN, and the completion
 * quorum could never see the citation state settle. This finds where the URL
 * actually lives so extraction can read it from the right node.
 *
 * Navigates and reads only; submits nothing, clicks nothing.
 *
 * Usage:  CHATGPT_DIAGNOSTIC_URL=<durable /c/ url> node scripts/diagnose-chatgpt-citations.mjs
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
const PROFILE_ID = "chatgpt-user-profile";
const RUN_ID = "chatgpt-citation-diagnostic";
const OUT = resolve("artifacts", "chatgpt-citation-diagnostic.json");
const TARGET = process.env.CHATGPT_DIAGNOSTIC_URL;

const log = (line) => process.stdout.write(`${line}\n`);

async function main() {
  if (!TARGET) throw new Error("CHATGPT_DIAGNOSTIC_URL is required");
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, CLIENT, WORKSPACE);
  initializeClientWorkspaceStorage(layout);
  const profiles = new ProfileRegistry(layout);
  const leases = new ProfileLeaseManager(profiles);
  const sessions = new PlaywrightBrowserSessionManager(profiles, config.browser);

  const lease = leases.acquire(PROFILE_ID, RUN_ID, "citation-diagnostic");
  let session;
  const report = { schemaVersion: "1", observedAt: new Date().toISOString(), target: TARGET };
  try {
    session = await sessions.openSession({
      clientId: CLIENT,
      workspaceId: WORKSPACE,
      runId: RUN_ID,
      profileId: PROFILE_ID,
      profileLease: lease,
    });
    const page = await sessions.pageForSession(session.sessionId);
    await page.goto(TARGET, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(8000);

    report.pills = await page.evaluate(() =>
      [...document.querySelectorAll("[data-testid='webpage-citation-pill']")].map((pill) => {
        const closestAnchor = pill.closest("a");
        const innerAnchors = [...pill.querySelectorAll("a")].map((a) => a.getAttribute("href"));
        // Walk outward a few levels, recording any anchor encountered.
        const ancestorAnchors = [];
        let node = pill.parentElement;
        for (let depth = 0; depth < 6 && node; depth += 1) {
          if (node.tagName.toLowerCase() === "a") {
            ancestorAnchors.push({ depth, href: node.getAttribute("href") });
          }
          node = node.parentElement;
        }
        return {
          text: (pill.textContent ?? "").trim().slice(0, 80),
          ownHref: pill.getAttribute("href"),
          closestAnchorHref: closestAnchor ? closestAnchor.getAttribute("href") : null,
          innerAnchors,
          ancestorAnchors,
          outerHtml: pill.outerHTML.slice(0, 400),
        };
      }),
    );

    // Every external anchor inside the answer, which is the other place a
    // citation URL can live.
    report.answerAnchors = await page.evaluate(() => {
      const answer = [...document.querySelectorAll("[data-message-author-role='assistant']")].at(-1);
      if (!answer) return [];
      return [...answer.querySelectorAll("a[href]")]
        .map((a) => ({
          href: a.getAttribute("href"),
          text: (a.textContent ?? "").trim().slice(0, 60),
        }))
        .slice(0, 40);
    });

    log(`Pills: ${report.pills.length}`);
    for (const pill of report.pills) {
      log(`  text=${JSON.stringify(pill.text)}`);
      log(`     ownHref=${JSON.stringify(pill.ownHref)} closestAnchor=${JSON.stringify(pill.closestAnchorHref)}`);
      log(`     innerAnchors=${JSON.stringify(pill.innerAnchors)} ancestorAnchors=${JSON.stringify(pill.ancestorAnchors)}`);
      log(`     html=${pill.outerHtml.slice(0, 220)}`);
    }
    log(`\nAnswer anchors (${report.answerAnchors.length}):`);
    for (const anchor of report.answerAnchors) {
      log(`   ${JSON.stringify(anchor.href)}  ${JSON.stringify(anchor.text)}`);
    }
  } finally {
    if (session !== undefined) await session.close().catch(() => undefined);
    lease.release();
    log("\nBrowser closed, lease released.");
  }

  mkdirSync(resolve("artifacts"), { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  log(`Written to ${OUT}`);
}

main().catch((error) => {
  process.stderr.write(`${error?.message ?? String(error)}\n`);
  process.exitCode = 1;
});
