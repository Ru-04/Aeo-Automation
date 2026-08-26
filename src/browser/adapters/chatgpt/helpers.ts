import type { Blocker, BlockerCode, BlockerDisposition } from "../../../domain/blockers.js";
import type { ChatGPTDomElement, ChatGPTDomPage } from "./dom.js";
import type { SelectorRegistry } from "../../selector-registry.js";

export function blocker(
  code: BlockerCode,
  disposition: BlockerDisposition,
  safeMessage: string,
): Blocker {
  return { code, disposition, safeMessage, observedAt: new Date().toISOString() };
}

export async function resolveOne(
  registry: SelectorRegistry,
  page: ChatGPTDomPage,
  semantic: string,
): Promise<ChatGPTDomElement | undefined> {
  const resolved = await registry.resolve<ChatGPTDomElement>(page, semantic);
  if (resolved.status !== "RESOLVED") return undefined;
  return resolved.value.candidates[0];
}

export async function resolveAll(
  registry: SelectorRegistry,
  page: ChatGPTDomPage,
  semantic: string,
): Promise<readonly ChatGPTDomElement[] | undefined> {
  const resolved = await registry.resolve<ChatGPTDomElement>(page, semantic);
  if (resolved.status !== "RESOLVED") return undefined;
  return resolved.value.candidates;
}

export async function userTurns(
  registry: SelectorRegistry,
  page: ChatGPTDomPage,
): Promise<readonly ChatGPTDomElement[] | undefined> {
  const resolved = await registry.resolve<ChatGPTDomElement>(page, "user.turn");
  if (resolved.status === "RESOLVED") return resolved.value.candidates;
  if (resolved.status === "ABSENT") return [];
  return undefined;
}
