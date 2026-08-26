#!/usr/bin/env node

import { loadRuntimeConfig } from "../config/runtime-config.js";
import type { ReleaseGateReport } from "../domain/release-gate.js";
import { runEnvironmentProbe } from "../probes/environment-probe.js";
import {
  executeRunChatGPTCommand,
  parseRunChatGPTArgs,
  type RunChatGPTCliOptions,
} from "./run-chatgpt-command.js";
import {
  executeRegisterProfileCommand,
  parseRegisterProfileArgs,
  type RegisterProfileCliOptions,
} from "./register-profile-command.js";

interface ProbeCliOptions {
  readonly command: "probe";
  readonly configPath?: string;
  readonly includeBrowser: boolean;
  readonly json: boolean;
}

interface RunChatGPTCommandOptions {
  readonly command: "run-chatgpt";
  readonly options: RunChatGPTCliOptions;
}

interface RegisterProfileCommandOptions {
  readonly command: "register-profile";
  readonly options: RegisterProfileCliOptions;
}

type CliOptions = ProbeCliOptions | RunChatGPTCommandOptions | RegisterProfileCommandOptions;

function parseArgs(args: readonly string[]): CliOptions {
  if (args[0] === "run-chatgpt") {
    return { command: "run-chatgpt", options: parseRunChatGPTArgs(args.slice(1)) };
  }
  if (args[0] === "register-profile") {
    return { command: "register-profile", options: parseRegisterProfileArgs(args.slice(1)) };
  }
  if (args[0] !== "probe") {
    throw new Error(
      "Usage: probe [--config PATH] [--no-browser] [--json] | register-profile --client ID --workspace ID --profile ID --account-label LABEL --profile-path PATH | run-chatgpt --client ID --workspace ID --plan ID --revision N --profile ID --execution ID --confirm --completion-policy-version ID --stable-polls N --maximum-polls N",
    );
  }
  let configPath: string | undefined;
  let includeBrowser = true;
  let json = false;
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--no-browser") includeBrowser = false;
    else if (arg === "--json") json = true;
    else if (arg === "--config") {
      const next = args[index + 1];
      if (next === undefined) throw new Error("--config requires a path");
      configPath = next;
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${String(arg)}`);
    }
  }
  return configPath === undefined
    ? { command: "probe", includeBrowser, json }
    : { command: "probe", configPath, includeBrowser, json };
}

function printReport(report: ReleaseGateReport): void {
  for (const item of report.items) {
    process.stdout.write(`${item.status.padEnd(4)}  ${item.label}: ${item.detail}\n`);
  }
  process.stdout.write(`\nOVERALL: ${report.overall}\n`);
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.command === "probe") {
    const config = loadRuntimeConfig(options.configPath);
    const report = await runEnvironmentProbe(config, options.includeBrowser);
    if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else printReport(report);
    process.exitCode = report.overall === "PASS" ? 0 : 1;
    return;
  }

  if (options.command === "register-profile") {
    const config = loadRuntimeConfig(options.options.configPath);
    const result = executeRegisterProfileCommand(config, options.options);
    if (options.options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else process.stdout.write(`REGISTERED: ${result.profileId} at ${result.profilePath}\n`);
    return;
  }

  const config = loadRuntimeConfig(options.options.configPath);
  const result = await executeRunChatGPTCommand(config, options.options);
  if (options.options.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else if ("blocker" in result) {
    process.stdout.write(`BLOCKED: ${result.blocker.code} — ${result.blocker.safeMessage}\n`);
  } else {
    process.stdout.write(`${result.status}: run ${result.runId}\n`);
  }
  process.exitCode = result.status === "COMPLETED" ? 0 : 1;
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
