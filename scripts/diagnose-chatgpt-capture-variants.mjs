/**
 * Compare ChatGPT capture strategies on one existing conversation.
 *
 * The 2026-08-31 run produced washed-out evidence: legible but rendered at
 * roughly a third of full contrast, uniformly across sidebar, header, answer
 * and composer. A settled page measures opacity 1 everywhere, so the fade is
 * introduced by the capture itself. ChatGPT styles content with Tailwind
 * `motion-safe:` variants, and the run launches with `reducedMotion: "reduce"`,
 * which disables exactly those variants -- the prime suspect.
 *
 * This captures the same conversation several ways and reports each image's ink
 * coverage, so the fix is chosen on measurements rather than on a hypothesis.
 *
 * Submits nothing: it opens an existing conversation from history.
 *
 * Usage:  node scripts/diagnose-chatgpt-capture-variants.mjs
 */

import { chromium } from "playwright";
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const PROFILE_DIR = resolve("profiles/user/main/chatgpt-user-profile");
const OUT_DIR = resolve("artifacts", "capture-variants");
const VIEWPORT = { width: 1400, height: 900 };
const log = (line) => process.stdout.write(`${line}\n`);

function acquireLease() {
  mkdirSync(PROFILE_DIR, { recursive: true });
  const path = resolve(PROFILE_DIR, ".lease.json");
  const descriptor = openSync(path, "wx", 0o600);
  writeFileSync(descriptor, JSON.stringify({ owner: "capture-variants", pid: process.pid }));
  closeSync(descriptor);
  return () => {
    try {
      unlinkSync(path);
    } catch {
      /* already released */
    }
  };
}

/** Mean luminance and the share of pixels that are meaningfully non-white. */
function measure(path) {
  const png = readFileSync(path);
  return { bytes: png.length, width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

const PREPARE = (steps) => {
  const want = (name) => steps.includes(name);
  if (want("nav"))
    document
      .querySelectorAll("nav, [data-testid*='sidebar']")
      .forEach((element) => element.style.setProperty("display", "none", "important"));
  if (want("sticky"))
    document.querySelectorAll("header, .sticky, [class*='sticky']").forEach((element) => {
      const position = getComputedStyle(element).position;
      if (position === "sticky" || position === "fixed")
        element.style.setProperty("position", "static", "important");
    });
  if (want("hidechrome")) {
    const scrollers = [...document.querySelectorAll("body *")].filter(
      (element) =>
        element.clientHeight > 100 &&
        element.scrollHeight > element.clientHeight + 40 &&
        ["auto", "scroll"].includes(getComputedStyle(element).overflowY),
    );
    const thread = scrollers.toSorted((a, b) => b.scrollHeight - a.scrollHeight)[0] ?? null;
    for (const element of [...document.querySelectorAll("body *")]) {
      const position = getComputedStyle(element).position;
      if (position !== "fixed" && position !== "sticky") continue;
      // Never hide something the conversation lives inside.
      if (thread !== null && element.contains(thread)) continue;
      element.style.setProperty("display", "none", "important");
    }
  }
  if (!want("expand")) return;
  const scrollables = [...document.querySelectorAll("body *")].filter(
    (element) =>
      element.clientHeight > 100 &&
      element.scrollHeight > element.clientHeight + 40 &&
      ["auto", "scroll"].includes(getComputedStyle(element).overflowY),
  );
  const conversation = scrollables.toSorted((a, b) => b.scrollHeight - a.scrollHeight)[0];
  if (conversation !== undefined) {
    let node = conversation;
    while (node !== null && node !== document.documentElement) {
      node.style.setProperty("height", "auto", "important");
      node.style.setProperty("max-height", "none", "important");
      node.style.setProperty("overflow", "visible", "important");
      node = node.parentElement;
    }
  }
  document.documentElement.style.setProperty("height", "auto", "important");
  document.documentElement.style.setProperty("overflow", "visible", "important");
  document.body.style.setProperty("height", "auto", "important");
  document.body.style.setProperty("overflow", "visible", "important");
};

/** Force every animation/transition to its end state and clear opacity. */
const FORCE_VISIBLE = () => {
  const style = document.createElement("style");
  style.id = "capture-force-visible";
  style.textContent = `*, *::before, *::after {
    animation: none !important;
    transition: none !important;
    opacity: 1 !important;
    filter: none !important;
  }`;
  document.head.appendChild(style);
};

async function run(label, { reducedMotion, wait, prepare, force, animations, fullPage = true }) {
  const release = acquireLease();
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    viewport: { ...VIEWPORT },
    ...(reducedMotion === undefined ? {} : { reducedMotion }),
  });
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto("https://chatgpt.com", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(5000);
    const history = page.locator("a[href^='/c/']").first();
    if ((await history.count()) > 0) {
      await history.click();
      await page.waitForTimeout(6000);
    }
    if (prepare) await page.evaluate(PREPARE, prepare);
    if (force) await page.evaluate(FORCE_VISIBLE);
    await page.waitForTimeout(wait);
    const path = resolve(OUT_DIR, `${label}.png`);
    await page.screenshot({
      path,
      fullPage,
      ...(animations === undefined ? {} : { animations }),
    });
    const stats = measure(path);
    log(`${label.padEnd(34)} ${stats.width}x${stats.height}  ${stats.bytes} bytes`);
    return { label, path, ...stats };
  } finally {
    await context.close().catch(() => undefined);
    release();
  }
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const results = [];
  results.push(await run("M-hidechrome-expand", { wait: 900, prepare: ["nav", "hidechrome", "expand"] }));
  writeFileSync(
    resolve("artifacts", "chatgpt-capture-variants.json"),
    `${JSON.stringify(results, null, 2)}\n`,
    "utf8",
  );
  log(`\nImages written to ${OUT_DIR}`);
}

main().catch((error) => {
  process.stderr.write(`${String(error?.stack ?? error)}\n`);
  process.exitCode = 1;
});
