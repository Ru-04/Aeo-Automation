import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import { assertSafeProfileId, resolveSafeChild } from "./path-safety.js";
import { ConfigurationError, type RuntimeConfig } from "../domain/runtime-config.js";

type JsonObject = Record<string, unknown>;

function object(value: unknown, path: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigurationError(`${path} must be an object`);
  }
  return value as JsonObject;
}

function string(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ConfigurationError(`${path} must be a non-empty string`);
  }
  return value;
}

function integer(value: unknown, path: string, minimum: number): number {
  if (!Number.isInteger(value) || (value as number) < minimum) {
    throw new ConfigurationError(`${path} must be an integer >= ${String(minimum)}`);
  }
  return value as number;
}

function stringArray(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new ConfigurationError(`${path} must be an array of strings`);
  }
  return [...value];
}

function rejectUnknownKeys(value: JsonObject, allowed: readonly string[], path: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new ConfigurationError(`${path} contains unknown keys: ${unknown.join(", ")}`);
  }
}

export function defaultRuntimeConfig(workspaceDir = process.cwd()): RuntimeConfig {
  return {
    schemaVersion: "1",
    workspaceDir: resolve(workspaceDir),
    directories: {
      input: "input",
      output: "output",
      runs: "runs",
      artifacts: "artifacts",
      profiles: "profiles",
    },
    profile: { probeProfileId: "phase0-session-retention" },
    browser: { headed: true, launchTimeoutMs: 30_000 },
    python: { command: "python", args: ["--version"], timeoutMs: 5_000 },
    versions: {
      nodeMinimumMajor: 22,
      nodeMaximumMajorExclusive: 25,
      playwright: "1.62.1",
      typescript: "5.9.2",
    },
  };
}

export function validateRuntimeConfig(value: unknown): RuntimeConfig {
  const root = object(value, "config");
  rejectUnknownKeys(
    root,
    ["schemaVersion", "workspaceDir", "directories", "profile", "browser", "python", "versions"],
    "config",
  );
  if (root.schemaVersion !== "1") {
    throw new ConfigurationError('config.schemaVersion must be "1"');
  }

  const workspaceInput = string(root.workspaceDir, "config.workspaceDir");
  if (!isAbsolute(workspaceInput)) {
    throw new ConfigurationError("config.workspaceDir must be an absolute path");
  }
  const workspaceDir = resolve(workspaceInput);

  const directories = object(root.directories, "config.directories");
  rejectUnknownKeys(
    directories,
    ["input", "output", "runs", "artifacts", "profiles"],
    "config.directories",
  );
  const directoryValues = {
    input: string(directories.input, "config.directories.input"),
    output: string(directories.output, "config.directories.output"),
    runs: string(directories.runs, "config.directories.runs"),
    artifacts: string(directories.artifacts, "config.directories.artifacts"),
    profiles: string(directories.profiles, "config.directories.profiles"),
  };
  for (const [name, path] of Object.entries(directoryValues)) {
    if (isAbsolute(path)) {
      throw new ConfigurationError(`config.directories.${name} must be workspace-relative`);
    }
    resolveSafeChild(workspaceDir, path);
  }

  const profile = object(root.profile, "config.profile");
  rejectUnknownKeys(profile, ["probeProfileId"], "config.profile");
  const probeProfileId = string(profile.probeProfileId, "config.profile.probeProfileId");
  assertSafeProfileId(probeProfileId);

  const browser = object(root.browser, "config.browser");
  rejectUnknownKeys(browser, ["headed", "launchTimeoutMs"], "config.browser");
  if (browser.headed !== true) {
    throw new ConfigurationError("config.browser.headed must be true for Phase 0");
  }

  const python = object(root.python, "config.python");
  rejectUnknownKeys(python, ["command", "args", "timeoutMs"], "config.python");

  const versions = object(root.versions, "config.versions");
  rejectUnknownKeys(
    versions,
    ["nodeMinimumMajor", "nodeMaximumMajorExclusive", "playwright", "typescript"],
    "config.versions",
  );
  const nodeMinimumMajor = integer(versions.nodeMinimumMajor, "versions.nodeMinimumMajor", 1);
  const nodeMaximumMajorExclusive = integer(
    versions.nodeMaximumMajorExclusive,
    "versions.nodeMaximumMajorExclusive",
    2,
  );
  if (nodeMinimumMajor >= nodeMaximumMajorExclusive) {
    throw new ConfigurationError("Node version range is empty");
  }

  return {
    schemaVersion: "1",
    workspaceDir,
    directories: directoryValues,
    profile: { probeProfileId },
    browser: {
      headed: true,
      launchTimeoutMs: integer(browser.launchTimeoutMs, "config.browser.launchTimeoutMs", 1_000),
    },
    python: {
      command: string(python.command, "config.python.command"),
      args: stringArray(python.args, "config.python.args"),
      timeoutMs: integer(python.timeoutMs, "config.python.timeoutMs", 100),
    },
    versions: {
      nodeMinimumMajor,
      nodeMaximumMajorExclusive,
      playwright: string(versions.playwright, "config.versions.playwright"),
      typescript: string(versions.typescript, "config.versions.typescript"),
    },
  };
}

export function loadRuntimeConfig(configPath?: string): RuntimeConfig {
  if (configPath === undefined) {
    return validateRuntimeConfig(defaultRuntimeConfig());
  }
  const parsed: unknown = JSON.parse(readFileSync(resolve(configPath), "utf8"));
  return validateRuntimeConfig(parsed);
}

export function resolveConfiguredDirectory(
  config: RuntimeConfig,
  name: keyof RuntimeConfig["directories"],
): string {
  return resolveSafeChild(config.workspaceDir, config.directories[name]);
}

export function resolveProbeProfileDirectory(config: RuntimeConfig): string {
  return resolveSafeChild(
    resolveConfiguredDirectory(config, "profiles"),
    config.profile.probeProfileId,
  );
}
