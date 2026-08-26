import { resolve } from "node:path";
import { chromium } from "playwright";

const profileDir = resolve("profiles/user/main/chatgpt-user-profile");
console.log(`\nLaunching browser with persistent profile:\n  -> ${profileDir}\n`);

try {
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: false,
    viewport: { width: 1400, height: 900 },
  });

  const page = context.pages()[0] ?? (await context.newPage());
  console.log("Navigating to https://chatgpt.com ...");
  await page.goto("https://chatgpt.com");

  console.log("\n========================================================");
  console.log(" Browser window is OPEN!");
  console.log(" 1. Please log in to your ChatGPT account.");
  console.log(" 2. Once you reach the chat screen, CLOSE the browser window.");
  console.log("========================================================\n");

  await new Promise((done) => {
    context.on("close", done);
    page.on("close", () => {
      if (context.pages().filter((p) => !p.isClosed()).length === 0) {
        done();
      }
    });
  });

  console.log("Session saved successfully to persistent profile directory.\n");
} catch (error) {
  console.error("Error launching browser:", error);
  process.exit(1);
}
