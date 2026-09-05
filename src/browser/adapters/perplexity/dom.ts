import type { Blocker } from "../../../domain/blockers.js";
import type { PlatformElementBounds } from "../../platform-dom.js";
import type { SelectorCandidate, SelectorQuery } from "../../selector-registry.js";

export type PerplexityClickMethod = "JAVASCRIPT" | "LOCATOR";

export interface PerplexityDomElement extends SelectorCandidate {
  text(): Promise<string>;
  inputValue(): Promise<string>;
  pressSequentially(value: string): Promise<void>;
  press(key: string): Promise<void>;
  click(method: PerplexityClickMethod): Promise<void>;
  attribute(name: string): Promise<string | undefined>;
  setAttribute(name: string, value: string | undefined): Promise<void>;
  scrollHeight(): Promise<number>;
  clientHeight(): Promise<number>;
  scrollWidth(): Promise<number>;
  clientWidth(): Promise<number>;
  /** Document-space position, used to prove the turn and answer are inside the capture. */
  bounds(): Promise<PlatformElementBounds | undefined>;
}

export interface PerplexityDomPage extends SelectorQuery {
  url(): string;
  goto(url: string): Promise<void>;
  wait(milliseconds: number): Promise<void>;
  frameUrls(): readonly string[];
  /** Re-renders the current address, which some platforms need before capture. */
  reload(): Promise<void>;
  /** Height of the whole document, measured after capture layout is applied. */
  documentScrollHeight(): Promise<number>;
  viewportHeight(): Promise<number>;
  /** Writes a full-page PNG. The saved file is validated separately, never trusted. */
  screenshot(path: string): Promise<void>;
}

export interface PerplexityPageResolver {
  resolve(browserSessionId: string): Promise<PerplexityDomPage>;
}

export class PerplexityPageStateError extends Error {
  public constructor(public readonly blocker: Blocker) {
    super(blocker.safeMessage);
    this.name = "PerplexityPageStateError";
  }
}
