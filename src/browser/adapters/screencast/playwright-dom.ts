import type { Page } from "playwright";

import type { BrowserSessionPageAccess } from "../../playwright-session-manager.js";

import type { ScreencastAnchor, ScreencastPage, ScreencastPageResolver } from "./dom.js";

export class PlaywrightScreencastPage implements ScreencastPage {
  public constructor(private readonly page: Page) {}

  public async goto(url: string): Promise<void> {
    await this.page.goto(url, { waitUntil: "domcontentloaded" });
  }

  public currentUrl(): string {
    return this.page.url();
  }

  public title(): Promise<string> {
    return this.page.title();
  }

  public wait(milliseconds: number): Promise<void> {
    return this.page.waitForTimeout(milliseconds);
  }

  /**
   * Finds every root-level item anchor and the text of its card.
   *
   * Confirmed live 2026-08-31 by `scripts/list-screencast-folder.mjs`:
   *   /iTBwOfILiVuOZ  card="0 evidence.png 3 minutes ago"
   *
   * The anchor's own text is a counter, so the name lives in an ancestor. This
   * walks up until it reaches an element that carries a label and hands both
   * values back for matching in TypeScript.
   *
   * The callback is passed as a function, never as a source string: Playwright
   * evaluates a string as an expression, so a function-shaped string returns the
   * function itself rather than calling it, and the result comes back undefined.
   * That is exactly how this failed the first time it met a real browser -- the
   * unit fake bypasses Playwright, so nothing below the bridge could catch it.
   */
  public async itemAnchors(): Promise<readonly ScreencastAnchor[]> {
    const anchors = await this.page.evaluate(() => {
      const candidates = [...document.querySelectorAll("a[href]")].filter((anchor) =>
        /^\/[A-Za-z0-9_-]{6,}$/u.test(anchor.getAttribute("href") ?? ""),
      );
      return candidates.map((anchor) => {
        let card: Element = anchor;
        for (let hop = 0; hop < 6 && card.parentElement !== null; hop += 1) {
          card = card.parentElement;
          if (((card as HTMLElement).innerText ?? "").trim().length > 3) break;
        }
        return {
          href: anchor.getAttribute("href") ?? "",
          cardText: ((card as HTMLElement).innerText ?? "").trim(),
        };
      });
    });
    return Object.freeze(anchors.filter((anchor) => anchor.href !== ""));
  }

  public async clickUpload(): Promise<void> {
    // `force` because the folder view animates continuously and never satisfies
    // Playwright's stability check -- the session-wide behaviour recorded in
    // HANDOFF.md section 4.4.
    await this.page
      .getByRole("button", { name: /^upload$/iu })
      .first()
      .click({ force: true });
  }

  public async attachFile(localPath: string): Promise<void> {
    await this.page.locator("input[type='file']").first().setInputFiles(localPath);
  }
}

export class PlaywrightScreencastPageResolver implements ScreencastPageResolver {
  public constructor(private readonly access: BrowserSessionPageAccess) {}

  public async resolve(sessionId: string): Promise<ScreencastPage> {
    const raw = await this.access.pageForSession(sessionId);
    // Production session access originates from Playwright; the session manager
    // exposes the narrowed shape, and tests inject a fake resolver instead.
    return new PlaywrightScreencastPage(raw as unknown as Page);
  }
}
