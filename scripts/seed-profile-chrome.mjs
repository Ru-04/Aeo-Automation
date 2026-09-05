/**
 * Seed a managed browser profile by signing in through real Google Chrome.
 *
 * Google refuses its sign-in flow inside Playwright's bundled Chromium ("this
 * browser or app may not be secure"). The in-policy answer is not to defeat that
 * check but to avoid it: authentication happens here, in an ordinary Chrome
 * process that this script merely spawns and waits on. There is no Playwright,
 * no CDP and no automation of any kind -- the operator does the whole sign-in by
 * hand, including OTP, CAPTCHA and consent screens.
 *
 * Nothing is extracted. No cookie, token or storage value is read or written by
 * this script; the session persists only because Chrome writes it into the
 * profile directory, which is what the supervised run later reopens.
 *
 * Chrome's process singleton is keyed on --user-data-dir, so this starts its own
 * instance and your everyday Chrome can stay open.
 *
 * Usage:
 *   node scripts/seed-profile-chrome.mjs --profile gemini-user-profile
 *   node scripts/seed-profile-chrome.mjs --profile chatgpt-user-profile
 *   CHROME_PATH="C:\path\to\chrome.exe" node scripts/seed-profile-chrome.mjs --profile ...
 */

import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const CLIENT = "user";
const WORKSPACE = "main";

const HOME_URL = {
  "gemini-user-profile": "https://gemini.google.com/app",
  "chatgpt-user-profile": "https://chatgpt.com",
  "perplexity-profile": "https://www.perplexity.ai/",
  "screencast-profile": "https://www.screencast.com/",
};

const CHROME_CANDIDATES = [
  process.env["CHROME_PATH"],
  // Forward slashes on purpose: Node resolves them on Windows and they need no escaping.
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  `${process.env["LOCALAPPDATA"] ?? ""}/Google/Chrome/Application/chrome.exe`,
].filter((candidate) => typeof candidate === "string" && candidate !== "");

const log = (line) => process.stdout.write(`${line}\n`);

function parseArgs(argv) {
  const index = argv.indexOf("--profile");
  if (index < 0 || argv[index + 1] === undefined) {
    log("Usage: node scripts/seed-profile-chrome.mjs --profile <profileId>");
    log(`Known profiles: ${Object.keys(HOME_URL).join(", ")}`);
    process.exit(2);
  }
  return argv[index + 1];
}

const profileId = parseArgs(process.argv.slice(2));
const homeUrl = HOME_URL[profileId];
if (homeUrl === undefined) {
  log(`REFUSED: unknown profile "${profileId}". Known: ${Object.keys(HOME_URL).join(", ")}`);
  process.exit(2);
}

const chromePath = CHROME_CANDIDATES.find((candidate) => existsSync(candidate));
if (chromePath === undefined) {
  log("REFUSED: Google Chrome was not found.");
  log(`Looked in: ${CHROME_CANDIDATES.join(", ")}`);
  log("Install Chrome, or set CHROME_PATH to its executable.");
  process.exit(2);
}

const profileDir = resolve("profiles", CLIENT, WORKSPACE, profileId);
const leasePath = resolve(profileDir, ".lease.json");
mkdirSync(profileDir, { recursive: true });

let descriptor;
try {
  // "wx" fails if the lease exists: a profile in use is never stolen.
  descriptor = openSync(leasePath, "wx", 0o600);
} catch {
  log(`REFUSED: ${profileId} is already leased (${leasePath}).`);
  process.exit(2);
}
writeFileSync(
  descriptor,
  JSON.stringify({
    schemaVersion: "1",
    profileId,
    clientId: CLIENT,
    workspaceId: WORKSPACE,
    activeRunId: "profile-seed",
    owner: "seed-profile-chrome",
    pid: process.pid,
    acquiredAt: new Date().toISOString(),
  }),
  "utf8",
);
closeSync(descriptor);

const releaseLease = () => {
  try {
    unlinkSync(leasePath);
  } catch {
    /* already released */
  }
};

log(`\nChrome:  ${chromePath}`);
log(`Profile: ${profileDir}`);
log("========================================================");
log("  A real Chrome window is opening. Sign in by hand.");
log("");
log("  - This is ordinary Chrome, not an automated browser,");
log("    so Google's sign-in will work normally.");
log("  - For ChatGPT and Perplexity you may use");
log('    "Continue with Google" once this profile holds the');
log("    Google session -- click it yourself.");
log("  - CLOSE the Chrome window when the platform is loaded");
log("    and you are signed in.");
log("========================================================\n");

const startedAt = Date.now();
const child = spawn(chromePath, [`--user-data-dir=${profileDir}`, "--no-first-run", homeUrl], {
  stdio: "ignore",
  detached: false,
});

child.on("error", (error) => {
  log(`Failed to launch Chrome: ${error.message}`);
  releaseLease();
  process.exitCode = 1;
});

child.on("exit", async (code) => {
  const elapsedMs = Date.now() - startedAt;
  releaseLease();
  log(`Chrome exited (code ${code ?? "null"}) after ${Math.round(elapsedMs / 1000)}s. Lease released.`);

  if (elapsedMs < 5000) {
    log("\nWARNING: Chrome exited almost immediately.");
    log("That usually means it handed the URL to an existing Chrome using the");
    log("same profile directory, so nothing was seeded. Close that window and retry.");
    process.exitCode = 1;
    return;
  }

  // Record that Chrome now owns this directory, so the supervised run reopens it
  // with the same build rather than bundled Chromium.
  try {
    const { defaultRuntimeConfig } = await import("../.build/src/config/runtime-config.js");
    const { ProfileRegistry } = await import("../.build/src/persistence/profile-registry.js");
    const { resolveClientWorkspaceStorage } = await import(
      "../.build/src/persistence/storage-layout.js"
    );
    const layout = resolveClientWorkspaceStorage(defaultRuntimeConfig(), CLIENT, WORKSPACE);
    new ProfileRegistry(layout).setBrowserChannel(profileId, "chrome");
    log(`Registry updated: ${profileId} is now owned by browserChannel "chrome".`);
  } catch (error) {
    log(`\nNOTE: could not record browserChannel for ${profileId}: ${error?.message ?? error}`);
    log("The session is still seeded. Register the profile, then re-run to record it.");
  }

  log(`\nNext: verify read-only, without arming anything:`);
  log(
    profileId === "gemini-user-profile"
      ? "  node scripts/diagnose-gemini-auth.mjs"
      : "  node scripts/diagnose-chatgpt-auth.mjs",
  );
});
