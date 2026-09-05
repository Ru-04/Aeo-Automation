import { expect, test, type Page } from "@playwright/test";
import { chromium } from "playwright";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { GEMINI_HOME_URL, GEMINI_SELECTORS, isDurableGeminiConversationUrl } from "../src/browser/adapters/gemini/selectors.js";
import { collectLinks, writeRowEvidence } from "./row-evidence.js";

const prompts = [
  process.env["GEMINI_TEST_PROMPT_1"] ?? "Who are the best fine art printing studios in Toronto?",
  process.env["GEMINI_TEST_PROMPT_2"] ?? "Which Toronto fine art printing studios offer archival pigment printing?",
] as const;

function normalizeNewlines(value: string): string {
  return value.split("\r\n").join("\n");
}

async function requireAuthentication(page: Page): Promise<void> {
  const login = page.getByText("Sign in", { exact: true }).or(page.locator(GEMINI_SELECTORS.login));
  let loggedOut = false;
  for (let index = 0; index < (await login.count()); index += 1) {
    if (await login.nth(index).isVisible()) {
      loggedOut = true;
      break;
    }
  }
  expect(loggedOut, "Gemini authentication is required. Stop and authenticate manually in the Gemini profile.").toBeFalsy();
}

async function startGenuinelyNewChat(page: Page): Promise<void> {
  await page.goto(GEMINI_HOME_URL, { waitUntil: "domcontentloaded" });
  await requireAuthentication(page);
  const newChat = page.locator(GEMINI_SELECTORS.newChat).first();
  if (await newChat.isVisible()) await newChat.click();
  else await page.goto(GEMINI_HOME_URL, { waitUntil: "domcontentloaded" });
  await expect(page.locator(GEMINI_SELECTORS.userTurn)).toHaveCount(0);
  expect(new URL(page.url()).pathname).toBe("/app");
}

async function closeSidePanel(page: Page): Promise<void> {
  const panel = page.locator(GEMINI_SELECTORS.sidePanel).first();
  if (!(await panel.isVisible())) return;
  const box = await panel.boundingBox();
  if (box === null || box.width < 180) return;
  const close = page.locator(GEMINI_SELECTORS.sidePanelClose).first();
  await expect(close, "Visible Gemini side panel has no close control").toBeVisible();
  await close.click();
  await expect.poll(async () => {
    if (!(await panel.isVisible())) return true;
    const current = await panel.boundingBox();
    return current === null || current.width < 180;
  }).toBe(true);
}

async function captureCompleteConversation(page: Page, path: string, prompt: string): Promise<void> {
  await closeSidePanel(page);
  const user = page.locator(GEMINI_SELECTORS.userTurn).last();
  const answer = page.locator(GEMINI_SELECTORS.answer).last();
  await expect(user).toContainText(prompt);
  await expect(answer).toBeVisible();
  await page.evaluate(({ userSelector, answerSelector }) => {
    document.querySelectorAll("mat-sidenav, nav, [role='navigation'], header").forEach((node) =>
      (node as HTMLElement).style.setProperty("display", "none", "important"),
    );
    for (const selector of [userSelector, answerSelector]) {
      const node = document.querySelector(selector) as HTMLElement | null;
      let current = node;
      while (current !== null) {
        current.style.setProperty("height", "auto", "important");
        current.style.setProperty("max-height", "none", "important");
        current.style.setProperty("overflow", "visible", "important");
        current = current.parentElement;
      }
    }
    document.querySelectorAll("table, ul, ol, pre, code, [role='button'], a").forEach((node) => {
      const element = node as HTMLElement;
      element.style.setProperty("max-height", "none", "important");
      element.style.setProperty("overflow", "visible", "important");
    });
  }, { userSelector: GEMINI_SELECTORS.userTurn.split(",")[0]!, answerSelector: GEMINI_SELECTORS.answer.split(",")[0]! });
  await page.screenshot({ path, fullPage: true });
}

function validateScreenshotIndependently(path: string): void {
  expect(statSync(path).size).toBeGreaterThan(10_000);
  const png = readFileSync(path);
  expect(png.subarray(1, 4).toString("ascii")).toBe("PNG");
  expect(png.readUInt32BE(16)).toBeGreaterThanOrEqual(1000);
  expect(png.readUInt32BE(20)).toBeGreaterThanOrEqual(700);
}

test.describe.serial("Gemini Phase 4 live validation", () => {
  test("Live Test 1 then Live Test 2 use isolated durable conversations", async () => {
    test.setTimeout(8 * 60 * 1000);
    const artifacts = resolve("artifacts", "gemini");
    mkdirSync(artifacts, { recursive: true });
    const profile = resolve("profiles", "user", "main", "gemini-user-profile");
    const context = await chromium.launchPersistentContext(profile, { channel: "chrome", headless: false, viewport: { width: 1400, height: 900 }, reducedMotion: "reduce" });
    const urls: string[] = [];
    try {
      const page = context.pages()[0] ?? await context.newPage();
      for (let index = 0; index < prompts.length; index += 1) {
        await startGenuinelyNewChat(page);
        const prompt = prompts[index]!;
        // Exactly one visible editor, then real keystrokes: fill() can populate
        // a hidden Gemini editor while the visible composer keeps its
        // placeholder and the send control stays inert.
        const composers = page.locator(GEMINI_SELECTORS.composer);
        // Gemini's Angular shell paints the composer after navigation settles.
        // `count()` takes an immediate snapshot and never auto-waits, so the
        // assertion below used to race the first paint and read zero editors on
        // a perfectly healthy signed-in page. Poll the visible tally first.
        const countVisibleComposers = async (): Promise<number[]> => {
          const visible: number[] = [];
          for (let candidate = 0; candidate < (await composers.count()); candidate += 1) {
            if (await composers.nth(candidate).isVisible()) visible.push(candidate);
          }
          return visible;
        };
        await expect
          .poll(async () => (await countVisibleComposers()).length, { timeout: 30_000 })
          .toBe(1);
        const visibleComposers = await countVisibleComposers();
        expect(visibleComposers.length, "Gemini must expose exactly one visible composer").toBe(1);
        const composer = composers.nth(visibleComposers[0]!);
        await composer.click();
        await composer.pressSequentially(prompt, { delay: 10 });
        const readBack = await composer.evaluate((element) =>
          element instanceof HTMLTextAreaElement ? element.value : (element.textContent ?? ""),
        );
        expect(
          normalizeNewlines(readBack),
          "Gemini composer read-back must equal the approved prompt",
        ).toBe(normalizeNewlines(prompt));
        await page.locator(GEMINI_SELECTORS.submit).first().click();
        await expect(page.locator(GEMINI_SELECTORS.userTurn).last()).toContainText(prompt);
        await expect.poll(() => isDurableGeminiConversationUrl(page.url())).toBe(true);
        const durableUrl = page.url();
        expect(urls).not.toContain(durableUrl);
        urls.push(durableUrl);
        const answer = page.locator(GEMINI_SELECTORS.answer).last();
        await expect(answer).toBeVisible({ timeout: 30_000 });
        const stop = page.locator(GEMINI_SELECTORS.stop).first();
        if (await stop.isVisible()) await stop.waitFor({ state: "hidden", timeout: 120_000 });
        await expect.poll(async () => (await answer.innerText()).trim().length, { timeout: 30_000 }).toBeGreaterThan(50);
        // Per-row names so a batch keeps one screenshot per execution rather
        // than overwriting two fixed files on every invocation.
        const screenshotName =
          (index === 0
            ? process.env["ROW_SCREENSHOT_NAME_1"]
            : process.env["ROW_SCREENSHOT_NAME_2"]) ??
          `gemini-live-test-${index + 1}.png`;
        const screenshot = resolve(artifacts, screenshotName);
        await captureCompleteConversation(page, screenshot, prompt);
        validateScreenshotIndependently(screenshot);
        // Answer-side evidence. Gemini renders its sources as links inside the
        // model-response element, so the answer container is the only surface
        // to read; a run with zero links is a genuine "no sources shown".
        const answerLinks = await collectLinks(page, [
          "model-response a[href^='http']",
          "[data-test-id='model-response'] a[href^='http']",
        ]);
        const answerText = (await answer.innerText()).trim();
        const evidenceWritten = writeRowEvidence({
          capturedAt: new Date().toISOString(),
          rowId: (index === 0 ? process.env["ROW_ID_1"] : process.env["ROW_ID_2"]) ?? "UNKNOWN",
          row: Number(
            (index === 0 ? process.env["ROW_NUMBER_1"] : process.env["ROW_NUMBER_2"]) ?? "0",
          ) || null,
          platform: "gemini",
          prompt,
          answerText,
          urls: answerLinks,
          citations_rendered: answerLinks.length > 0 ? "yes" : "no",
          screenshot,
          durableUrl,
          observedModel: null,
          observedMode: null,
        },
        // Per-row destination: this spec submits two prompts per invocation, so
        // a single shared path would leave only the second row's evidence.
        index === 0
          ? process.env["ROW_EVIDENCE_JSON_1"]
          : process.env["ROW_EVIDENCE_JSON_2"]);
        if (evidenceWritten !== null)
          console.log("Row evidence written to: " + evidenceWritten.written);
      }
      expect(urls[0]).not.toBe(urls[1]);
    } finally {
      await context.close();
    }
  });
});
