import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { chromium, type BrowserContext } from "playwright";

import {
  resolveConfiguredDirectory,
  resolveProbeProfileDirectory,
} from "../config/runtime-config.js";
import { resolveSafeChild } from "../config/path-safety.js";
import { gate, type ReleaseGateItem } from "../domain/release-gate.js";
import type { RuntimeConfig } from "../domain/runtime-config.js";

const LOCAL_ORIGIN = "http://phase0.local";
const EMPTY_PAGE =
  "<!doctype html><html><head><title>Phase 0 Probe</title></head><body>Local probe</body></html>";

async function launch(config: RuntimeConfig, profileDirectory: string): Promise<BrowserContext> {
  return chromium.launchPersistentContext(profileDirectory, {
    headless: false,
    timeout: config.browser.launchTimeoutMs,
    reducedMotion: "reduce",
  });
}

async function openLocalProbePage(context: BrowserContext) {
  const page = await context.newPage();
  await page.route(`${LOCAL_ORIGIN}/**`, async (route) => {
    await route.fulfill({ status: 200, contentType: "text/html", body: EMPTY_PAGE });
  });
  await page.goto(`${LOCAL_ORIGIN}/probe`, { waitUntil: "domcontentloaded" });
  return page;
}

function listFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  const found: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = resolveSafeChild(root, join(directory, entry.name));
      if (entry.isDirectory()) visit(path);
      else found.push(path.slice(root.length + 1));
    }
  };
  visit(root);
  return found.sort();
}

export async function runBrowserRuntimeProbe(config: RuntimeConfig): Promise<ReleaseGateItem> {
  const profiles = resolveConfiguredDirectory(config, "profiles");
  const profileDirectory = resolveSafeChild(
    profiles,
    `phase0-browser-runtime-${String(process.pid)}`,
  );
  mkdirSync(profileDirectory, { recursive: false });
  let context: BrowserContext | undefined;
  try {
    context = await launch(config, profileDirectory);
    const page = await openLocalProbePage(context);
    const title = await page.title();
    return gate(
      "browser-runtime",
      "Headed persistent browser runtime",
      title === "Phase 0 Probe",
      title === "Phase 0 Probe"
        ? "Persistent context launched headed, opened a local page, and responded"
        : "Persistent context opened but local probe page validation failed",
    );
  } catch (error) {
    return gate(
      "browser-runtime",
      "Headed persistent browser runtime",
      false,
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    await context?.close().catch(() => {
      return undefined;
    });
    if (existsSync(profileDirectory)) rmSync(profileDirectory, { recursive: true, force: true });
  }
}

export async function runSessionRetentionProbe(config: RuntimeConfig): Promise<ReleaseGateItem[]> {
  const profileDirectory = resolveProbeProfileDirectory(config);
  const runsDirectory = resolveConfiguredDirectory(config, "runs");
  mkdirSync(profileDirectory, { recursive: true });
  const filesBefore = listFiles(runsDirectory);
  const marker = randomUUID();
  let firstContext: BrowserContext | undefined;
  let secondContext: BrowserContext | undefined;

  try {
    firstContext = await launch(config, profileDirectory);
    const firstPage = await openLocalProbePage(firstContext);
    await firstPage.evaluate((value) => {
      localStorage.setItem("phase0-retention-marker", value);
    }, marker);
    await firstContext.close();
    firstContext = undefined;

    const profilePersisted =
      existsSync(profileDirectory) && statSync(profileDirectory).isDirectory();
    secondContext = await launch(config, profileDirectory);
    const secondPage = await openLocalProbePage(secondContext);
    const observed = await secondPage.evaluate(() =>
      localStorage.getItem("phase0-retention-marker"),
    );
    await secondPage.evaluate(() => {
      localStorage.removeItem("phase0-retention-marker");
    });

    const filesAfter = listFiles(runsDirectory);
    const artifactsUnchanged = JSON.stringify(filesBefore) === JSON.stringify(filesAfter);
    return [
      gate(
        "session-retention",
        "Persistent profile session retention",
        profilePersisted && observed === marker,
        profilePersisted && observed === marker
          ? "Local probe state survived a clean browser restart in the same dedicated profile"
          : "Local probe state did not survive browser restart",
      ),
      gate(
        "session-artifact-isolation",
        "Browser storage artifact isolation",
        artifactsUnchanged,
        artifactsUnchanged
          ? "Session probe did not create or copy files into the run-artifact directory"
          : "Run-artifact directory changed during the session probe",
      ),
    ];
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return [
      gate("session-retention", "Persistent profile session retention", false, detail),
      gate("session-artifact-isolation", "Browser storage artifact isolation", false, detail),
    ];
  } finally {
    await firstContext?.close().catch(() => {
      return undefined;
    });
    await secondContext?.close().catch(() => {
      return undefined;
    });
  }
}
