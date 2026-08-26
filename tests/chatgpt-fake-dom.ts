import type {
  ChatGPTClickMethod,
  ChatGPTDomElement,
  ChatGPTDomPage,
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
  public readonly clicks: ChatGPTClickMethod[] = [];

  public constructor(
    private readonly roleValue: string | undefined,
    private readonly clickHandler?: (method: ChatGPTClickMethod) => void,
  ) {}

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
    this.set("button[data-testid*='account']", [account]);
    this.set("button[data-testid*='model']", [mode]);
    this.set("a[href='/']", [this.newConversation]);
    if (options.fallbackComposerOnly === true) {
      this.set("[contenteditable='true'][data-testid*='composer']", [this.composer]);
    } else {
      this.set("#prompt-textarea", [this.composer]);
    }
    this.set("#composer-submit-button", [this.submit]);
    this.set("[data-message-author-role='assistant']", [answer]);
    this.set("button[data-testid*='copy']", [terminal]);
    this.set("button[data-testid*='stop']", [stop]);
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
      "[data-testid='webpage-citation-pill']",
      citations.map((citation) => {
        const element = new FakeChatGPTElement(undefined);
        element.textValue = citation.label;
        element.attributes.set("href", citation.href);
        return element;
      }),
    );
  }

  public url(): string {
    return this.currentUrl;
  }

  public goto(url: string): Promise<void> {
    this.currentUrl = url;
    return Promise.resolve();
  }

  public wait(milliseconds: number): Promise<void> {
    this.waits.push(milliseconds);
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
