import { expect, test } from "@playwright/test";

test.describe("Playwright Runner Smoke Test", () => {
  test("loads a basic data URL and validates page title and heading", async ({ page }) => {
    await page.setContent(`
      <!DOCTYPE html>
      <html lang="en">
        <head>
          <title>Playwright Runner Test</title>
        </head>
        <body>
          <main>
            <h1>SEO Playwright Runner Ready</h1>
            <p>Verification passed successfully.</p>
          </main>
        </body>
      </html>
    `);

    await expect(page).toHaveTitle("Playwright Runner Test");
    const heading = page.getByRole("heading", { name: "SEO Playwright Runner Ready" });
    await expect(heading).toBeVisible();
  });
});
