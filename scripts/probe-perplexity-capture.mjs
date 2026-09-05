/**
 * Read-only Perplexity capture probe.
 *
 * Runs the capture-layout transaction and screenshot validation against an
 * EXISTING conversation, so the layout can be corrected without submitting a
 * prompt. Every earlier iteration cost a duplicate thread; this costs none.
 *
 * Submits nothing and types nothing. It does mutate inline styles, exactly as a
 * real capture does, and restores them through the same transaction handle.
 *
 * Usage:  node scripts/probe-perplexity-capture.mjs <thread-url>
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { PerplexityCaptureLayoutCapability } from "../.build/src/browser/adapters/perplexity/capture-layout.js";
import { PlaywrightPerplexityPageResolver } from "../.build/src/browser/adapters/perplexity/playwright-page-resolver.js";
import { createPerplexitySelectorRegistry } from "../.build/src/browser/adapters/perplexity/selectors.js";
import { resolveAll, resolveOne, resolveUserTurns } from "../.build/src/browser/adapters/perplexity/helpers.js";
import { PlaywrightBrowserSessionManager } from "../.build/src/browser/playwright-session-manager.js";
import { defaultRuntimeConfig } from "../.build/src/config/runtime-config.js";
import { validateScreenshotEvidence } from "../.build/src/evidence/screenshot-evidence.js";
import { ProfileLeaseManager } from "../.build/src/infrastructure/profile-lease-manager.js";
import { ProfileRegistry } from "../.build/src/persistence/profile-registry.js";
import {
  initializeClientWorkspaceStorage,
  resolveClientWorkspaceStorage,
} from "../.build/src/persistence/storage-layout.js";

const url = process.argv[2];
if (url === undefined || !url.startsWith("https://www.perplexity.ai/search/")) {
  process.stdout.write("Usage: node scripts/probe-perplexity-capture.mjs <thread-url>\n");
  process.exit(2);
}
const log = (line) => process.stdout.write(`${line}\n`);

async function main() {
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, "user", "main");
  initializeClientWorkspaceStorage(layout);
  const profiles = new ProfileRegistry(layout);
  const leases = new ProfileLeaseManager(profiles);
  const sessions = new PlaywrightBrowserSessionManager(profiles, config.browser);
  const selectors = createPerplexitySelectorRegistry();
  const capture = new PerplexityCaptureLayoutCapability(selectors);

  const lease = leases.acquire("perplexity-profile", "perplexity-capture-probe", "probe");
  let session;
  const directory = mkdtempSync(join(tmpdir(), "perplexity-capture-probe-"));
  try {
    session = await sessions.openSession({
      clientId: "user",
      workspaceId: "main",
      runId: "perplexity-capture-probe",
      profileId: "perplexity-profile",
      profileLease: lease,
    });
    const pages = new PlaywrightPerplexityPageResolver(sessions);
    const page = await pages.resolve(session.sessionId);
    await page.goto(url);
    await page.wait(6000);
    await page.reload();
    await page.wait(4000);

    const before = await page.documentScrollHeight();
    const preparation = await capture.prepareForCapture(page);
    let report;
    let after;
    try {
      after = await page.documentScrollHeight();
      const viewportHeight = await page.viewportHeight();
      const scroller = await resolveOne(selectors, page, "conversation.scroller");
      const measured = (await scroller?.scrollHeight()) ?? after;
      const turns = (await resolveUserTurns(selectors, page)) ?? [];
      const answers = (await resolveAll(selectors, page, "answer.container")) ?? [];
      const promptBox = await turns.at(-1)?.bounds();
      const answerBox = await answers.at(-1)?.bounds();
      const file = join(directory, "probe.png");
      await page.wait(700);
      await page.screenshot(file);
      report = validateScreenshotEvidence(
        file,
        { viewportHeight, measuredConversationHeight: measured },
        [
          { name: "prompt-visible", passed: promptBox !== undefined && promptBox.documentTop >= 0, note: "" },
          { name: "answer-start-visible", passed: answerBox !== undefined && answerBox.documentTop >= 0, note: "" },
          {
            name: "answer-end-visible",
            passed: answerBox !== undefined && answerBox.documentTop + answerBox.height <= after + 2,
            note: "",
          },
        ],
      );
      log(`document height before release: ${before}`);
      log(`document height after release:  ${after}`);
      log(`conversation scrollHeight:      ${measured}`);
      log(`viewport:                       ${viewportHeight}`);
    } finally {
      const verification = await preparation.restore();
      log(`\nrestored: ${verification.restored} failures: ${JSON.stringify(verification.failures)}`);
    }
    log(`\nvalid: ${report?.valid}`);
    for (const c of report?.checks ?? []) log(`  ${c.passed ? "PASS" : "FAIL"}  ${c.name}: ${c.note}`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
    if (session !== undefined) await session.close().catch(() => undefined);
    lease.release();
    log("\nBrowser closed, lease released.");
  }
}
main().catch((e) => {
  process.stderr.write(`${e?.message ?? String(e)}\n`);
  process.exitCode = 1;
});
