import { randomUUID } from "node:crypto";

import { chromium } from "playwright";

import type { RuntimeConfig } from "../domain/runtime-config.js";
import type { ProfileRegistry } from "../persistence/profile-registry.js";
import {
  BrowserSessionRuntimeError,
  type BrowserFailureReport,
  type BrowserSession,
  type BrowserSessionFailureReporter,
  type BrowserSessionManager,
  type OpenBrowserSessionRequest,
} from "./contracts.js";

export interface PersistentBrowserPage {
  url(): string;
  isClosed(): boolean;
}

export interface PersistentBrowserContext {
  pages(): readonly PersistentBrowserPage[];
  newPage(): Promise<PersistentBrowserPage>;
  close(): Promise<void>;
}

export interface PersistentContextLaunchOptions {
  readonly headless: false;
  readonly timeout: number;
  readonly reducedMotion: "reduce";
}

export interface PersistentContextLauncher {
  launchPersistentContext(
    userDataDirectory: string,
    options: PersistentContextLaunchOptions,
  ): Promise<PersistentBrowserContext>;
}

export interface BrowserSessionPageAccess {
  pageForSession(sessionId: string): Promise<PersistentBrowserPage>;
}

class PlaywrightPersistentContextLauncher implements PersistentContextLauncher {
  public async launchPersistentContext(
    userDataDirectory: string,
    options: PersistentContextLaunchOptions,
  ): Promise<PersistentBrowserContext> {
    return chromium.launchPersistentContext(userDataDirectory, options);
  }
}

interface ActiveSession {
  readonly sessionId: string;
  readonly profileId: string;
  readonly context: PersistentBrowserContext;
  readonly page: PersistentBrowserPage;
  state: BrowserSession["state"];
  closed: boolean;
}

function safeFailure(
  phase: BrowserFailureReport["phase"],
  safeMessage: string,
): BrowserFailureReport {
  return Object.freeze({ phase, occurredAt: new Date().toISOString(), safeMessage });
}

/**
 * Owns only the live persistent browser context. Profile ownership and lease
 * lifecycle remain with ProfileRegistry and ProfileLeaseManager respectively.
 */
export class PlaywrightBrowserSessionManager
  implements BrowserSessionManager, BrowserSessionPageAccess, BrowserSessionFailureReporter
{
  private readonly sessions = new Map<string, ActiveSession>();
  private latest: BrowserFailureReport | undefined;

  public constructor(
    private readonly profiles: ProfileRegistry,
    private readonly browser: RuntimeConfig["browser"],
    private readonly launcher: PersistentContextLauncher = new PlaywrightPersistentContextLauncher(),
  ) {}

  public async openSession(request: OpenBrowserSessionRequest): Promise<BrowserSession> {
    request.profileLease.assertOwnership(request.clientId, request.workspaceId, request.runId);
    if (request.profileLease.metadata.profileId !== request.profileId) {
      throw new Error("Profile lease does not match the requested profile");
    }
    const profile = this.profiles.get(request.profileId);
    if (
      profile === undefined ||
      profile.clientId !== request.clientId ||
      profile.workspaceId !== request.workspaceId
    ) {
      throw new Error("Requested browser profile ownership could not be validated");
    }

    const profileDirectory = this.profiles.profileDataDirectory(request.profileId);
    let context: PersistentBrowserContext;
    try {
      context = await this.launcher.launchPersistentContext(profileDirectory, {
        headless: false,
        timeout: this.browser.launchTimeoutMs,
        reducedMotion: "reduce",
      });
    } catch {
      throw this.reportFailure(
        "LAUNCH",
        "Persistent Chromium context could not be started; operator intervention is required",
      );
    }

    try {
      const page =
        context.pages().find((candidate) => !candidate.isClosed()) ?? (await context.newPage());
      const active: ActiveSession = {
        sessionId: randomUUID(),
        profileId: request.profileId,
        context,
        page,
        state: "AVAILABLE",
        closed: false,
      };
      this.sessions.set(active.sessionId, active);
      return this.toBrowserSession(active);
    } catch {
      await context.close().catch(() => undefined);
      throw this.reportFailure(
        "LAUNCH",
        "Persistent Chromium context did not provide a usable page; operator intervention is required",
      );
    }
  }

  public pageForSession(sessionId: string): Promise<PersistentBrowserPage> {
    const active = this.sessions.get(sessionId);
    if (
      active === undefined ||
      active.closed ||
      active.state !== "AVAILABLE" ||
      active.page.isClosed()
    ) {
      return Promise.reject(
        this.reportFailure(
          "PAGE_ACCESS",
          "The browser page is unavailable; operator intervention is required",
        ),
      );
    }
    return Promise.resolve(active.page);
  }

  public latestFailure(): BrowserFailureReport | undefined {
    return this.latest;
  }

  private toBrowserSession(active: ActiveSession): BrowserSession {
    return {
      sessionId: active.sessionId,
      profileId: active.profileId,
      get state(): BrowserSession["state"] {
        return active.state;
      },
      close: async (): Promise<void> => this.closeSession(active),
    };
  }

  private async closeSession(active: ActiveSession): Promise<void> {
    if (active.closed) return;
    active.closed = true;
    try {
      await active.context.close();
      active.state = "UNAVAILABLE";
      this.sessions.delete(active.sessionId);
    } catch {
      active.state = "UNSAFE";
      this.sessions.delete(active.sessionId);
      throw this.reportFailure(
        "SHUTDOWN",
        "Persistent Chromium context could not be closed safely; inspect the workstation before reuse",
      );
    }
  }

  private reportFailure(
    phase: BrowserFailureReport["phase"],
    safeMessage: string,
  ): BrowserSessionRuntimeError {
    const report = safeFailure(phase, safeMessage);
    this.latest = report;
    return new BrowserSessionRuntimeError(report);
  }
}
