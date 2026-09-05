import { expect, test, type Page } from "@playwright/test";
import { chromium } from "playwright";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { collectLinks, writeRowEvidence } from "./row-evidence.js";

const profile = resolve("profiles", "user", "main", "perplexity-profile");
const home = "https://www.perplexity.ai/";
const durablePattern =
  /^https:\/\/www\.perplexity\.ai\/search\/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
function acquireLease(): () => void {
  mkdirSync(profile, { recursive: true });
  const path = resolve(profile, ".lease.json");
  const descriptor = openSync(path, "wx", 0o600);
  writeFileSync(
    descriptor,
    JSON.stringify({
      schemaVersion: "1",
      profileId: "perplexity-profile",
      clientId: "user",
      workspaceId: "main",
      activeRunId: "perplexity-live-validation",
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
async function protectedChallenge(page: Page): Promise<boolean> {
  if (page.frames().some((frame) => /challenges\.cloudflare\.com|turnstile/iu.test(frame.url())))
    return true;
  const text = page.getByText(
    /^(Verify you are human|Performing security verification|Checking your browser)$/iu,
  );
  for (let index = 0; index < (await text.count()); index += 1)
    if (await text.nth(index).isVisible()) return true;
  return false;
}
async function waitForManualReadiness(page: Page): Promise<void> {
  console.log(
    "MANUAL_ACTION_REQUIRED: Complete Cloudflare verification and Perplexity sign-in in the open browser. The runner will not interact with either screen.",
  );
  await expect
    .poll(
      async () => {
        if (await protectedChallenge(page)) return false;
        const signedOut = page.getByText(/^(Sign in|Log in)$/iu);
        for (let index = 0; index < (await signedOut.count()); index += 1)
          if (await signedOut.nth(index).isVisible()) return false;
        const composer = page.locator("#ask-input[role='textbox']:visible");
        return (await composer.count()) === 1;
      },
      {
        message: "Manual Cloudflare verification and Perplexity sign-in did not complete",
        timeout: 30 * 60 * 1000,
        intervals: [1000],
      },
    )
    .toBe(true);
}
async function readiness(page: Page): Promise<{
  model: string;
  mode: string;
  modelOptions: readonly string[];
  modelStateKnown: boolean;
  markedCount: number;
  modelMenuOpened: boolean;
}> {
  await page.goto(home, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2000);
  if (process.env["PERPLEXITY_MANUAL_AUTH"] === "1") await waitForManualReadiness(page);
  expect(await protectedChallenge(page), "BLOCKED_SECURITY_CHALLENGE").toBe(false);
  const signedOut = page.getByText(/^(Sign in|Log in)$/iu);
  let loggedOut = false;
  for (let index = 0; index < (await signedOut.count()); index += 1)
    if (await signedOut.nth(index).isVisible()) loggedOut = true;
  expect(loggedOut, "BLOCKED_LOGIN: manual Perplexity authentication is required").toBe(false);
  await expect(page.locator("main")).toHaveCount(1);
  const composer = page.locator("#ask-input[role='textbox']");
  await expect(composer).toHaveCount(1);
  await expect(composer).toBeVisible();
  const modeControl = page.getByRole("button", { name: /^Search$/u }).first();
  await expect(modeControl).toBeVisible();
  const mode = (await modeControl.innerText()).trim();
  const modelControl = page.locator("button[aria-label='Model']");
  await expect(modelControl).toHaveCount(1);

  // Under the approved UNPINNED_FREE_TIER policy the model menu is never
  // opened during execution. On this account it is an upgrade surface: no
  // option is marked selected, and clicking one opens a Pro/Max dialog. There
  // is nothing there to read, so reading it is pure risk.
  if ((process.env["PERPLEXITY_MODEL_POLICY"] ?? "PINNED") === "UNPINNED_FREE_TIER") {
    return {
      model: "",
      mode,
      modelOptions: Object.freeze([]),
      modelStateKnown: false,
      markedCount: 0,
      modelMenuOpened: false,
    };
  }

  await modelControl.click();
  await page.waitForTimeout(300);
  const items = page.locator(
    "[role='menuitem']:visible, [role='menuitemradio']:visible, [role='option']:visible",
  );
  const modelOptions = (await items.allInnerTexts())
    .map((value) => value.trim().replace(/\s+/gu, " "))
    .filter(Boolean);
  // Only a positively marked option counts as the selected model. The control's
  // own label reads "Model" whatever is selected, so falling back to it would
  // let the approved-model assertion pass without verifying anything.
  const selected = page.locator(
    "[role='menuitemradio'][aria-checked='true'], [role='option'][aria-selected='true'], [role='menuitem'][aria-current]:not([aria-current='false']), [role='menuitem'][data-state='checked'], [role='menuitem'][data-state='active']",
  );
  const markedCount = await selected.count();
  const model =
    markedCount === 1 ? (await selected.first().innerText()).trim().replace(/\s+/gu, " ") : "";
  await page.keyboard.press("Escape");
  return {
    model,
    mode,
    modelOptions: Object.freeze(modelOptions),
    modelStateKnown: markedCount === 1,
    markedCount,
    modelMenuOpened: true,
  };
}
async function newConversation(page: Page): Promise<void> {
  const newLink = page.locator("a[aria-label='New'][href='/']");
  await expect(newLink).toHaveCount(1);
  await newLink.click();
  await expect.poll(() => new URL(page.url()).pathname).toBe("/");
  const main = page.locator("main");
  await expect(
    main.locator("[data-perplexity-user-turn='true'], [aria-label='User query']"),
  ).toHaveCount(0);
}
async function waitForCompletion(page: Page, prompt: string): Promise<void> {
  const main = page.locator("main");
  let previous = "";
  let stable = 0;
  for (let poll = 0; poll < 90; poll += 1) {
    await page.waitForTimeout(1000);
    const text = (await main.innerText()).replace(prompt, "").trim();
    const stop = await main.locator("button[aria-label*='stop' i]").count();
    const copy = await main.locator("button[aria-label='Copy']").count();
    stable = text === previous && text.length > 100 ? stable + 1 : 1;
    previous = text;
    if (stable >= 3 && stop === 0 && copy > 0) return;
  }
  throw new Error("RESPONSE_TIMEOUT");
}
async function capture(page: Page, path: string, prompt: string): Promise<void> {
  const main = page.locator("main");
  const expandedSources = main.getByRole("button", { name: /^Sources$/u });
  if (!(await expandedSources.isVisible())) {
    const sources = main.getByRole("button", { name: /^(?:Sources\s*\d+|\d+\s+sources)$/iu });
    await expect(sources).toBeVisible();
    await sources.evaluate((element) => { (element as HTMLElement).click(); });
  }
  await page.waitForTimeout(500);
  const collapse = page.locator("button[aria-label='Collapse sidebar']");
  if (await collapse.isVisible())
    await collapse.evaluate((element) => (element as HTMLElement).click());
  const layout = await page.evaluate(() => {
    const changes: Array<{ id: string; style: string | null }> = [];
    const save = (element: HTMLElement, style: string): void => {
      const id = `perplexity-capture-${changes.length}`;
      changes.push({ id, style: element.getAttribute("style") });
      element.setAttribute("data-perplexity-capture-id", id);
      element.setAttribute("style", `${element.getAttribute("style") ?? ""};${style}`);
    };
    const main = document.querySelector("main");
    if (!(main instanceof HTMLElement)) throw new Error("CAPTURE_LAYOUT_NOT_READY");
    const scrollables = [...main.querySelectorAll<HTMLElement>("*")].filter(
      (element) =>
        element.scrollHeight > element.clientHeight + 40 &&
        ["auto", "scroll"].includes(getComputedStyle(element).overflowY),
    );
    const conversation = scrollables.toSorted(
      (left, right) => right.getBoundingClientRect().width - left.getBoundingClientRect().width,
    )[0];
    if (conversation === undefined) throw new Error("CAPTURE_LAYOUT_NOT_READY");
    const conversationBounds = conversation.getBoundingClientRect();
    const sourcePane = scrollables
      .filter((element) => {
        const bounds = element.getBoundingClientRect();
        return (
          element !== conversation &&
          bounds.left > conversationBounds.left + conversationBounds.width / 2 &&
          bounds.width < conversationBounds.width / 2
        );
      })
      .toSorted((left, right) => right.scrollHeight - left.scrollHeight)[0];
    if (sourcePane === undefined) throw new Error("CAPTURE_LAYOUT_NOT_READY");
    const captureHeight = Math.max(conversation.scrollHeight, sourcePane.scrollHeight + 100);
    save(
      main,
      `height:${captureHeight}px!important;min-height:${captureHeight}px!important;max-height:none!important;overflow:visible!important`,
    );
    save(
      conversation,
      "height:auto!important;max-height:none!important;overflow:visible!important",
    );
    save(sourcePane, "height:auto!important;max-height:none!important;overflow:visible!important");
    const composer = document.querySelector("#ask-input");
    let sticky = composer instanceof HTMLElement ? composer : null;
    while (sticky !== null && !["fixed", "sticky"].includes(getComputedStyle(sticky).position))
      sticky = sticky.parentElement;
    if (sticky !== null) save(sticky, "position:static!important");
    const overlay = [...main.querySelectorAll<HTMLElement>("div")].find(
      (element) =>
        /free preview of advanced search/iu.test(element.innerText) &&
        element.innerText.length < 200 &&
        ["absolute", "fixed", "sticky"].includes(getComputedStyle(element).position),
    );
    if (overlay !== undefined) save(overlay, "display:none!important");
    return { changes, captureHeight };
  });
  const restore = layout.changes;
  try {
    await page.waitForTimeout(700);
    await page.screenshot({ path, fullPage: true });
    const png = readFileSync(path);
    expect(png.subarray(1, 4).toString("ascii")).toBe("PNG");
    expect(statSync(path).size).toBeGreaterThan(10_000);
    const imageHeight = png.readUInt32BE(20);
    // Evidence must exceed the viewport (or it is a viewport capture, not a
    // conversation) and must cover the conversation the page actually laid out.
    // A fixed 1800px floor asserted neither: it rejected a genuinely short
    // Entity answer whose complete conversation was only 1580px tall, while
    // silently accepting a tall image that had clipped a longer answer.
    expect(imageHeight, "Perplexity capture did not exceed the viewport").toBeGreaterThan(900);
    expect(
      imageHeight,
      `Perplexity capture ${imageHeight}px is short of the ${layout.captureHeight}px conversation`,
    ).toBeGreaterThanOrEqual(Math.floor(layout.captureHeight * 0.9));
    await expect(main.getByText(prompt, { exact: true })).toHaveCount(1);
    await expect(main.locator("button[aria-label='Copy']")).toBeVisible();
    expect(
      await main
        .locator("table")
        .evaluateAll((tables) =>
          tables.every((table) => table.scrollWidth <= table.clientWidth + 1),
        ),
    ).toBe(true);
  } finally {
    await page.evaluate((states) => {
      states.forEach((state) => {
        const target = document.querySelector<HTMLElement>(
          `[data-perplexity-capture-id="${state.id}"]`,
        );
        if (target === null) return;
        if (state.style === null) target.removeAttribute("style");
        else target.setAttribute("style", state.style);
        target.removeAttribute("data-perplexity-capture-id");
      });
    }, restore);
    await expect(page.locator("[data-perplexity-capture-id]")).toHaveCount(0);
  }
}

test("Perplexity authenticated readiness and supervised execution", async () => {
  test.setTimeout(process.env["PERPLEXITY_MANUAL_AUTH"] === "1" ? 35 * 60 * 1000 : 8 * 60 * 1000);
  const cdpEndpoint = process.env["PERPLEXITY_CDP_ENDPOINT"];
  const release = cdpEndpoint === undefined ? acquireLease() : () => undefined;
  const attachedBrowser = cdpEndpoint === undefined ? undefined : await chromium.connectOverCDP(cdpEndpoint);
  const context =
    attachedBrowser?.contexts()[0] ??
    (await chromium.launchPersistentContext(profile, {
      channel: "chrome",
      headless: false,
      viewport: { width: 1400, height: 900 },
      reducedMotion: "reduce",
    }));
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    const approved = await readiness(page);
      console.log(
        JSON.stringify({
          readiness: "PASS",
          visibleModel: approved.model,
          visibleMode: approved.mode,
          visibleModelOptions: approved.modelOptions,
          modelStateKnown: approved.modelStateKnown,
          markedSelectedOptions: approved.markedCount,
          modelMenuOpened: approved.modelMenuOpened,
        }),
      );
    let recordedModel = "MODEL_STATE_UNKNOWN";
    let modelComparability: "VERIFIED" | "UNVERIFIED" = "UNVERIFIED";
    const prompt = process.env["TEST_PROMPT"];
    expect(prompt, "TEST_PROMPT is required").toBeTruthy();
    if (process.env["PERPLEXITY_RECOVERY_ONLY"] === "1") {
      await page.goto(new URL("/library", home).href, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(1000);
      const saved = page.locator(`a[aria-label="${prompt!.replaceAll('"', '\\"')}"][href^='/search/']`).first();
      await expect(saved).toHaveCount(1);
      const href = await saved.getAttribute("href");
      expect(href).toMatch(/^\/search\//u);
      await page.goto(new URL(href!, home).href, { waitUntil: "domcontentloaded" });
      await waitForCompletion(page, prompt!);
      const recoveryOutput = resolve("artifacts", "perplexity", process.env["PERPLEXITY_ARTIFACT_NAME"] ?? "perplexity-live.png");
      mkdirSync(resolve("artifacts", "perplexity"), { recursive: true });
      await capture(page, recoveryOutput, prompt!);
      // Recovery must produce the same row evidence as a fresh execution.
      // Without this the recovery path returned a screenshot and nothing a
      // classifier could read, so recovering a row still lost its answer.
      const recoveredLinks = await collectLinks(page, [
        "main a[href^='http']:not([href*='perplexity.ai'])",
      ]);
      const recoveredWritten = writeRowEvidence({
        capturedAt: new Date().toISOString(),
        rowId: process.env["ROW_ID"] ?? "UNKNOWN",
        row: process.env["ROW_NUMBER"] === undefined ? null : Number(process.env["ROW_NUMBER"]),
        platform: "perplexity",
        prompt: prompt!,
        answerText: (await page.locator("main").innerText()).trim(),
        urls: recoveredLinks,
        citations_rendered: recoveredLinks.length > 0 ? "yes" : "no",
        screenshot: recoveryOutput,
        durableUrl: page.url(),
        observedModel: recordedModel,
        observedMode: approved.mode,
      });
      if (recoveredWritten !== null)
        console.log("Row evidence written to: " + recoveredWritten.written);
      console.log(JSON.stringify({ recovery: "PASS", durableUrl: page.url(), screenshot: recoveryOutput }));
      return;
    }
    if (process.env["PERPLEXITY_READINESS_ONLY"] === "1") return;
    const modelPolicy = process.env["PERPLEXITY_MODEL_POLICY"] ?? "PINNED";
    const expectedMode = process.env["PERPLEXITY_EXPECTED_MODE"];
    expect(expectedMode, "PERPLEXITY_EXPECTED_MODE approval is required").toBeTruthy();
    // Mode is exact, never substring: "Research" contains "search".
    expect(approved.mode.trim().toLowerCase()).toBe(expectedMode!.trim().toLowerCase());

    if (modelPolicy === "UNPINNED_FREE_TIER") {
      // Approved operator policy: this account's free tier never states its
      // active model, so the model is recorded as unknown and comparability as
      // unverified. The model menu is not opened during execution.
      recordedModel = "MODEL_STATE_UNKNOWN";
      modelComparability = "UNVERIFIED";
      // The approved policy forbids touching the model menu during execution.
      expect(
        approved.modelMenuOpened,
        "UNPINNED_FREE_TIER execution must not open the Perplexity model menu",
      ).toBe(false);
      console.log(
        JSON.stringify({
          modelPolicy,
          observedModel: recordedModel,
          mode: approved.mode,
          modelComparability,
          note: "Cross-run model comparability is NOT guaranteed for this Perplexity execution.",
        }),
      );
    } else {
      const expectedModel = process.env["PERPLEXITY_EXPECTED_MODEL"];
      expect(expectedModel, "PERPLEXITY_EXPECTED_MODEL approval is required").toBeTruthy();
      // A pinned plan is never downgraded to unpinned execution.
      expect(
        approved.modelStateKnown,
        `MODEL_STATE_UNKNOWN: Perplexity marked ${String(approved.markedCount)} options as selected; exactly one is required to verify the approved model`,
      ).toBe(true);
      expect(approved.model.trim().toLowerCase()).toBe(expectedModel!.trim().toLowerCase());
      recordedModel = approved.model;
      modelComparability = "VERIFIED";
    }
    await newConversation(page);
    const composer = page.locator("#ask-input[role='textbox']");
    await composer.click();
    await composer.pressSequentially(prompt!, { delay: 10 });
    expect((await composer.textContent())?.replace(/\r\n/gu, "\n")).toBe(
      prompt!.replace(/\r\n/gu, "\n"),
    );
    await composer.press("Enter");
    await expect.poll(() => durablePattern.test(page.url())).toBe(true);
    const durableUrl = page.url();
    const main = page.locator("main");
    await expect(main.getByText(prompt!, { exact: true })).toHaveCount(1);
    await waitForCompletion(page, prompt!);
    const output = resolve(
      "artifacts",
      "perplexity",
      process.env["PERPLEXITY_ARTIFACT_NAME"] ?? "perplexity-live.png",
    );
    mkdirSync(resolve("artifacts", "perplexity"), { recursive: true });
    await capture(page, output, prompt!);
    // Answer-side evidence. Perplexity renders a Sources pane plus inline
    // citation links; both are read, sources first, de-duplicated by href.
    const answerLinks = await collectLinks(page, [
      "main a[href^='http']:not([href*='perplexity.ai'])",
    ]);
    const answerText = (await page.locator("main").innerText()).trim();
    const evidenceWritten = writeRowEvidence({
      capturedAt: new Date().toISOString(),
      rowId: process.env["ROW_ID"] ?? "UNKNOWN",
      row: process.env["ROW_NUMBER"] === undefined ? null : Number(process.env["ROW_NUMBER"]),
      platform: "perplexity",
      prompt: prompt!,
      answerText,
      urls: answerLinks,
      citations_rendered: answerLinks.length > 0 ? "yes" : "no",
      screenshot: output,
      durableUrl,
      observedModel: recordedModel,
      observedMode: approved.mode,
    });
    if (evidenceWritten !== null)
      console.log("Row evidence written to: " + evidenceWritten.written);
    console.log(
      JSON.stringify({
        execution: "PASS",
        durableUrl,
        screenshot: output,
        modelPolicy,
        observedModel: recordedModel,
        mode: approved.mode,
        modelComparability,
      }),
    );
  } finally {
    if (cdpEndpoint === undefined) {
      await context.close();
      release();
    }
  }
});
