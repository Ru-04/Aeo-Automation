/**
 * Deterministic rules for column H (Score) and column I (Named Position).
 *
 * Both columns describe how the *answer* treated the target, so both depend on
 * answer attribution being established first. Navigation, sidebar, history and
 * unrelated source links are not the answer: a target that appears only in
 * page chrome has not been named by the model, and scoring it as if it had
 * would inflate every benchmark that used this sheet.
 *
 * Nothing here guesses. Where the answer does not settle the question -- an
 * uncertain recommendation, an ordering that cannot be resolved -- the result is
 * review, not a plausible number.
 */

/** Whether the mentions were gathered from the answer body itself. */
export type AnswerAssociation = "ESTABLISHED" | "UNCERTAIN";

/**
 * `true` when the provider is meaningfully named or recommended as an option,
 * `false` when it appears only incidentally, `"UNCERTAIN"` when the answer does
 * not settle it. An uncertain judgment is never rounded to a score.
 */
export type MeaningfulMention = boolean | "UNCERTAIN";

export interface AnswerProviderMention {
  readonly name: string;
  /** Lowercased, whitespace-collapsed name used only for de-duplication. */
  readonly normalizedName: string;
  readonly isTarget: boolean;
  /** Character offset of the first mention in the rendered answer. */
  readonly firstIndex: number;
  readonly meaningful: MeaningfulMention;
}

export interface AnswerClassificationInput {
  readonly association: AnswerAssociation;
  readonly mentions: readonly AnswerProviderMention[];
  /**
   * Qualifying target URLs already scoped to the answer and normalised.
   * Source links from anywhere other than the answer must not appear here.
   */
  readonly citedTargetUrls: readonly string[];
}

export type WorkbookScore = 0 | 1 | 2 | 3;

export type AnswerClassification =
  | {
      readonly status: "CLASSIFIED";
      readonly score: WorkbookScore;
      /** 1-based position among meaningfully named providers; null when absent. */
      readonly namedPosition: number | null;
      readonly orderedProviders: readonly string[];
      readonly rationale: string;
    }
  | { readonly status: "REVIEW_REQUIRED"; readonly reasons: readonly string[] };

function normalise(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/gu, " ");
}

/**
 * Orders meaningfully named providers by their first appearance in the answer.
 *
 * Rendered answer order, never citation order: citations are emitted in the
 * order the model resolved sources, which routinely differs from the order a
 * reader encounters the providers.
 */
function orderMeaningfulProviders(
  mentions: readonly AnswerProviderMention[],
): readonly AnswerProviderMention[] {
  const seen = new Set<string>();
  return Object.freeze(
    [...mentions]
      .filter((mention) => mention.meaningful === true)
      .sort((left, right) => left.firstIndex - right.firstIndex)
      .filter((mention) => {
        const key = normalise(mention.normalizedName);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }),
  );
}

export function classifyAnswer(input: AnswerClassificationInput): AnswerClassification {
  const reasons: string[] = [];

  // Attribution first: without it, neither column means anything.
  if (input.association !== "ESTABLISHED") {
    reasons.push("ANSWER_ASSOCIATION_UNCERTAIN");
  }
  const targets = input.mentions.filter((mention) => mention.isTarget);
  if (targets.length > 1) reasons.push("MULTIPLE_TARGET_MENTIONS_UNRESOLVED");
  if (input.mentions.some((mention) => mention.name.trim() === "")) {
    reasons.push("PROVIDER_NAME_EMPTY");
  }

  const target = targets[0];
  // An uncertain judgment about the target decides the score outright, so it can
  // never be rounded to the nearer number.
  if (target !== undefined && target.meaningful === "UNCERTAIN") {
    reasons.push("TARGET_RECOMMENDATION_UNCERTAIN");
  }

  const ordered = orderMeaningfulProviders(input.mentions);
  // Two providers claiming the same first appearance cannot be ordered, and the
  // position column is precisely an ordering claim.
  const offsets = ordered.map((mention) => mention.firstIndex);
  if (new Set(offsets).size !== offsets.length) {
    reasons.push("PROVIDER_ORDERING_AMBIGUOUS");
  }
  // An uncertain non-target mention only matters when it could sit before the
  // target and shift its position.
  if (
    target !== undefined &&
    target.meaningful === true &&
    input.mentions.some(
      (mention) =>
        !mention.isTarget &&
        mention.meaningful === "UNCERTAIN" &&
        mention.firstIndex < target.firstIndex,
    )
  ) {
    reasons.push("PROVIDER_ORDERING_AMBIGUOUS_BEFORE_TARGET");
  }

  if (reasons.length > 0) {
    return { status: "REVIEW_REQUIRED", reasons: Object.freeze([...new Set(reasons)]) };
  }

  const providerNames = Object.freeze(ordered.map((mention) => mention.name));

  if (target === undefined) {
    return {
      status: "CLASSIFIED",
      score: 0,
      namedPosition: null,
      orderedProviders: providerNames,
      rationale: "The target is absent from the answer.",
    };
  }
  if (target.meaningful !== true) {
    // Mentioned, but not put forward as an option. Position is a ranking among
    // meaningfully named providers, so it stays blank.
    return {
      status: "CLASSIFIED",
      score: 1,
      namedPosition: null,
      orderedProviders: providerNames,
      rationale: "The target is mentioned in the answer but not meaningfully recommended.",
    };
  }

  const position = ordered.findIndex((mention) => mention.isTarget) + 1;
  if (position === 0) {
    return {
      status: "REVIEW_REQUIRED",
      reasons: Object.freeze(["TARGET_ORDERING_UNRESOLVED"]),
    };
  }
  if (input.citedTargetUrls.length === 0) {
    return {
      status: "CLASSIFIED",
      score: 2,
      namedPosition: position,
      orderedProviders: providerNames,
      rationale:
        "The target is meaningfully recommended in the answer, but no qualifying target URL is cited.",
    };
  }
  return {
    status: "CLASSIFIED",
    score: 3,
    namedPosition: position,
    orderedProviders: providerNames,
    rationale:
      "The target is meaningfully recommended in the answer and at least one qualifying target URL is cited.",
  };
}
