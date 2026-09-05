import assert from "node:assert/strict";
import test from "node:test";

import { ChatGPTPlatformAdapter } from "../src/browser/adapters/chatgpt/chatgpt-adapter.js";
import {
  type ChatGPTDomPageFactory,
  PlaywrightChatGPTPageResolver,
} from "../src/browser/adapters/chatgpt/playwright-page-resolver.js";
import { BrowserSessionRuntimeError, type ActiveProfileLease } from "../src/browser/contracts.js";
import {
  PlaywrightBrowserSessionManager,
  type BrowserLaunchDiagnostic,
  type BrowserLaunchDiagnosticWriter,
  type BrowserSessionPageAccess,
  type PersistentBrowserContext,
  type PersistentBrowserPage,
  type PersistentContextLaunchOptions,
  type PersistentContextLauncher,
} from "../src/browser/playwright-session-manager.js";
import type { StageExecutionContext } from "../src/domain/execution.js";
import { ProfileLeaseManager } from "../src/infrastructure/profile-lease-manager.js";
import { ProfileRegistry } from "../src/persistence/profile-registry.js";
import { FakeChatGPTPage } from "./chatgpt-fake-dom.js";
import { createTestLayout } from "./test-layout.js";

class FakePersistentPage implements PersistentBrowserPage {
  public closed = false;

  public constructor(private currentUrl = "about:blank") {}

  public url(): string {
    return this.currentUrl;
  }

  public isClosed(): boolean {
    return this.closed;
  }
}

class FakePersistentContext implements PersistentBrowserContext {
  public newPageCalls = 0;
  public closeCalls = 0;
  public readonly availablePages: FakePersistentPage[];

  public constructor(pages: readonly FakePersistentPage[] = []) {
    this.availablePages = [...pages];
  }

  public pages(): readonly PersistentBrowserPage[] {
    return this.availablePages;
  }

  public newPage(): Promise<PersistentBrowserPage> {
    this.newPageCalls += 1;
    const page = new FakePersistentPage();
    this.availablePages.push(page);
    return Promise.resolve(page);
  }

  public close(): Promise<void> {
    this.closeCalls += 1;
    for (const page of this.availablePages) page.closed = true;
    return Promise.resolve();
  }
}

class FakePersistentContextLauncher implements PersistentContextLauncher {
  public readonly calls: Array<{
    readonly profileDirectory: string;
    readonly options: PersistentContextLaunchOptions;
  }> = [];

  public constructor(private readonly context: FakePersistentContext) {}

  public launchPersistentContext(
    profileDirectory: string,
    options: PersistentContextLaunchOptions,
  ): Promise<PersistentBrowserContext> {
    this.calls.push({ profileDirectory, options });
    return Promise.resolve(this.context);
  }
}

class FailingPersistentContextLauncher implements PersistentContextLauncher {
  public launchPersistentContext(): Promise<PersistentBrowserContext> {
    return Promise.reject(
      new Error(
        "browserType.launchPersistentContext: Target closed\n" +
          "[pid=4321][err] profile is already in use\n" +
          "[pid=4321][err] token=secret-value\n" +
          "[pid=4321] <process did exit: exitCode=21, signal=null>",
      ),
    );
  }
}

class CapturingLaunchDiagnosticWriter implements BrowserLaunchDiagnosticWriter {
  public runId: string | undefined;
  public diagnostic: BrowserLaunchDiagnostic | undefined;

  public write(runId: string, diagnostic: BrowserLaunchDiagnostic): void {
    this.runId = runId;
    this.diagnostic = diagnostic;
  }
}

class ResolverPage extends FakeChatGPTPage implements PersistentBrowserPage {
  public closed = false;

  public isClosed(): boolean {
    return this.closed;
  }
}

class StaticPageAccess implements BrowserSessionPageAccess {
  public constructor(private readonly page: PersistentBrowserPage) {}

  public pageForSession(sessionId: string): Promise<PersistentBrowserPage> {
    if (sessionId !== "session-one") {
      return Promise.reject(
        new BrowserSessionRuntimeError({
          phase: "PAGE_ACCESS",
          occurredAt: "2026-08-25T00:00:00.000Z",
          safeMessage: "missing page",
        }),
      );
    }
    return Promise.resolve(this.page);
  }
}

const fakeDomFactory: ChatGPTDomPageFactory = {
  create(page) {
    return page as unknown as FakeChatGPTPage;
  },
};

function context(): StageExecutionContext {
  return {
    runId: "run-one",
    executionKey: "execution-one",
    browserSessionId: "session-one",
    stage: "READY",
    attempt: 1,
    spec: {
      executionKey: "execution-one",
      workbookFingerprint: "a".repeat(64),
      sheet: "Prompts",
      row: 2,
      platform: "chatgpt",
      model: "ChatGPT",
      mode: "ChatGPT",
      exactPrompt: "Approved prompt",
      promptSha256: "b".repeat(64),
      targetHostname: "example.com",
      requiredStages: ["READY"],
      outputFields: [],
    },
  };
}

function profileLease(profileId = "profile-one"): ActiveProfileLease {
  return {
    metadata: {
      schemaVersion: "1",
      leaseId: "lease-one",
      profileId,
      clientId: "client-one",
      workspaceId: "workspace-one",
      activeRunId: "run-one",
      owner: "test",
      pid: 1,
      acquiredAt: "2026-08-25T00:00:00.000Z",
    },
    assertOwnership(): void {},
  };
}

test("production browser session launches a headed persistent context and closes it safely", async () => {
  const files = createTestLayout();
  const profiles = new ProfileRegistry(files.layout);
  profiles.register({ profileId: "profile-one", expectedAccounts: [] });
  const lease = new ProfileLeaseManager(profiles).acquire("profile-one", "run-one", "test-runner");
  const context = new FakePersistentContext();
  const launcher = new FakePersistentContextLauncher(context);
  const manager = new PlaywrightBrowserSessionManager(
    profiles,
    { headed: true, launchTimeoutMs: 12_345 },
    launcher,
  );
  try {
    const session = await manager.openSession({
      clientId: files.layout.clientId,
      workspaceId: files.layout.workspaceId,
      runId: "run-one",
      profileId: "profile-one",
      profileLease: lease,
    });
    assert.deepEqual(launcher.calls, [
      {
        profileDirectory: profiles.profileDataDirectory("profile-one"),
        options: { headless: false, timeout: 12_345, reducedMotion: "reduce" },
      },
    ]);
    assert.equal(context.newPageCalls, 1);
    assert.equal((await manager.pageForSession(session.sessionId)).url(), "about:blank");
    await session.close();
    assert.equal(session.state, "UNAVAILABLE");
    assert.equal(context.closeCalls, 1);
    await assert.rejects(manager.pageForSession(session.sessionId), BrowserSessionRuntimeError);
    assert.equal(manager.latestFailure()?.phase, "PAGE_ACCESS");
  } finally {
    lease.release();
    files.cleanup();
  }
});

test("production browser session rejects a profile outside the registered client workspace", async () => {
  const files = createTestLayout();
  const profiles = new ProfileRegistry(files.layout);
  profiles.register({ profileId: "profile-one", expectedAccounts: [] });
  const launcher = new FakePersistentContextLauncher(new FakePersistentContext());
  const manager = new PlaywrightBrowserSessionManager(
    profiles,
    { headed: true, launchTimeoutMs: 1_000 },
    launcher,
  );
  try {
    await assert.rejects(
      manager.openSession({
        clientId: "client-two",
        workspaceId: files.layout.workspaceId,
        runId: "run-one",
        profileId: "profile-one",
        profileLease: profileLease(),
      }),
      /ownership/u,
    );
    assert.equal(launcher.calls.length, 0);
  } finally {
    files.cleanup();
  }
});

test("browser launch failure preserves sanitized development diagnostics without changing the error", async () => {
  const files = createTestLayout();
  const profiles = new ProfileRegistry(files.layout);
  profiles.register({ profileId: "profile-one", expectedAccounts: [] });
  const lease = new ProfileLeaseManager(profiles).acquire("profile-one", "run-one", "test-runner");
  const diagnostics = new CapturingLaunchDiagnosticWriter();
  const manager = new PlaywrightBrowserSessionManager(
    profiles,
    { headed: true, launchTimeoutMs: 1_000 },
    new FailingPersistentContextLauncher(),
    diagnostics,
  );
  try {
    await assert.rejects(
      manager.openSession({
        clientId: files.layout.clientId,
        workspaceId: files.layout.workspaceId,
        runId: "run-one",
        profileId: "profile-one",
        profileLease: lease,
      }),
      /Persistent Chromium context could not be started/u,
    );
    assert.equal(diagnostics.runId, "run-one");
    assert.equal(diagnostics.diagnostic?.userDataDir, profiles.profileDataDirectory("profile-one"));
    assert.equal(diagnostics.diagnostic?.browserProcessExitCode, 21);
    assert.match(diagnostics.diagnostic?.stderr ?? "", /profile is already in use/u);
    assert.doesNotMatch(JSON.stringify(diagnostics.diagnostic), /secret-value/u);
    assert.equal(manager.latestFailure()?.phase, "LAUNCH");
  } finally {
    lease.release();
    files.cleanup();
  }
});

test("ChatGPT page resolver binds the active page and rejects an unknown UI contract", async () => {
  const page = new ResolverPage();
  page.currentUrl = "about:blank";
  const resolver = new PlaywrightChatGPTPageResolver(
    new StaticPageAccess(page),
    undefined,
    fakeDomFactory,
  );
  const resolved = await resolver.resolve("session-one");
  assert.equal(resolved, page);
  assert.equal(page.url(), "https://chatgpt.com/");

  page.set("#root", []);
  page.set("main", []);
  await assert.rejects(resolver.resolve("session-one"), (error: unknown) => {
    return (
      error instanceof Error &&
      "blocker" in error &&
      (error as { blocker?: { code?: string } }).blocker?.code === "UI_CONTRACT_CHANGED"
    );
  });
});

test("ChatGPT resolver security blockers propagate through the platform adapter", async () => {
  const page = new ResolverPage({ security: true });
  const resolver = new PlaywrightChatGPTPageResolver(
    new StaticPageAccess(page),
    undefined,
    fakeDomFactory,
  );
  const adapter = new ChatGPTPlatformAdapter(resolver, {
    expectedModel: "ChatGPT",
    expectedMode: "ChatGPT",
    completionPolicy: {
      version: "chatgpt-completion-v1",
      stablePollsRequired: 2,
      maximumPolls: 2,
    },
  });
  const result = await adapter.executeStage(context());
  assert.equal(result.outcome, "BLOCKED");
  if (result.outcome === "BLOCKED") assert.equal(result.blocker.code, "BLOCKED_SECURITY_CHALLENGE");
});

test("a profile seeded in Chrome is reopened with Chrome, not bundled Chromium", async () => {
  const files = createTestLayout();
  const profiles = new ProfileRegistry(files.layout);
  // Seeded by real Chrome because Google refuses its sign-in inside bundled
  // Chromium; the same build must read the session back.
  profiles.register({
    profileId: "gemini-profile",
    expectedAccounts: [],
    browserChannel: "chrome",
  });
  const lease = new ProfileLeaseManager(profiles).acquire(
    "gemini-profile",
    "run-gemini",
    "test-runner",
  );
  const context = new FakePersistentContext();
  const launcher = new FakePersistentContextLauncher(context);
  const manager = new PlaywrightBrowserSessionManager(
    profiles,
    { headed: true, launchTimeoutMs: 12_345 },
    launcher,
  );
  try {
    await manager.openSession({
      clientId: files.layout.clientId,
      workspaceId: files.layout.workspaceId,
      runId: "run-gemini",
      profileId: "gemini-profile",
      profileLease: lease,
    });
    assert.deepEqual(launcher.calls, [
      {
        profileDirectory: profiles.profileDataDirectory("gemini-profile"),
        options: {
          headless: false,
          timeout: 12_345,
          reducedMotion: "reduce",
          channel: "chrome",
        },
      },
    ]);
  } finally {
    lease.release();
    files.cleanup();
  }
});
