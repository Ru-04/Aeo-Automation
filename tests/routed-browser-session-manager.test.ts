import assert from "node:assert/strict";
import test from "node:test";

import type {
  ActiveProfileLease,
  BrowserSession,
  BrowserSessionManager,
  OpenBrowserSessionRequest,
} from "../src/browser/contracts.js";
import type {
  BrowserSessionPageAccess,
  PersistentBrowserPage,
} from "../src/browser/playwright-session-manager.js";
import { RoutedBrowserSessionManager } from "../src/browser/routed-browser-session-manager.js";

class FakeManager implements BrowserSessionManager, BrowserSessionPageAccess {
  public readonly page = { url: () => "https://chatgpt.com/", isClosed: () => false };
  public closed = false;
  public constructor(private readonly sessionId: string) {}

  // The request is deliberately not a parameter: this fake ignores it, and a
  // method with fewer parameters still satisfies the interface.
  public openSession(): Promise<BrowserSession> {
    // Arrow functions capture `this` lexically, so the session can read the
    // manager's live state without aliasing it into a local. `state` stays a
    // getter because RoutedBrowserSessionManager forwards it through a getter of
    // its own; a snapshot taken here would make the double disagree with the
    // thing it doubles. No test currently reads it after close -- the rejection
    // the first test observes comes from the router dropping its session-owner
    // entry, not from this state.
    const isClosed = (): boolean => this.closed;
    const close = (): Promise<void> => {
      this.closed = true;
      return Promise.resolve();
    };
    return Promise.resolve({
      sessionId: this.sessionId,
      profileId: "chatgpt-profile",
      get state() {
        return isClosed() ? ("UNAVAILABLE" as const) : ("AVAILABLE" as const);
      },
      close,
    });
  }

  public pageForSession(sessionId: string): Promise<PersistentBrowserPage> {
    if (sessionId !== this.sessionId) return Promise.reject(new Error("wrong manager"));
    return Promise.resolve(this.page);
  }
}

const lease = {
  metadata: { profileId: "chatgpt-profile" },
  assertOwnership: () => undefined,
} as unknown as ActiveProfileLease;

function request(clientId: string, workspaceId: string): OpenBrowserSessionRequest {
  return {
    clientId,
    workspaceId,
    runId: "run-one",
    profileId: "chatgpt-profile",
    profileLease: lease,
  };
}

test("page access is routed to the exact manager that opened the session", async () => {
  const created: FakeManager[] = [];
  const router = new RoutedBrowserSessionManager((clientId, workspaceId) => {
    const manager = new FakeManager(`session-${clientId}-${workspaceId}`);
    created.push(manager);
    return manager;
  });

  const session = await router.openSession(request("client-one", "workspace-one"));
  assert.equal(await router.pageForSession(session.sessionId), created[0]!.page);
  assert.equal(created.length, 1, "opening and resolving one session must share one manager");

  await session.close();
  await assert.rejects(
    () => router.pageForSession(session.sessionId),
    /browser page is unavailable/iu,
  );
});

test("workspaces use isolated managers while repeated sessions reuse their workspace manager", async () => {
  const created: FakeManager[] = [];
  const router = new RoutedBrowserSessionManager((clientId, workspaceId) => {
    const manager = new FakeManager(`session-${clientId}-${workspaceId}`);
    created.push(manager);
    return manager;
  });

  await router.openSession(request("client-one", "workspace-one"));
  await router.openSession(request("client-one", "workspace-one"));
  await router.openSession(request("client-two", "workspace-two"));
  assert.equal(created.length, 2);
});
