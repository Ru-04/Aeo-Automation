import type { Locator, Page } from "playwright";

import type {
  PlatformClickMethod,
  PlatformDomElement,
  PlatformDomPage,
  PlatformElementBounds,
} from "../../platform-dom.js";

class PlaywrightGeminiElement implements PlatformDomElement {
  public constructor(private readonly locator: Locator) {}

  public isVisible(): Promise<boolean> {
    return this.locator.isVisible();
  }

  public async role(): Promise<string | undefined> {
    const explicit = await this.locator.getAttribute("role");
    if (explicit !== null && explicit.trim() !== "") return explicit;
    return this.locator.evaluate((element) => {
      const tag = element.tagName.toLowerCase();
      if (tag === "button") return "button";
      if (tag === "a") return element.hasAttribute("href") ? "link" : undefined;
      if (tag === "textarea") return "textbox";
      return undefined;
    });
  }

  public async text(): Promise<string> {
    return (await this.locator.textContent()) ?? "";
  }

  public async inputValue(): Promise<string> {
    return this.locator.evaluate((element) =>
      element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement
        ? element.value
        : (element.textContent ?? ""),
    );
  }

  public fill(value: string): Promise<void> {
    return this.locator.fill(value);
  }

  /**
   * Real keystrokes.
   *
   * `fill()` assigns to the element directly, which on Gemini populates a
   * contenteditable the send control never reads: the visible composer keeps
   * its placeholder and the button stays inert (HANDOFF.md section 4.3).
   */
  public async type(value: string): Promise<void> {
    await this.locator.pressSequentially(value);
  }

  public click(method: PlatformClickMethod): Promise<void> {
    if (method === "JAVASCRIPT") {
      return this.locator.evaluate((element) => {
        (element as HTMLElement).click();
      });
    }
    return this.locator.click();
  }

  public async attribute(name: string): Promise<string | undefined> {
    return (await this.locator.getAttribute(name)) ?? undefined;
  }

  public async setAttribute(name: string, value: string | undefined): Promise<void> {
    await this.locator.evaluate(
      (element, input) => {
        if (input.value === undefined) element.removeAttribute(input.name);
        else element.setAttribute(input.name, input.value);
      },
      { name, value },
    );
  }

  public scrollHeight(): Promise<number> {
    return this.locator.evaluate((element) => element.scrollHeight);
  }

  public async ancestors(): Promise<readonly PlatformDomElement[]> {
    const chain = this.locator.locator("xpath=ancestor::*");
    const count = await chain.count();
    const elements: PlatformDomElement[] = [];
    for (let index = 0; index < count; index += 1) {
      elements.push(new PlaywrightGeminiElement(chain.nth(index)));
    }
    return Object.freeze(elements);
  }

  public async bounds(): Promise<PlatformElementBounds | undefined> {
    const measured = await this.locator.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { documentTop: rect.top + window.scrollY, height: rect.height };
    });
    return measured.height > 0 ? measured : undefined;
  }
}

export class PlaywrightGeminiPage implements PlatformDomPage {
  public constructor(private readonly page: Page) {}

  public url(): string {
    return this.page.url();
  }

  public async goto(url: string): Promise<void> {
    await this.page.goto(url, { waitUntil: "domcontentloaded" });
  }

  /**
   * Re-renders the conversation from its durable address.
   *
   * Gemini fades answer text in over roughly a hundred animating spans, and a
   * capture taken during that window produced an image with the prompt and
   * composer but no answer at all (HANDOFF.md section 4.3). A reload renders
   * the finished conversation statically.
   */
  public async reload(): Promise<void> {
    await this.page.reload({ waitUntil: "domcontentloaded" });
  }

  public async wait(milliseconds: number): Promise<void> {
    await this.page.waitForTimeout(milliseconds);
  }

  public async keyboardPress(key: string): Promise<void> {
    await this.page.keyboard.press(key);
  }

  public documentScrollHeight(): Promise<number> {
    return this.page.evaluate(() =>
      Math.max(document.documentElement.scrollHeight, document.body.scrollHeight),
    );
  }

  public viewportHeight(): Promise<number> {
    return this.page.evaluate(() => window.innerHeight);
  }

  public async screenshot(path: string): Promise<void> {
    await this.page.screenshot({ path, fullPage: true });
  }

  public async queryAll(selector: string): Promise<readonly PlatformDomElement[]> {
    const locator = this.page.locator(selector);
    const count = await locator.count();
    const elements: PlatformDomElement[] = [];
    for (let index = 0; index < count; index += 1) {
      elements.push(new PlaywrightGeminiElement(locator.nth(index)));
    }
    return Object.freeze(elements);
  }
}
