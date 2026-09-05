/**
 * Read-only probe for Perplexity's terminal affordance.
 *
 * The completion quorum requires `terminalAffordancePresent`, sourced from the
 * `terminal.copy` selector `main button[aria-label='Copy']`. That selector is
 * ABSENT even on a fully settled thread carrying 33 sources and 16 inline
 * citations, so ANSWER_STABLE can never reach COMPLETE and every run times out.
 *
 * Lists the visible controls on a completed answer so the real affordance is
 * observed rather than guessed. Navigates and reads only: types nothing,
 * submits nothing, clicks nothing.
 *
 * Usage:  node scripts/probe-perplexity-terminal.mjs <thread-url>
 */

import { defaultRuntimeConfig } from "../.build/src/config/runtime-config.js";
import { PlaywrightBrowserSessionManager } from "../.build/src/browser/playwright-session-manager.js";
import { ProfileLeaseManager } from "../.build/src/infrastructure/profile-lease-manager.js";
import { ProfileRegistry } from "../.build/src/persistence/profile-registry.js";
import {
  initializeClientWorkspaceStorage,
  resolveClientWorkspaceStorage,
} from "../.build/src/persistence/storage-layout.js";

const url = process.argv[2];
if (url === undefined || !url.startsWith("https://www.perplexity.ai/search/")) {
  process.stdout.write("Usage: node scripts/probe-perplexity-terminal.mjs <https://www.perplexity.ai/search/...>\n");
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
  const lease = leases.acquire("perplexity-profile", "perplexity-terminal-probe", "probe");
  let session;
  try {
    session = await sessions.openSession({
      clientId: "user",
      workspaceId: "main",
      runId: "perplexity-terminal-probe",
      profileId: "perplexity-profile",
      profileLease: lease,
    });
    const page = await sessions.pageForSession(session.sessionId);
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(9000);

    const controls = await page.evaluate(() => {
      const main = document.querySelector("main");
      if (!(main instanceof HTMLElement)) return [];
      return [...main.querySelectorAll("button, [role='button']")]
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        })
        .map((el) => ({
          tag: el.tagName.toLowerCase(),
          ariaLabel: el.getAttribute("aria-label"),
          testId: el.getAttribute("data-testid"),
          title: el.getAttribute("title"),
          text: (el.textContent ?? "").trim().replace(/\s+/gu, " ").slice(0, 40),
        }))
        .filter((c) => c.ariaLabel || c.testId || c.title || c.text);
    });

    log(`URL: ${page.url()}`);
    log(`\nVisible controls inside <main>: ${controls.length}\n`);
    for (const c of controls) {
      log(`  aria=${JSON.stringify(c.ariaLabel)} testId=${JSON.stringify(c.testId)} title=${JSON.stringify(c.title)} text=${JSON.stringify(c.text)}`);
    }
    const copyish = controls.filter((c) =>
      `${c.ariaLabel ?? ""} ${c.testId ?? ""} ${c.title ?? ""} ${c.text}`.toLowerCase().includes("copy"),
    );
    log(`\nCopy-like controls: ${copyish.length}`);
    for (const c of copyish) log(`  ${JSON.stringify(c)}`);
  } finally {
    if (session !== undefined) await session.close().catch(() => undefined);
    lease.release();
    log("\nBrowser closed, lease released.");
  }
}
main().catch((e) => {
  process.stderr.write(`${e?.message ?? String(e)}\n`);
  process.exitCode = 1;
});
