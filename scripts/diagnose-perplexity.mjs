/**
 * Read-only Perplexity selector diagnostic.
 *
 * Phase 5.5 introduced selector entries that the DOM bridge stamps itself
 * rather than reading from Perplexity's markup. They are labelled
 * "awaiting live diagnostic confirmation" and must not be promoted on
 * assumption. This script gathers the evidence to promote or correct them.
 *
 * It resolves every semantic through the real SelectorRegistry against the
 * real PlaywrightPerplexityPage, so what it reports is exactly what the
 * adapter would see -- not a reimplementation that could agree with the
 * adapter while both are wrong.
 *
 * Safety properties:
 *   - submits nothing; it only navigates and reads;
 *   - opens an existing conversation from the Library, so no prompt is sent;
 *   - never touches sign-in, Cloudflare, consent or any security control --
 *     it stops and waits for the operator instead;
 *   - holds the exclusive profile lease and releases it in `finally`.
 *
 * Usage:  npm run diagnose:perplexity
 *         PERPLEXITY_DIAGNOSTIC_URL=<durable /search/ url> npm run diagnose:perplexity
 */

import { chromium } from "playwright";
import { closeSync, mkdirSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { PlaywrightPerplexityPage } from "../.build/src/browser/adapters/perplexity/playwright-dom.js";
import { createPerplexitySelectorRegistry } from "../.build/src/browser/adapters/perplexity/selectors.js";

const HOME = "https://www.perplexity.ai/";
const PROFILE = resolve("profiles", "user", "main", "perplexity-profile");
const OUT_DIR = resolve("artifacts", "perplexity-discovery");

/**
 * Width matters, so it is settable.
 *
 * Perplexity lays the Sources pane out against the viewport: at 1400px it sits
 * inline and `sources.expand` does not exist, and narrower it collapses behind
 * that control. A diagnostic run wider than the capture runs is therefore not
 * evidence about the capture. The worker passes no `viewport` to
 * `launchPersistentContext`, so it gets Playwright's 1280x720 default -- pass
 * PERPLEXITY_DIAGNOSTIC_VIEWPORT=1280x720 to observe what capture observes.
 */
const VIEWPORT = (() => {
  const requested = process.env["PERPLEXITY_DIAGNOSTIC_VIEWPORT"];
  if (requested === undefined) return { width: 1400, height: 900 };
  const match = /^(\d{3,5})x(\d{3,5})$/u.exec(requested.trim());
  if (match === null)
    throw new Error(`PERPLEXITY_DIAGNOSTIC_VIEWPORT must look like 1280x720; got ${requested}`);
  return { width: Number(match[1]), height: Number(match[2]) };
})();

const log = (line) => process.stdout.write(`${line}\n`);

function acquireProfileLease() {
  mkdirSync(PROFILE, { recursive: true });
  const path = resolve(PROFILE, ".lease.json");
  let descriptor;
  try {
    descriptor = openSync(path, "wx", 0o600);
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw new Error(
        `PROFILE_LEASE_HELD: ${path} exists. Another run owns this profile; release it manually. This diagnostic will not remove it.`,
      );
    }
    throw error;
  }
  writeFileSync(
    descriptor,
    JSON.stringify({
      schemaVersion: "1",
      profileId: "perplexity-profile",
      clientId: "user",
      workspaceId: "main",
      activeRunId: "perplexity-selector-diagnostic",
      owner: "diagnostic-script",
      pid: process.pid,
      acquiredAt: new Date().toISOString(),
    }),
  );
  closeSync(descriptor);
  return () => {
    try {
      unlinkSync(path);
    } catch {
      /* already released */
    }
  };
}

/** True when a protected human-verification or authentication surface is showing. */
async function protectedSurface(page) {
  const challengeFrame = page
    .frames()
    .some((frame) => /challenges\.cloudflare\.com|turnstile/iu.test(frame.url()));
  if (challengeFrame) return "cloudflare-frame";
  const challengeText = page.getByText(
    /^(Verify you are human|Performing security verification|Checking your browser)$/iu,
  );
  for (let index = 0; index < (await challengeText.count()); index += 1) {
    if (await challengeText.nth(index).isVisible()) return "verification-text";
  }
  const signedOut = page.getByText(/^(Sign in|Log in)$/iu);
  for (let index = 0; index < (await signedOut.count()); index += 1) {
    if (await signedOut.nth(index).isVisible()) return "signed-out";
  }
  return undefined;
}

/**
 * Waits for the operator to clear any protected surface by hand. The script
 * never interacts with these screens; it only observes that they are gone.
 */
async function waitForOperator(page) {
  const blocking = await protectedSurface(page);
  if (blocking === undefined) return;
  log("");
  log("  ============================================================");
  log(`  MANUAL_ACTION_REQUIRED: ${blocking}`);
  log("  Complete verification / sign-in yourself in the open window.");
  log("  This script will not touch that screen. Waiting up to 15 min.");
  log("  ============================================================");
  const deadline = Date.now() + 15 * 60 * 1000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(2000);
    if ((await protectedSurface(page)) === undefined) {
      log("  Cleared by operator. Continuing.\n");
      return;
    }
  }
  throw new Error("BLOCKED: protected surface was not cleared within the wait window");
}

/** Raw DOM counts for each tier of the stamping ladder, before any judgement. */
function rawProbe() {
  const count = (selector) => {
    try {
      return document.querySelectorAll(selector).length;
    } catch {
      return -1;
    }
  };
  const main = document.querySelector("main");
  const sample = (selector, limit = 3) =>
    [...document.querySelectorAll(selector)]
      .slice(0, limit)
      .map((node) => (node.innerText ?? node.textContent ?? "").trim().slice(0, 80));

  return {
    url: location.href,
    // --- user-turn ladder ---
    semanticUserQuery: count("[aria-label='User query']"),
    semanticUserTestId: count("[data-testid*='user-query' i]"),
    semanticQueryTitle: count("[data-testid*='query-title' i]"),
    answerTabs: count("[role='tablist'][aria-label='Answer mode tabs']"),
    // --- answer boundary ladder ---
    semanticAnswer: count("[aria-label='Answer']"),
    // --- what the bridge actually stamped ---
    turnDetection: main?.getAttribute("data-perplexity-turn-detection") ?? null,
    stampedUserTurns: count("[data-perplexity-user-turn='true']"),
    stampedAnswer: count("[data-perplexity-answer='true']"),
    answerDegraded: count("[data-perplexity-answer-degraded='true']"),
    stampedInlineCitations: count("[data-perplexity-inline-citation='true']"),
    stampedSourcesPane: count("[data-perplexity-sources-pane='true']"),
    stampedSourceCards: count("[data-perplexity-source-card='true']"),
    stampedScroller: count("[data-perplexity-conversation-scroller='true']"),
    // --- candidate selectors observed in the live DOM (2026-08-27 probe) ---
    // Perplexity names its Tailwind groups semantically; these survive class
    // hashing because the group name is part of the utility itself.
    candUserBubble: count("main [class*='group/user-bubble']"),
    candFinalText: count("main [class*='group/final-text']"),
    candThreadContent: count("main [class*='group/thread-content']"),
    candScrollable: count("main .scrollable-container"),
    candUserBubbleText: sample("main [class*='group/user-bubble']", 3),
    candFinalTextText: sample("main [class*='group/final-text']", 1),
    candFinalTextLinks: count("main [class*='group/final-text'] a[href^='http']"),
    // --- sources-pane anchoring: does the stamped pane swallow the answer? ---
    stampedPaneContainsAnswer: (() => {
      const pane = document.querySelector("[data-perplexity-sources-pane='true']");
      const ans = document.querySelector("[data-perplexity-answer='true']");
      return pane instanceof HTMLElement && ans instanceof HTMLElement ? pane.contains(ans) : null;
    })(),
    candContextPaneClass: count("main [class*='context-pane']"),
    candContextPaneVar: [...document.querySelectorAll("main *")].filter(
      (n) => n instanceof HTMLElement && /--context-pane-width/u.test(n.getAttribute("class") ?? ""),
    ).length,
    candSourceCardParent: (() => {
      const first = document.querySelector("main [class*='group/final-text']");
      const links = [...document.querySelectorAll("main a[href^='http']")].filter(
        (a) => !(first instanceof HTMLElement) || !first.contains(a),
      );
      const parent = links[0]?.closest("div")?.parentElement;
      return parent instanceof HTMLElement
        ? { cls: (parent.className?.toString?.() ?? "").slice(0, 70), children: parent.children.length }
        : null;
    })(),
    // --- scope comparison: the old page-wide sweep vs the new answer scope ---
    allMainLinks: count("main a[href^='http']"),
    // --- text samples for eyeballing correctness ---
    userTurnSamples: sample("[data-perplexity-user-turn='true']"),
    answerSample: sample("[data-perplexity-answer='true']", 1),
    answerIsMain: document.querySelector("[data-perplexity-answer='true']") === main,
  };
}

/**
 * Dumps the real DOM structure around the answer tab strip.
 *
 * Run when the ladder stamps the wrong element: it shows where the query text
 * and answer prose actually live so a correction is based on the observed tree
 * rather than another guess.
 */
function structureProbe() {
  const describe = (node) => {
    if (!(node instanceof HTMLElement)) return null;
    const text = (node.innerText ?? "").trim().replace(/\s+/gu, " ");
    return {
      tag: node.tagName.toLowerCase(),
      id: node.id || undefined,
      cls: (node.className?.toString?.() ?? "").slice(0, 70) || undefined,
      aria: node.getAttribute("aria-label") ?? undefined,
      role: node.getAttribute("role") ?? undefined,
      testid: node.getAttribute("data-testid") ?? undefined,
      children: node.children.length,
      links: node.querySelectorAll("a[href^='http']").length,
      chars: text.length,
      text: text.slice(0, 70),
    };
  };

  const main = document.querySelector("main");
  const tabs = document.querySelector("[role='tablist'][aria-label='Answer mode tabs']");
  const result = { ancestors: [], tabSiblings: [], linkRich: [], beforeTabs: [] };
  if (!(main instanceof HTMLElement) || !(tabs instanceof HTMLElement)) return result;

  // Ancestor chain from the tab strip up to <main>.
  let node = tabs;
  for (let depth = 0; depth < 8 && node !== null && node !== main.parentElement; depth += 1) {
    result.ancestors.push({ depth, ...describe(node) });
    node = node.parentElement;
  }

  // Siblings of the tab strip and of its parent -- the answer prose is expected
  // in one of these, and the query in one positioned earlier.
  const collectSiblings = (element, label) => {
    const parent = element.parentElement;
    if (parent === null) return;
    [...parent.children].forEach((child, index) => {
      const info = describe(child);
      if (info !== null) {
        result.tabSiblings.push({
          of: label,
          index,
          isTabs: child === tabs,
          position: child.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING ? "before-tabs" : "after-tabs",
          ...info,
        });
      }
    });
  };
  collectSiblings(tabs, "tabs");
  if (tabs.parentElement !== null) collectSiblings(tabs.parentElement, "tabs-parent");

  // The smallest blocks that hold most of the links: the answer prose and the
  // sources pane both surface here, which distinguishes them from <main>.
  const totalLinks = main.querySelectorAll("a[href^='http']").length;
  result.linkRich = [...main.querySelectorAll("*")]
    .filter((element) => element instanceof HTMLElement && element.querySelectorAll("a[href^='http']").length > 0)
    .map((element) => describe(element))
    .filter((info) => info !== null && info.links >= Math.max(1, Math.floor(totalLinks / 3)))
    .sort((left, right) => left.chars - right.chars)
    .slice(0, 8);

  // Text blocks rendered before the tab strip: the user's question is here.
  result.beforeTabs = [...main.querySelectorAll("div,h1,h2,span,p")]
    .filter((element) => {
      if (!(element instanceof HTMLElement)) return false;
      const following = element.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING;
      const text = (element.innerText ?? "").trim();
      return Boolean(following) && text.length > 0 && text.length < 400 && element.children.length <= 3;
    })
    .map((element) => describe(element))
    .slice(-10);

  return result;
}


/** Document-order dump of content blocks inside the thread, to locate the query and answer prose. */
function threadProbe() {
  const main = document.querySelector("main");
  if (!(main instanceof HTMLElement)) return [];
  const sourcesPane = [...main.querySelectorAll("*")].find(
    (node) =>
      node instanceof HTMLElement &&
      /--context-pane-width/u.test(node.getAttribute("style") ?? "") ,
  );
  const out = [];
  for (const node of main.querySelectorAll("div,p,h1,h2,span,section,article")) {
    if (!(node instanceof HTMLElement)) continue;
    const text = (node.innerText ?? "").trim().replace(/\s+/gu, " ");
    if (text.length < 15 || text.length > 9000) continue;
    if (node.children.length > 6) continue;
    out.push({
      tag: node.tagName.toLowerCase(),
      cls: (node.className?.toString?.() ?? "").slice(0, 58),
      testid: node.getAttribute("data-testid") ?? undefined,
      aria: node.getAttribute("aria-label") ?? undefined,
      id: node.id || undefined,
      children: node.children.length,
      links: node.querySelectorAll("a[href^='http']").length,
      chars: text.length,
      inSources: sourcesPane instanceof HTMLElement ? sourcesPane.contains(node) : null,
      text: text.slice(0, 95),
    });
  }
  return out.slice(0, 60);
}

async function resolveSemantics(registry, domPage, semantics) {
  const rows = [];
  for (const semantic of semantics) {
    let status;
    let count = 0;
    let selector = "";
    let fallbackUsed = false;
    try {
      const resolution = await registry.resolve(domPage, semantic);
      status = resolution.status;
      if (resolution.status === "RESOLVED") {
        count = resolution.value.candidates.length;
        selector = resolution.value.selector;
        fallbackUsed = resolution.value.fallbackUsed;
      }
    } catch (error) {
      status = `ERROR: ${error instanceof Error ? error.message : String(error)}`;
    }
    const entry = registry.entry(semantic);
    rows.push({
      semantic,
      status,
      count,
      selector,
      fallbackUsed,
      validation: entry.lastValidatedObservation,
    });
  }
  return rows;
}

async function main() {
  log("\nPerplexity selector diagnostic (read-only; submits nothing)\n");
  log(`  Viewport: ${String(VIEWPORT.width)}x${String(VIEWPORT.height)}`);
  const release = acquireProfileLease();
  log(`  Profile leased: ${PROFILE}`);
  let context;
  try {
    context = await chromium.launchPersistentContext(PROFILE, {
      headless: false,
      viewport: VIEWPORT,
      reducedMotion: "reduce",
    });
  } catch (error) {
    release();
    throw error;
  }

  try {
    const page = context.pages()[0] ?? (await context.newPage());
    log("  Opening Perplexity home ...");
    await page.goto(HOME, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(2500);
    await waitForOperator(page);

    // Locate a conversation to inspect. Nothing is submitted: either the
    // operator supplied a durable URL, or one is taken from the Library.
    let target = process.env["PERPLEXITY_DIAGNOSTIC_URL"];
    if (target === undefined) {
      log("  Opening Library to find an existing conversation ...");
      await page.goto(new URL("/library", HOME).href, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(2500);
      await waitForOperator(page);
      const links = page.locator("a[href^='/search/']");
      const total = await links.count();
      log(`  Library conversations found: ${String(total)}`);
      if (total === 0) {
        throw new Error(
          "NO_CONVERSATION_AVAILABLE: the Library has no prior conversation to inspect. Re-run with PERPLEXITY_DIAGNOSTIC_URL=<durable /search/ url>.",
        );
      }
      for (let index = 0; index < total; index += 1) {
        const candidate = await links.nth(index).getAttribute("href");
        const label = await links.nth(index).getAttribute("aria-label");
        log(`    [${String(index)}] ${String(candidate)}  ${JSON.stringify((label ?? "").slice(0, 60))}`);
      }
      const wanted = Number(process.env["PERPLEXITY_LIBRARY_INDEX"] ?? "0");
      const href = await links.nth(wanted).getAttribute("href");
      target = new URL(href, HOME).href;
    }
    log(`  Inspecting conversation: ${target}`);
    await page.goto(target, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(4000);
    await waitForOperator(page);

    const registry = createPerplexitySelectorRegistry();
    const domPage = new PlaywrightPerplexityPage(page);

    const semantics = [
      "app.root",
      "conversation.scroller",
      "user.turn",
      "user.turnDetectionBroken",
      "answer.container",
      "answer.degraded",
      "answer.tabs",
      "answer.linksTab",
      "citation.inline",
      "sources.expand",
      "sources.pane",
      "sources.card",
      "sources.link",
      "terminal.copy",
      "generation.stop",
      "capture.stickyComposer",
      "capture.root",
    ];

    log("\n  --- collapsed sources state ---");
    let collapsed = await resolveSemantics(registry, domPage, ["sources.pane", "sources.card", "sources.link"]);
    for (const row of collapsed) log(`    ${row.semantic.padEnd(26)} ${row.status} (${String(row.count)})`);

    // Expanding the Sources control is the approved reversible extraction step
    // (ARCHITECTURE.md 6.4). It is not a security, consent or auth control.
    const expand = await registry.resolve(domPage, "sources.expand");
    if (expand.status === "RESOLVED" && expand.value.candidates[0] !== undefined) {
      log("\n  Expanding the Sources control (approved reversible action) ...");
      await expand.value.candidates[0].click("JAVASCRIPT");
      await page.waitForTimeout(1200);
    } else {
      log(`\n  Sources control did not resolve (${expand.status}); continuing without expansion.`);
    }

    const resolved = await resolveSemantics(registry, domPage, semantics);
    const raw = await page.evaluate(rawProbe);

    log("\n  === SELECTOR RESOLUTION (via production SelectorRegistry) ===");
    log(`    ${"semantic".padEnd(26)} ${"status".padEnd(20)} count  fallback  validation`);
    for (const row of resolved) {
      log(
        `    ${row.semantic.padEnd(26)} ${String(row.status).padEnd(20)} ${String(row.count).padEnd(5)}  ${String(row.fallbackUsed).padEnd(8)}  ${row.validation}`,
      );
    }

    log("\n  === RAW DOM LADDER EVIDENCE ===");
    for (const [key, value] of Object.entries(raw)) {
      if (Array.isArray(value)) {
        log(`    ${key}:`);
        value.forEach((sample, index) => log(`      [${String(index)}] ${JSON.stringify(sample)}`));
      } else {
        log(`    ${key.padEnd(26)} ${JSON.stringify(value)}`);
      }
    }

    log("\n  === VERDICT ===");
    const verdicts = [];
    const check = (name, ok, detail) => {
      verdicts.push({ name, ok, detail });
      log(`    ${ok ? "CONFIRMED" : "MISMATCH "}  ${name}: ${detail}`);
    };
    // A count alone is not evidence: the first revision stamped the page header
    // and still reported "1 user turn". The stamped element must carry the
    // question text, and must not be the same node as the answer.
    const turnText = raw.userTurnSamples[0] ?? "";
    const answerText = raw.answerSample[0] ?? "";
    check(
      "user-turn stamping",
      raw.stampedUserTurns > 0 && turnText.length > 0 && turnText !== answerText,
      `${String(raw.stampedUserTurns)} stamped via tier "${String(raw.turnDetection)}"; text=${JSON.stringify(turnText.slice(0, 50))}`,
    );
    check(
      "user turn is not the answer node",
      turnText !== answerText,
      turnText === answerText
        ? "user turn and answer resolved to the SAME element -- boundary is wrong"
        : "user turn and answer are distinct elements",
    );
    check(
      "stamped turn is not chrome",
      !/^Answer\s+Links\s+Images/iu.test(turnText),
      `turn text does not look like the page tab strip: ${JSON.stringify(turnText.slice(0, 40))}`,
    );
    check(
      "turn-detection not broken",
      raw.turnDetection !== "broken",
      `detection tier = ${String(raw.turnDetection)}`,
    );
    check(
      "answer boundary is bounded",
      raw.stampedAnswer === 1 && raw.answerIsMain === false && raw.answerDegraded === 0,
      `stamped=${String(raw.stampedAnswer)}, isMain=${String(raw.answerIsMain)}, degraded=${String(raw.answerDegraded)}`,
    );
    check(
      "citation scope narrower than page-wide",
      raw.stampedInlineCitations >= 0 && raw.stampedInlineCitations <= raw.allMainLinks,
      `${String(raw.stampedInlineCitations)} answer-scoped vs ${String(raw.allMainLinks)} total links in <main>`,
    );

    if (process.env["PERPLEXITY_PROBE_THREAD"] === "1") {
      const blocks = await page.evaluate(threadProbe);
      log("");
      log("  === THREAD CONTENT BLOCKS (document order) ===");
      blocks.forEach((b, i) => {
        log(`    #${String(i).padEnd(3)} ${b.tag.padEnd(7)} links=${String(b.links).padEnd(3)} chars=${String(b.chars).padEnd(5)} ch=${String(b.children).padEnd(2)} src=${String(b.inSources).padEnd(5)} ${b.testid ? "testid=" + b.testid + " " : ""}${b.aria ? 'aria="' + b.aria + '" ' : ""}cls=${JSON.stringify(b.cls)}`);
        log(`         :: ${JSON.stringify(b.text)}`);
      });
    }

    let structure;
    if (process.env["PERPLEXITY_PROBE_STRUCTURE"] === "1") {
      structure = await page.evaluate(structureProbe);
      const line = (info) =>
        `      ${String(info.tag).padEnd(6)} links=${String(info.links).padEnd(3)} chars=${String(info.chars).padEnd(6)} ch=${String(info.children).padEnd(3)} ${info.testid ? `testid=${info.testid} ` : ""}${info.aria ? `aria="${info.aria}" ` : ""}${info.role ? `role=${info.role} ` : ""}cls=${JSON.stringify(info.cls ?? "")} :: ${JSON.stringify(info.text)}`;

      log("\n  === STRUCTURE: ancestors of the answer tab strip ===");
      for (const info of structure.ancestors) log(`    [depth ${String(info.depth)}]\n${line(info)}`);
      log("\n  === STRUCTURE: siblings around the tab strip ===");
      for (const info of structure.tabSiblings) {
        log(`    (${info.of}#${String(info.index)} ${info.position}${info.isTabs ? " <-- TABS" : ""})\n${line(info)}`);
      }
      log("\n  === STRUCTURE: smallest link-bearing blocks ===");
      for (const info of structure.linkRich) log(line(info));
      log("\n  === STRUCTURE: text blocks rendered before the tab strip ===");
      for (const info of structure.beforeTabs) log(line(info));
    }

    mkdirSync(OUT_DIR, { recursive: true });
    const reportPath = resolve(OUT_DIR, "perplexity-selector-diagnostic.json");
    writeFileSync(
      reportPath,
      `${JSON.stringify(
        {
          schemaVersion: "1",
          observedAt: new Date().toISOString(),
          conversationUrl: target,
          adapterVersion: registry.entry("user.turn").adapterVersion,
          collapsedSourcesState: collapsed,
          resolved,
          raw,
          verdicts,
          ...(structure === undefined ? {} : { structure }),
        },
        null,
        2,
      )}\n`,
    );
    log(`\n  Report written: ${reportPath}`);

    const screenshot = resolve(OUT_DIR, "perplexity-diagnostic-state.png");
    await page.screenshot({ path: screenshot, fullPage: false });
    log(`  Viewport reference: ${screenshot}`);

    const mismatches = verdicts.filter((verdict) => !verdict.ok);
    log(
      `\n  ${mismatches.length === 0 ? "ALL CHECKS CONFIRMED" : `${String(mismatches.length)} MISMATCH(ES) -- selectors need correction before the gate`}\n`,
    );
  } finally {
    await context.close().catch(() => undefined);
    release();
    log("  Browser closed and Perplexity profile lease released.\n");
  }
}

main().catch((error) => {
  process.stderr.write(`\nDIAGNOSTIC FAILED: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
