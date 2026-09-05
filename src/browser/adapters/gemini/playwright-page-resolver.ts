import type { Page } from "playwright";

import { BrowserSessionRuntimeError } from "../../contracts.js";
import {
  PlatformPageStateError,
  type PlatformDomPage,
  type PlatformPageResolver,
} from "../../platform-dom.js";
import type {
  BrowserSessionPageAccess,
  PersistentBrowserPage,
} from "../../playwright-session-manager.js";
import type { SelectorRegistry } from "../../selector-registry.js";
import { PlaywrightGeminiPage } from "./playwright-dom.js";
import { createGeminiSelectorRegistry, GEMINI_HOME_URL } from "./selectors.js";

function blocker(
  code: "BROWSER_SESSION_UNAVAILABLE" | "UI_CONTRACT_CHANGED" | "BLOCKED_LOGIN",
  disposition: "HUMAN_CLEARABLE" | "REVIEW",
  safeMessage: string,
) {
  return { code, disposition, safeMessage, observedAt: new Date().toISOString() } as const;
}

function isGeminiUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" && parsed.hostname === "gemini.google.com";
  } catch {
    return false;
  }
}

/**
 * Converts one active browser session into the constrained DOM bridge the
 * Gemini adapter drives. It does not log in, solve challenges, or submit.
 */
export class PlaywrightGeminiPageResolver implements PlatformPageResolver {
  public constructor(
    private readonly sessions: BrowserSessionPageAccess,
    private readonly selectors: SelectorRegistry = createGeminiSelectorRegistry(),
  ) {}

  public async resolve(browserSessionId: string): Promise<PlatformDomPage> {
    let rawPage: PersistentBrowserPage;
    try {
      rawPage = await this.sessions.pageForSession(browserSessionId);
    } catch (error) {
      if (error instanceof BrowserSessionRuntimeError) {
        throw new PlatformPageStateError(
          blocker(
            "BROWSER_SESSION_UNAVAILABLE",
            "HUMAN_CLEARABLE",
            "The Gemini browser page is unavailable; operator intervention is required",
          ),
        );
      }
      throw error;
    }

    const page = new PlaywrightGeminiPage(rawPage as unknown as Page);
    const url = rawPage.url();
    if (url === "" || url === "about:blank") await page.goto(GEMINI_HOME_URL);
    if (!isGeminiUrl(rawPage.url())) {
      throw new PlatformPageStateError(
        blocker(
          "UI_CONTRACT_CHANGED",
          "REVIEW",
          "The active browser page is not an expected Gemini page",
        ),
      );
    }
    if ((await this.selectors.resolve(page, "app.root")).status !== "RESOLVED") {
      throw new PlatformPageStateError(
        blocker("UI_CONTRACT_CHANGED", "REVIEW", "Gemini application root could not be validated"),
      );
    }
    return page;
  }
}
