import type { Page } from "playwright";
import { BrowserSessionRuntimeError } from "../../contracts.js";
import type {
  BrowserSessionPageAccess,
  PersistentBrowserPage,
} from "../../playwright-session-manager.js";
import type { SelectorRegistry } from "../../selector-registry.js";
import { blocker, isPerplexityUrl } from "./helpers.js";
import {
  PerplexityPageStateError,
  type PerplexityDomPage,
  type PerplexityPageResolver,
} from "./dom.js";
import { PlaywrightPerplexityPage } from "./playwright-dom.js";
import { PERPLEXITY_HOME_URL, createPerplexitySelectorRegistry } from "./selectors.js";

export interface PerplexityDomPageFactory {
  create(page: PersistentBrowserPage): PerplexityDomPage;
}
class ProductionFactory implements PerplexityDomPageFactory {
  public create(page: PersistentBrowserPage): PerplexityDomPage {
    return new PlaywrightPerplexityPage(page as unknown as Page);
  }
}
export class PlaywrightPerplexityPageResolver implements PerplexityPageResolver {
  public constructor(
    private readonly sessions: BrowserSessionPageAccess,
    private readonly selectors: SelectorRegistry = createPerplexitySelectorRegistry(),
    private readonly pages: PerplexityDomPageFactory = new ProductionFactory(),
  ) {}
  public async resolve(browserSessionId: string): Promise<PerplexityDomPage> {
    let raw: PersistentBrowserPage;
    try {
      raw = await this.sessions.pageForSession(browserSessionId);
    } catch (error) {
      if (error instanceof BrowserSessionRuntimeError)
        throw new PerplexityPageStateError(
          blocker(
            "BROWSER_SESSION_UNAVAILABLE",
            "HUMAN_CLEARABLE",
            "The Perplexity browser page is unavailable",
          ),
        );
      throw error;
    }
    const page = this.pages.create(raw);
    if (raw.url() === "" || raw.url() === "about:blank") await page.goto(PERPLEXITY_HOME_URL);
    if (!isPerplexityUrl(page.url()))
      throw new PerplexityPageStateError(
        blocker("UI_CONTRACT_CHANGED", "REVIEW", "Active page is not an official Perplexity page"),
      );
    const frameChallenge = page
      .frameUrls()
      .some((url) => /challenges\.cloudflare\.com|turnstile/iu.test(url));
    const challengeText = await this.selectors.resolve(page, "security.challengeText");
    const challengeFrame = await this.selectors.resolve(page, "security.cloudflareFrame");
    if (
      frameChallenge ||
      challengeText.status === "RESOLVED" ||
      challengeFrame.status === "RESOLVED"
    )
      throw new PerplexityPageStateError(
        blocker(
          "BLOCKED_SECURITY_CHALLENGE",
          "HUMAN_CLEARABLE",
          "Perplexity displayed protected human verification",
        ),
      );
    return page;
  }
}
