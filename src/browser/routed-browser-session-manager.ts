import {
  BrowserSessionRuntimeError,
  type BrowserSession,
  type BrowserSessionManager,
  type OpenBrowserSessionRequest,
} from "./contracts.js";
import type {
  BrowserSessionPageAccess,
  PersistentBrowserPage,
} from "./playwright-session-manager.js";

type SessionManager = BrowserSessionManager & BrowserSessionPageAccess;

/**
 * Routes every live session back to the exact manager that opened it.
 *
 * A worker may serve multiple tenant workspaces, whose profile registries must
 * remain isolated. Creating one manager to open a session and another for the
 * platform adapter loses the first manager's in-memory session map; caching by
 * workspace and recording the owner by session ID preserves both isolation and
 * page access.
 */
export class RoutedBrowserSessionManager
  implements BrowserSessionManager, BrowserSessionPageAccess
{
  private readonly managers = new Map<string, SessionManager>();
  private readonly sessionOwners = new Map<string, SessionManager>();

  public constructor(
    private readonly createManager: (clientId: string, workspaceId: string) => SessionManager,
  ) {}

  public async openSession(request: OpenBrowserSessionRequest): Promise<BrowserSession> {
    const manager = this.managerFor(request.clientId, request.workspaceId);
    const session = await manager.openSession(request);
    this.sessionOwners.set(session.sessionId, manager);

    const owners = this.sessionOwners;
    return {
      sessionId: session.sessionId,
      profileId: session.profileId,
      get state(): BrowserSession["state"] {
        return session.state;
      },
      close: async (): Promise<void> => {
        try {
          await session.close();
        } finally {
          owners.delete(session.sessionId);
        }
      },
    };
  }

  public pageForSession(sessionId: string): Promise<PersistentBrowserPage> {
    const manager = this.sessionOwners.get(sessionId);
    if (manager === undefined) {
      return Promise.reject(
        new BrowserSessionRuntimeError({
          phase: "PAGE_ACCESS",
          occurredAt: new Date().toISOString(),
          safeMessage: "The browser page is unavailable; operator intervention is required",
        }),
      );
    }
    return manager.pageForSession(sessionId);
  }

  private managerFor(clientId: string, workspaceId: string): SessionManager {
    const key = `${clientId}\u0000${workspaceId}`;
    const existing = this.managers.get(key);
    if (existing !== undefined) return existing;
    const created = this.createManager(clientId, workspaceId);
    this.managers.set(key, created);
    return created;
  }
}
