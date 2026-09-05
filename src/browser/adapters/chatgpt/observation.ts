import type { SelectorRegistry } from "../../selector-registry.js";
import type { ChatGPTDomElement, ChatGPTDomPage } from "./dom.js";

/**
 * Sanitized observation of a UI control, for validating selector tiers against
 * a live run.
 *
 * `submit.button` and `generation.stop` cannot be confirmed by a read-only
 * diagnostic: one exists only while a submission is armed, the other only while
 * a response is streaming. They must therefore be observed during a real
 * execution -- but an execution's page contains the operator's account state,
 * conversation history and answer text, none of which belongs in a selector
 * diagnostic.
 *
 * So nothing here reads markup or text. Only the selector that matched, the
 * element's role, and a fixed allowlist of structural attributes are recorded.
 * There is deliberately no code path that can emit `outerHTML`, `textContent`
 * or an arbitrary attribute.
 */

/**
 * Attributes that identify a control without describing its content.
 *
 * `aria-label` is included because ChatGPT's controls are icon-only and it is
 * the only stable human-readable identifier they carry; it names the control's
 * function ("Copy response"), never conversation content.
 */
export const OBSERVABLE_CONTROL_ATTRIBUTES: readonly string[] = Object.freeze([
  "data-testid",
  "aria-label",
  "id",
  "type",
  "disabled",
  "aria-disabled",
]);

export type SelectorTier = "PRIMARY" | "FALLBACK" | "UNRESOLVED";

export interface SanitizedControlObservation {
  readonly semantic: string;
  readonly resolved: boolean;
  readonly tier: SelectorTier;
  /** 0 for the primary selector, 1+ for the fallback that matched. */
  readonly selectorIndex: number;
  /** The selector expression itself, which is repository configuration. */
  readonly matchedSelector?: string;
  readonly role?: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly visibleCandidateCount: number;
}

function unresolved(semantic: string): SanitizedControlObservation {
  return Object.freeze({
    semantic,
    resolved: false,
    tier: "UNRESOLVED",
    selectorIndex: -1,
    attributes: Object.freeze({}),
    visibleCandidateCount: 0,
  });
}

/**
 * Describes the control a semantic currently resolves to, or records that it
 * resolves to nothing. An unresolved control is a real observation, not a
 * failure to report.
 */
export async function describeControl(
  selectors: SelectorRegistry,
  page: ChatGPTDomPage,
  semantic: string,
): Promise<SanitizedControlObservation> {
  const resolved = await selectors.resolve<ChatGPTDomElement>(page, semantic);
  if (resolved.status !== "RESOLVED") return unresolved(semantic);

  const entry = selectors.entry(semantic);
  const tiers = [entry.primary, ...entry.fallbacks];
  const selectorIndex = tiers.indexOf(resolved.value.selector);
  const element = resolved.value.candidates[0];
  if (element === undefined) return unresolved(semantic);

  const attributes: Record<string, string> = {};
  for (const name of OBSERVABLE_CONTROL_ATTRIBUTES) {
    const value = await element.attribute(name);
    if (value !== undefined) attributes[name] = value;
  }
  const role = await element.role();

  return Object.freeze({
    semantic,
    resolved: true,
    tier: resolved.value.fallbackUsed ? "FALLBACK" : "PRIMARY",
    selectorIndex,
    matchedSelector: resolved.value.selector,
    ...(role === undefined ? {} : { role }),
    attributes: Object.freeze(attributes),
    visibleCandidateCount: resolved.value.candidates.length,
  });
}

/**
 * How the answer moved through its lifecycle.
 *
 * `GENERATING_TO_TERMINAL` is the only transition that positively evidences the
 * generation control: it was seen active and later seen gone with a terminal
 * control present. The others record honestly that the transition was not
 * witnessed, which is what keeps a renamed selector from reading as a finished
 * answer.
 */
export type CompletionTransition =
  "GENERATING_TO_TERMINAL" | "TERMINAL_WITHOUT_GENERATING" | "NEVER_TERMINAL" | "UNKNOWN";

export interface StreamingLifecycleObservation {
  readonly generationControlEverAppeared: boolean;
  readonly firstGeneratingPoll?: number;
  readonly lastGeneratingPoll?: number;
  readonly terminalControlEverAppeared: boolean;
  readonly firstTerminalPoll?: number;
  readonly pollsObserved: number;
  readonly transition: CompletionTransition;
  readonly generationControl?: SanitizedControlObservation;
  readonly terminalControl?: SanitizedControlObservation;
}

export interface StreamingSelectorObservation {
  readonly schemaVersion: "1";
  readonly adapterVersion: string;
  readonly submitControl: SanitizedControlObservation;
  readonly submitStrategyUsed?: "JAVASCRIPT_CLICK" | "LOCATOR_CLICK";
  readonly lifecycle: StreamingLifecycleObservation;
}
