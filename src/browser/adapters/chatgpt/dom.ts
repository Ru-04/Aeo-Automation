import type { SelectorCandidate, SelectorQuery } from "../../selector-registry.js";
import type { Blocker } from "../../../domain/blockers.js";

export type ChatGPTClickMethod = "JAVASCRIPT" | "LOCATOR";

export interface ChatGPTDomElement extends SelectorCandidate {
  text(): Promise<string>;
  inputValue(): Promise<string>;
  fill(value: string): Promise<void>;
  click(method: ChatGPTClickMethod): Promise<void>;
  attribute(name: string): Promise<string | undefined>;
  setAttribute(name: string, value: string | undefined): Promise<void>;
  scrollHeight(): Promise<number>;
}

export interface ChatGPTDomPage extends SelectorQuery {
  url(): string;
  goto(url: string): Promise<void>;
  wait(milliseconds: number): Promise<void>;
}

export interface ChatGPTPageResolver {
  resolve(browserSessionId: string): Promise<ChatGPTDomPage>;
}

/** A verified page-state blocker returned before any ChatGPT action is attempted. */
export class ChatGPTPageStateError extends Error {
  public constructor(public readonly blocker: Blocker) {
    super(blocker.safeMessage);
    this.name = "ChatGPTPageStateError";
  }
}
