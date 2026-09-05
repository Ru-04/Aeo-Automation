import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  DEFAULT_EVIDENCE_THRESHOLDS,
  decodePng,
  measureBlankRegions,
  validateScreenshotEvidence,
} from "../src/evidence/screenshot-evidence.js";
import { buildPng, INK, WHITE } from "./png-fixture.js";

function writeTemporaryPng(name: string, data: Buffer): string {
  const directory = mkdtempSync(join(tmpdir(), "screenshot-evidence-"));
  const path = join(directory, name);
  writeFileSync(path, data);
  return path;
}

const passingSemantics = [
  { name: "prompt-visible", passed: true, note: "present" },
  { name: "answer-start-visible", passed: true, note: "present" },
  { name: "answer-end-visible", passed: true, note: "present" },
  { name: "terminal-affordance-visible", passed: true, note: "present" },
];

test("decoder reads dimensions and channels from a generated PNG", () => {
  const image = decodePng(buildPng(40, 30, () => INK));
  assert.equal(image.width, 40);
  assert.equal(image.height, 30);
  assert.equal(image.channels, 4);
  assert.equal(image.pixels.length, 40 * 30 * 4);
});

test("a non-PNG file is rejected rather than silently accepted", () => {
  assert.throws(() => decodePng(Buffer.from("not a png at all", "utf8")), /PNG_SIGNATURE_INVALID/);
});

test("a viewport-height capture is rejected as conversation evidence", () => {
  // Reproduces the observed defect: 1400x900 against a 900px viewport, while
  // the conversation scroller measured far taller.
  const path = writeTemporaryPng(
    "viewport.png",
    buildPng(1400, 900, () => INK),
  );
  const report = validateScreenshotEvidence(
    path,
    { viewportHeight: 900, measuredConversationHeight: 3786 },
    passingSemantics,
  );
  assert.equal(report.valid, false);
  const failed = report.checks.filter((check) => !check.passed).map((check) => check.name);
  assert.ok(failed.includes("exceeds-viewport-height"), "viewport height check must fail");
  assert.ok(failed.includes("covers-measured-conversation"), "coverage check must fail");
});

test("a capture materially shorter than the conversation is rejected as clipped", () => {
  const path = writeTemporaryPng(
    "clipped.png",
    buildPng(1400, 1987, () => INK),
  );
  const report = validateScreenshotEvidence(
    path,
    { viewportHeight: 900, measuredConversationHeight: 4352 },
    passingSemantics,
  );
  assert.equal(report.valid, false);
  assert.ok(
    report.checks.some((check) => check.name === "covers-measured-conversation" && !check.passed),
  );
});

test("a blank render with valid dimensions is rejected", () => {
  // The Gemini fade-in defect: correct geometry, no rendered answer.
  const path = writeTemporaryPng(
    "blank.png",
    buildPng(1400, 2400, () => WHITE),
  );
  const report = validateScreenshotEvidence(
    path,
    { viewportHeight: 900, measuredConversationHeight: 2400 },
    passingSemantics,
  );
  assert.equal(report.valid, false);
  const failed = report.checks.filter((check) => !check.passed).map((check) => check.name);
  assert.ok(failed.includes("no-large-blank-region"));
  assert.ok(failed.includes("minimum-ink-coverage"));
});

test("a tall blank band inside an otherwise inked capture is reported", () => {
  const path = writeTemporaryPng(
    "gap.png",
    buildPng(1400, 3000, (y) => (y > 600 && y < 2200 ? WHITE : INK)),
  );
  const blank = measureBlankRegions(
    decodePng(buildPng(1400, 3000, (y) => (y > 600 && y < 2200 ? WHITE : INK))),
  );
  assert.ok(
    blank.tallestBlankRunPx > 900,
    `expected a tall blank run, saw ${String(blank.tallestBlankRunPx)}`,
  );
  const report = validateScreenshotEvidence(
    path,
    { viewportHeight: 900, measuredConversationHeight: 3000 },
    passingSemantics,
  );
  assert.equal(report.valid, false);
  assert.ok(report.checks.some((check) => check.name === "no-large-blank-region" && !check.passed));
});

test("a full conversation capture passes every geometry and render check", () => {
  const path = writeTemporaryPng(
    "valid.png",
    buildPng(1400, 3786, () => INK),
  );
  const report = validateScreenshotEvidence(
    path,
    { viewportHeight: 900, measuredConversationHeight: 3786 },
    passingSemantics,
  );
  assert.equal(report.valid, true, JSON.stringify(report.checks, null, 2));
  assert.equal(report.height, 3786);
});

test("a failed semantic observation rejects an otherwise valid image", () => {
  const path = writeTemporaryPng(
    "no-prompt.png",
    buildPng(1400, 3786, () => INK),
  );
  const report = validateScreenshotEvidence(
    path,
    { viewportHeight: 900, measuredConversationHeight: 3786 },
    [
      { name: "prompt-visible", passed: false, note: "user turn fell outside the captured layout" },
      ...passingSemantics.slice(1),
    ],
  );
  assert.equal(report.valid, false);
  assert.ok(report.checks.some((check) => check.name === "prompt-visible" && !check.passed));
});

test("a tiny file fails the size sanity check", () => {
  const path = writeTemporaryPng(
    "tiny.png",
    buildPng(8, 8, () => INK),
  );
  const report = validateScreenshotEvidence(path, { viewportHeight: 4 }, passingSemantics);
  assert.ok(report.checks.some((check) => check.name === "file-size-sanity" && !check.passed));
});

test("the committed ChatGPT artifact is rejected by the new validator", (t) => {
  const path = "artifacts/chatgpt_user_run_fullpage.png";
  if (!existsSync(path)) {
    t.skip("no local ChatGPT capture to evaluate");
    return;
  }
  const report = validateScreenshotEvidence(path, { viewportHeight: 900 }, passingSemantics);
  // Regression guard for the audited defect. If a future capture is genuinely
  // taller than the viewport this assertion is what tells us it was fixed.
  if (report.height <= 900) {
    assert.equal(report.valid, false, "a viewport-height capture must never validate");
  }
});

// Regression: the 2026-08-31 run saved ChatGPT evidence that was legible but
// rendered at a fraction of full contrast, and this validator passed every one
// of them 10/10. `minimum-ink-coverage` counts pixels that merely DIFFER from
// the background, so faint grey text on white clears it comfortably. Only a
// person opening the file noticed. These tests pin the contrast floor that
// separates the two populations measured on that run.
const FAINT = [214, 214, 214] as const;

test("washed-out evidence is rejected even though it differs from the background", () => {
  // Faint grey text on white: plenty of "ink" by the background-difference
  // measure, almost no pixel dark enough to read.
  const path = writeTemporaryPng(
    "faint.png",
    buildPng(1400, 2000, () => FAINT),
  );
  const report = validateScreenshotEvidence(
    path,
    { viewportHeight: 900, measuredConversationHeight: 2000 },
    passingSemantics,
  );
  const contrast = report.checks.find((check) => check.name === "sufficient-contrast");
  assert.ok(contrast, "the contrast check must be reported");
  assert.equal(contrast.passed, false, contrast.note);
  assert.equal(report.valid, false);
});

test("a genuinely inked capture satisfies the contrast floor", () => {
  const path = writeTemporaryPng(
    "inked.png",
    buildPng(1400, 2000, () => INK),
  );
  const report = validateScreenshotEvidence(
    path,
    { viewportHeight: 900, measuredConversationHeight: 2000 },
    passingSemantics,
  );
  const contrast = report.checks.find((check) => check.name === "sufficient-contrast");
  assert.ok(contrast);
  assert.equal(contrast.passed, true, contrast.note);
  assert.equal(report.valid, true);
});

test("the contrast floor sits between the run's washed-out and healthy captures", () => {
  // Measured 2026-08-31: washed-out captures 0.04%-0.15% dark pixels, healthy
  // ones 1.28%-4.59%. A floor outside that gap would either pass the defect
  // again or start rejecting real evidence.
  assert.ok(DEFAULT_EVIDENCE_THRESHOLDS.minimumDarkPixelRatio > 0.0015);
  assert.ok(DEFAULT_EVIDENCE_THRESHOLDS.minimumDarkPixelRatio < 0.0128);
});
