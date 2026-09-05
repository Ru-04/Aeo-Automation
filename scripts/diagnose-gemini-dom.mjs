/**
 * Read-only Gemini DOM diagnostic.
 *
 * The Gemini selector map is `gemini-phase4-v1` and predates the ChatGPT
 * manifest that turned out to be badly stale two days after it was validated --
 * including two selectors that matched an empty live region and reported a
 * security challenge on every healthy page. Gemini's selectors get the same
 * scrutiny before any of them is trusted to drive a submission.
 *
 * Safety properties:
 *   - submits nothing and types nothing; it navigates and reads only;
 *   - reads an existing conversation from history for the answer-side
 *     semantics, so no prompt is sent and no conversation is created;
 *   - never touches sign-in, consent or any security control;
 *   - holds the exclusive profile lease and releases it in `finally`;
 *   - closes the browser before releasing the lease.
 *
 * Usage:  node scripts/diagnose-gemini-dom.mjs
 *         GEMINI_DIAGNOSTIC_URL=<durable /app/ url> node scripts/diagnose-gemini-dom.mjs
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
const RUN_ID = "gemini-dom-diagnostic";
const OUT = resolve("artifacts", "gemini-dom-diagnostic.json");
const HOME = "https://gemini.google.com/app";
const TARGET = process.env.GEMINI_DIAGNOSTIC_URL;

/** Current manifest entries, so the report says which still hold. */
const SELECTORS = [
  ["composer", "rich-textarea [contenteditable='true'], textarea[aria-label*='prompt' i]"],
  ["composer.contenteditable", "[contenteditable='true']"],
  ["submit", "button[aria-label*='Send message' i], button[aria-label*='Submit' i]"],
  ["submit.mat", "button[mattooltip*='Send' i], button[aria-label*='Send' i]"],
  ["userTurn", "user-query, [data-test-id='user-query']"],
  ["answer", "model-response, [data-test-id='model-response']"],
  ["stop", "button[aria-label*='Stop response' i]"],
  ["stop.any", "button[aria-label*='Stop' i]"],
  ["citation", "model-response a[href^='http'], [data-test-id='model-response'] a[href^='http']"],
  ["sources.button", "[data-test-id='sources-button'], button[aria-label*='source' i]"],
  ["login", "a[href*='accounts.google.com']"],
  ["newChat", "a[href='/app'], button[aria-label*='New chat' i]"],
  ["newChat.testid", "[data-test-id='new-chat-button']"],
  ["sidePanel", "mat-sidenav"],
  ["chatHistory", ".chat-history"],
  ["conversationLink", "a[href^='/app/']"],
  ["terminal.copy", "button[aria-label*='Copy' i], [data-test-id='copy-button']"],
  ["alert", "[role='alert']"],
  ["accountButton", "a[aria-label*='Google Account' i], img[alt*='Account' i]"],
];

const log = (line) => process.stdout.write(`${line}\n`);

/**
 * Strips account identifiers before anything is logged or written.
 *
 * This is a selector diagnostic. The signed-in Gemini account control carries
 * the operator's name and email address in its aria-label, and an earlier
 * version recorded both into the artifact and the console.
 */
function redactIdentifiers(described) {
  const scrub = (value) => {
    if (typeof value !== "string" || value === "") return value;
    const collapsed = value.includes("Google Account:") ? "Google Account: [redacted]" : value;
    return collapsed
      .split(" ")
      .map((token) => (token.includes("@") && token.includes(".") ? "[redacted-email]" : token))
      .join(" ");
  };
  return {
    ...described,
    ...(described.ariaLabel === undefined ? {} : { ariaLabel: scrub(described.ariaLabel) }),
    ...(described.text === undefined ? {} : { text: scrub(described.text) }),
  };
}

async function describe(page, label, selector) {
  const locator = page.locator(selector);
  const count = await locator.count();
  let visible = 0;
  const matches = [];
  for (let index = 0; index < count; index += 1) {
    const nth = locator.nth(index);
    const isVisible = await nth.isVisible().catch(() => false);
    if (isVisible) visible += 1;
    if (matches.length < 3) {
      const described = await nth
        .evaluate((element) => ({
          tag: element.tagName.toLowerCase(),
          role: element.getAttribute("role"),
          testId: element.getAttribute("data-test-id") ?? element.getAttribute("data-testid"),
          ariaLabel: element.getAttribute("aria-label"),
          href: element.getAttribute("href"),
          // Truncated hard: this is a selector diagnostic, not a content dump.
          text: (element.textContent ?? "").trim().replace(/\s+/gu, " ").slice(0, 60),
        }))
        .catch(() => null);
      matches.push({ index, visible: isVisible, ...redactIdentifiers(described ?? {}) });
    }
  }
  log(`  count=${String(count).padStart(3)} visible=${String(visible).padStart(3)}  ${label}`);
  for (const match of matches) {
    log(
      `        [${match.index}] vis=${match.visible} tag=${match.tag} role=${JSON.stringify(match.role)} testId=${JSON.stringify(match.testId)} aria=${JSON.stringify(match.ariaLabel)} href=${JSON.stringify(match.href)} text=${JSON.stringify(match.text)}`,
    );
  }
  return { label, selector, count, visible, matches };
}

async function main() {
  const config = defaultRuntimeConfig();
  const layout = resolveClientWorkspaceStorage(config, CLIENT, WORKSPACE);
  initializeClientWorkspaceStorage(layout);
  const profiles = new ProfileRegistry(layout);
  const leases = new ProfileLeaseManager(profiles);
  const sessions = new PlaywrightBrowserSessionManager(profiles, config.browser);

  const lease = leases.acquire(PROFILE_ID, RUN_ID, "gemini-dom-diagnostic");
  let session;
  const report = { schemaVersion: "1", observedAt: new Date().toISOString(), pages: [] };
  try {
    session = await sessions.openSession({
      clientId: CLIENT,
      workspaceId: WORKSPACE,
      runId: RUN_ID,
      profileId: PROFILE_ID,
      profileLease: lease,
    });
    const page = await sessions.pageForSession(session.sessionId);

    log(`Opening ${HOME} (no submission) ...`);
    await page.goto(HOME, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(9000);
    const home = { url: page.url(), title: await page.title(), selectors: [] };
    log(`\nURL: ${home.url}`);
    for (const [label, selector] of SELECTORS) {
      home.selectors.push(await describe(page, label, selector));
    }
    // Conversation links, to pick a read-only answer page and to size history.
    home.conversationLinks = await page.evaluate(() =>
      [...document.querySelectorAll("a[href^='/app/']")]
        .map((a) => a.getAttribute("href"))
        .filter((href) => href !== null)
        .slice(0, 10),
    );
    log(`\nconversation links: ${JSON.stringify(home.conversationLinks)}`);
    report.pages.push(home);

    const answerUrl =
      TARGET ??
      (home.conversationLinks.length > 0
        ? `https://gemini.google.com${home.conversationLinks[0]}`
        : undefined);
    if (answerUrl !== undefined) {
      log(`\nOpening existing conversation: ${answerUrl}`);
      await page.goto(answerUrl, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(9000);
      const answer = { url: page.url(), selectors: [] };
      log(`URL: ${answer.url}`);
      for (const [label, selector] of SELECTORS) {
        answer.selectors.push(await describe(page, label, selector));
      }
      answer.durableUrlShape = answer.url;
      report.pages.push(answer);
    } else {
      log("\nNo existing conversation available; answer-side semantics not observed.");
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
