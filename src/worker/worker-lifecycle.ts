import { createExecutionRuntime } from "../application/execution-runtime.js";
import { defaultPlatformExecutionPolicy } from "../application/platform-execution-policy.js";
import { WorkspaceContextProvider } from "../application/workspace-context.js";
import { OperatorReviewBrowserRecoveryService } from "../browser/operator-review-browser-recovery.js";
import { PlaywrightBrowserSessionManager } from "../browser/playwright-session-manager.js";
import { RoutedBrowserSessionManager } from "../browser/routed-browser-session-manager.js";
import { PlaywrightScreencastAdapter } from "../browser/adapters/screencast/screencast-adapter.js";
import { PlaywrightScreencastPageResolver } from "../browser/adapters/screencast/playwright-dom.js";
import type { ScreencastAdapter } from "../browser/adapters/screencast/contracts.js";
import { selectPlatformAdapter } from "../cli/run-chatgpt-command.js";
import { PlaywrightChatGPTPageResolver } from "../browser/adapters/chatgpt/playwright-page-resolver.js";
import { PlaywrightGeminiPageResolver } from "../browser/adapters/gemini/playwright-page-resolver.js";
import { PlaywrightPerplexityPageResolver } from "../browser/adapters/perplexity/playwright-page-resolver.js";
import type { CompletionPolicy } from "../domain/completion.js";
import { PRINCIPAL_SCOPES } from "../domain/principal.js";
import type { RuntimeConfig } from "../domain/runtime-config.js";
import { ProfileLeaseManager } from "../infrastructure/profile-lease-manager.js";
import { PythonToolRunner } from "../infrastructure/python-tool-runner.js";
import { ProfileRegistry } from "../persistence/profile-registry.js";
import { resolveQueueDatabasePath } from "../persistence/sqlite/database.js";
import { SqliteJobQueue, type ClaimableJobQueue } from "../persistence/sqlite-job-queue.js";
import { resolveClientWorkspaceStorage } from "../persistence/storage-layout.js";
import { resolveWorkbookToolPaths } from "../config/workbook-tools.js";
import { JobExecutionHandler, StoredIdentityResolver } from "./job-execution-handler.js";
import { WorkerLoop } from "./worker-loop.js";

export interface WorkerRuntimeOptions {
  readonly config: RuntimeConfig;
  readonly sheet: string;
  readonly owner: string;
  readonly pollIntervalMs?: number;
  readonly log?: (line: string) => void;
  /** Injected by tests so no browser or Screencast session is ever opened. */
  readonly screencastOverride?: ScreencastAdapter;
}

export interface WorkerRuntime {
  readonly queue: ClaimableJobQueue;
  readonly loop: WorkerLoop;
  close(): void;
}

/**
 * The completion quorum the worker runs under.
 *
 * Text stability across three polls plus the adapter's own terminal-affordance
 * and generation checks (HANDOFF.md section 4.2). Sixty polls is the ceiling; a
 * run that exceeds it stops for review rather than being assumed complete.
 */
const COMPLETION_POLICY: CompletionPolicy = Object.freeze({
  version: "worker-1",
  stablePollsRequired: 3,
  maximumPolls: 60,
});

/**
 * Builds everything a worker process needs.
 *
 * This is the only place the durable queue, the execution runtime and the real
 * platform adapters meet. The worker itself holds no Playwright type: it claims
 * a job and hands it to `ExecutionRuntime`, which already owns the orchestrator,
 * the workstation lock and the profile leases.
 */
export function createWorkerRuntime(options: WorkerRuntimeOptions): WorkerRuntime {
  const queueConfig = options.config.queue;
  if (queueConfig === undefined) {
    // Fail closed. A worker with no durable queue would either idle forever or,
    // worse, be pointed at an in-memory one whose jobs no MCP process can see.
    throw new Error(
      "config.queue is required to start the worker. The worker and the MCP server must share one durable queue.",
    );
  }

  const queue = new SqliteJobQueue({
    databasePath: resolveQueueDatabasePath(options.config, queueConfig),
    busyTimeoutMs: queueConfig.busyTimeoutMs,
    claimLeaseMs: queueConfig.claimLeaseMs,
    operatorWaitHoldsSlot: queueConfig.operatorWaitHoldsSlot,
  });

  const tools = resolveWorkbookToolPaths(options.config);
  const workspaces = new WorkspaceContextProvider({
    config: options.config,
    inspectScript: tools.inspectScript,
    updateScript: tools.updateScript,
  });
  const python = new PythonToolRunner(
    options.config.python.command,
    options.config.python.timeoutMs * 12,
  );

  const browserSessions = new RoutedBrowserSessionManager((clientId, workspaceId) => {
    const layout = resolveClientWorkspaceStorage(options.config, clientId, workspaceId);
    return new PlaywrightBrowserSessionManager(
      new ProfileRegistry(layout),
      options.config.browser,
    );
  });

  // The session manager needs a registry; profiles live per client/workspace, so
  // it is built per job from the job's own workspace context.
  const runtime = createExecutionRuntime({
    config: options.config,
    workspaces,
    platformPolicy: defaultPlatformExecutionPolicy(options.sheet),
    browserSessions,
    browserRecovery: new OperatorReviewBrowserRecoveryService(),
    platformAdapterFor: (platform, spec, context) => {
      return selectPlatformAdapter(
        {
          platform,
          model: spec.model,
          mode: spec.mode ?? "",
          modelPolicy: spec.modelPolicy ?? "PINNED",
        },
        {
          chatgptPages: new PlaywrightChatGPTPageResolver(browserSessions),
          geminiPages: new PlaywrightGeminiPageResolver(browserSessions),
          perplexityPages: new PlaywrightPerplexityPageResolver(browserSessions),
          completionPolicy: COMPLETION_POLICY,
          captureDirectory: context.layout.artifacts,
        },
      );
    },
    screencast: options.screencastOverride ?? buildScreencastAdapter(options),
    python,
    classifyScript: tools.classifyScript,
    guardScript: tools.guardScript,
    owner: options.owner,
  });

  const loop = new WorkerLoop({
    queue,
    owner: options.owner,
    handler: new JobExecutionHandler({
      queue,
      runtime,
      workspaces,
      identity: new StoredIdentityResolver(PRINCIPAL_SCOPES),
      owner: options.owner,
      workstationDependencyAvailable: (dependency) => {
        switch (dependency) {
          case "SCREENCAST":
            return options.config.screencast?.enabled === true;
          case "WORKBOOK_WRITE":
            // Workspace construction requires the guarded workbook gateway and
            // update tool. If composition reached this point, the capability is
            // present; individual workbook integrity is checked separately.
            return true;
        }
      },
    }),
    pollIntervalMs: options.pollIntervalMs ?? 2_000,
    // Comfortably inside the claim lease, so an ordinary long stage never looks
    // abandoned while a genuinely dead worker still expires.
    heartbeatIntervalMs: Math.max(1_000, Math.floor(queueConfig.claimLeaseMs / 3)),
    ...(options.log === undefined ? {} : { log: options.log }),
  });

  return {
    queue,
    loop,
    close: (): void => {
      queue.close();
    },
  };
}

/**
 * Builds the Screencast adapter, or one that reports evidence hosting as
 * unavailable.
 *
 * A worker with no Screencast configuration must not silently skip the upload:
 * the scope's readiness check already refuses such a run, and this keeps the
 * failure legible if one reaches here anyway.
 */
function buildScreencastAdapter(options: WorkerRuntimeOptions): ScreencastAdapter {
  const screencast = options.config.screencast;
  if (screencast === undefined || !screencast.enabled) {
    const blocked = {
      outcome: "BLOCKED" as const,
      code: "SCREENCAST_FOLDER_UNAVAILABLE" as const,
      safeMessage: "Evidence hosting is not configured on this worker, so no upload was attempted.",
    };
    return {
      verifyAuthentication: () => Promise.resolve(blocked),
      findItem: () => Promise.resolve(blocked),
      upload: () => Promise.resolve(blocked),
    };
  }
  const layout = resolveClientWorkspaceStorage(
    options.config,
    // Screencast is a central, operator-owned account rather than a per-tenant
    // one, so it is leased from the workspace that registered its profile.
    "user",
    "main",
  );
  const profiles = new ProfileRegistry(layout);
  const sessions = new PlaywrightBrowserSessionManager(profiles, options.config.browser);
  return new PlaywrightScreencastAdapter({
    sessions,
    pages: new PlaywrightScreencastPageResolver(sessions),
    profileLeases: new ProfileLeaseManager(profiles),
    configuration: {
      folderUrl: screencast.folderUrl,
      folderName: screencast.folderName,
      verifyUrl: screencast.verificationUrl,
      verifyTitlePattern: /my library/iu,
      profileId: screencast.profileId,
      clientId: "user",
      workspaceId: "main",
      owner: options.owner,
      uploadPollCount: Math.max(1, Math.floor(screencast.uploadTimeoutMs / 2_000)),
    },
  });
}
