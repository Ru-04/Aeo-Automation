import type { AnswerProviderMention } from "../../domain/answer-classification.js";

/**
 * One provider candidate as `classify_citations.py` reports it.
 *
 * Every candidate carries `requires_judgment: true` because the citation
 * classifier deliberately refuses to promote a cited domain into a competitor on
 * its own. The judgment it defers is resolved here by evidence -- does the name
 * actually appear in the answer -- rather than by opinion.
 */
export interface ProviderCandidate {
  readonly domain: string;
  /** Anchor text observed with the citation. Null when the link carried none. */
  readonly display_name: string | null;
  readonly urls: readonly string[];
  readonly requires_judgment?: boolean;
}

/** A provider judgment consumed by `classifyAnswer`. */
export interface ProviderJudgment {
  readonly name: string;
  readonly isTarget: boolean;
  readonly meaningful: boolean | "UNCERTAIN";
}

export type ProviderJudgmentResult =
  | {
      readonly status: "ESTABLISHED";
      readonly judgments: readonly ProviderJudgment[];
      /** Mentions with measured offsets, ready for `classifyAnswer`. */
      readonly mentions: readonly AnswerProviderMention[];
    }
  | { readonly status: "REVIEW_REQUIRED"; readonly reasons: readonly string[] };

export interface ProviderJudgmentContext {
  readonly runId: string;
  readonly executionKey: string;
  /** Answer text from THIS execution's integrity-checked extraction artifact. */
  readonly answerText: string;
  readonly targetHostname: string;
  readonly targetUrls: readonly string[];
  readonly candidates: readonly ProviderCandidate[];
  /** False when links could not be resolved, so the provider list may be incomplete. */
  readonly otherProvidersComplete: boolean;
}

export interface ProviderJudgmentSource {
  judgmentsFor(context: ProviderJudgmentContext): ProviderJudgmentResult;
}

function normalise(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/gu, " ");
}

/**
 * Finds the earliest verbatim occurrence of any approved name for one provider.
 *
 * Verbatim on purpose: a fuzzy match would let "Colour Systems" satisfy
 * "Colour Systems Fine Art" and silently rank the wrong studio.
 */
function firstVerbatimIndex(
  answerText: string,
  names: readonly string[],
): { readonly name: string; readonly index: number } | undefined {
  let best: { name: string; index: number } | undefined;
  for (const name of names) {
    const trimmed = name.trim();
    if (trimmed === "") continue;
    const index = answerText.indexOf(trimmed);
    if (index < 0) continue;
    if (best === undefined || index < best.index) best = { name: trimmed, index };
  }
  return best;
}

/**
 * Derives provider judgments deterministically from one execution's evidence.
 *
 * The rule this implements is the one the accepted pilot script used: provider
 * NAMES come from evidence or approved configuration and are never invented,
 * while their PRESENCE and ORDER are measured from the answer the model actually
 * produced. Nothing here asks a model anything.
 *
 * A candidate whose name does not appear in the answer is not an ambiguity: it
 * was cited as a source but never named, and `answer-classification.ts` already
 * holds that a provider appearing only outside the answer body has not been
 * named by the model. Such a candidate is dropped, not escalated.
 *
 * Genuine ambiguity -- an incomplete candidate list, colliding names, or a
 * target that is cited but cannot be located in the text -- returns review,
 * because each of those makes a position claim unsupportable.
 */
export function deriveProviderJudgments(
  context: ProviderJudgmentContext,
  targetDisplayNames: readonly string[],
): ProviderJudgmentResult {
  const reasons: string[] = [];

  if (targetDisplayNames.length === 0) {
    // Without an approved name for the target there is no way to locate it in
    // the answer, and a score describes how the answer treated the target.
    return {
      status: "REVIEW_REQUIRED",
      reasons: Object.freeze(["TARGET_DISPLAY_NAME_NOT_CONFIGURED"]),
    };
  }
  if (!context.otherProvidersComplete) {
    // Unresolved links mean a provider may be missing from the list entirely,
    // and a missing provider ahead of the target would shift its position.
    reasons.push("PROVIDER_EXTRACTION_INCOMPLETE");
  }

  const target = firstVerbatimIndex(context.answerText, targetDisplayNames);
  if (target === undefined && context.targetUrls.length > 0) {
    // The target was cited but never named in the answer body. That contradiction
    // is exactly what a human must look at; it is not resolvable by rule.
    reasons.push("TARGET_CITED_BUT_NOT_NAMED_IN_ANSWER");
  }

  const mentions: AnswerProviderMention[] = [];
  const judgments: ProviderJudgment[] = [];
  const seen = new Map<string, string>();

  if (target !== undefined) {
    mentions.push({
      name: target.name,
      normalizedName: normalise(target.name),
      isTarget: true,
      firstIndex: target.index,
      meaningful: true,
    });
    judgments.push({ name: target.name, isTarget: true, meaningful: true });
    seen.set(normalise(target.name), context.targetHostname);
  }

  for (const candidate of context.candidates) {
    const displayName = candidate.display_name;
    if (displayName === null || displayName.trim() === "") continue;
    const located = firstVerbatimIndex(context.answerText, [displayName]);
    // Cited but not named in the answer: a source, not a provider the model put
    // forward. Dropped rather than escalated.
    if (located === undefined) continue;

    const key = normalise(located.name);
    const existingDomain = seen.get(key);
    if (existingDomain !== undefined && existingDomain !== candidate.domain) {
      // Two different domains presenting the same name cannot be ordered or
      // told apart, and the position column is an ordering claim.
      reasons.push("DUPLICATE_PROVIDER_NAME");
      continue;
    }
    if (existingDomain !== undefined) continue;
    seen.set(key, candidate.domain);

    mentions.push({
      name: located.name,
      normalizedName: key,
      isTarget: false,
      firstIndex: located.index,
      meaningful: true,
    });
    judgments.push({ name: located.name, isTarget: false, meaningful: true });
  }

  if (reasons.length > 0) {
    return { status: "REVIEW_REQUIRED", reasons: Object.freeze([...new Set(reasons)]) };
  }
  return {
    status: "ESTABLISHED",
    judgments: Object.freeze(judgments),
    mentions: Object.freeze(mentions),
  };
}

export interface DeterministicProviderJudgmentOptions {
  /**
   * Approved names the target is known by, longest first when they overlap.
   *
   * Operator configuration, never remote input: it decides which studio a score
   * describes. An empty list makes score and position unestablishable rather
   * than guessed.
   */
  readonly targetDisplayNames: readonly string[];
}

/**
 * The production judgment source.
 *
 * It holds only operator configuration; every per-execution value arrives in the
 * context from artifacts the stage has already integrity-checked and confirmed
 * belong to this run and execution.
 */
export class DeterministicProviderJudgmentSource implements ProviderJudgmentSource {
  private readonly targetDisplayNames: readonly string[];

  public constructor(options: DeterministicProviderJudgmentOptions) {
    this.targetDisplayNames = Object.freeze(
      [...options.targetDisplayNames].filter((name) => name.trim() !== ""),
    );
  }

  public judgmentsFor(context: ProviderJudgmentContext): ProviderJudgmentResult {
    return deriveProviderJudgments(context, this.targetDisplayNames);
  }
}
