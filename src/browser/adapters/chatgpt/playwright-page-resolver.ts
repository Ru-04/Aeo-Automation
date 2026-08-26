import { BrowserSessionRuntimeError } from "../../contracts.js";
import type {
  BrowserSessionPageAccess,
  PersistentBrowserPage,
} from "../../playwright-session-manager.js";
import type { SelectorRegistry } from "../../selector-registry.js";
import type { Page } from "playwright";
import { PlaywrightChatGPTPage } from "./playwright-dom.js";
import { CHATGPT_HOME_URL, createChatGPTSelectorRegistry } from "./selectors.js";
import { ChatGPTPageStateError, type ChatGPTDomPage, type ChatGPTPageResolver } from "./dom.js";
import { blocker } from "./helpers.js";

export interface ChatGPTDomPageFactory {
  create(page: PersistentBrowserPage): ChatGPTDomPage;
}

class ProductionChatGPTDomPageFactory implements ChatGPTDomPageFactory {
  public create(page: PersistentBrowserPage): ChatGPTDomPage {
    // Production session access originates from Playwright; tests inject a fake factory.
    return new PlaywrightChatGPTPage(page as unknown as Page);
  }
}

function isBlankPage(url: string): boolean {
  return url === "" || url === "about:blank";
}

function isChatGPTUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" &&
      (parsed.hostname === "chatgpt.com" || parsed.hostname.endsWith(".chatgpt.com"))
    );
  } catch {
    return false;
  }
}

/**
 * Converts the page from one active browser session into the constrained DOM
 * bridge used by the adapter. It does not log in, solve challenges, or submit.
 */
export class PlaywrightChatGPTPageResolver implements ChatGPTPageResolver {
  public constructor(
    private readonly sessions: BrowserSessionPageAccess,
    private readonly selectors: SelectorRegistry = createChatGPTSelectorRegistry(),
    private readonly pages: ChatGPTDomPageFactory = new ProductionChatGPTDomPageFactory(),
  ) {}

  public async resolve(browserSessionId: string): Promise<ChatGPTDomPage> {
    let rawPage: PersistentBrowserPage;
    try {
      rawPage = await this.sessions.pageForSession(browserSessionId);
    } catch (error) {
      if (error instanceof BrowserSessionRuntimeError) {
        throw new ChatGPTPageStateError(
          blocker(
            "BROWSER_SESSION_UNAVAILABLE",
            "HUMAN_CLEARABLE",
            "The ChatGPT browser page is unavailable; operator intervention is required",
          ),
        );
      }
      throw error;
    }

    try {
      if (isBlankPage(rawPage.url())) {
        const page = this.pages.create(rawPage);
        await page.goto(CHATGPT_HOME_URL);
      }
      if (!isChatGPTUrl(rawPage.url())) {
        throw this.uiContractChanged("The active browser page is not an expected ChatGPT page");
      }
      const page = this.pages.create(rawPage);
      await this.assertExpectedPageState(page);
      return page;
    } catch (error) {
      if (error instanceof ChatGPTPageStateError) throw error;
      throw this.uiContractChanged("ChatGPT page state could not be verified");
    }
  }

  private async assertExpectedPageState(page: ChatGPTDomPage): Promise<void> {
    if ((await this.selectors.resolve(page, "security.warning")).status === "RESOLVED") {
      throw new ChatGPTPageStateError(
        blocker(
          "BLOCKED_SECURITY_CHALLENGE",
          "HUMAN_CLEARABLE",
          "ChatGPT displayed a suspicious-activity or security warning",
        ),
      );
    }
    if ((await this.selectors.resolve(page, "auth.login")).status === "RESOLVED") {
      throw new ChatGPTPageStateError(
        blocker("BLOCKED_LOGIN", "HUMAN_CLEARABLE", "ChatGPT session is not authenticated"),
      );
    }
    if ((await this.selectors.resolve(page, "chat.unavailable")).status === "RESOLVED") {
      throw new ChatGPTPageStateError(
        blocker("BROWSER_SESSION_UNAVAILABLE", "HUMAN_CLEARABLE", "ChatGPT is unavailable"),
      );
    }
    if ((await this.selectors.resolve(page, "app.root")).status !== "RESOLVED") {
      throw this.uiContractChanged("ChatGPT application root could not be validated");
    }
  }

  private uiContractChanged(safeMessage: string): ChatGPTPageStateError {
    return new ChatGPTPageStateError(blocker("UI_CONTRACT_CHANGED", "REVIEW", safeMessage));
  }
}
