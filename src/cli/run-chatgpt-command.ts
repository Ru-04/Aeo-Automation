import { randomUUID } from "node:crypto";

import {
  SupervisedChatGPTRunService,
  defaultWorkstationLockPath,
  type ChatGPTApprovedConfiguration,
  type SupervisedChatGPTRunResult,
} from "../application/supervised-chatgpt-run.js";
import { PlaywrightChatGPTPageResolver } from "../browser/adapters/chatgpt/playwright-page-resolver.js";
import { ChatGPTPlatformAdapter } from "../browser/adapters/chatgpt/chatgpt-adapter.js";
import { GeminiPlatformAdapter } from "../browser/adapters/gemini/gemini-adapter.js";
import { PlaywrightGeminiPageResolver } from "../browser/adapters/gemini/playwright-page-resolver.js";
import { PerplexityPlatformAdapter } from "../browser/adapters/perplexity/perplexity-adapter.js";
import { PlaywrightPerplexityPageResolver } from "../browser/adapters/perplexity/playwright-page-resolver.js";
import { OperatorReviewBrowserRecoveryService } from "../browser/operator-review-browser-recovery.js";
import { DevelopmentBrowserLaunchDiagnosticWriter } from "../browser/development-browser-launch-diagnostics.js";
import { PlaywrightBrowserSessionManager } from "../browser/playwright-session-manager.js";
import type { ChatGPTPageResolver } from "../browser/adapters/chatgpt/dom.js";
import type { PerplexityPageResolver } from "../browser/adapters/perplexity/dom.js";
import type { PlatformPageResolver } from "../browser/platform-dom.js";
import type { CompletionPolicy } from "../domain/completion.js";
import type { StageExecutor } from "../domain/execution.js";
import type { RuntimeConfig } from "../domain/runtime-config.js";
import { ProfileLeaseManager } from "../infrastructure/profile-lease-manager.js";
import { AuditLog } from "../logging/audit-log.js";
import { ArtifactRepository } from "../persistence/artifact-repository.js";
import { ProfileRegistry } from "../persistence/profile-registry.js";
import { RunPlanRepository } from "../persistence/run-plan-repository.js";
import {
  initializeClientWorkspaceStorage,
  resolveClientWorkspaceStorage,
} from "../persistence/storage-layout.js";
import { ReconciliationService } from "../application/reconciliation-service.js";

export interface PlatformAdapterDependencies {
  readonly chatgptPages: ChatGPTPageResolver;
  readonly geminiPages: PlatformPageResolver;
  readonly perplexityPages: PerplexityPageResolver;
  readonly completionPolicy: CompletionPolicy;
  readonly captureDirectory: string;
}

/**
 * Selects the adapter for an approved plan's platform.
 *
 * Exhaustive on purpose. This was previously a ternary that sent everything
 * other than `gemini` to the ChatGPT adapter, so a Perplexity plan would have
 * been driven by ChatGPT's selectors and conversation rather than refused. An
 * unrecognised platform must stop the run, never fall back to whichever adapter
 * happened to be the default.
 */
export function selectPlatformAdapter(
  approved: ChatGPTApprovedConfiguration,
  dependencies: PlatformAdapterDependencies,
): StageExecutor {
  const shared = {
    expectedModel: approved.model,
    expectedMode: approved.mode,
    modelPolicy: approved.modelPolicy,
    completionPolicy: dependencies.completionPolicy,
  };
  switch (approved.platform) {
    case "chatgpt":
      return new ChatGPTPlatformAdapter(dependencies.chatgptPages, {
        ...shared,
        captureDirectory: dependencies.captureDirectory,
      });
    case "gemini":
      return new GeminiPlatformAdapter(dependencies.geminiPages, {
        ...shared,
        captureDirectory: dependencies.captureDirectory,
      });
    case "perplexity":
      return new PerplexityPlatformAdapter(dependencies.perplexityPages, {
        ...shared,
        captureDirectory: dependencies.captureDirectory,
      });
    default:
      throw new Error(`Unsupported platform in approved plan: ${String(approved.platform)}`);
  }
}

export interface RunChatGPTCliOptions {
  readonly configPath?: string;
  readonly clientId: string;
  readonly workspaceId: string;
  readonly planId: string;
  readonly revision: number;
  readonly profileId: string;
  readonly executionKey: string;
  readonly runId: string;
  readonly operatorConfirmed: boolean;
  readonly completionPolicy: CompletionPolicy;
  readonly json: boolean;
}

function requireValue(args: readonly string[], index: number, option: string): string {
  const value = args[index + 1];
  if (value === undefined || value.trim() === "") throw new Error(`${option} requires a value`);
  return value;
}

function positiveInteger(value: string, option: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1)
    throw new Error(`${option} must be a positive integer`);
  return parsed;
}

/** Parses only explicit, supervised command inputs; it does not prompt or infer approval. */
export function parseRunChatGPTArgs(args: readonly string[]): RunChatGPTCliOptions {
  let configPath: string | undefined;
  let clientId: string | undefined;
  let workspaceId: string | undefined;
  let planId: string | undefined;
  let revision: number | undefined;
  let profileId: string | undefined;
  let executionKey: string | undefined;
  let runId: string | undefined;
  let operatorConfirmed = false;
  let policyVersion: string | undefined;
  let stablePollsRequired: number | undefined;
  let maximumPolls: number | undefined;
  let json = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--confirm") operatorConfirmed = true;
    else if (arg === "--json") json = true;
    else if (arg === "--config") {
      configPath = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--client") {
      clientId = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--workspace") {
      workspaceId = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--plan") {
      planId = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--revision") {
      revision = positiveInteger(requireValue(args, index, arg), arg);
      index += 1;
    } else if (arg === "--profile") {
      profileId = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--execution") {
      executionKey = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--run") {
      runId = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--completion-policy-version") {
      policyVersion = requireValue(args, index, arg);
      index += 1;
    } else if (arg === "--stable-polls") {
      stablePollsRequired = positiveInteger(requireValue(args, index, arg), arg);
      index += 1;
    } else if (arg === "--maximum-polls") {
      maximumPolls = positiveInteger(requireValue(args, index, arg), arg);
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${String(arg)}`);
    }
  }

  if (
    clientId === undefined ||
    workspaceId === undefined ||
    planId === undefined ||
    revision === undefined ||
    profileId === undefined ||
    executionKey === undefined ||
    policyVersion === undefined ||
    stablePollsRequired === undefined ||
    maximumPolls === undefined
  ) {
    throw new Error(
      "Usage: run-chatgpt --client ID --workspace ID --plan ID --revision N --profile ID --execution ID --confirm --completion-policy-version ID --stable-polls N --maximum-polls N [--run ID] [--config PATH] [--json]",
    );
  }
  if (stablePollsRequired > maximumPolls) {
    throw new Error("--stable-polls must not exceed --maximum-polls");
  }

  return {
    ...(configPath === undefined ? {} : { configPath }),
    clientId,
    workspaceId,
    planId,
    revision,
    profileId,
    executionKey,
    runId: runId ?? `run-${randomUUID()}`,
    operatorConfirmed,
    completionPolicy: { version: policyVersion, stablePollsRequired, maximumPolls },
    json,
  };
}

export async function executeRunChatGPTCommand(
  config: RuntimeConfig,
  options: RunChatGPTCliOptions,
): Promise<SupervisedChatGPTRunResult> {
  const layout = resolveClientWorkspaceStorage(config, options.clientId, options.workspaceId);
  initializeClientWorkspaceStorage(layout);
  const runPlans = new RunPlanRepository(layout);
  const profiles = new ProfileRegistry(layout);
  const browserSessions = new PlaywrightBrowserSessionManager(
    profiles,
    config.browser,
    undefined,
    new DevelopmentBrowserLaunchDiagnosticWriter(layout),
  );
  const chatgptPages = new PlaywrightChatGPTPageResolver(browserSessions);
  const geminiPages = new PlaywrightGeminiPageResolver(browserSessions);
  const perplexityPages = new PlaywrightPerplexityPageResolver(browserSessions);
  const service = new SupervisedChatGPTRunService({
    layout,
    owner: "supervised-local-cli",
    runPlans,
    profileRegistry: profiles,
    profileLeases: new ProfileLeaseManager(profiles),
    artifacts: new ArtifactRepository(layout),
    browserSessions,
    browserRecovery: new OperatorReviewBrowserRecoveryService(),
    stageExecutor: (approved) =>
      selectPlatformAdapter(approved, {
        chatgptPages,
        geminiPages,
        perplexityPages,
        completionPolicy: options.completionPolicy,
        captureDirectory: layout.artifacts,
      }),
    reconciliation: new ReconciliationService(),
    audit: new AuditLog(layout),
    workstationLockPath: defaultWorkstationLockPath(layout),
  });
  return service.execute({
    planId: options.planId,
    revision: options.revision,
    clientId: options.clientId,
    workspaceId: options.workspaceId,
    profileId: options.profileId,
    executionKey: options.executionKey,
    runId: options.runId,
    operatorConfirmed: options.operatorConfirmed,
  });
}
