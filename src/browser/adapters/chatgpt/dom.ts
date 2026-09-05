import type { Blocker } from "../../../domain/blockers.js";
import {
  PlatformPageStateError,
  type PlatformClickMethod,
  type PlatformDomElement,
  type PlatformDomPage,
  type PlatformElementBounds,
  type PlatformPageResolver,
} from "../../platform-dom.js";

/**
 * ChatGPT's DOM contract is the shared platform contract.
 *
 * These aliases exist so the accepted ChatGPT path keeps its own vocabulary at
 * every call site while a second adapter reuses the same surface. Duplicating
 * the interface instead would let the two drift, and the capture, submission
 * and observation guarantees built on it must behave identically everywhere.
 */

export type ChatGPTClickMethod = PlatformClickMethod;
export type ChatGPTElementBounds = PlatformElementBounds;
export type ChatGPTDomElement = PlatformDomElement;
export type ChatGPTDomPage = PlatformDomPage;
export type ChatGPTPageResolver = PlatformPageResolver;

/** A verified page-state blocker returned before any ChatGPT action is attempted. */
export class ChatGPTPageStateError extends PlatformPageStateError {
  public constructor(blocker: Blocker) {
    super(blocker);
    this.name = "ChatGPTPageStateError";
  }
}
