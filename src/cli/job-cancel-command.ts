import { isTerminalJobState, type JobRecord } from "../domain/jobs.js";
import { assertSafeId } from "../domain/identifiers.js";
import type { RuntimeConfig } from "../domain/runtime-config.js";
import { AuditLog } from "../logging/audit-log.js";
import { resolveClientWorkspaceStorage } from "../persistence/storage-layout.js";
import { SqliteJobQueue } from "../persistence/sqlite-job-queue.js";
import { resolveQueueDatabasePath } from "../persistence/sqlite/database.js";

/**
 * Requests cancellation of one queued job.
 *
 * **Local only, and deliberately so.** `requestCancellation` has existed on the
 * queue since the durable queue was built, and the worker has always honoured it
 * -- a job cancelled before it is claimed reaches CANCELLED without a browser
 * ever opening. Nothing exposed it, so from an operator's chair it was
 * unreachable code, and a queued job could not be stood down at all.
 *
 * It is exposed here rather than as an MCP tool for the same reason
 * `tool-scopes.ts` gives for provisioning: there should be no token that can do
 * this. Standing down work is an act taken at the workstation by the person
 * responsible for it, not something a remote caller can reach.
 *
 * Cancellation is a *request*, not a state change. The worker observes it at the
 * next safe boundary, because interrupting mid-stage is what leaves a submitted
 * prompt whose effect nobody recorded.
 */

export interface JobCancelCliOptions {
  readonly jobId: string;
  readonly configPath?: string;
  readonly clientId: string;
  readonly workspaceId: string;
}

const USAGE = [
  "Usage:",
  "  job:cancel --job-id ID [--config PATH] [--client ID] [--workspace ID]",
  "",
  "Requests cancellation of a queued job. The worker observes the request at its",
  "next safe boundary; a job that has not been claimed reaches CANCELLED without",
  "a browser ever opening.",
  "",
  "--client and --workspace default to user/main, the tenant the MCP service runs as.",
  "",
  "This command is local only. There is no MCP tool for it, and no token can",
  "perform it.",
].join("\n");

export function parseJobCancelArgs(args: readonly string[]): JobCancelCliOptions {
  let jobId: string | undefined;
  let configPath: string | undefined;
  let clientId = "user";
  let workspaceId = "main";

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = args[index + 1];
    if (arg === "--job-id") {
      if (next === undefined) throw new Error("--job-id requires a value");
      jobId = next;
      index += 1;
    } else if (arg === "--config") {
      if (next === undefined) throw new Error("--config requires a path");
      configPath = next;
      index += 1;
    } else if (arg === "--client") {
      if (next === undefined) throw new Error("--client requires a value");
      clientId = next;
      index += 1;
    } else if (arg === "--workspace") {
      if (next === undefined) throw new Error("--workspace requires a value");
      workspaceId = next;
      index += 1;
    } else {
      throw new Error(`${USAGE}\n\nUnknown argument: ${String(arg)}`);
    }
  }

  if (jobId === undefined) throw new Error(USAGE);
  // Rejected before the database is opened. A job id is a server-issued
  // identifier, and anything shaped like a path has come from somewhere it
  // should not have.
  assertSafeId(jobId, "job");
  assertSafeId(clientId, "client");
  assertSafeId(workspaceId, "workspace");

  return { jobId, clientId, workspaceId, ...(configPath === undefined ? {} : { configPath }) };
}

export type JobCancelOutcome =
  "CANCELLATION_REQUESTED" | "ALREADY_TERMINAL" | "UNKNOWN_JOB" | "NO_DURABLE_QUEUE";

export interface JobCancelResult {
  readonly outcome: JobCancelOutcome;
  readonly jobId: string;
  /** The state at the moment of the request. Absent when the job was not found. */
  readonly state?: string;
  readonly message: string;
}

/**
 * Applies the cancellation.
 *
 * Separated from argument parsing and from printing so a test can drive it
 * against a temporary database without a process, and so the strings a person
 * reads are decided in one place.
 */
export function executeJobCancel(
  config: RuntimeConfig,
  options: JobCancelCliOptions,
): JobCancelResult {
  if (config.queue === undefined) {
    return {
      outcome: "NO_DURABLE_QUEUE",
      jobId: options.jobId,
      message:
        "This configuration has no durable queue, so there is no queued job to cancel. " +
        "Point --config at the configuration the MCP service runs with.",
    };
  }

  const queue = new SqliteJobQueue({
    databasePath: resolveQueueDatabasePath(config, config.queue),
    busyTimeoutMs: config.queue.busyTimeoutMs,
    claimLeaseMs: config.queue.claimLeaseMs,
    operatorWaitHoldsSlot: config.queue.operatorWaitHoldsSlot,
  });

  try {
    // One transaction, inside the queue. It reads the row, refuses to rewrite a
    // terminal job, sets the flag and appends the event together, so a crash
    // cannot leave a request recorded against a job that never received it.
    const before: JobRecord | undefined = queue.get(
      options.clientId,
      options.workspaceId,
      options.jobId,
    );
    if (before === undefined) {
      return {
        outcome: "UNKNOWN_JOB",
        jobId: options.jobId,
        // Names no path, no tenant and no neighbouring job.
        message: `No such job in this workspace: ${options.jobId}`,
      };
    }
    if (isTerminalJobState(before.state)) {
      return {
        outcome: "ALREADY_TERMINAL",
        jobId: options.jobId,
        state: before.state,
        message:
          `Job ${options.jobId} is already ${before.state}. A finished job is immutable: ` +
          "cancelling it would rewrite history rather than stop anything.",
      };
    }

    const after = queue.requestCancellation(options.clientId, options.workspaceId, options.jobId);
    const state = after?.state ?? before.state;

    // Written to the same audit log every other decision about this workspace
    // goes to, so standing a job down leaves the same kind of record as starting
    // one did.
    const layout = resolveClientWorkspaceStorage(config, options.clientId, options.workspaceId);
    new AuditLog(layout).write({
      category: "job",
      action: "cancel-request",
      outcome: "SUCCESS",
      details: {
        jobId: options.jobId,
        stateAtRequest: state,
        // The operator is at the workstation; there is no remote principal.
        requestedBy: "local-operator",
      },
    });

    return {
      outcome: "CANCELLATION_REQUESTED",
      jobId: options.jobId,
      state,
      message:
        `Cancellation requested for ${options.jobId} (state ${state}). ` +
        "A job that has not been claimed will reach CANCELLED without a browser opening. " +
        "A job already running stops at its next safe boundary.",
    };
  } finally {
    queue.close();
  }
}

export function formatJobCancelResult(result: JobCancelResult): string {
  return `[job:cancel] ${result.outcome}\n${result.message}`;
}
