import { test } from "@playwright/test";
import { chromium } from "playwright";
import { resolve } from "node:path";

test("Manual ChatGPT Login", async () => {
  test.setTimeout(10 * 60 * 1000); // 10 minutes for login
  const profileDir = resolve("profiles/user/main/chatgpt-user-profile");

  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    viewport: { width: 1400, height: 900 },
  });

  const page = context.pages()[0] ?? (await context.newPage());
  console.log("\n========================================================");
  console.log(" Navigating to https://chatgpt.com ...");
  console.log("========================================================\n");

  await page.goto("https://chatgpt.com");

  console.log("\n========================================================");
  console.log(" Browser is OPEN!");
  console.log(" 1. Log in to ChatGPT in the opened browser window.");
  console.log(" 2. Close the browser window when done.");
  console.log("========================================================\n");

  await new Promise<void>((done) => {
    context.on("close", () => done());
    page.on("close", () => {
      if (context.pages().filter((p) => !p.isClosed()).length === 0) {
        done();
      }
    });
  });
});
