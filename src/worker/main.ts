#!/usr/bin/env node

import { hostname } from "node:os";

import { loadRuntimeConfig } from "../config/runtime-config.js";
import { createWorkerRuntime } from "./worker-lifecycle.js";

interface WorkerCliOptions {
  readonly configPath?: string;
  readonly sheet: string;
  /** Claim at most one job, then exit. Deterministic for local testing. */
  readonly once: boolean;
}

function parseArgs(args: readonly string[]): WorkerCliOptions {
  let configPath: string | undefined;
  let sheet = "Sheet1";
  let once = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--once") once = true;
    else if (arg === "--config") {
      const next = args[index + 1];
      if (next === undefined) throw new Error("--config requires a path");
      configPath = next;
      index += 1;
    } else if (arg === "--sheet") {
      const next = args[index + 1];
      if (next === undefined) throw new Error("--sheet requires a value");
      sheet = next;
      index += 1;
    } else throw new Error(`Unknown argument: ${String(arg)}`);
  }
  return { ...(configPath === undefined ? {} : { configPath }), sheet, once };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const config = loadRuntimeConfig(options.configPath);
  const owner = `${hostname()}:${String(process.pid)}`;
  const log = (line: string): void => {
    process.stdout.write(`${line}\n`);
  };

  const runtime = createWorkerRuntime({
    config,
    sheet: options.sheet,
    owner,
    log,
  });

  // Host, mode and owner only. No profile path, folder URL, database path or
  // identity value is printed.
  log(`[worker] seo-automation worker started | owner=${owner}`);
  log(`[worker] queue: durable SQLite | mode: ${options.once ? "once" : "continuous"}`);
  log(`[worker] browser work runs here; the MCP process never executes a job inline.`);

  try {
    if (options.once) {
      // Recovery first: a job abandoned by a previous crash must be classified
      // before this worker competes for the execution slot.
      const recovered = runtime.loop.recoverAbandoned();
      if (recovered.length > 0)
        log(`[worker] recovered ${String(recovered.length)} abandoned job(s)`);
      const result = await runtime.loop.runOnce();
      if (result.cancelled.length > 0)
        log(`[worker] finalized ${String(result.cancelled.length)} cancellation(s)`);
      log(`[worker] claimed ${String(result.claimed)} job(s); exiting`);
      return;
    }

    let shuttingDown = false;
    const shutdown = (signal: string): void => {
      if (shuttingDown) return;
      shuttingDown = true;
      // Stop claiming immediately; let the job in flight reach a safe boundary.
      // Interrupting mid-stage is what leaves a submitted prompt whose effect
      // nobody recorded.
      log(`[worker] ${signal} received; no new work will be claimed`);
      if (runtime.loop.isActive)
        log("[worker] waiting for the active job to reach a safe boundary");
      runtime.loop.stop();
    };
    process.once("SIGINT", () => {
      shutdown("SIGINT");
    });
    process.once("SIGTERM", () => {
      shutdown("SIGTERM");
    });

    await runtime.loop.run();
    log("[worker] stopped");
  } finally {
    runtime.close();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
