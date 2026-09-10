import { writeFileSync } from "node:fs";

import type {
  PlatformClickMethod,
  PlatformDomElement,
  PlatformDomPage,
  PlatformElementBounds,
  PlatformPageResolver,
} from "../src/browser/platform-dom.js";

export type GeminiSubmissionEffect = "ONE" | "ZERO" | "DUPLICATE" | "MISMATCH";

export class FakeGeminiElement implements PlatformDomElement {
  public visible = true;
  public textValue = "";
  public input = "";
  public readBackOverride: string | undefined;
  public readonly attributes = new Map<string, string>();
  public height = 1200;
  public box: PlatformElementBounds | undefined = { documentTop: 0, height: 200 };
  public ancestorElements: FakeGeminiElement[] = [];
  public readonly clicks: PlatformClickMethod[] = [];
  /** True only when real keystrokes were used, which Gemini requires. */
  public typed = false;
  public filled = false;
  public clickHandler: ((method: PlatformClickMethod) => void) | undefined;

  public constructor(
    private readonly roleValue: string | undefined,
    clickHandler?: (method: PlatformClickMethod) => void,
  ) {
    this.clickHandler = clickHandler;
  }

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
    return Promise.resolve(this.readBackOverride ?? this.input);
  }

  public fill(): Promise<void> {
    // Modelled after the real defect: fill() lands somewhere the send control
    // never reads, so the visible composer keeps its placeholder. The value is
    // deliberately discarded.
    this.filled = true;
    return Promise.resolve();
  }

  public type(value: string): Promise<void> {
    this.typed = true;
    this.input = value;
    return Promise.resolve();
  }

  public click(method: PlatformClickMethod): Promise<void> {
    this.clicks.push(method);
    this.clickHandler?.(method);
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

  public scrollHeight(): Promise<number> {
    return Promise.resolve(this.height);
  }

  public bounds(): Promise<PlatformElementBounds | undefined> {
    return Promise.resolve(this.box);
  }

  public ancestors(): Promise<readonly PlatformDomElement[]> {
    return Promise.resolve(Object.freeze([...this.ancestorElements]));
  }
}

export interface FakeGeminiOptions {
  readonly signedIn?: boolean;
  /** Signed out but with no visible sign-in control either: must fail closed. */
  readonly accountMarkerMissing?: boolean;
  readonly mode?: string;
  readonly submissionEffects?: readonly GeminiSubmissionEffect[];
  readonly answer?: string;
  readonly citations?: readonly string[];
  readonly stopVisible?: boolean;
  readonly terminalVisible?: boolean;
  readonly hiddenComposerOnly?: boolean;
  readonly ambiguousComposers?: boolean;
}

export class FakeGeminiPage implements PlatformDomPage {
  public currentUrl = "https://gemini.google.com/app";
  public readonly queried = new Map<string, readonly FakeGeminiElement[]>();
  public readonly waits: number[] = [];
  public readonly keyPresses: string[] = [];
  public readonly screenshots: string[] = [];
  public reloads = 0;
  public documentHeight = 4000;
  public viewport = 900;
  public screenshotBytes: Buffer = Buffer.alloc(0);
  public onWait: ((index: number) => void) | undefined;
  public readonly userTurnElements: FakeGeminiElement[] = [];
  public readonly composer: FakeGeminiElement;
  public readonly submit: FakeGeminiElement;
  public readonly newChat: FakeGeminiElement;
  public readonly conversations = new Map<string, readonly string[]>();
  private readonly effects: readonly GeminiSubmissionEffect[];
  private effectIndex = 0;

  public constructor(options: FakeGeminiOptions = {}) {
    this.effects = options.submissionEffects ?? ["ONE"];
    this.composer = new FakeGeminiElement("textbox");
    this.submit = new FakeGeminiElement("button", () => this.applyEffect());
    this.newChat = new FakeGeminiElement("link", () => {
      this.userTurnElements.splice(0);
    });

    this.set("main", [new FakeGeminiElement(undefined)]);
    this.set("button[aria-label^='Open mode picker']", [this.modeControl(options.mode)]);
    this.set("a[aria-label='New chat']", [this.newChat]);
    this.set("button[aria-label*='Send message' i]", [this.submit]);
    this.set("infinite-scroller[data-test-id='chat-history-container']", [
      new FakeGeminiElement(undefined),
    ]);
    this.set("[role='navigation']", [this.styled("width:280px")]);
    this.set("[role='complementary']", [this.styled("display:block")]);

    if (options.signedIn === true) {
      this.set("button[aria-label='Sign in']", []);
      this.set("a[aria-label*='Google Account' i]", [new FakeGeminiElement("link")]);
    } else if (options.accountMarkerMissing === true) {
      // Neither a sign-in control nor a signed-in marker: the state Gemini can
      // genuinely present, and the one readiness must refuse rather than guess.
      this.set("button[aria-label='Sign in']", []);
      this.set("a[aria-label*='Google Account' i]", []);
    } else {
      this.set("button[aria-label='Sign in']", [new FakeGeminiElement("button")]);
      this.set("a[aria-label*='Google Account' i]", []);
    }

    if (options.hiddenComposerOnly === true) {
      const hidden = new FakeGeminiElement("textbox");
      hidden.visible = false;
      this.set("[contenteditable='true'][role='textbox']", [hidden]);
    } else if (options.ambiguousComposers === true) {
      this.set("[contenteditable='true'][role='textbox']", [
        this.composer,
        new FakeGeminiElement("textbox"),
      ]);
    } else {
      this.set("[contenteditable='true'][role='textbox']", [this.composer]);
    }

    const answer = new FakeGeminiElement(undefined);
    answer.textValue = options.answer ?? "A complete Gemini answer";
    this.set("model-response", [answer]);
    this.set(
      "model-response a[href^='http']",
      (options.citations ?? []).map((href) => {
        const link = new FakeGeminiElement("link");
        link.attributes.set("href", href);
        link.textValue = href;
        return link;
      }),
    );

    const stop = new FakeGeminiElement("button");
    stop.visible = options.stopVisible ?? false;
    this.set("button[aria-label*='Stop response' i]", [stop]);
    const terminal = new FakeGeminiElement("button");
    terminal.visible = options.terminalVisible ?? true;
    this.set("button[aria-label*='Copy' i]", [terminal]);
    this.set("[data-test-id='error-message']", []);
    this.set("a[href^='/app/']", []);
  }

  private modeControl(mode: string | undefined): FakeGeminiElement {
    const element = new FakeGeminiElement("button");
    element.textValue = mode ?? "Flash";
    element.attributes.set("aria-label", `Open mode picker, currently ${mode ?? "Flash"}`);
    return element;
  }

  private styled(style: string): FakeGeminiElement {
    const element = new FakeGeminiElement(undefined);
    element.attributes.set("style", style);
    return element;
  }

  /** Sidebar conversation paths, rendered as `a[href^='/app/']` entries. */
  public setHistory(paths: readonly string[]): void {
    this.set(
      "a[href^='/app/']",
      paths.map((path) => {
        const element = new FakeGeminiElement("link");
        element.attributes.set("href", path);
        return element;
      }),
    );
  }

  public url(): string {
    return this.currentUrl;
  }

  public goto(url: string): Promise<void> {
    this.currentUrl = url;
    const path = url.replace(/^https:\/\/gemini\.google\.com/u, "").split(/[?#]/u)[0] ?? "";
    // Navigating replaces what is on screen, including with nothing.
    //
    // Leaving the previous turns in place made a conversation this fake knows
    // nothing about appear to hold the approved prompt, so an identity
    // recovered from the *wrong* conversation verified cleanly. A double that
    // cannot show a wrong answer cannot catch one being accepted.
    const turns = this.conversations.get(path) ?? [];
    this.userTurnElements.splice(0);
    for (const text of turns) {
      const turn = new FakeGeminiElement(undefined);
      turn.textValue = text;
      this.userTurnElements.push(turn);
    }
    return Promise.resolve();
  }

  public reload(): Promise<void> {
    this.reloads += 1;
    return Promise.resolve();
  }

  public wait(milliseconds: number): Promise<void> {
    this.waits.push(milliseconds);
    this.onWait?.(this.waits.length);
    return Promise.resolve();
  }

  public keyboardPress(key: string): Promise<void> {
    this.keyPresses.push(key);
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
    writeFileSync(path, this.screenshotBytes);
    return Promise.resolve();
  }

  public queryAll(selector: string): Promise<readonly PlatformDomElement[]> {
    if (selector === "user-query") {
      return Promise.resolve(Object.freeze([...this.userTurnElements]));
    }
    return Promise.resolve(this.queried.get(selector) ?? []);
  }

  public set(selector: string, elements: readonly FakeGeminiElement[]): void {
    this.queried.set(selector, Object.freeze([...elements]));
  }

  private applyEffect(): void {
    const effect = this.effects[this.effectIndex] ?? "ZERO";
    this.effectIndex += 1;
    if (effect === "ZERO") return;
    const add = (text: string): void => {
      const turn = new FakeGeminiElement(undefined);
      turn.textValue = text;
      this.userTurnElements.push(turn);
    };
    if (effect === "ONE") add(this.composer.input);
    if (effect === "MISMATCH") add("a different prompt");
    if (effect === "DUPLICATE") {
      add(this.composer.input);
      add(this.composer.input);
    }
  }
}

export class StaticFakeGeminiPageResolver implements PlatformPageResolver {
  public constructor(private readonly page: FakeGeminiPage) {}

  public resolve(): Promise<PlatformDomPage> {
    return Promise.resolve(this.page);
  }
}
