import { expect, test, type Page } from "@playwright/test";
import { chromium } from "playwright";
import { resolve } from "node:path";
import { closeSync, mkdirSync, openSync, unlinkSync, writeFileSync } from "node:fs";

import {
  formatEvidenceReport,
  validateScreenshotEvidence,
} from "../src/evidence/screenshot-evidence.js";
import { collectLinks, writeRowEvidence } from "./row-evidence.js";

const VIEWPORT = { width: 1400, height: 900 } as const;
const PROFILE_DIR = resolve("profiles/user/main/chatgpt-user-profile");

/**
 * Takes the exclusive lease on the dedicated ChatGPT profile.
 *
 * The same profile must never be opened by two processes at once: concurrent
 * access risks profile corruption and, far worse here, a second runner
 * submitting into the same account while this one is mid-execution. `wx`
 * makes the create fail rather than overwrite, so an existing lease is a hard
 * stop, never something this test clears on its own.
 */
function acquireProfileLease(): () => void {
  mkdirSync(PROFILE_DIR, { recursive: true });
  const path = resolve(PROFILE_DIR, ".lease.json");
  let descriptor: number;
  try {
    descriptor = openSync(path, "wx", 0o600);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? String(error.code) : "UNKNOWN";
    if (code === "EEXIST") {
      throw new Error(
        `PROFILE_LEASE_HELD: ${path} already exists. Another run owns this profile. Review the lease owner and release it manually; this test will not remove it.`,
      );
    }
    throw error;
  }
  writeFileSync(
    descriptor,
    JSON.stringify({
      schemaVersion: "1",
      profileId: "chatgpt-user-profile",
      clientId: "user",
      workspaceId: "main",
      activeRunId: "chatgpt-live-screenshot-validation",
      owner: "playwright-e2e",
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

async function closeExpandedSidebar(page: Page): Promise<void> {
  const sidebar = page.locator("nav, [data-testid*='sidebar']").first();
  if (!(await sidebar.isVisible())) return;

  const sidebarBox = await sidebar.boundingBox();
  if (sidebarBox === null || sidebarBox.width < 180) return;

  const closeButton = page
    .locator(
      "button.cursor-w-resize, button[class*='cursor-w-resize'], button[aria-label*='close sidebar' i]",
    )
    .first();
  await expect(closeButton, "Expanded ChatGPT sidebar has no visible close control").toBeVisible({
    timeout: 5000,
  });
  await closeButton.click();
  await expect
    .poll(async () => {
      if (!(await sidebar.isVisible())) return true;
      const collapsedBox = await sidebar.boundingBox();
      return collapsedBox === null || collapsedBox.width < 180;
    })
    .toBe(true);
}

interface CapturePreparation {
  readonly measuredConversationHeight: number;
  readonly promptWithinBounds: boolean;
  readonly answerStartWithinBounds: boolean;
  readonly answerEndWithinBounds: boolean;
  readonly terminalAffordanceWithinBounds: boolean;
  readonly restore: readonly { readonly id: string; readonly style: string | null }[];
}

/**
 * Expands the conversation for a full-page capture and reports whether the
 * required evidence regions fall inside the expanded layout. Every mutated
 * element is tagged so the caller can restore it in a finally block.
 *
 * The scroller is found geometrically rather than by selector: ChatGPT's
 * conversation lives in an inner scroll container while <body> never scrolls,
 * so `fullPage: true` alone captures one screenful (HANDOFF.md section 7).
 */
async function prepareForCapture(page: Page): Promise<CapturePreparation> {
  return page.evaluate(() => {
    const changes: { id: string; style: string | null }[] = [];
    const save = (element: HTMLElement, style: string): void => {
      const id = `chatgpt-capture-${String(changes.length)}`;
      changes.push({ id, style: element.getAttribute("style") });
      element.setAttribute("data-chatgpt-capture-id", id);
      element.setAttribute("style", `${element.getAttribute("style") ?? ""};${style}`);
    };

    // Side navigation is not evidence and occludes the conversation.
    document
      .querySelectorAll<HTMLElement>("nav, [data-testid*='sidebar']")
      .forEach((element) => save(element, "display:none!important"));

    const scrollables = [...document.querySelectorAll<HTMLElement>("body *")].filter(
      (element) =>
        element.clientHeight > 100 &&
        element.scrollHeight > element.clientHeight + 40 &&
        ["auto", "scroll"].includes(getComputedStyle(element).overflowY),
    );
    const conversation = scrollables.toSorted(
      (left, right) => right.scrollHeight - left.scrollHeight,
    )[0];
    const measuredConversationHeight = conversation?.scrollHeight ?? document.body.scrollHeight;

    // Fixed and sticky chrome -- composer, header, scrims -- is HIDDEN, never
    // rewritten to `position:static`. Restyling it was measured on 2026-08-31 as
    // the cause of the washed-out evidence: pulled into flow, a translucent
    // overlay repaints across the whole document and drains the contrast to
    // 0.107% dark pixels against 4.5% for the same page captured without it
    // (`scripts/diagnose-chatgpt-capture-variants.mjs`, variants J and M).
    // Hiding is safe because the conversation is expanded explicitly below, so
    // the document no longer depends on that chrome to keep its height.
    for (const element of [...document.querySelectorAll<HTMLElement>("body *")]) {
      const position = getComputedStyle(element).position;
      if (position !== "fixed" && position !== "sticky") continue;
      // Never hide an element the conversation itself lives inside.
      if (conversation !== undefined && element.contains(conversation)) continue;
      save(element, "display:none!important");
    }

    if (conversation !== undefined) {
      save(
        conversation,
        "height:auto!important;max-height:none!important;overflow:visible!important",
      );
      let ancestor = conversation.parentElement;
      while (ancestor !== null && ancestor !== document.documentElement) {
        save(
          ancestor,
          "height:auto!important;max-height:none!important;overflow:visible!important",
        );
        ancestor = ancestor.parentElement;
      }
    }
    save(document.documentElement, "height:auto!important;overflow:visible!important");
    save(document.body, "height:auto!important;overflow:visible!important");

    // Force layout so the measurements below reflect the expanded document.
    void document.body.offsetHeight;
    const documentHeight = Math.max(
      document.documentElement.scrollHeight,
      document.body.scrollHeight,
    );
    const within = (element: Element | null): boolean => {
      if (element === null) return false;
      const bounds = element.getBoundingClientRect();
      const top = bounds.top + window.scrollY;
      return bounds.height > 0 && top >= 0 && top + bounds.height <= documentHeight + 2;
    };

    const userTurns = document.querySelectorAll("[data-message-author-role='user']");
    const answers = document.querySelectorAll("[data-message-author-role='assistant']");
    const answer = answers[answers.length - 1] ?? null;
    const answerChildren = answer === null ? [] : [...answer.children];
    const terminal = document.querySelector(
      "button[data-testid*='copy'], button[aria-label*='Copy']",
    );

    return {
      measuredConversationHeight,
      promptWithinBounds: within(userTurns[userTurns.length - 1] ?? null),
      answerStartWithinBounds: within(answerChildren[0] ?? answer),
      answerEndWithinBounds: within(answerChildren[answerChildren.length - 1] ?? answer),
      terminalAffordanceWithinBounds: within(terminal),
      restore: changes,
    };
  });
}

async function restoreAfterCapture(
  page: Page,
  restore: readonly { readonly id: string; readonly style: string | null }[],
): Promise<void> {
  await page.evaluate((states) => {
    states.forEach((state) => {
      const target = document.querySelector<HTMLElement>(`[data-chatgpt-capture-id="${state.id}"]`);
      if (target === null) return;
      if (state.style === null) target.removeAttribute("style");
      else target.setAttribute("style", state.style);
      target.removeAttribute("data-chatgpt-capture-id");
    });
  }, restore);
  await expect(page.locator("[data-chatgpt-capture-id]")).toHaveCount(0);
}

test("Supervised ChatGPT Execution with Authenticated User Account", async () => {
  test.setTimeout(3 * 60 * 1000); // 3 minutes timeout

  const artifactsDir = resolve("artifacts");
  mkdirSync(artifactsDir, { recursive: true });

  console.log(`\n[0/6] Acquiring exclusive lease on the dedicated ChatGPT profile...`);
  const releaseLease = acquireProfileLease();

  console.log(`[1/6] Launching persistent Chromium browser with user profile...`);
  let context;
  try {
    context = await chromium.launchPersistentContext(PROFILE_DIR, {
      headless: false,
      viewport: { ...VIEWPORT },
      reducedMotion: "reduce",
    });
  } catch (error) {
    // The lease must not outlive a failed launch.
    releaseLease();
    throw error;
  }

  try {
    const page = context.pages()[0] ?? (await context.newPage());

    console.log(`[2/6] Navigating to https://chatgpt.com ...`);
    await page.goto("https://chatgpt.com", { waitUntil: "domcontentloaded" });

    // Ensure session is authenticated
    const loginButton = page.locator("a[href*='/auth/login'], button:has-text('Log in')");
    const isLoggedOut = (await loginButton.count()) > 0 && (await loginButton.first().isVisible());
    expect(isLoggedOut, "ChatGPT session is not authenticated. Please log in first.").toBeFalsy();

    console.log("Closing the ChatGPT side panel before interaction and capture...");
    await closeExpandedSidebar(page);

    // Locate composer
    console.log(`[3/6] Locating ChatGPT prompt composer...`);
    const composer = page.locator("#prompt-textarea, [contenteditable='true']").first();
    await expect(composer).toBeVisible({ timeout: 15000 });

    const testPrompt =
      process.env["TEST_PROMPT"] ??
      process.env["CUSTOM_PROMPT"] ??
      "Who are the best fine art printing studios in Toronto?";
    console.log(`[4/6] Submitting prompt: "${testPrompt}" ...`);

    await composer.click();
    await composer.fill(testPrompt);
    await page.keyboard.press("Enter");

    console.log(`[5/6] Monitoring AI response generation & citation completion...`);

    // Wait for the assistant turn to appear
    const assistantMessage = page.locator("[data-message-author-role='assistant']").last();
    await expect(assistantMessage).toBeVisible({ timeout: 20000 });

    // Wait until generation finishes (stop button disappears)
    const stopButton = page.locator("button[data-testid='stop-button']");
    try {
      await stopButton.waitFor({ state: "visible", timeout: 3000 });
      console.log("  -> Generating response...");
      await stopButton.waitFor({ state: "hidden", timeout: 90000 });
    } catch {
      // If generation was fast or stop button didn't appear in time, proceed
    }

    // The stop button disappears before the text settles, so wait for the answer
    // itself to stop changing before capturing (HANDOFF.md section 4.2).
    let previousLength = -1;
    let stablePolls = 0;
    for (let poll = 0; poll < 40 && stablePolls < 3; poll += 1) {
      await page.waitForTimeout(1000);
      const currentLength = (await assistantMessage.innerText()).trim().length;
      stablePolls = currentLength === previousLength && currentLength > 50 ? stablePolls + 1 : 0;
      previousLength = currentLength;
    }
    expect(
      stablePolls,
      "ChatGPT answer text never stabilised before capture",
    ).toBeGreaterThanOrEqual(3);

    const responseText = (await assistantMessage.innerText()).trim();
    console.log(`\n================== RESPONSE RECEIVED ==================`);
    console.log(`Length: ${responseText.length} characters`);
    console.log(`Preview: ${responseText.slice(0, 200)}...`);
    console.log(`========================================================\n`);

    expect(responseText.length).toBeGreaterThan(50);

    console.log(`[6/6] Preparing full-conversation layout and capturing evidence...`);
    // A fixed filename made every row overwrite the previous row's evidence,
    // so a batch could never keep one screenshot per execution.
    const screenshotPath = resolve(
      artifactsDir,
      process.env["ROW_SCREENSHOT_NAME"] ?? "chatgpt_user_run_fullpage.png",
    );
    const preparation = await prepareForCapture(page);
    let report;
    try {
      await page.waitForTimeout(700);
      await page.screenshot({ path: screenshotPath, fullPage: true });
      report = validateScreenshotEvidence(
        screenshotPath,
        {
          viewportHeight: VIEWPORT.height,
          measuredConversationHeight: preparation.measuredConversationHeight,
        },
        [
          {
            name: "prompt-visible",
            passed: preparation.promptWithinBounds,
            note: "submitted user turn falls inside the captured layout",
          },
          {
            name: "answer-start-visible",
            passed: preparation.answerStartWithinBounds,
            note: "first answer block falls inside the captured layout",
          },
          {
            name: "answer-end-visible",
            passed: preparation.answerEndWithinBounds,
            note: "final answer block falls inside the captured layout",
          },
          {
            name: "terminal-affordance-visible",
            passed: preparation.terminalAffordanceWithinBounds,
            note: "copy control falls inside the captured layout",
          },
        ],
      );
    } finally {
      await restoreAfterCapture(page, preparation.restore);
    }

    console.log(formatEvidenceReport(report));
    const failed = report.checks.filter((check) => !check.passed);
    expect(
      failed.map((check) => `${check.name} (${check.note})`).join("; "),
      "ChatGPT screenshot was rejected as conversation evidence",
    ).toBe("");
    expect(report.valid).toBe(true);
    console.log(`Validated full-page evidence saved to:\n  -> ${screenshotPath}`);

    // Pills first, then inline answer links, de-duplicated by href: the same
    // first-occurrence order the citation rules and the adapter extractor use.
    const links = await collectLinks(page, [
      "[data-testid='webpage-citation-pill'] a[href]",
      "[data-message-author-role='assistant'] a[href]",
    ]);
    const pillCount = await page.locator("[data-testid='webpage-citation-pill'] a[href]").count();
    const written = writeRowEvidence({
      capturedAt: new Date().toISOString(),
      rowId: process.env["ROW_ID"] ?? "UNKNOWN",
      row: process.env["ROW_NUMBER"] === undefined ? null : Number(process.env["ROW_NUMBER"]),
      platform: "chatgpt",
      prompt: testPrompt,
      answerText: responseText,
      urls: links,
      // A rendered pill area is a positive "sources were shown". Without it the
      // answer may still carry inline links, so the honest value is "unknown"
      // rather than a "no" that would license a confident N.
      citations_rendered: pillCount > 0 ? "yes" : links.length > 0 ? "unknown" : "no",
      screenshot: screenshotPath,
      durableUrl: page.url(),
      observedModel: null,
      observedMode: null,
    });
    if (written !== null) console.log("Row evidence written to: " + written.written);
  } finally {
    // Browser first, then the lease: the profile stays leased until nothing is
    // holding it open, including when the test above failed.
    await context.close().catch(() => undefined);
    releaseLease();
    console.log("Browser closed and ChatGPT profile lease released.");
  }
});
