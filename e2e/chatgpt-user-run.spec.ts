import { expect, test } from "@playwright/test";
import { chromium } from "playwright";
import { resolve } from "node:path";
import { mkdirSync } from "node:fs";

test("Supervised ChatGPT Execution with Authenticated User Account", async () => {
  test.setTimeout(3 * 60 * 1000); // 3 minutes timeout

  const profileDir = resolve("profiles/user/main/chatgpt-user-profile");
  const artifactsDir = resolve("artifacts");
  mkdirSync(artifactsDir, { recursive: true });

  console.log(`\n[1/5] Launching persistent Chromium browser with user profile...`);
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    viewport: { width: 1400, height: 900 },
    reducedMotion: "reduce",
  });

  try {
    const page = context.pages()[0] ?? (await context.newPage());

    console.log(`[2/5] Navigating to https://chatgpt.com ...`);
    await page.goto("https://chatgpt.com", { waitUntil: "domcontentloaded" });

    // Ensure session is authenticated
    const loginButton = page.locator("a[href*='/auth/login'], button:has-text('Log in')");
    const isLoggedOut = (await loginButton.count()) > 0 && (await loginButton.first().isVisible());
    expect(isLoggedOut, "ChatGPT session is not authenticated. Please log in first.").toBeFalsy();

    // Locate composer
    console.log(`[3/5] Locating ChatGPT prompt composer...`);
    const composer = page.locator("#prompt-textarea, [contenteditable='true']").first();
    await expect(composer).toBeVisible({ timeout: 15000 });

    const testPrompt =
      process.env["TEST_PROMPT"] ??
      process.env["CUSTOM_PROMPT"] ??
      "Who are the best fine art printing studios in Toronto?";
    console.log(`[4/5] Submitting prompt: "${testPrompt}" ...`);

    await composer.click();
    await composer.fill(testPrompt);
    await page.keyboard.press("Enter");

    console.log(`[5/5] Monitoring AI response generation & citation completion...`);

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

    // Wait for text to settle
    await page.waitForTimeout(3000);

    const responseText = (await assistantMessage.innerText()).trim();
    console.log(`\n================== RESPONSE RECEIVED ==================`);
    console.log(`Length: ${responseText.length} characters`);
    console.log(`Preview: ${responseText.slice(0, 200)}...`);
    console.log(`========================================================\n`);

    expect(responseText.length).toBeGreaterThan(50);

    // Scroll the entire assistant response and citations into view
    console.log("Scrolling response into view and preparing layout for full-conversation capture...");
    await assistantMessage.scrollIntoViewIfNeeded();
    await page.waitForTimeout(500);

    // Expand full ancestor tree for uncropped vertical rendering
    await page.evaluate(() => {
      // Hide sticky header/navigation/sidebars that overlay content
      document.querySelectorAll("nav, [data-testid*='sidebar'], header, #sidebar, .sticky").forEach((el) => {
        (el as HTMLElement).style.setProperty("display", "none", "important");
      });

      // Walk up all ancestors from the assistant message to html root and expand
      const assistant = document.querySelector("[data-message-author-role='assistant']");
      if (assistant) {
        let curr: HTMLElement | null = assistant as HTMLElement;
        while (curr && curr !== document.documentElement) {
          curr.style.setProperty("height", "auto", "important");
          curr.style.setProperty("max-height", "none", "important");
          curr.style.setProperty("overflow", "visible", "important");
          curr.style.setProperty("overflow-y", "visible", "important");
          curr.style.setProperty("position", "static", "important");
          curr = curr.parentElement;
        }
      }

      // Ensure root containers expand to full scrollHeight
      document.documentElement.style.setProperty("height", "auto", "important");
      document.documentElement.style.setProperty("overflow", "visible", "important");
      document.body.style.setProperty("height", "auto", "important");
      document.body.style.setProperty("overflow", "visible", "important");
    });

    await page.waitForTimeout(1000);

    // Capture full-page screenshot
    const screenshotPath = resolve(artifactsDir, "chatgpt_user_run_fullpage.png");
    await page.screenshot({ path: screenshotPath, fullPage: true });
    console.log(`Full-page screenshot saved to:\n  -> ${screenshotPath}`);

  } finally {
    await context.close();
  }
});
