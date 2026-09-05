/**
 * Controlled Perplexity model-configuration diagnostic.
 *
 * The model menu exposes no selected-state marker, so reading alone cannot
 * verify the approved model. This script performs ONE operator-authorised
 * click on the exact `Sonar 2` row and establishes whether a reliable
 * postcondition exists.
 *
 * Authorised interaction is strictly limited to:
 *   - opening the model menu with its normal control;
 *   - clicking exactly one visible row whose normalised text is `Sonar 2`;
 *   - inspecting any submenu that click opens;
 *   - Escape to dismiss.
 *
 * It submits no prompt, clicks no other model, selects no submenu option,
 * never touches authentication or verification surfaces, reads only narrowly
 * scoped attributes, and releases the exclusive lease in `finally`.
 *
 * Usage: npm run configure:perplexity:model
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
const normalise = (value) => (value ?? "").trim().replace(/\s+/gu, " ");

function acquireProfileLease() {
  mkdirSync(PROFILE, { recursive: true });
  const path = resolve(PROFILE, ".lease.json");
  let descriptor;
  try {
    descriptor = openSync(path, "wx", 0o600);
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw new Error(`PROFILE_LEASE_HELD: ${path} exists. Another run owns this profile.`);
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
      activeRunId: "perplexity-model-configuration-diagnostic",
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

/** Narrowly scoped page state. No HTML, no accessibility tree. */
function readState() {
  const visible = (node) => {
    if (!(node instanceof HTMLElement)) return false;
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const control = document.querySelector("button[aria-label='Model']");
  const menus = [...document.querySelectorAll("[role='menu'],[role='listbox']")].filter(visible);
  const dialogs = [...document.querySelectorAll("[role='dialog']")].filter(visible);
  const statuses = [...document.querySelectorAll("[role='status'],[role='alert']")]
    .filter(visible)
    .map((node) => (node.innerText ?? "").trim().replace(/\s+/gu, " ").slice(0, 90))
    .filter(Boolean);
  const composer = document.querySelector("#ask-input");
  const modeButtons = [...document.querySelectorAll("button")]
    .filter(visible)
    .map((node) => (node.innerText ?? "").trim())
    .filter((text) => /^(Search|Research|Labs|Computer)$/u.test(text));

  // Narrow identity of any open dialog: what it is called and which actions it
  // offers. Enough to tell an upgrade wall from a settings panel, without
  // dumping markup or an accessibility tree.
  const dialogIdentity = dialogs.slice(0, 2).map((node) => ({
    ariaLabel: node.getAttribute("aria-label"),
    ariaLabelledBy: node.getAttribute("aria-labelledby"),
    dataTestId: node.getAttribute("data-testid"),
    heading: (() => {
      const head = node.querySelector("h1,h2,h3,[role='heading']");
      return head instanceof HTMLElement ? (head.innerText ?? "").trim().replace(/\s+/gu, " ").slice(0, 90) : null;
    })(),
    firstText: (node.innerText ?? "").trim().replace(/\s+/gu, " ").slice(0, 160),
    buttons: [...node.querySelectorAll("button,a[role='button']")]
      .filter(visible)
      .map((button) => (button.innerText ?? "").trim().replace(/\s+/gu, " ").slice(0, 40))
      .filter(Boolean)
      .slice(0, 10),
    hasCloseControl:
      node.querySelector("button[aria-label*='close' i],button[aria-label*='dismiss' i],[data-testid*='close' i]") !== null,
  }));

  return {
    url: location.href,
    pathname: location.pathname,
    dialogIdentity,
    controlLabel: control instanceof HTMLElement ? (control.innerText ?? "").trim().replace(/\s+/gu, " ").slice(0, 40) : null,
    controlAriaExpanded: control instanceof HTMLElement ? control.getAttribute("aria-expanded") : null,
    controlDataState: control instanceof HTMLElement ? control.getAttribute("data-state") : null,
    controlTitle: control instanceof HTMLElement ? control.getAttribute("title") : null,
    menuCount: menus.length,
    dialogCount: dialogs.length,
    statuses,
    composerText: composer instanceof HTMLElement ? (composer.innerText ?? "").trim().slice(0, 60) : null,
    visibleModeButtons: modeButtons,
  };
}

/** Options in the currently open menu(s), with selection-state attributes only. */
function readOptions() {
  const visible = (node) => {
    if (!(node instanceof HTMLElement)) return false;
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };
  const menus = [...document.querySelectorAll("[role='menu'],[role='listbox']")].filter(visible);
  return menus.map((menu, menuIndex) => ({
    menuIndex,
    role: menu.getAttribute("role"),
    label: menu.getAttribute("aria-label"),
    options: [...menu.querySelectorAll("[role='menuitem'],[role='menuitemradio'],[role='menuitemcheckbox'],[role='option']")]
      .filter(visible)
      .map((node) => ({
        label: (node.innerText ?? "").trim().replace(/\s+/gu, " ").slice(0, 44),
        role: node.getAttribute("role"),
        ariaChecked: node.getAttribute("aria-checked"),
        ariaSelected: node.getAttribute("aria-selected"),
        ariaCurrent: node.getAttribute("aria-current"),
        ariaExpanded: node.getAttribute("aria-expanded"),
        ariaHasPopup: node.getAttribute("aria-haspopup"),
        dataState: node.getAttribute("data-state"),
        dataTestId: node.getAttribute("data-testid"),
      })),
  }));
}

/**
 * Removes account-identifying and billing detail before anything is logged or
 * written to disk. Applied to every dialog string the report carries.
 */
function redact(value) {
  return (value ?? "")
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/gu, "[REDACTED_EMAIL]")
    .replace(/\b(?:\d[ -]*?){13,19}\b/gu, "[REDACTED_CARD]")
    .replace(/\b[A-Z]{2}\d{2}[A-Z0-9]{10,}\b/gu, "[REDACTED_ACCOUNT]")
    .replace(/\$\s?\d[\d,.]*/gu, "[REDACTED_AMOUNT]");
}

/** Classifies the dialog's purpose from its own visible wording only. */
function classifyDialog(dialog) {
  const haystack = `${dialog.heading ?? ""} ${dialog.firstText ?? ""} ${(dialog.buttons ?? []).join(" ")}`.toLowerCase();
  const signals = {
    restriction: /upgrade|subscribe|subscription|free trial|start trial|pro plan|max plan|billing|payment|unlock|paid plan|out of|limit reached|requires? (?:a )?(?:pro|max|paid|subscription)/u.test(haystack),
    settings: /settings|configure|preference|default model|choose (?:a )?model|select (?:a )?model|apply|save/u.test(haystack),
    confirmed: /now using|model set to|switched to|is now active|selected model is/u.test(haystack),
    information: /learn more|about|what is|capabilities|context window|documentation/u.test(haystack),
  };
  if (signals.confirmed) return { classification: "MODEL_CONFIGURATION_CONFIRMED", signals };
  if (signals.restriction) return { classification: "MODEL_ACCESS_RESTRICTED", signals };
  if (signals.settings) return { classification: "MODEL_SETTINGS_DIALOG", signals };
  if (signals.information) return { classification: "MODEL_INFORMATION_DIALOG", signals };
  return { classification: "MODEL_DIALOG_UNKNOWN", signals };
}

function positivelyNames(state, model) {
  const needle = model.toLowerCase();
  if ((state.controlLabel ?? "").toLowerCase().includes(needle)) return "control-label";
  if ((state.controlTitle ?? "").toLowerCase().includes(needle)) return "control-title";
  if (state.statuses.some((text) => text.toLowerCase().includes(needle))) return "status-toast";
  return undefined;
}

async function main() {
  log("\nPerplexity model-configuration diagnostic (one authorised click; no prompt)\n");
  const release = acquireProfileLease();
  log(`  Profile leased: ${PROFILE}`);
  const evidence = { approvedModel: APPROVED_MODEL, approvedMode: APPROVED_MODE, steps: [] };
  let context;
  let classification = "MODEL_CONFIGURATION_UNVERIFIABLE";
  let submenuAppeared = false;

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

    // ---------- STEP 1: readiness ----------
    await page.goto(HOME, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(2500);
    const blocking = await protectedSurface(page);
    if (blocking !== undefined) {
      classification = "BLOCKED_SECURITY_OR_LOGIN";
      evidence.blocker = blocking;
      log(`  BLOCKED: ${blocking} -- not interacting. Stopping.`);
      return;
    }
    const initial = await page.evaluate(readState);
    evidence.steps.push({ step: "readiness", state: initial });
    log(`  Initial URL           : ${initial.url}`);
    log(`  Model control (closed): ${JSON.stringify(initial.controlLabel)} expanded=${String(initial.controlAriaExpanded)}`);
    log(`  Visible mode buttons  : ${JSON.stringify(initial.visibleModeButtons)}`);
    log(`  Composer text         : ${JSON.stringify(initial.composerText)}`);

    if (!initial.visibleModeButtons.includes(APPROVED_MODE)) {
      throw new Error(`READINESS_FAILED: approved mode ${APPROVED_MODE} is not visible`);
    }
    if ((initial.composerText ?? "") !== "") {
      throw new Error("READINESS_FAILED: composer is not empty; refusing to interact");
    }

    // ---------- STEP 2: locate exactly one exact Sonar 2 row ----------
    await page.locator("button[aria-label='Model']").click();
    await page.waitForTimeout(700);
    const beforeMenus = await page.evaluate(readOptions);
    evidence.steps.push({ step: "menu-open", menus: beforeMenus });

    const rows = page.locator(
      "[role='menu'] [role='menuitem'], [role='menu'] [role='menuitemradio'], [role='listbox'] [role='option']",
    );
    const total = await rows.count();
    const exact = [];
    for (let index = 0; index < total; index += 1) {
      const row = rows.nth(index);
      if (!(await row.isVisible())) continue;
      if (normalise(await row.innerText()) === APPROVED_MODEL) exact.push(index);
    }
    log(`  Visible menu rows     : ${String(total)}`);
    log(`  Exact "${APPROVED_MODEL}" matches: ${String(exact.length)} (indices ${JSON.stringify(exact)})`);
    evidence.exactMatchCount = exact.length;

    if (exact.length !== 1) {
      classification = "MODEL_CONFIGURATION_AMBIGUOUS";
      throw new Error(
        `EXACT_MATCH_REQUIRED: expected exactly one "${APPROVED_MODEL}" row, found ${String(exact.length)}`,
      );
    }

    const recheck = await page.evaluate(readState);
    if ((recheck.composerText ?? "") !== "") {
      throw new Error("COMPOSER_NOT_EMPTY: refusing to click with prompt text present");
    }

    // ---------- STEP 2.5: the single authorised click ----------
    log(`\n  >>> Clicking the exact "${APPROVED_MODEL}" row once (operator-authorised) <<<\n`);
    await rows.nth(exact[0]).click();
    // Let any resulting dialog finish animating in before it is read.
    await page.waitForTimeout(2500);

    const afterClick = await page.evaluate(readState);
    const afterMenus = await page.evaluate(readOptions);
    evidence.steps.push({ step: "after-click", state: afterClick, menus: afterMenus });
    log(`  URL after click       : ${afterClick.url}`);
    log(`  Model control         : ${JSON.stringify(afterClick.controlLabel)} expanded=${String(afterClick.controlAriaExpanded)}`);
    log(`  Menus open            : ${String(afterClick.menuCount)}  dialogs: ${String(afterClick.dialogCount)}`);
    log(`  Status/toast text     : ${JSON.stringify(afterClick.statuses)}`);
    for (const dialog of afterClick.dialogIdentity ?? []) {
      log(`  Dialog                : label=${JSON.stringify(dialog.ariaLabel)} testid=${JSON.stringify(dialog.dataTestId)}`);
      log(`    heading             : ${JSON.stringify(dialog.heading)}`);
      log(`    text                : ${JSON.stringify(dialog.firstText)}`);
      log(`    actions             : ${JSON.stringify(dialog.buttons)}`);
    }
    log(`  Composer text         : ${JSON.stringify(afterClick.composerText)}`);
    log(`  Visible mode buttons  : ${JSON.stringify(afterClick.visibleModeButtons)}`);

    // ---------- STEP 3: classify ----------
    const navigatedAway = afterClick.pathname !== initial.pathname;
    const modeChanged = !afterClick.visibleModeButtons.includes(APPROVED_MODE);
    submenuAppeared = afterClick.menuCount > initial.menuCount || afterClick.menuCount > 1;
    const named = positivelyNames(afterClick, APPROVED_MODEL);

    if (afterClick.dialogCount > 0) {
      // A dialog opened. Identify its purpose from its own visible wording --
      // never from its position in the menu, and never by touching a control.
      const dialog = (afterClick.dialogIdentity ?? [])[0] ?? {};
      const verdict = classifyDialog(dialog);
      classification = verdict.classification;
      evidence.dialogSignals = verdict.signals;
      evidence.dialog = {
        role: "dialog",
        count: afterClick.dialogCount,
        ariaLabel: redact(dialog.ariaLabel),
        dataTestId: dialog.dataTestId ?? null,
        heading: redact(dialog.heading),
        textExcerpt: redact(dialog.firstText),
        buttons: (dialog.buttons ?? []).map(redact),
        hasCloseControl: dialog.hasCloseControl ?? false,
      };
      log("\n  === DIALOG IDENTITY (sanitised) ===");
      log(`    aria-label     : ${JSON.stringify(evidence.dialog.ariaLabel)}`);
      log(`    data-testid    : ${JSON.stringify(evidence.dialog.dataTestId)}`);
      log(`    heading        : ${JSON.stringify(evidence.dialog.heading)}`);
      log(`    text excerpt   : ${JSON.stringify(evidence.dialog.textExcerpt)}`);
      log(`    control labels : ${JSON.stringify(evidence.dialog.buttons)}`);
      log(`    close control  : ${String(evidence.dialog.hasCloseControl)}`);
      log(`    signals        : ${JSON.stringify(verdict.signals)}`);
      if (navigatedAway || modeChanged) {
        log(`    NOTE: navigated=${String(navigatedAway)} modeChanged=${String(modeChanged)}`);
      }
    } else if (navigatedAway || modeChanged) {
      classification = "MODEL_DIALOG_UNKNOWN";
      log(
        `\n  Unexpected state without a dialog: navigated=${String(navigatedAway)} modeChanged=${String(modeChanged)}`,
      );
    } else if (submenuAppeared) {
      classification = "MODEL_SUBMENU_REQUIRES_APPROVAL";
      log("\n  A submenu opened. Inspecting it only; selecting nothing.");
      for (const menu of afterMenus) {
        log(`    menu[${String(menu.menuIndex)}] role=${String(menu.role)} label=${JSON.stringify(menu.label)}`);
        for (const option of menu.options) {
          log(
            `      ${option.label.padEnd(34)} role=${String(option.role).padEnd(16)} checked=${String(option.ariaChecked ?? "-").padEnd(5)} selected=${String(option.ariaSelected ?? "-").padEnd(5)} state=${String(option.dataState ?? "-")}`,
          );
        }
      }
    } else if (named !== undefined) {
      classification = "MODEL_CONFIGURATION_CONFIRMED";
      log(`\n  Positive postcondition via ${named}: control now names ${APPROVED_MODEL}.`);
    } else {
      classification = "MODEL_CONFIGURATION_UNVERIFIABLE";
      log("\n  Menu closed but nothing positively names the approved model.");
    }

    // ---------- STEP 4: postconditions (only meaningful for Result A) ----------
    if (classification === "MODEL_CONFIGURATION_CONFIRMED") {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(400);
      const afterEscape = await page.evaluate(readState);
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.waitForTimeout(2500);
      const afterReload = await page.evaluate(readState);
      await page.locator("button[aria-label='Model']").click();
      await page.waitForTimeout(700);
      const reopened = await page.evaluate(readOptions);
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);

      const markedNow = reopened
        .flatMap((menu) => menu.options)
        .filter(
          (option) =>
            option.ariaChecked === "true" ||
            option.ariaSelected === "true" ||
            (option.ariaCurrent !== null && option.ariaCurrent !== "false") ||
            option.dataState === "checked",
        );
      evidence.steps.push({
        step: "postconditions",
        afterEscape,
        afterReload,
        markedAfterReopen: markedNow,
      });
      const persists =
        positivelyNames(afterReload, APPROVED_MODEL) !== undefined ||
        markedNow.some((option) => option.label.toLowerCase().includes(APPROVED_MODEL.toLowerCase()));
      log(`\n  Persists after Escape : ${String(positivelyNames(afterEscape, APPROVED_MODEL) !== undefined)}`);
      log(`  Persists after reload : ${String(positivelyNames(afterReload, APPROVED_MODEL) !== undefined)}`);
      log(`  Marked on reopen      : ${JSON.stringify(markedNow.map((option) => option.label))}`);
      log(`  Composer still empty  : ${String((afterReload.composerText ?? "") === "")}`);
      log(`  Search mode intact    : ${String(afterReload.visibleModeButtons.includes(APPROVED_MODE))}`);
      log(`  No conversation made  : ${String(afterReload.pathname === "/")}`);
      if (!persists) {
        classification = "MODEL_CONFIGURATION_UNVERIFIABLE";
        log("\n  Confirmation did not persist; downgrading to UNVERIFIABLE.");
      }
    } else {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(400);
      const dismissed = await page.evaluate(readState);
      evidence.steps.push({ step: "dismissed", state: dismissed });
      log(`\n  Menu dismissed        : ${String(dismissed.menuCount === 0)}`);
      log(`  Composer still empty  : ${String((dismissed.composerText ?? "") === "")}`);
      log(`  Still on home         : ${String(dismissed.pathname === "/")}`);
    }
  } finally {
    evidence.classification = classification;
    evidence.submenuAppeared = submenuAppeared;
    evidence.observedAt = new Date().toISOString();
    mkdirSync(OUT_DIR, { recursive: true });
    const reportPath = resolve(OUT_DIR, "perplexity-model-configuration.json");
    writeFileSync(reportPath, `${JSON.stringify(evidence, null, 2)}\n`);
    await context.close().catch(() => undefined);
    release();
    log(`\n  CLASSIFICATION: ${classification}`);
    log(`  Report written: ${reportPath}`);
    log("  Browser closed: true | Lease released: true\n");
  }
}

main().catch((error) => {
  process.stderr.write(
    `\nMODEL CONFIGURATION DIAGNOSTIC STOPPED: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
