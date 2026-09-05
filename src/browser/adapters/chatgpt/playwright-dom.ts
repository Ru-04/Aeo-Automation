import type { Locator, Page } from "playwright";

import type {
  ChatGPTClickMethod,
  ChatGPTDomElement,
  ChatGPTDomPage,
  ChatGPTElementBounds,
} from "./dom.js";

class PlaywrightChatGPTElement implements ChatGPTDomElement {
  public constructor(private readonly locator: Locator) {}

  public isVisible(): Promise<boolean> {
    return this.locator.isVisible();
  }

  /**
   * The element's explicit role, falling back to the role its tag implies.
   *
   * Reading only the `role` attribute made every `expectedRole: "button"`
   * selector entry unsatisfiable against real markup: ChatGPT renders native
   * `<button>` elements, which carry no `role` attribute, so the check compared
   * `undefined` against `"button"` and never matched. The unit fakes returned a
   * constructor-supplied role, which hid the defect from the test suite.
   */
  public async role(): Promise<string | undefined> {
    const explicit = await this.locator.getAttribute("role");
    if (explicit !== null && explicit.trim() !== "") return explicit;
    return this.locator.evaluate((element) => {
      const tag = element.tagName.toLowerCase();
      if (tag === "button") return "button";
      if (tag === "a") return element.hasAttribute("href") ? "link" : undefined;
      if (tag === "textarea") return "textbox";
      if (tag === "select") return "combobox";
      if (tag === "input") {
        const type = (element.getAttribute("type") ?? "text").toLowerCase();
        if (type === "button" || type === "submit" || type === "reset") return "button";
        if (type === "checkbox") return "checkbox";
        if (type === "radio") return "radio";
        return "textbox";
      }
      return undefined;
    });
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

  /** Real keystrokes, for editors that ignore a direct value assignment. */
  public async type(value: string): Promise<void> {
    await this.locator.pressSequentially(value);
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

  public async ancestors(): Promise<readonly ChatGPTDomElement[]> {
    // `ancestor::*` yields the chain in document order, so outermost (`html`)
    // first. Expanding outermost-inward keeps each step's layout meaningful.
    const chain = this.locator.locator("xpath=ancestor::*");
    const count = await chain.count();
    const elements: ChatGPTDomElement[] = [];
    for (let index = 0; index < count; index += 1) {
      elements.push(new PlaywrightChatGPTElement(chain.nth(index)));
    }
    return Object.freeze(elements);
  }

  public async bounds(): Promise<ChatGPTElementBounds | undefined> {
    const measured = await this.locator.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      // Document-relative: the capture renders the whole document, not the
      // current scroll position.
      return { documentTop: rect.top + window.scrollY, height: rect.height };
    });
    return measured.height > 0 ? measured : undefined;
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

  public async reload(): Promise<void> {
    await this.page.reload({ waitUntil: "domcontentloaded" });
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
