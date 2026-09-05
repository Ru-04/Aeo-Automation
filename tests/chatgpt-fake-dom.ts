import { writeFileSync } from "node:fs";

import type {
  ChatGPTClickMethod,
  ChatGPTDomElement,
  ChatGPTDomPage,
  ChatGPTElementBounds,
  ChatGPTPageResolver,
} from "../src/browser/adapters/chatgpt/dom.js";

export type SubmissionEffect = "ONE" | "ZERO" | "DUPLICATE" | "MISMATCH";

export class FakeChatGPTElement implements ChatGPTDomElement {
  public visible = true;
  public textValue = "";
  public input = "";
  public readBackOverride: string | undefined;
  public readonly attributes = new Map<string, string>();
  public height = 1000;
  /** Document-relative box; undefined models an element that renders no box. */
  public box: ChatGPTElementBounds | undefined = { documentTop: 0, height: 100 };
  public readonly clicks: ChatGPTClickMethod[] = [];

  /** Mutable so a test can re-point what a click does after construction. */
  public clickHandler: ((method: ChatGPTClickMethod) => void) | undefined;

  public constructor(
    private readonly roleValue: string | undefined,
    clickHandler?: (method: ChatGPTClickMethod) => void,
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

  public fill(value: string): Promise<void> {
    this.input = value;
    return Promise.resolve();
  }

  /** Records keystroke entry separately so a test can prove which path ran. */
  public typed = false;

  public type(value: string): Promise<void> {
    this.typed = true;
    this.input = value;
    return Promise.resolve();
  }

  public click(method: ChatGPTClickMethod): Promise<void> {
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

  public bounds(): Promise<ChatGPTElementBounds | undefined> {
    return Promise.resolve(this.box);
  }

  /** Ancestor chain a test can configure, outermost first. */
  public ancestorElements: FakeChatGPTElement[] = [];

  public ancestors(): Promise<readonly ChatGPTDomElement[]> {
    return Promise.resolve(Object.freeze([...this.ancestorElements]));
  }
}

export interface FakeChatGPTOptions {
  readonly mode?: string;
  readonly security?: boolean;
  readonly login?: boolean;
  readonly unavailable?: boolean;
  readonly fallbackComposerOnly?: boolean;
  readonly submissionEffects?: readonly SubmissionEffect[];
  readonly answer?: string;
  readonly citations?: readonly { readonly href: string; readonly label: string }[];
  /** Inline source links rendered in the answer body, outside any pill. */
  readonly answerLinks?: readonly { readonly href: string; readonly label: string }[];
  readonly terminalVisible?: boolean;
  readonly stopVisible?: boolean;
}

export class FakeChatGPTPage implements ChatGPTDomPage {
  public currentUrl = "https://chatgpt.com/";
  public readonly queried = new Map<string, readonly FakeChatGPTElement[]>();
  public waits: number[] = [];
  public readonly userTurnElements: FakeChatGPTElement[] = [];
  public readonly composer = new FakeChatGPTElement(undefined);
  public readonly submit: FakeChatGPTElement;
  public readonly newConversation: FakeChatGPTElement;
  public documentHeight = 4000;
  public viewport = 900;
  public screenshotBytes: Buffer = Buffer.alloc(0);
  public readonly screenshots: string[] = [];
  private readonly submissionEffects: readonly SubmissionEffect[];
  private submissionIndex = 0;

  public constructor(options: FakeChatGPTOptions = {}) {
    this.submissionEffects = options.submissionEffects ?? ["ONE"];
    const root = new FakeChatGPTElement(undefined);
    const account = new FakeChatGPTElement("button");
    const mode = new FakeChatGPTElement("button");
    mode.textValue = options.mode ?? "ChatGPT";
    const terminal = new FakeChatGPTElement("button");
    terminal.visible = options.terminalVisible ?? true;
    const stop = new FakeChatGPTElement("button");
    stop.visible = options.stopVisible ?? false;
    const scroller = new FakeChatGPTElement(undefined);
    const navigation = new FakeChatGPTElement(undefined);
    const panel = new FakeChatGPTElement(undefined);
    navigation.attributes.set("style", "width:240px");
    panel.attributes.set("style", "display:block");
    this.newConversation = new FakeChatGPTElement(undefined, () => {
      this.userTurnElements.splice(0);
      this.currentUrl = "https://chatgpt.com/c/fresh-conversation";
    });
    this.submit = new FakeChatGPTElement("button", () => this.applySubmissionEffect());
    const answer = new FakeChatGPTElement(undefined);
    answer.textValue = options.answer ?? "A complete answer";
    this.set("#root", [root]);
    this.set("[data-testid='accounts-profile-button']", [account]);
    this.set("button[data-testid*='model']", [mode]);
    this.set("a[data-testid='create-new-chat-button']", [this.newConversation]);
    if (options.fallbackComposerOnly === true) {
      this.set("[contenteditable='true'][data-testid*='composer']", [this.composer]);
    } else {
      this.set("#prompt-textarea", [this.composer]);
    }
    this.set("#composer-submit-button", [this.submit]);
    this.set("[data-message-author-role='assistant']", [answer]);
    this.set("button[data-testid='copy-turn-action-button']", [terminal]);
    this.set("button[data-testid='stop-button']", [stop]);
    this.set("main", [scroller]);
    this.set("nav", [navigation]);
    this.set("[role='complementary']", [panel]);
    if (options.security === true)
      this.set("[data-testid*='security']", [new FakeChatGPTElement(undefined)]);
    if (options.login === true)
      this.set("a[href*='/auth/login']", [new FakeChatGPTElement(undefined)]);
    if (options.unavailable === true)
      this.set("[data-testid*='unavailable']", [new FakeChatGPTElement(undefined)]);
    const citations = options.citations ?? [];
    this.set(
      "[data-testid='webpage-citation-pill'] a[href]",
      citations.map((citation) => {
        const element = new FakeChatGPTElement(undefined);
        element.textValue = citation.label;
        element.attributes.set("href", citation.href);
        return element;
      }),
    );
    this.set(
      "[data-message-author-role='assistant'] a[href]",
      (options.answerLinks ?? []).map((link) => {
        const element = new FakeChatGPTElement(undefined);
        element.textValue = link.label;
        element.attributes.set("href", link.href);
        return element;
      }),
    );
  }

  /**
   * Conversations the account already holds, keyed by `/c/<id>` path.
   *
   * Navigating to one loads its turns, which is what durable-identity recovery
   * verifies before it will accept a conversation as this execution's.
   */
  public readonly conversations = new Map<
    string,
    { readonly turns: readonly string[]; readonly answer: boolean }
  >();

  /** Sidebar conversation paths, rendered as `a[href^='/c/']` entries. */
  public setHistory(paths: readonly string[]): void {
    this.set(
      "a[href^='/c/']",
      paths.map((path) => {
        const element = new FakeChatGPTElement(undefined);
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
    const path = url.replace(/^https:\/\/chatgpt\.com/u, "").split(/[?#]/u)[0] ?? "";
    const conversation = this.conversations.get(path);
    if (conversation !== undefined) {
      this.userTurnElements.splice(0);
      for (const text of conversation.turns) {
        const turn = new FakeChatGPTElement(undefined);
        turn.textValue = text;
        this.userTurnElements.push(turn);
      }
      const answer = new FakeChatGPTElement(undefined);
      answer.textValue = conversation.answer ? "A complete answer" : "";
      this.set("[data-message-author-role='assistant']", conversation.answer ? [answer] : []);
    }
    return Promise.resolve();
  }

  /** Lets a test advance page state between polls, as the real client does. */
  public onWait: ((waitIndex: number) => void) | undefined;

  public wait(milliseconds: number): Promise<void> {
    this.waits.push(milliseconds);
    this.onWait?.(this.waits.length);
    return Promise.resolve();
  }

  public readonly keyPresses: string[] = [];
  public reloads = 0;

  public reload(): Promise<void> {
    this.reloads += 1;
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

  /** Writes whatever PNG bytes the test configured, so validation runs for real. */
  public screenshot(path: string): Promise<void> {
    this.screenshots.push(path);
    writeFileSync(path, this.screenshotBytes);
    return Promise.resolve();
  }

  public queryAll(selector: string): Promise<readonly ChatGPTDomElement[]> {
    if (selector === "[data-message-author-role='user']") {
      return Promise.resolve(Object.freeze([...this.userTurnElements]));
    }
    return Promise.resolve(this.queried.get(selector) ?? []);
  }

  public set(selector: string, elements: readonly FakeChatGPTElement[]): void {
    this.queried.set(selector, Object.freeze([...elements]));
  }

  private applySubmissionEffect(): void {
    const effect = this.submissionEffects[this.submissionIndex] ?? "ZERO";
    this.submissionIndex += 1;
    if (effect === "ZERO") return;
    const addTurn = (text: string): void => {
      const turn = new FakeChatGPTElement(undefined);
      turn.textValue = text;
      this.userTurnElements.push(turn);
    };
    if (effect === "ONE") addTurn(this.composer.input);
    if (effect === "MISMATCH") addTurn("different prompt");
    if (effect === "DUPLICATE") {
      addTurn(this.composer.input);
      addTurn(this.composer.input);
    }
  }
}

export class StaticFakeChatGPTPageResolver implements ChatGPTPageResolver {
  public readonly calls: string[] = [];

  public constructor(private readonly page: FakeChatGPTPage) {}

  public resolve(browserSessionId: string): Promise<ChatGPTDomPage> {
    this.calls.push(browserSessionId);
    return Promise.resolve(this.page);
  }
}
