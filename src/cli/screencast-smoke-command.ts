import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import { PlaywrightScreencastAdapter } from "../browser/adapters/screencast/screencast-adapter.js";
import { PlaywrightScreencastPageResolver } from "../browser/adapters/screencast/playwright-dom.js";
import { isScreencastItemUrl } from "../browser/adapters/screencast/contracts.js";
import type { ScreencastAdapter } from "../browser/adapters/screencast/contracts.js";
import { PlaywrightBrowserSessionManager } from "../browser/playwright-session-manager.js";
import type { RuntimeConfig } from "../domain/runtime-config.js";
import { ProfileLeaseManager } from "../infrastructure/profile-lease-manager.js";
import { ProfileRegistry } from "../persistence/profile-registry.js";
import {
  initializeClientWorkspaceStorage,
  resolveClientWorkspaceStorage,
} from "../persistence/storage-layout.js";

export interface ScreencastSmokeOptions {
  readonly configPath?: string;
  readonly clientId: string;
  readonly workspaceId: string;
  /** An existing approved image. Never a fresh AI-platform submission. */
  readonly imagePath: string;
  /** Nothing touches the network without this. */
  readonly confirmLive: boolean;
  readonly json: boolean;
}

function requireValue(args: readonly string[], index: number, option: string): string {
  const value = args[index + 1];
  if (value === undefined || value.trim() === "") throw new Error(`${option} requires a value`);
  return value;
}

export function parseScreencastSmokeArgs(args: readonly string[]): ScreencastSmokeOptions {
  let configPath: string | undefined;
  let clientId: string | undefined;
  let workspaceId: string | undefined;
  let imagePath: string | undefined;
  let confirmLive = false;
  let json = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--confirm-live-screencast") confirmLive = true;
    else if (arg === "--json") json = true;
    else if (arg === "--config") {
      configPath = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--client") {
      clientId = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--workspace") {
      workspaceId = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--image") {
      imagePath = requireValue(args, index, arg);
      index += 1;
    } else throw new Error(`Unknown argument: ${String(arg)}`);
  }
  if (clientId === undefined || workspaceId === undefined || imagePath === undefined) {
    throw new Error(
      "Usage: screencast-smoke --client ID --workspace ID --image PATH [--config PATH] [--json] --confirm-live-screencast",
    );
  }
  return {
    ...(configPath === undefined ? {} : { configPath }),
    clientId,
    workspaceId,
    imagePath,
    confirmLive,
    json,
  };
}

/**
 * One live end-to-end check of the evidence path, and nothing else.
 *
 * It exists because the Playwright Screencast DOM has never run against the real
 * site: every other test uses a fake. This proves authentication, folder
 * identity, upload and per-item share-URL resolution against the real service
 * using an image that already exists, so no AI platform is contacted and no
 * prompt is submitted.
 *
 * Deliberately absent: any delete. An item this creates stays until a human
 * removes it, because an automatic cleanup that misidentifies its target
 * destroys someone's evidence.
 *
 * Without `--confirm-live-screencast` it opens no browser and reports what it
 * would do.
 */
export async function executeScreencastSmokeCommand(
  config: RuntimeConfig,
  options: ScreencastSmokeOptions,
  adapterOverride?: ScreencastAdapter,
): Promise<Record<string, unknown>> {
  const screencast = config.screencast;
  if (screencast === undefined) {
    return {
      status: "BLOCKED",
      reason: "SCREENCAST_CONFIGURATION_MISSING",
      detail: "config.screencast is absent; nothing was contacted.",
    };
  }
  if (!screencast.enabled) {
    return {
      status: "BLOCKED",
      reason: "SCREENCAST_DISABLED",
      detail: "config.screencast.enabled is false; nothing was contacted.",
    };
  }

  const imagePath = resolve(options.imagePath);
  if (!existsSync(imagePath)) {
    return { status: "BLOCKED", reason: "IMAGE_NOT_FOUND", detail: basename(imagePath) };
  }
  const bytes = statSync(imagePath).size;
  if (bytes > screencast.maximumArtifactBytes) {
    return {
      status: "BLOCKED",
      reason: "IMAGE_TOO_LARGE",
      detail: `${String(bytes)} bytes exceeds the configured maximum`,
    };
  }

  // Unique per invocation so the check never collides with real evidence and is
  // trivially identifiable for manual removal afterwards.
  const uploadName = `smoke-${new Date().toISOString().replace(/[:.]/gu, "-")}.png`;

  if (!options.confirmLive) {
    return {
      status: "DRY_RUN",
      wouldUpload: uploadName,
      imageBytes: bytes,
      folderName: screencast.folderName,
      privacyPolicy: screencast.privacyPolicy,
      detail:
        "No browser was opened and nothing was uploaded. Re-run with --confirm-live-screencast to perform the live check.",
    };
  }

  const layout = resolveClientWorkspaceStorage(config, options.clientId, options.workspaceId);
  initializeClientWorkspaceStorage(layout);
  const profiles = new ProfileRegistry(layout);
  const sessions = new PlaywrightBrowserSessionManager(profiles, config.browser);
  const adapter =
    adapterOverride ??
    new PlaywrightScreencastAdapter({
      sessions,
      pages: new PlaywrightScreencastPageResolver(sessions),
      profileLeases: new ProfileLeaseManager(profiles),
      configuration: {
        folderUrl: screencast.folderUrl,
        folderName: screencast.folderName,
        verifyUrl: screencast.verificationUrl,
        // Matched against the page title of a library only a signed-in visitor
        // reaches; a landing page never satisfies it.
        verifyTitlePattern: /my library/iu,
        profileId: screencast.profileId,
        clientId: options.clientId,
        workspaceId: options.workspaceId,
        owner: "screencast-smoke",
        uploadPollCount: Math.max(1, Math.floor(screencast.uploadTimeoutMs / 2_000)),
      },
    });

  const authentication = await adapter.verifyAuthentication();
  if (authentication.outcome === "BLOCKED") {
    return {
      status: "BLOCKED",
      stage: "AUTHENTICATION",
      reason: authentication.code,
      // The adapter's messages are already operator-safe; no page text, URL
      // query, cookie or account label reaches here.
      detail: authentication.safeMessage,
    };
  }

  // Screencast names an item after the FILE, so the file must carry the unique
  // smoke name before it is sent. Passing the original path uploaded an item
  // named after the source image, which the folder lookup then could not find --
  // the adapter's contract says the file must already carry `uploadName`, and
  // this is the copy that honours it, exactly as the production stage does.
  const staging = mkdtempSync(join(tmpdir(), "screencast-smoke-"));
  const stagedPath = join(staging, uploadName);
  let uploaded;
  try {
    copyFileSync(imagePath, stagedPath);
    uploaded = await adapter.upload({ localPath: stagedPath, uploadName });
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  if (uploaded.outcome === "BLOCKED") {
    return {
      status: "BLOCKED",
      stage: "UPLOAD",
      reason: uploaded.code,
      detail: uploaded.safeMessage,
      uploadName,
    };
  }

  const shareUrl = uploaded.item.shareUrl;
  const valid = isScreencastItemUrl(shareUrl);
  return {
    status: valid ? "PASS" : "BLOCKED",
    ...(valid ? {} : { stage: "SHARE_URL", reason: "SHARE_URL_INVALID" }),
    uploadName,
    disposition: uploaded.outcome,
    folderName: uploaded.item.folderName,
    folderMatchesConfiguration: uploaded.item.folderName === screencast.folderName,
    itemPath: uploaded.item.itemPath,
    shareUrl,
    privacyPolicy: screencast.privacyPolicy,
    imageBytes: bytes,
    cleanup:
      "Nothing was deleted. Remove the uploaded smoke item by hand if you do not want it retained.",
  };
}
