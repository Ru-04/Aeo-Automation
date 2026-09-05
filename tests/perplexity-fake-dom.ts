import type {
  PerplexityClickMethod,
  PerplexityDomElement,
  PerplexityDomPage,
  PerplexityPageResolver,
} from "../src/browser/adapters/perplexity/dom.js";

export class FakePerplexityElement implements PerplexityDomElement {
  public visible = true;
  public roleValue?: string;
  public textValue = "";
  public input = "";
  public attributes = new Map<string, string>();
  public scrollHeightValue = 900;
  /** Document-space box; undefined models an element with no rendered height. */
  public boundsValue: { documentTop: number; height: number } | undefined = {
    documentTop: 0,
    height: 100,
  };
  public clientHeightValue = 900;
  public scrollWidthValue = 900;
  public clientWidthValue = 900;
  public clicks: PerplexityClickMethod[] = [];
  public pressed: string[] = [];
  public constructor(private readonly action?: (action: string) => void) {}
  public isVisible(): Promise<boolean> {
    return Promise.resolve(this.visible);
  }
  public role(): Promise<string | undefined> {
    return Promise.resolve(this.roleValue);
  }
  public text(): Promise<string> {
    return Promise.resolve(this.textValue);
  }
  public inputValue(): Promise<string> {
    return Promise.resolve(this.input);
  }
  public pressSequentially(value: string): Promise<void> {
    this.input += value;
    this.textValue = this.input;
    this.action?.("TYPE");
    return Promise.resolve();
  }
  public press(key: string): Promise<void> {
    this.pressed.push(key);
    this.action?.(key);
    return Promise.resolve();
  }
  public click(method: PerplexityClickMethod): Promise<void> {
    this.clicks.push(method);
    this.action?.(method);
    return Promise.resolve();
  }
  public attribute(name: string): Promise<string | undefined> {
    return Promise.resolve(this.attributes.get(name));
  }
  public setAttribute(name: string, value: string | undefined): Promise<void> {
    if (value === undefined) this.attributes.delete(name);
    else this.attributes.set(name, value);
    return Promise.resolve();
  }
  public bounds(): Promise<{ documentTop: number; height: number } | undefined> {
    return Promise.resolve(this.boundsValue);
  }
  public scrollHeight(): Promise<number> {
    return Promise.resolve(this.scrollHeightValue);
  }
  public clientHeight(): Promise<number> {
    return Promise.resolve(this.clientHeightValue);
  }
  public scrollWidth(): Promise<number> {
    return Promise.resolve(this.scrollWidthValue);
  }
  public clientWidth(): Promise<number> {
    return Promise.resolve(this.clientWidthValue);
  }
}

export class FakePerplexityPage implements PerplexityDomPage {
  public currentUrl = "https://www.perplexity.ai/";
  public frames: string[] = [];
  public readonly values = new Map<string, readonly FakePerplexityElement[]>();
  /** Number of wait() calls observed, used to model asynchronous page state. */
  public waits = 0;
  /** Applies deferred state changes keyed by the wait count that reveals them. */
  public readonly afterWait = new Map<number, () => void>();
  /** Capture surface. Recorded rather than performed, so tests can assert on it. */
  public reloads = 0;
  public screenshots: string[] = [];
  public documentHeight = 2400;
  public viewport = 900;
  public reload(): Promise<void> {
    this.reloads += 1;
    return Promise.resolve();
  }
  public documentScrollHeight(): Promise<number> {
    return Promise.resolve(this.documentHeight);
  }
  public viewportHeight(): Promise<number> {
    return Promise.resolve(this.viewport);
  }
  public screenshot(path: string): Promise<void> {
    this.screenshots.push(path);
    return Promise.resolve();
  }
  public url(): string {
    return this.currentUrl;
  }
  public goto(url: string): Promise<void> {
    this.currentUrl = url;
    return Promise.resolve();
  }
  public wait(): Promise<void> {
    this.waits += 1;
    this.afterWait.get(this.waits)?.();
    return Promise.resolve();
  }
  public frameUrls(): readonly string[] {
    return this.frames;
  }
  public queryAll(selector: string): Promise<readonly FakePerplexityElement[]> {
    return Promise.resolve(this.values.get(selector) ?? []);
  }
  public set(selector: string, elements: readonly FakePerplexityElement[]): void {
    this.values.set(selector, elements);
  }
}
export class StaticPerplexityPageResolver implements PerplexityPageResolver {
  public constructor(private readonly page: PerplexityDomPage) {}
  public resolve(): Promise<PerplexityDomPage> {
    return Promise.resolve(this.page);
  }
}
