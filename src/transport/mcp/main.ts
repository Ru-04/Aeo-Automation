#!/usr/bin/env node

import { InMemoryJobQueue } from "../../application/in-memory-job-queue.js";
import type { JobQueue } from "../../application/job-queue.js";
import { SqliteJobQueue } from "../../persistence/sqlite-job-queue.js";
import { AuthPrincipalStore } from "../../persistence/auth-principal-store.js";
import { resolveQueueDatabasePath } from "../../persistence/sqlite/database.js";
import { resolveWorkbookToolPaths } from "../../config/workbook-tools.js";
import { defaultPlatformExecutionPolicy } from "../../application/platform-execution-policy.js";
import { SeoAutomationService } from "../../application/seo-automation-service.js";
import { WorkspaceContextProvider } from "../../application/workspace-context.js";
import { loadRuntimeConfigDetailed } from "../../config/runtime-config.js";
import { redactTextForAudit } from "../../security/redaction.js";
import {
  DevelopmentLocalPrincipalResolver,
  ProductionOAuthPrincipalResolver,
  StaticBearerPrincipalResolver,
  type PrincipalResolver,
} from "./principal-resolver.js";
import { JwtAccessTokenVerifier } from "./oauth/token-verifier.js";
import { protectedResourceMetadataUrl } from "./oauth/resource-metadata.js";
import { startMcpServer, type RunningMcpServer } from "./server.js";

interface CliOptions {
  readonly configPath?: string;
  readonly sheet: string;
  /**
   * Explicitly opt in to the non-durable queue.
   *
   * Without it, a configuration that omits `config.queue` fails to start rather
   * than silently using a queue whose jobs no worker can ever see. It is refused
   * outright in production mode.
   */
  readonly allowInMemoryQueue: boolean;
}

function parseArgs(args: readonly string[]): CliOptions {
  let configPath: string | undefined;
  let sheet = "Sheet1";
  let allowInMemoryQueue = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--allow-in-memory-queue") allowInMemoryQueue = true;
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
  return { ...(configPath === undefined ? {} : { configPath }), sheet, allowInMemoryQueue };
}

/**
 * Starts the MCP server in whichever identity mode the configuration selects.
 *
 * Fails closed on missing configuration rather than choosing a default: the two
 * things it would have to invent -- a listening address and an identity -- are
 * exactly the two that must never be guessed.
 */
async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const loaded = loadRuntimeConfigDetailed(options.configPath);
  const config = loaded.config;
  if (config.mcp === undefined) {
    process.stderr.write(
      "config.mcp is required to start the MCP server. See docs/LOCAL_MCP.md and config/runtime.example.json.\n",
    );
    process.exitCode = 2;
    return;
  }
  const mcp = config.mcp;
  const production = mcp.auth !== undefined || mcp.staticBearer !== undefined;

  // Fail closed on the queue. A durable configuration is the expected production
  // shape; falling back to the in-memory queue would accept jobs that no worker
  // process could ever claim, and report them as QUEUED while nothing was ever
  // going to run them.
  //
  // In production the fallback is not merely discouraged, it is refused: a
  // public endpoint that accepts work into a queue no worker shares is a server
  // that lies to every caller.
  if (production && config.queue === undefined) {
    process.stderr.write(
      "config.queue is required in production mode. An in-memory queue is worker-invisible, and a public endpoint that accepts work nothing can claim reports progress that will never happen.\n",
    );
    process.exitCode = 2;
    return;
  }
  if (production && options.allowInMemoryQueue) {
    process.stderr.write(
      "--allow-in-memory-queue cannot be used with production authentication.\n",
    );
    process.exitCode = 2;
    return;
  }

  let jobs: JobQueue;
  let queueDescription: string;
  if (config.queue !== undefined) {
    jobs = new SqliteJobQueue({
      databasePath: resolveQueueDatabasePath(config, config.queue),
      busyTimeoutMs: config.queue.busyTimeoutMs,
      claimLeaseMs: config.queue.claimLeaseMs,
      operatorWaitHoldsSlot: config.queue.operatorWaitHoldsSlot,
    });
    queueDescription = "durable SQLite, shared with the worker process";
  } else if (options.allowInMemoryQueue) {
    jobs = new InMemoryJobQueue();
    queueDescription = "in-memory, NON-DURABLE and worker-invisible (--allow-in-memory-queue)";
  } else {
    process.stderr.write(
      "config.queue is required. Add it, or pass --allow-in-memory-queue to run with the non-durable development queue whose jobs no worker can claim.\n",
    );
    process.exitCode = 2;
    return;
  }

  /* ------------------------------- identity -------------------------------- */

  let principals: PrincipalResolver;
  let identityBanner: readonly string[];
  let authStore: AuthPrincipalStore | undefined;

  if (mcp.staticBearer !== undefined) {
    const bearer = mcp.staticBearer;
    const endpoint = mcp.publicEndpoint;
    if (endpoint === undefined) {
      process.stderr.write(
        "Static bearer mode requires config.mcp.publicEndpoint and config.mcp.rateLimits.\n",
      );
      process.exitCode = 2;
      return;
    }
    principals = new StaticBearerPrincipalResolver(bearer);
    // Every value here is configuration, not a credential. The digest is not
    // printed either: it is not usable to authenticate, but it is still the one
    // stored form of the secret and there is no reason to put it on a terminal.
    identityBanner = [
      "[mcp] identity: STATIC BEARER (one shared token, one shared principal)",
      `[mcp] resource:  ${endpoint.resourceUri}`,
      `[mcp] principal: ${bearer.principalId} in ${bearer.clientId}/${bearer.workspaceId}`,
      `[mcp] scopes:    ${bearer.scopes.join(" ")}`,
      `[mcp] token version ${String(bearer.tokenVersion)}${
        bearer.previousTokenExpiresAt === undefined
          ? ""
          : `; the previous token is still accepted until ${bearer.previousTokenExpiresAt}`
      }`,
      "[mcp] NOTE: every holder of the token is this one principal and they are",
      "[mcp]       indistinguishable in audit records. Use OAuth mode when that",
      "[mcp]       stops being acceptable.",
      "[mcp] OAuth discovery metadata is NOT advertised in this mode.",
      `[mcp] trusted proxy: ${
        endpoint.trustedProxy?.trustForwardedFor === true
          ? `yes, ${String(endpoint.trustedProxy.hopCount)} hop(s) from ${String(endpoint.trustedProxy.trustedProxyAddresses.length)} named peer(s)`
          : "no forwarded header is read"
      }`,
    ];
  } else if (production) {
    // Narrowed rather than asserted: the configuration loader already refuses
    // `auth` without these, and repeating the check keeps the narrowing honest.
    const auth = mcp.auth;
    const endpoint = mcp.publicEndpoint;
    const queue = config.queue;
    if (auth === undefined || endpoint === undefined || queue === undefined) {
      process.stderr.write(
        "Production mode requires config.mcp.auth, config.mcp.publicEndpoint and config.queue.\n",
      );
      process.exitCode = 2;
      return;
    }
    // The authorization mapping lives in the same database as the queue, so one
    // storage root and one backup covers both and the administrative CLI cannot
    // disagree with the server about where it is.
    authStore = new AuthPrincipalStore({
      databasePath: resolveQueueDatabasePath(config, queue),
      busyTimeoutMs: queue.busyTimeoutMs,
    });
    principals = new ProductionOAuthPrincipalResolver({
      verifier: new JwtAccessTokenVerifier({ config: auth, resourceUri: endpoint.resourceUri }),
      store: authStore,
    });
    const mappings = authStore.list();
    identityBanner = [
      "[mcp] identity: PRODUCTION OAUTH (bearer token required on every request)",
      `[mcp] resource: ${endpoint.resourceUri}`,
      `[mcp] issuer:   ${auth.issuer}`,
      `[mcp] metadata: ${protectedResourceMetadataUrl(endpoint.resourceUri)}`,
      `[mcp] authorized identities: ${String(mappings.filter((entry) => entry.enabled).length)} enabled of ${String(mappings.length)}`,
      `[mcp] trusted proxy: ${endpoint.trustedProxy?.trustForwardedFor === true ? `yes, ${String(endpoint.trustedProxy.hopCount)} hop(s) from ${String(endpoint.trustedProxy.trustedProxyAddresses.length)} named peer(s)` : "no forwarded header is read"}`,
    ];
  } else {
    principals = new DevelopmentLocalPrincipalResolver(mcp);
    // Stated loudly and unambiguously. An operator who sees this line on a
    // machine they believed was deployed has been told the one thing that
    // matters about it.
    identityBanner = [
      "[mcp] ***********************************************************",
      "[mcp] *** DEVELOPMENT LOCAL IDENTITY -- NO AUTHENTICATION     ***",
      "[mcp] *** Anyone who can reach this port acts as the          ***",
      "[mcp] *** configured tenant. Loopback only. Never deploy this. ***",
      "[mcp] ***********************************************************",
    ];
  }

  const tools = resolveWorkbookToolPaths(config);
  const service = new SeoAutomationService({
    workspaces: new WorkspaceContextProvider({
      config,
      inspectScript: tools.inspectScript,
      updateScript: tools.updateScript,
    }),
    jobs,
    platformPolicy: defaultPlatformExecutionPolicy(options.sheet),
    ...(config.screencast === undefined ? {} : { screencast: config.screencast }),
    ...(mcp.rateLimits === undefined ? {} : { queueLimits: mcp.rateLimits }),
  });

  const server: RunningMcpServer = await startMcpServer({
    config: mcp,
    service,
    principals,
    errorLog: {
      record(correlationId, error): void {
        // The detail stays here; the caller receives only the identifier. The
        // text is redacted on the way out, so a message that quoted a header or
        // a token cannot reach the log intact.
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`[mcp] correlation=${correlationId} ${redactTextForAudit(message)}\n`);
      },
    },
    accessLog: {
      record(entry): void {
        // Correlation id, outcome, principal and address. No token, no subject,
        // no email, no path.
        process.stdout.write(
          `[mcp] correlation=${entry.correlationId} outcome=${entry.outcome} principal=${entry.principalId ?? "-"} reason=${entry.reason ?? "-"} from=${entry.clientAddress}\n`,
        );
      },
    },
  });

  // Host, port and transport only. No profile path, folder URL, token or
  // secret value -- resolved secrets are reported by NAME.
  process.stdout.write(
    [
      `[mcp] seo-automation listening on ${server.endpoint}`,
      `[mcp] transport: streamable-http`,
      ...identityBanner,
      `[mcp] job queue: ${queueDescription}`,
      `[mcp] secrets resolved from environment: ${loaded.resolvedSecretKeys.length === 0 ? "none" : loaded.resolvedSecretKeys.join(", ")}`,
      `[mcp] queued jobs execute in the worker process, never inside an MCP request.`,
      ...(production
        ? []
        : ["[mcp] this server is for local development and must not be exposed publicly."]),
      "",
    ].join("\n"),
  );

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`[mcp] ${signal} received; closing listener\n`);
    void server.close().then(
      () => {
        authStore?.close();
        process.stdout.write("[mcp] stopped\n");
      },
      () => {
        process.exitCode = 1;
      },
    );
  };
  process.once("SIGINT", () => {
    shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    shutdown("SIGTERM");
  });
}

main().catch((error: unknown) => {
  // Startup failures are the operator's to read, but still carry no secrets:
  // the messages raised above name configuration keys, never their values, and
  // the text is redacted on the way out regardless.
  process.stderr.write(
    `${redactTextForAudit(error instanceof Error ? error.message : String(error))}\n`,
  );
  process.exitCode = 1;
});
