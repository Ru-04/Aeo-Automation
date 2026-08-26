import { resolve } from "node:path";

import type { RuntimeConfig } from "../domain/runtime-config.js";
import { ProfileRegistry } from "../persistence/profile-registry.js";
import {
  initializeClientWorkspaceStorage,
  resolveClientWorkspaceStorage,
} from "../persistence/storage-layout.js";

export interface RegisterProfileCliOptions {
  readonly configPath?: string;
  readonly clientId: string;
  readonly workspaceId: string;
  readonly profileId: string;
  /** Local-only metadata; never emitted by this command. */
  readonly accountLabel: string;
  readonly profilePath: string;
  readonly json: boolean;
}

export interface RegisteredProfileSummary {
  readonly profileId: string;
  readonly profilePath: string;
  readonly health: "NEW";
}

function requireValue(args: readonly string[], index: number, option: string): string {
  const value = args[index + 1];
  if (value === undefined || value.trim() === "") throw new Error(`${option} requires a value`);
  return value;
}

/**
 * Registers metadata only. The supplied path must equal the managed,
 * registry-derived path and is never used to select a different profile root.
 */
export function parseRegisterProfileArgs(args: readonly string[]): RegisterProfileCliOptions {
  let configPath: string | undefined;
  let clientId: string | undefined;
  let workspaceId: string | undefined;
  let profileId: string | undefined;
  let accountLabel: string | undefined;
  let profilePath: string | undefined;
  let json = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") json = true;
    else if (arg === "--config") {
      configPath = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--client") {
      clientId = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--workspace") {
      workspaceId = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--profile") {
      profileId = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--account-label") {
      accountLabel = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--profile-path") {
      profilePath = requireValue(args, index, arg);
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${String(arg)}`);
    }
  }

  if (
    clientId === undefined ||
    workspaceId === undefined ||
    profileId === undefined ||
    accountLabel === undefined ||
    profilePath === undefined
  ) {
    throw new Error(
      "Usage: register-profile --client ID --workspace ID --profile ID --account-label LABEL --profile-path PATH [--config PATH] [--json]",
    );
  }
  return {
    ...(configPath === undefined ? {} : { configPath }),
    clientId,
    workspaceId,
    profileId,
    accountLabel,
    profilePath,
    json,
  };
}

export function executeRegisterProfileCommand(
  config: RuntimeConfig,
  options: RegisterProfileCliOptions,
): RegisteredProfileSummary {
  const layout = resolveClientWorkspaceStorage(config, options.clientId, options.workspaceId);
  initializeClientWorkspaceStorage(layout);
  const registry = new ProfileRegistry(layout);
  const expectedPath = registry.profileDataDirectory(options.profileId);
  if (resolve(options.profilePath) !== expectedPath) {
    throw new Error("--profile-path must equal the managed client/workspace profile path");
  }
  const registration = registry.register({
    profileId: options.profileId,
    expectedAccounts: [{ platform: "chatgpt", accountLabel: options.accountLabel }],
  });
  return Object.freeze({
    profileId: registration.profileId,
    profilePath: expectedPath,
    health: "NEW",
  });
}
