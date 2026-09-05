/**
 * Read-only ChatGPT answer-side selector diagnostic.
 *
 * The home page cannot validate the answer, citation, generation or terminal
 * semantics -- none of them exist until a conversation has a response. Rather
 * than submit a prompt to create one, this opens a conversation that already
 * exists in the account's history, exactly as the Perplexity diagnostic does.
 *
 * Safety properties:
 *   - submits nothing and types nothing; it navigates and reads only;
 *   - opens an existing conversation, so no prompt is sent and no new
 *     conversation is created;
 *   - never touches sign-in, CAPTCHA, consent or any security control;
 *   - holds the exclusive profile lease and releases it in `finally`.
 *
 * Usage:  CHATGPT_DIAGNOSTIC_URL=<durable /c/ url> node scripts/diagnose-chatgpt-answer-dom.mjs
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
const RUN_ID = "chatgpt-answer-dom-diagnostic";
const OUT = resolve("artifacts", "chatgpt-answer-dom-diagnostic.json");

const TARGET =
  process.env.CHATGPT_DIAGNOSTIC_URL ??
  "https://chatgpt.com/c/6a8ff5e1-4e8c-83e8-a5c1-698076614af6";

const SELECTORS = [
  "[data-message-author-role='user']",
  "[data-message-author-role='assistant']",
  "[data-testid='webpage-citation-pill']",
  "button[data-testid*='copy']",
  "button[aria-label*='Copy']",
  "button[data-testid*='stop']",
  "button[aria-label*='Stop']",
  "[data-testid*='model']",
  "button[aria-label*='Model']",
  "#composer-submit-button",
  "button[data-testid='send-button']",
  "#prompt-textarea",
  "[role='alert']",
  "main",
];

const log = (line) => process.stdout.write(`${line}\n`);

async function main() {
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, CLIENT, WORKSPACE);
  initializeClientWorkspaceStorage(layout);
  const profiles = new ProfileRegistry(layout);
  const leases = new ProfileLeaseManager(profiles);
  const sessions = new PlaywrightBrowserSessionManager(profiles, config.browser);

  const lease = leases.acquire(PROFILE_ID, RUN_ID, "answer-dom-diagnostic");
  let session;
  const report = { schemaVersion: "1", observedAt: new Date().toISOString(), target: TARGET, selectors: [] };
  try {
    session = await sessions.openSession({
      clientId: CLIENT,
      workspaceId: WORKSPACE,
      runId: RUN_ID,
      profileId: PROFILE_ID,
      profileLease: lease,
    });
    const page = await sessions.pageForSession(session.sessionId);
    log(`Opening existing conversation: ${TARGET}`);
    await page.goto(TARGET, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(7000);
    report.url = page.url();

    for (const selector of SELECTORS) {
      const locator = page.locator(selector);
      const count = await locator.count();
      let visibleCount = 0;
      const matches = [];
      for (let index = 0; index < count; index += 1) {
        const nth = locator.nth(index);
        const visible = await nth.isVisible().catch(() => false);
        if (visible) visibleCount += 1;
        if (matches.length < 4) {
          const described = await nth
            .evaluate((element) => ({
              tag: element.tagName.toLowerCase(),
              role: element.getAttribute("role"),
              testId: element.getAttribute("data-testid"),
              ariaLabel: element.getAttribute("aria-label"),
              href: element.getAttribute("href"),
              text: (element.textContent ?? "").trim().replace(/\s+/gu, " ").slice(0, 90),
            }))
            .catch(() => null);
          matches.push({ index, visible, ...(described ?? {}) });
        }
      }
      report.selectors.push({ selector, count, visibleCount, matches });
      log(`  count=${String(count).padStart(3)} visible=${String(visibleCount).padStart(3)}  ${selector}`);
      for (const match of matches) {
        log(
          `        [${match.index}] vis=${match.visible} tag=${match.tag} role=${JSON.stringify(match.role)} testId=${JSON.stringify(match.testId)} aria=${JSON.stringify(match.ariaLabel)} href=${JSON.stringify(match.href)} text=${JSON.stringify(match.text)}`,
        );
      }
    }

    // Anything that looks like it names a model, anywhere on an answered page.
    report.modelMentions = await page.evaluate(() =>
      [...document.querySelectorAll("button, [role='button'], [data-testid]")]
        .map((element) => ({
          testId: element.getAttribute("data-testid"),
          ariaLabel: element.getAttribute("aria-label"),
          text: (element.textContent ?? "").trim().replace(/\s+/gu, " ").slice(0, 60),
        }))
        .filter((item) =>
          /gpt-?[0-9]|o[0-9]\b|model|auto\b|instant|thinking/iu.test(
            `${item.testId ?? ""} ${item.ariaLabel ?? ""} ${item.text ?? ""}`,
          ),
        )
        .slice(0, 30),
    );
    log(`\nModel mentions: ${JSON.stringify(report.modelMentions, null, 2)}`);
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
