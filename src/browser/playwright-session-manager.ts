import { randomUUID } from "node:crypto";

import { chromium } from "playwright";

import type { BrowserChannel } from "../domain/profiles.js";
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
  /** Absent launches Playwright's bundled Chromium; "chrome" the installed Google Chrome. */
  readonly channel?: BrowserChannel;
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

export interface BrowserLaunchDiagnostic {
  readonly schemaVersion: "1";
  readonly occurredAt: string;
  readonly launchErrorMessage: string;
  readonly executablePath: string;
  readonly userDataDir: string;
  readonly browserProcessExitCode: number | null;
  readonly stderr: string;
}

export interface BrowserLaunchDiagnosticWriter {
  write(runId: string, diagnostic: BrowserLaunchDiagnostic): void;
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

function redactSensitiveText(value: string): string {
  return value
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/giu, "$1[REDACTED]@")
    .replace(
      /\b(cookie|authorization|bearer|token|password|credential|prompt|storage)\b\s*[:=]\s*[^\s,;]+/giu,
      "$1=[REDACTED]",
    );
}

function errorMessage(error: unknown): string {
  return redactSensitiveText(error instanceof Error ? error.message : String(error));
}

function processExitCode(message: string): number | null {
  const match = /process did exit: exitCode=(-?\d+)/u.exec(message);
  if (match?.[1] === undefined) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function processStderr(message: string): string {
  return message
    .split(/\r?\n/u)
    .flatMap((line) => {
      const match = /^\s*\[pid=\d+\]\[err\]\s?(.*)$/u.exec(line);
      return match?.[1] === undefined ? [] : [match[1]];
    })
    .join("\n");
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
    private readonly launchDiagnostics?: BrowserLaunchDiagnosticWriter,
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
        // The profile record decides the build, because the build that seeded
        // the directory is the one that can read its session back.
        ...(profile.browserChannel === undefined ? {} : { channel: profile.browserChannel }),
      });
    } catch (error) {
      const message = errorMessage(error);
      try {
        this.launchDiagnostics?.write(request.runId, {
          schemaVersion: "1",
          occurredAt: new Date().toISOString(),
          launchErrorMessage: message,
          executablePath: chromium.executablePath(),
          userDataDir: profileDirectory,
          browserProcessExitCode: processExitCode(message),
          stderr: processStderr(message),
        });
      } catch {
        // Diagnostics are best-effort and must never alter execution behavior.
      }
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
