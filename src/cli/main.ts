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
import {
  executePrepareWorkbookPilotCommand,
  parsePrepareWorkbookPilotArgs,
  type PrepareWorkbookPilotOptions,
} from "./prepare-workbook-pilot-command.js";
import {
  executeScreencastSmokeCommand,
  parseScreencastSmokeArgs,
  type ScreencastSmokeOptions,
} from "./screencast-smoke-command.js";
import {
  executeAuthUserCommand,
  formatAuthUserResult,
  parseAuthUserArgs,
  type AuthUserCliOptions,
} from "./auth-user-command.js";
import {
  executeStaticTokenCommand,
  formatStaticTokenResult,
  parseStaticTokenArgs,
  type StaticTokenCliOptions,
} from "./static-token-command.js";
import {
  executeDeploymentPreflightCommand,
  formatPreflightReport,
  parseDeploymentPreflightArgs,
  type DeploymentPreflightCliOptions,
} from "./deployment-preflight-command.js";
import {
  executeJobCancel,
  formatJobCancelResult,
  parseJobCancelArgs,
  type JobCancelCliOptions,
} from "./job-cancel-command.js";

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

interface PrepareWorkbookPilotCommandOptions {
  readonly command: "prepare-workbook-pilot";
  readonly options: PrepareWorkbookPilotOptions;
}

interface ScreencastSmokeCommandOptions {
  readonly command: "screencast-smoke";
  readonly options: ScreencastSmokeOptions;
}

interface AuthUserCommandOptions {
  readonly command: "auth-user";
  readonly options: AuthUserCliOptions;
}

interface DeploymentPreflightCommandOptions {
  readonly command: "deployment-preflight";
  readonly options: DeploymentPreflightCliOptions;
}

interface StaticTokenCommandOptions {
  readonly command: "static-token";
  readonly options: StaticTokenCliOptions;
}

interface JobCancelCommandOptions {
  readonly command: "job-cancel";
  readonly options: JobCancelCliOptions;
}

type CliOptions =
  | ProbeCliOptions
  | RunChatGPTCommandOptions
  | RegisterProfileCommandOptions
  | PrepareWorkbookPilotCommandOptions
  | ScreencastSmokeCommandOptions
  | AuthUserCommandOptions
  | DeploymentPreflightCommandOptions
  | StaticTokenCommandOptions
  | JobCancelCommandOptions;

function parseArgs(args: readonly string[]): CliOptions {
  if (args[0] === "run-chatgpt") {
    return { command: "run-chatgpt", options: parseRunChatGPTArgs(args.slice(1)) };
  }
  if (args[0] === "prepare-workbook-pilot") {
    return {
      command: "prepare-workbook-pilot",
      options: parsePrepareWorkbookPilotArgs(args.slice(1)),
    };
  }
  if (args[0] === "register-profile") {
    return { command: "register-profile", options: parseRegisterProfileArgs(args.slice(1)) };
  }
  if (args[0] === "screencast-smoke") {
    return { command: "screencast-smoke", options: parseScreencastSmokeArgs(args.slice(1)) };
  }
  if (args[0] === "auth-user") {
    return { command: "auth-user", options: parseAuthUserArgs(args.slice(1)) };
  }
  if (args[0] === "static-token") {
    return { command: "static-token", options: parseStaticTokenArgs(args.slice(1)) };
  }
  if (args[0] === "job-cancel") {
    return { command: "job-cancel", options: parseJobCancelArgs(args.slice(1)) };
  }
  if (args[0] === "deployment-preflight") {
    return {
      command: "deployment-preflight",
      options: parseDeploymentPreflightArgs(args.slice(1)),
    };
  }
  if (args[0] !== "probe") {
    throw new Error(
      "Usage: probe [--config PATH] [--no-browser] [--json] | register-profile --client ID --workspace ID --profile ID --platform PLATFORM --account-label LABEL --profile-path PATH | run-chatgpt --client ID --workspace ID --plan ID --revision N --profile ID --execution ID --confirm --completion-policy-version ID --stable-polls N --maximum-polls N | screencast-smoke --client ID --workspace ID --image PATH [--confirm-live-screencast] | auth-user add|disable|enable|list [...] | deployment-preflight [--config PATH] [--json] | static-token generate|rotate [--secrets-file PATH] [--overlap-minutes N] | job-cancel --job-id ID [--config PATH] [--client ID] [--workspace ID]",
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

  if (options.command === "prepare-workbook-pilot") {
    const config = loadRuntimeConfig(options.options.configPath);
    const result = await executePrepareWorkbookPilotCommand(config, options.options);
    process.stdout.write(`${JSON.stringify(result, null, 2)}
`);
    return;
  }

  if (options.command === "screencast-smoke") {
    const config = loadRuntimeConfig(options.options.configPath);
    const result = await executeScreencastSmokeCommand(config, options.options);
    process.stdout.write(`${JSON.stringify(result, null, 2)}
`);
    process.exitCode = result.status === "PASS" || result.status === "DRY_RUN" ? 0 : 1;
    return;
  }

  if (options.command === "auth-user") {
    const config = loadRuntimeConfig(options.options.configPath);
    const result = executeAuthUserCommand(config, options.options);
    // Sanitized either way: the subject is abbreviated and the operator note is
    // never emitted, so `--json` is not a way to read more.
    if (options.options.json)
      process.stdout.write(`${JSON.stringify(result, null, 2)}
`);
    else process.stdout.write(formatAuthUserResult(result));
    return;
  }

  if (options.command === "static-token") {
    // No --json form. The token must be seen by a human once and then pasted;
    // a machine-readable mode invites it into a pipeline, a log or a file.
    const result = executeStaticTokenCommand(options.options);
    process.stdout.write(formatStaticTokenResult(result));
    return;
  }

  if (options.command === "job-cancel") {
    const config = loadRuntimeConfig(options.options.configPath);
    const result = executeJobCancel(config, options.options);
    process.stdout.write(`${formatJobCancelResult(result)}
`);
    // A request that changed nothing is not a success. UNKNOWN_JOB and
    // ALREADY_TERMINAL both mean the job the operator meant to stop was not
    // stopped by this command, and a script must be able to tell.
    process.exitCode = result.outcome === "CANCELLATION_REQUESTED" ? 0 : 1;
    return;
  }

  if (options.command === "deployment-preflight") {
    const config = loadRuntimeConfig(options.options.configPath);
    const report = executeDeploymentPreflightCommand(config, options.options);
    if (options.options.json)
      process.stdout.write(`${JSON.stringify(report, null, 2)}
`);
    else process.stdout.write(formatPreflightReport(report));
    process.exitCode = report.overall === "GO" ? 0 : 1;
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
