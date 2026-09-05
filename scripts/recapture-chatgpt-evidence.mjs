/**
 * Re-capture ChatGPT evidence from already-completed conversations.
 *
 * The 2026-08-31 run saved washed-out screenshots: `prepareForCapture` rewrote
 * every fixed/sticky element to `position:static`, which pulls a translucent
 * overlay into flow so it repaints across the whole document. Measured, that
 * left 0.107% dark pixels where the same page captures at ~4.5%
 * (`scripts/diagnose-chatgpt-capture-variants.mjs`). The spec now hides that
 * chrome instead; this re-captures the ten affected rows with the fix.
 *
 * It opens each row's durable conversation URL and submits NOTHING: the answers
 * already exist, and re-asking would produce different answers and invalidate
 * the classification already derived from them.
 *
 * Usage:  node scripts/recapture-chatgpt-evidence.mjs --run-dir <dir>
 */

import { chromium } from "playwright";
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { glob } from "node:fs/promises";
import { resolve } from "node:path";

import {
  decodePng,
  formatEvidenceReport,
  validateScreenshotEvidence,
} from "../.build/src/evidence/screenshot-evidence.js";

const PROFILE_DIR = resolve("profiles/user/main/chatgpt-user-profile");
const VIEWPORT = { width: 1400, height: 900 };
const log = (line) => process.stdout.write(`${line}\n`);

function flag(name, fallback) {
  const index = process.argv.indexOf(name);
  return index !== -1 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback;
}
const RUN_DIR = flag("--run-dir", "runs/user/llm-brand-2026-08-31");
const ONLY = flag("--only", null);
const WAIT_MS = Number(flag("--wait", "7000"));
const onlyRows = ONLY === null ? null : new Set(ONLY.split(",").map((v) => Number(v.trim())));

function acquireLease() {
  mkdirSync(PROFILE_DIR, { recursive: true });
  const path = resolve(PROFILE_DIR, ".lease.json");
  const descriptor = openSync(path, "wx", 0o600);
  writeFileSync(
    descriptor,
    JSON.stringify({ owner: "chatgpt-evidence-recapture", pid: process.pid }),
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

/** Mirrors the corrected `prepareForCapture` in e2e/chatgpt-user-run.spec.ts. */
const PREPARE = () => {
  const changes = [];
  const save = (element, style) => {
    const id = `chatgpt-capture-${changes.length}`;
    changes.push({ id, style: element.getAttribute("style") });
    element.setAttribute("data-chatgpt-capture-id", id);
    element.setAttribute("style", `${element.getAttribute("style") ?? ""};${style}`);
  };
  document
    .querySelectorAll("nav, [data-testid*='sidebar']")
    .forEach((element) => save(element, "display:none!important"));

  const scrollables = [...document.querySelectorAll("body *")].filter(
    (element) =>
      element.clientHeight > 100 &&
      element.scrollHeight > element.clientHeight + 40 &&
      ["auto", "scroll"].includes(getComputedStyle(element).overflowY),
  );
  const conversation = scrollables.toSorted((a, b) => b.scrollHeight - a.scrollHeight)[0];
  const measuredConversationHeight = conversation?.scrollHeight ?? document.body.scrollHeight;

  // Hide fixed/sticky chrome rather than restyling it -- see the module header.
  for (const element of [...document.querySelectorAll("body *")]) {
    const position = getComputedStyle(element).position;
    if (position !== "fixed" && position !== "sticky") continue;
    if (conversation !== undefined && element.contains(conversation)) continue;
    save(element, "display:none!important");
  }

  if (conversation !== undefined) {
    save(conversation, "height:auto!important;max-height:none!important;overflow:visible!important");
    let ancestor = conversation.parentElement;
    while (ancestor !== null && ancestor !== document.documentElement) {
      save(ancestor, "height:auto!important;max-height:none!important;overflow:visible!important");
      ancestor = ancestor.parentElement;
    }
  }
  save(document.documentElement, "height:auto!important;overflow:visible!important");
  save(document.body, "height:auto!important;overflow:visible!important");
  void document.body.offsetHeight;

  const documentHeight = Math.max(
    document.documentElement.scrollHeight,
    document.body.scrollHeight,
  );
  const within = (element) => {
    if (element === null || element === undefined) return false;
    const bounds = element.getBoundingClientRect();
    const top = bounds.top + window.scrollY;
    return bounds.height > 0 && top >= 0 && top + bounds.height <= documentHeight + 2;
  };
  const userTurns = document.querySelectorAll("[data-message-author-role='user']");
  const answers = document.querySelectorAll("[data-message-author-role='assistant']");
  const answer = answers[answers.length - 1] ?? null;
  const answerChildren = answer === null ? [] : [...answer.children];
  const terminal = document.querySelector("button[data-testid*='copy'], button[aria-label*='Copy']");
  return {
    measuredConversationHeight,
    promptWithinBounds: within(userTurns[userTurns.length - 1]),
    answerStartWithinBounds: within(answerChildren[0] ?? answer),
    answerEndWithinBounds: within(answerChildren[answerChildren.length - 1] ?? answer),
    terminalAffordanceWithinBounds: within(terminal),
  };
};

/** Share of pixels dark enough to be ink; a washed-out capture scores near 0. */
function darkFraction(path) {
  const image = decodePng(readFileSync(path));
  let dark = 0;
  let total = 0;
  for (let index = 0; index < image.pixels.length; index += image.channels) {
    const luminance =
      0.299 * image.pixels[index] +
      0.587 * image.pixels[index + 1] +
      0.114 * image.pixels[index + 2];
    total += 1;
    if (luminance < 128) dark += 1;
  }
  return dark / total;
}

async function main() {
  const paths = [];
  for await (const entry of glob(`${RUN_DIR.replaceAll("\\", "/")}/rows/row*-chatgpt-*.json`)) {
    paths.push(entry);
  }
  paths.sort((a, b) => Number(/row(\d+)/u.exec(a)[1]) - Number(/row(\d+)/u.exec(b)[1]));

  const release = acquireLease();
  const context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: false,
    viewport: { ...VIEWPORT },
  });
  const results = [];
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    for (const path of paths) {
      const evidence = JSON.parse(readFileSync(path, "utf8"));
      if (onlyRows !== null && !onlyRows.has(evidence.row)) continue;
      if (typeof evidence.durableUrl !== "string" || !evidence.durableUrl.includes("/c/")) {
        log(`row ${evidence.row}: no durable conversation url, skipped`);
        continue;
      }
      await page.goto(evidence.durableUrl, { waitUntil: "domcontentloaded" });
      // ChatGPT renders a reopened conversation lazily: the user turn appears
      // first and the answer some time later. Capturing on a fixed delay caught
      // row 17 with its answer still absent, so wait for real answer text.
      try {
        await page
          .locator("[data-message-author-role='assistant']")
          .last()
          .waitFor({ state: "visible", timeout: 45_000 });
        await page.waitForFunction(
          () => {
            const nodes = document.querySelectorAll("[data-message-author-role='assistant']");
            const last = nodes[nodes.length - 1];
            return last !== undefined && (last.textContent ?? "").trim().length > 50;
          },
          undefined,
          { timeout: 45_000 },
        );
      } catch {
        log(`row ${evidence.row}: answer did not render in time`);
      }
      await page.waitForTimeout(WAIT_MS);
      const preparation = await page.evaluate(PREPARE);
      await page.waitForTimeout(900);
      const target = evidence.screenshot;
      await page.screenshot({ path: target, fullPage: true });
      const report = validateScreenshotEvidence(
        target,
        {
          viewportHeight: VIEWPORT.height,
          measuredConversationHeight: preparation.measuredConversationHeight,
        },
        [
          { name: "prompt-visible", passed: preparation.promptWithinBounds, note: "user turn in bounds" },
          { name: "answer-start-visible", passed: preparation.answerStartWithinBounds, note: "answer start in bounds" },
          { name: "answer-end-visible", passed: preparation.answerEndWithinBounds, note: "answer end in bounds" },
          { name: "terminal-affordance-visible", passed: preparation.terminalAffordanceWithinBounds, note: "copy control in bounds" },
        ],
      );
      const dark = darkFraction(target);
      const failed = report.checks.filter((check) => !check.passed).map((check) => check.name);
      log(
        `row ${String(evidence.row).padStart(2)} ${evidence.rowId.padEnd(4)} ${report.valid && dark > 0.01 ? "OK  " : "BAD "} dark=${(dark * 100).toFixed(3)}%  ${failed.length > 0 ? `failed: ${failed.join(",")}` : ""}`,
      );
      if (!report.valid) log(formatEvidenceReport(report));
      results.push({ row: evidence.row, dark, valid: report.valid, failed });
      // Reload rather than restore: a fresh document is cheaper than unwinding
      // every mutated node, and nothing is carried between rows.
    }
  } finally {
    await context.close().catch(() => undefined);
    release();
    log("\nBrowser closed, lease released.");
  }
  writeFileSync(
    resolve(RUN_DIR, "chatgpt-recapture.json"),
    `${JSON.stringify(results, null, 2)}\n`,
    "utf8",
  );
}

main().catch((error) => {
  process.stderr.write(`${String(error?.stack ?? error)}\n`);
  process.exitCode = 1;
});
