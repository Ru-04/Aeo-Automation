import type { Locator, Page } from "playwright";

import type { ChatGPTClickMethod, ChatGPTDomElement, ChatGPTDomPage } from "./dom.js";

class PlaywrightChatGPTElement implements ChatGPTDomElement {
  public constructor(private readonly locator: Locator) {}

  public isVisible(): Promise<boolean> {
    return this.locator.isVisible();
  }

  public async role(): Promise<string | undefined> {
    return (await this.locator.getAttribute("role")) ?? undefined;
  }

  public async text(): Promise<string> {
    return (await this.locator.textContent()) ?? "";
  }

  public async inputValue(): Promise<string> {
    return this.locator.evaluate((element) => {
      if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) {
        return element.value;
      }
      return element.textContent ?? "";
    });
  }

  public fill(value: string): Promise<void> {
    return this.locator.fill(value);
  }

  public click(method: ChatGPTClickMethod): Promise<void> {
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
}

export class PlaywrightChatGPTPage implements ChatGPTDomPage {
  public constructor(private readonly page: Page) {}

  public url(): string {
    return this.page.url();
  }

  public async goto(url: string): Promise<void> {
    await this.page.goto(url, { waitUntil: "domcontentloaded" });
  }

  public async wait(milliseconds: number): Promise<void> {
    await this.page.waitForTimeout(milliseconds);
  }

  public async queryAll(selector: string): Promise<readonly ChatGPTDomElement[]> {
    const locator = this.page.locator(selector);
    const count = await locator.count();
    const elements: ChatGPTDomElement[] = [];
    for (let index = 0; index < count; index += 1) {
      elements.push(new PlaywrightChatGPTElement(locator.nth(index)));
    }
    return Object.freeze(elements);
  }
}
