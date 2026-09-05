import type { RuntimeConfig } from "../domain/runtime-config.js";
import {
  runDeploymentPreflight,
  type PreflightReport,
} from "../application/deployment-preflight.js";

export interface DeploymentPreflightCliOptions {
  readonly configPath?: string;
  readonly json: boolean;
  readonly screencastPrivacyReviewed: boolean;
  readonly evidencePrivacyReviewed: boolean;
}

const USAGE = [
  "Usage: deployment-preflight [--config PATH] [--json]",
  "                            [--attest-screencast-privacy-reviewed]",
  "                            [--attest-evidence-privacy-reviewed]",
  "",
  "Opens no browser, contacts no network and mutates nothing.",
  "The two attestation flags assert operator decisions the process cannot observe;",
  "without them those checks are NO_GO, which is the correct default for an",
  "unverified claim.",
].join("\n");

export function parseDeploymentPreflightArgs(
  args: readonly string[],
): DeploymentPreflightCliOptions {
  let configPath: string | undefined;
  let json = false;
  let screencastPrivacyReviewed = false;
  let evidencePrivacyReviewed = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--json") json = true;
    else if (arg === "--attest-screencast-privacy-reviewed") screencastPrivacyReviewed = true;
    else if (arg === "--attest-evidence-privacy-reviewed") evidencePrivacyReviewed = true;
    else if (arg === "--config") {
      const next = args[index + 1];
      if (next === undefined) throw new Error("--config requires a path");
      configPath = next;
      index += 1;
    } else throw new Error(`Unknown argument: ${String(arg)}\n\n${USAGE}`);
  }
  return {
    json,
    screencastPrivacyReviewed,
    evidencePrivacyReviewed,
    ...(configPath === undefined ? {} : { configPath }),
  };
}

export function executeDeploymentPreflightCommand(
  config: RuntimeConfig,
  options: DeploymentPreflightCliOptions,
): PreflightReport {
  return runDeploymentPreflight({
    config,
    attestations: {
      screencastPrivacyReviewed: options.screencastPrivacyReviewed,
      evidencePrivacyReviewed: options.evidencePrivacyReviewed,
    },
  });
}

/** Sanitized text output: check ids, statuses and the reasons, nothing else. */
export function formatPreflightReport(report: PreflightReport): string {
  const lines = report.checks.map(
    (entry) => `${entry.status.padEnd(9)} ${entry.id.padEnd(28)} ${entry.detail}`,
  );
  lines.push("");
  lines.push(`OVERALL: ${report.overall}`);
  if (report.blockingReasons.length > 0) {
    lines.push("");
    lines.push("Blocking:");
    for (const reason of report.blockingReasons) lines.push(`  - ${reason}`);
  }
  return `${lines.join("\n")}\n`;
}
