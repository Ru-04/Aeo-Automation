import type {
  BrowserSession,
  BrowserSessionManager,
  OpenBrowserSessionRequest,
} from "../../contracts.js";

export type { BrowserSession, BrowserSessionManager, OpenBrowserSessionRequest };

/**
 * The page-access half of the session manager.
 *
 * Declared separately from `BrowserSessionManager` because the orchestrator's
 * contract deliberately exposes only session lifecycle, while an adapter also
 * needs the page. `PlaywrightBrowserSessionManager` implements both.
 */
export interface BrowserSessionPageAccessLike {
  pageForSession(sessionId: string): Promise<unknown>;
}
