import { accessSync, constants, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { chromium } from "playwright";

import {
  resolveConfiguredDirectory,
  resolveProbeProfileDirectory,
} from "../config/runtime-config.js";
import {
  createReleaseGateReport,
  gate,
  type ReleaseGateItem,
  type ReleaseGateReport,
} from "../domain/release-gate.js";
import type { RuntimeConfig } from "../domain/runtime-config.js";
import { acquireWorkstationLock, LockConflictError } from "../infrastructure/workstation-lock.js";
import { runBrowserRuntimeProbe, runSessionRetentionProbe } from "./browser-runtime-probe.js";

const require = createRequire(import.meta.url);

interface PackageMetadata {
  readonly version?: unknown;
}

function packageVersion(packageName: string): string {
  const metadata = require(`${packageName}/package.json`) as PackageMetadata;
  if (typeof metadata.version !== "string") {
    throw new Error(`${packageName} package metadata has no version`);
  }
  return metadata.version;
}

function probeNode(config: RuntimeConfig): ReleaseGateItem {
  const major = Number.parseInt(process.versions.node.split(".")[0] ?? "", 10);
  const passed =
    Number.isInteger(major) &&
    major >= config.versions.nodeMinimumMajor &&
    major < config.versions.nodeMaximumMajorExclusive;
  return gate(
    "node-version",
    "Node version",
    passed,
    `${process.versions.node}; required >=${String(config.versions.nodeMinimumMajor)} <${String(config.versions.nodeMaximumMajorExclusive)}`,
  );
}

function probePackageVersion(
  id: string,
  label: string,
  packageName: string,
  expected: string,
): ReleaseGateItem {
  try {
    const observed = packageVersion(packageName);
    return gate(id, label, observed === expected, `${observed}; required ${expected}`);
  } catch (error) {
    return gate(id, label, false, error instanceof Error ? error.message : String(error));
  }
}

function probeChromium(): ReleaseGateItem {
  try {
    const executable = chromium.executablePath();
    accessSync(executable, constants.R_OK);
    return gate(
      "chromium-available",
      "Chromium availability",
      true,
      "Installed executable is readable",
    );
  } catch (error) {
    return gate(
      "chromium-available",
      "Chromium availability",
      false,
      error instanceof Error ? error.message : String(error),
    );
  }
}

function probePython(config: RuntimeConfig): ReleaseGateItem {
  const result = spawnSync(config.python.command, [...config.python.args], {
    encoding: "utf8",
    timeout: config.python.timeoutMs,
    windowsHide: true,
  });
  if (result.error !== undefined) {
    return gate("python-available", "Python executable", false, result.error.message);
  }
  const output =
    `${result.stdout}${result.stderr}`.trim().split(/\r?\n/u)[0] ?? "no version output";
  return gate(
    "python-available",
    "Python executable",
    result.status === 0,
    `${output}; exit ${String(result.status)}`,
  );
}

function probeDirectories(config: RuntimeConfig): ReleaseGateItem[] {
  return (Object.keys(config.directories) as Array<keyof RuntimeConfig["directories"]>).map(
    (name) => {
      try {
        const path = resolveConfiguredDirectory(config, name);
        const passed = existsSync(path) && statSync(path).isDirectory();
        return gate(
          `directory-${name}`,
          `Required directory: ${name}`,
          passed,
          passed ? "Exists and is a directory" : "Missing or not a directory",
        );
      } catch (error) {
        return gate(
          `directory-${name}`,
          `Required directory: ${name}`,
          false,
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  );
}

function probeProfileSafety(config: RuntimeConfig): ReleaseGateItem {
  try {
    resolveProbeProfileDirectory(config);
    return gate(
      "profile-path-safety",
      "Profile directory safety",
      true,
      "Dedicated probe profile resolves inside the managed profiles directory without symlinks",
    );
  } catch (error) {
    return gate(
      "profile-path-safety",
      "Profile directory safety",
      false,
      error instanceof Error ? error.message : String(error),
    );
  }
}

function probeWorkstationLock(config: RuntimeConfig): ReleaseGateItem {
  const lockPath = join(resolveConfiguredDirectory(config, "runs"), ".phase0-workstation.lock");
  const firstOwner = {
    owner: "phase0-probe",
    activeRunId: "phase0-run",
    clientId: "phase0-client",
    workspaceId: "phase0-workspace",
  } as const;
  let firstLease: ReturnType<typeof acquireWorkstationLock> | undefined;
  let secondLease: ReturnType<typeof acquireWorkstationLock> | undefined;
  try {
    firstLease = acquireWorkstationLock(lockPath, firstOwner);
    let conflictDetected = false;
    try {
      acquireWorkstationLock(lockPath, { ...firstOwner, owner: "conflicting-phase0-probe" });
    } catch (error) {
      conflictDetected = error instanceof LockConflictError;
    }
    if (!conflictDetected) {
      return gate(
        "workstation-lock",
        "Workstation execution lock",
        false,
        "Conflict was not detected",
      );
    }
    firstLease.release();
    firstLease = undefined;
    secondLease = acquireWorkstationLock(lockPath, {
      ...firstOwner,
      owner: "release-verification",
    });
    secondLease.release();
    secondLease = undefined;
    return gate(
      "workstation-lock",
      "Workstation execution lock",
      true,
      "Acquisition, conflict detection, release, and reacquisition passed",
    );
  } catch (error) {
    return gate(
      "workstation-lock",
      "Workstation execution lock",
      false,
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    try {
      firstLease?.release();
    } catch {
      // Preserve the primary probe result; a mismatched lease must not remove the lock.
    }
    try {
      secondLease?.release();
    } catch {
      // Preserve the primary probe result; a mismatched lease must not remove the lock.
    }
  }
}

export async function runEnvironmentProbe(
  config: RuntimeConfig,
  includeBrowser: boolean,
): Promise<ReleaseGateReport> {
  const items: ReleaseGateItem[] = [
    probeNode(config),
    probePackageVersion(
      "typescript-runtime",
      "TypeScript runtime",
      "typescript",
      config.versions.typescript,
    ),
    probePackageVersion(
      "playwright-installation",
      "Playwright installation",
      "playwright",
      config.versions.playwright,
    ),
    probeChromium(),
    probePython(config),
    ...probeDirectories(config),
    probeProfileSafety(config),
    probeWorkstationLock(config),
  ];

  if (includeBrowser) {
    items.push(await runBrowserRuntimeProbe(config));
    items.push(...(await runSessionRetentionProbe(config)));
  } else {
    items.push(
      gate(
        "browser-runtime",
        "Headed persistent browser runtime",
        false,
        "Not run because --no-browser was supplied",
      ),
      gate(
        "session-retention",
        "Persistent profile session retention",
        false,
        "Not run because --no-browser was supplied",
      ),
    );
  }

  return createReleaseGateReport(items);
}
