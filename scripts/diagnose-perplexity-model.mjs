/**
 * Read-only Perplexity model-menu diagnostic.
 *
 * Readiness currently reports the model control's own label ("Model") when it
 * cannot find a checked option. That is not a model name, and asserting an
 * approved model against it would produce a green result that proves nothing.
 * This script establishes how Perplexity positively marks the selected model.
 *
 * Strictly bounded behaviour:
 *   - submits no prompt;
 *   - never clicks a model option, so the selection cannot change;
 *   - opens the menu with its normal control and closes it with Escape;
 *   - reads only narrowly scoped attributes -- never full HTML or a11y trees;
 *   - never reads or records credentials, cookies, storage or account labels;
 *   - holds the exclusive profile lease and releases it in `finally`.
 *
 * Usage: npm run diagnose:perplexity:model
 */

import { chromium } from "playwright";
import { closeSync, mkdirSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const HOME = "https://www.perplexity.ai/";
const PROFILE = resolve("profiles", "user", "main", "perplexity-profile");
const OUT_DIR = resolve("artifacts", "perplexity-discovery");
const APPROVED_MODEL = process.env["PERPLEXITY_EXPECTED_MODEL"] ?? "Sonar 2";
const APPROVED_MODE = process.env["PERPLEXITY_EXPECTED_MODE"] ?? "Search";

const log = (line) => process.stdout.write(`${line}\n`);

function acquireProfileLease() {
  mkdirSync(PROFILE, { recursive: true });
  const path = resolve(PROFILE, ".lease.json");
  let descriptor;
  try {
    descriptor = openSync(path, "wx", 0o600);
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw new Error(
        `PROFILE_LEASE_HELD: ${path} exists. Another run owns this profile; release it manually.`,
      );
    }
    throw error;
  }
  writeFileSync(
    descriptor,
    JSON.stringify({
      schemaVersion: "1",
      profileId: "perplexity-profile",
      clientId: "user",
      workspaceId: "main",
      activeRunId: "perplexity-model-menu-diagnostic",
      owner: "diagnostic-script",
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

async function protectedSurface(page) {
  if (page.frames().some((frame) => /challenges\.cloudflare\.com|turnstile/iu.test(frame.url()))) {
    return "cloudflare-frame";
  }
  const challenge = page.getByText(
    /^(Verify you are human|Performing security verification|Checking your browser)$/iu,
  );
  for (let index = 0; index < (await challenge.count()); index += 1) {
    if (await challenge.nth(index).isVisible()) return "verification-text";
  }
  const signedOut = page.getByText(/^(Sign in|Log in)$/iu);
  for (let index = 0; index < (await signedOut.count()); index += 1) {
    if (await signedOut.nth(index).isVisible()) return "signed-out";
  }
  return undefined;
}

async function waitForOperator(page) {
  const blocking = await protectedSurface(page);
  if (blocking === undefined) return;
  log("");
  log("  ============================================================");
  log(`  MANUAL_ACTION_REQUIRED: ${blocking}`);
  log("  Complete verification / sign-in yourself in the open window.");
  log("  This script will not touch that screen. Waiting up to 15 min.");
  log("  ============================================================");
  const deadline = Date.now() + 15 * 60 * 1000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(2000);
    if ((await protectedSurface(page)) === undefined) {
      log("  Cleared by operator. Continuing.\n");
      return;
    }
  }
  throw new Error("BLOCKED: protected surface was not cleared within the wait window");
}

/**
 * Reads narrowly scoped selection state from each visible menu option.
 * Attribute reads only -- no innerHTML, no serialised accessibility tree.
 */
function readMenuOptions() {
  const OPTION_ROLES = "[role='menuitemradio'],[role='menuitemcheckbox'],[role='option'],[role='menuitem']";
  const container = document.querySelector("[role='menu'],[role='listbox'],[role='dialog']");
  const scope = container ?? document;
  const options = [...scope.querySelectorAll(OPTION_ROLES)].filter((node) => {
    if (!(node instanceof HTMLElement)) return false;
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  });

  return {
    containerRole: container instanceof HTMLElement ? container.getAttribute("role") : null,
    containerActiveDescendant:
      container instanceof HTMLElement ? container.getAttribute("aria-activedescendant") : null,
    options: options.map((node) => {
      const label = (node.innerText ?? "").trim().replace(/\s+/gu, " ").slice(0, 40);
      // "Selected marker" evidence: an icon rendered as a direct trailing child
      // is how many menus indicate the active row without an ARIA attribute.
      const svgCount = node.querySelectorAll("svg").length;
      const lastChild = node.lastElementChild;
      const trailingIcon =
        lastChild instanceof Element &&
        (lastChild.tagName.toLowerCase() === "svg" || lastChild.querySelector("svg") !== null);
      return {
        label,
        role: node.getAttribute("role"),
        ariaChecked: node.getAttribute("aria-checked"),
        ariaSelected: node.getAttribute("aria-selected"),
        ariaCurrent: node.getAttribute("aria-current"),
        ariaDisabled: node.getAttribute("aria-disabled"),
        dataState: node.getAttribute("data-state"),
        dataTestId: node.getAttribute("data-testid"),
        dataValue: node.getAttribute("data-value"),
        id: node.id || null,
        svgCount,
        trailingIcon,
      };
    }),
  };
}

/** Narrowly scoped state of the model control itself. */
function readControlState() {
  const control = document.querySelector("button[aria-label='Model']");
  if (!(control instanceof HTMLElement)) return null;
  return {
    label: (control.innerText ?? "").trim().replace(/\s+/gu, " ").slice(0, 40),
    ariaExpanded: control.getAttribute("aria-expanded"),
    ariaHasPopup: control.getAttribute("aria-haspopup"),
    ariaControls: control.getAttribute("aria-controls"),
    dataState: control.getAttribute("data-state"),
    dataTestId: control.getAttribute("data-testid"),
    title: control.getAttribute("title"),
  };
}

function classifySelection(options) {
  const markers = [
    ["aria-checked", (option) => option.ariaChecked === "true"],
    ["aria-selected", (option) => option.ariaSelected === "true"],
    ["aria-current", (option) => option.ariaCurrent !== null && option.ariaCurrent !== "false"],
    ["data-state=checked", (option) => option.dataState === "checked" || option.dataState === "active"],
  ];
  for (const [name, predicate] of markers) {
    const matched = options.filter((option) => predicate(option));
    if (matched.length === 1) return { marker: name, selected: matched[0], ambiguity: "NONE" };
    if (matched.length > 1) {
      return { marker: name, selected: undefined, ambiguity: `MULTIPLE_MARKERS(${String(matched.length)})` };
    }
  }
  const iconed = options.filter((option) => option.trailingIcon);
  if (iconed.length === 1) return { marker: "trailing-icon", selected: iconed[0], ambiguity: "WEAK_EVIDENCE" };
  return { marker: undefined, selected: undefined, ambiguity: "NO_SELECTED_MARKER" };
}

async function main() {
  log("\nPerplexity model-menu diagnostic (read-only; no prompt, no selection change)\n");
  const release = acquireProfileLease();
  log(`  Profile leased: ${PROFILE}`);
  let context;
  let browserClosed = false;
  let leaseReleased = false;
  try {
    context = await chromium.launchPersistentContext(PROFILE, {
      headless: false,
      viewport: { width: 1400, height: 900 },
      reducedMotion: "reduce",
    });
  } catch (error) {
    release();
    throw error;
  }

  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(HOME, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(2500);
    await waitForOperator(page);

    // --- readiness: authenticated, composer present, Search mode visible ---
    const composer = page.locator("#ask-input[role='textbox']");
    const composerCount = await composer.count();
    const modeControl = page.getByRole("button", { name: /^Search$/u }).first();
    const modeVisible = await modeControl.isVisible().catch(() => false);
    const modeLabel = modeVisible ? (await modeControl.innerText()).trim() : "";
    log(`  Composer visible      : ${String(composerCount)}`);
    log(`  Mode control          : ${JSON.stringify(modeLabel)} (approved: ${JSON.stringify(APPROVED_MODE)})`);
    if (composerCount !== 1) throw new Error("READINESS_FAILED: expected exactly one visible composer");
    if (!modeLabel.toLowerCase().includes(APPROVED_MODE.toLowerCase())) {
      throw new Error(`READINESS_FAILED: visible mode ${JSON.stringify(modeLabel)} does not match approval`);
    }

    // --- open the model menu with its normal control ---
    const control = page.locator("button[aria-label='Model']");
    if ((await control.count()) !== 1) throw new Error("MODEL_CONTROL_UNAVAILABLE: expected exactly one");
    const beforeOpen = await page.evaluate(readControlState);
    log(`  Model control (closed): ${JSON.stringify(beforeOpen)}`);

    await control.click();
    await page.waitForTimeout(600);
    const afterOpen = await page.evaluate(readControlState);
    const menu = await page.evaluate(readMenuOptions);
    log(`  Model control (open)  : aria-expanded=${String(afterOpen?.ariaExpanded)} data-state=${String(afterOpen?.dataState)}`);
    log(`  Menu container        : role=${String(menu.containerRole)} activedescendant=${String(menu.containerActiveDescendant)}`);

    const verdict = classifySelection(menu.options);

    log("\n  === MODEL OPTIONS ===");
    log(
      `  ${"label".padEnd(26)} ${"role".padEnd(17)} ${"aria-checked".padEnd(13)} ${"aria-selected".padEnd(14)} ${"data-state".padEnd(11)} evidence`,
    );
    for (const option of menu.options) {
      const evidence = [
        option.ariaChecked === "true" ? "aria-checked" : null,
        option.ariaSelected === "true" ? "aria-selected" : null,
        option.ariaCurrent !== null && option.ariaCurrent !== "false" ? `aria-current=${option.ariaCurrent}` : null,
        option.dataState === "checked" || option.dataState === "active" ? `data-state=${option.dataState}` : null,
        option.trailingIcon ? "trailing-icon" : null,
        option.dataTestId ? `testid=${option.dataTestId}` : null,
      ]
        .filter(Boolean)
        .join(", ");
      log(
        `  ${option.label.padEnd(26)} ${String(option.role ?? "-").padEnd(17)} ${String(option.ariaChecked ?? "-").padEnd(13)} ${String(option.ariaSelected ?? "-").padEnd(14)} ${String(option.dataState ?? "-").padEnd(11)} ${evidence || "-"}`,
      );
    }

    // --- close the menu normally and confirm it closed ---
    await page.keyboard.press("Escape");
    await page.waitForTimeout(500);
    const afterClose = await page.evaluate(readControlState);
    const remaining = await page.evaluate(() => {
      const container = document.querySelector("[role='menu'],[role='listbox']");
      if (!(container instanceof HTMLElement)) return 0;
      const rect = container.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 ? container.querySelectorAll("[role]").length : 0;
    });
    const menuClosed = remaining === 0 && afterClose?.ariaExpanded !== "true";
    log(`\n  Menu closed via Escape: ${String(menuClosed)} (residual option nodes: ${String(remaining)})`);

    log("\n  === SELECTION VERDICT ===");
    log(`    marker            : ${String(verdict.marker ?? "NONE")}`);
    log(`    selected model    : ${String(verdict.selected?.label ?? "UNKNOWN")}`);
    log(`    ambiguity         : ${verdict.ambiguity}`);
    const matchesApproved = verdict.selected?.label?.toLowerCase().includes(APPROVED_MODEL.toLowerCase()) === true;
    log(`    matches approved  : ${String(matchesApproved)} (approved: ${JSON.stringify(APPROVED_MODEL)})`);

    mkdirSync(OUT_DIR, { recursive: true });
    const reportPath = resolve(OUT_DIR, "perplexity-model-menu-diagnostic.json");
    writeFileSync(
      reportPath,
      `${JSON.stringify(
        {
          schemaVersion: "1",
          observedAt: new Date().toISOString(),
          approvedModel: APPROVED_MODEL,
          approvedMode: APPROVED_MODE,
          observedMode: modeLabel,
          control: { beforeOpen, afterOpen, afterClose },
          menu,
          verdict: { ...verdict, matchesApproved },
          menuClosed,
        },
        null,
        2,
      )}\n`,
    );
    log(`\n  Report written: ${reportPath}`);

    if (!menuClosed) throw new Error("MENU_NOT_CLOSED: the model menu did not close after Escape");
  } finally {
    await context.close().catch(() => undefined);
    browserClosed = true;
    release();
    leaseReleased = true;
    log(`  Browser closed: ${String(browserClosed)} | Lease released: ${String(leaseReleased)}\n`);
  }
}

main().catch((error) => {
  process.stderr.write(
    `\nMODEL DIAGNOSTIC FAILED: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
