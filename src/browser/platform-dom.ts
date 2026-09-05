import type { Blocker } from "../domain/blockers.js";
import type { SelectorCandidate, SelectorQuery } from "./selector-registry.js";

/**
 * The constrained DOM surface every platform adapter drives.
 *
 * It was written for ChatGPT and carried no ChatGPT specifics, so it is shared
 * rather than duplicated: a second copy would drift, and the capture and
 * submission guarantees built on it are exactly the ones that must behave
 * identically on every platform.
 *
 * The surface is deliberately narrow. There is no `evaluate`, so an adapter
 * cannot reach arbitrary page state, and no `innerHTML`, so page markup cannot
 * leak into an artifact.
 */

export type PlatformClickMethod = "JAVASCRIPT" | "LOCATOR";

/**
 * An element's position in *document* space, not viewport space.
 *
 * Capture validation asks whether a region falls inside the expanded document
 * that `fullPage` will render. Viewport-relative coordinates cannot answer
 * that: they change as the page scrolls and say nothing about the full layout.
 */
export interface PlatformElementBounds {
  readonly documentTop: number;
  readonly height: number;
}

export interface PlatformDomElement extends SelectorCandidate {
  text(): Promise<string>;
  inputValue(): Promise<string>;
  fill(value: string): Promise<void>;
  /** Real keystrokes. Required where `fill` targets the wrong editor. */
  type(value: string): Promise<void>;
  click(method: PlatformClickMethod): Promise<void>;
  attribute(name: string): Promise<string | undefined>;
  setAttribute(name: string, value: string | undefined): Promise<void>;
  scrollHeight(): Promise<number>;
  /** Undefined when the element renders no box, which is itself a failed check. */
  bounds(): Promise<PlatformElementBounds | undefined>;
  /**
   * The element's ancestor chain, outermost first, including `body` and `html`.
   *
   * Expanding a conversation scroller alone does not make the document tall:
   * its ancestors, and the document root itself, keep their own heights and
   * clip it back to one screenful, which is how a `fullPage` capture silently
   * returns a viewport-sized image (HANDOFF.md section 7).
   */
  ancestors(): Promise<readonly PlatformDomElement[]>;
}

export interface PlatformDomPage extends SelectorQuery {
  url(): string;
  goto(url: string): Promise<void>;
  /** Re-renders the current address, which some platforms need before capture. */
  reload(): Promise<void>;
  wait(milliseconds: number): Promise<void>;
  keyboardPress(key: string): Promise<void>;
  /** Height of the whole document, measured after capture layout is applied. */
  documentScrollHeight(): Promise<number>;
  viewportHeight(): Promise<number>;
  /** Writes a full-page PNG. The saved file is validated separately, never trusted. */
  screenshot(path: string): Promise<void>;
}

/** A verified page-state blocker returned before any platform action is attempted. */
export class PlatformPageStateError extends Error {
  public constructor(public readonly blocker: Blocker) {
    super(blocker.safeMessage);
    this.name = "PlatformPageStateError";
  }
}

export interface PlatformPageResolver {
  resolve(browserSessionId: string): Promise<PlatformDomPage>;
}
