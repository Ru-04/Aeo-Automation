import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyAnswer,
  type AnswerClassificationInput,
  type AnswerProviderMention,
} from "../src/domain/answer-classification.js";

const TARGET_URL = "https://totalimageworks.com/services/fine-art-and-photo-printing/";

function mention(overrides: Partial<AnswerProviderMention> = {}): AnswerProviderMention {
  return {
    name: "Colour Systems",
    normalizedName: "colour systems",
    isTarget: false,
    firstIndex: 100,
    meaningful: true,
    ...overrides,
  };
}

function target(overrides: Partial<AnswerProviderMention> = {}): AnswerProviderMention {
  return mention({
    name: "Total Image Works",
    normalizedName: "total image works",
    isTarget: true,
    firstIndex: 500,
    ...overrides,
  });
}

function input(overrides: Partial<AnswerClassificationInput> = {}): AnswerClassificationInput {
  return { association: "ESTABLISHED", mentions: [], citedTargetUrls: [], ...overrides };
}

test("score 0 when the target is absent from the answer", () => {
  const result = classifyAnswer(input({ mentions: [mention()] }));
  assert.equal(result.status, "CLASSIFIED");
  if (result.status !== "CLASSIFIED") return;
  assert.equal(result.score, 0);
  assert.equal(result.namedPosition, null);
});

test("score 1 when the target is mentioned but not meaningfully recommended", () => {
  const result = classifyAnswer(
    input({ mentions: [mention(), target({ meaningful: false })], citedTargetUrls: [TARGET_URL] }),
  );
  assert.equal(result.status, "CLASSIFIED");
  if (result.status !== "CLASSIFIED") return;
  assert.equal(result.score, 1);
  // Position ranks meaningfully named providers, so an incidental mention has none.
  assert.equal(result.namedPosition, null);
});

test("score 2 when the target is recommended but no qualifying URL is cited", () => {
  const result = classifyAnswer(input({ mentions: [mention(), target()], citedTargetUrls: [] }));
  assert.equal(result.status, "CLASSIFIED");
  if (result.status !== "CLASSIFIED") return;
  assert.equal(result.score, 2);
  assert.equal(result.namedPosition, 2);
});

test("score 3 when the target is recommended and a qualifying URL is cited", () => {
  const result = classifyAnswer(
    input({ mentions: [mention(), target()], citedTargetUrls: [TARGET_URL] }),
  );
  assert.equal(result.status, "CLASSIFIED");
  if (result.status !== "CLASSIFIED") return;
  assert.equal(result.score, 3);
  assert.equal(result.namedPosition, 2);
});

test("named position follows rendered answer order, not citation order", () => {
  // The target is cited first but appears third in the prose.
  const result = classifyAnswer(
    input({
      mentions: [
        mention({ name: "Colour Systems", normalizedName: "colour systems", firstIndex: 10 }),
        mention({ name: "Colourgenics", normalizedName: "colourgenics", firstIndex: 50 }),
        target({ firstIndex: 900 }),
      ],
      citedTargetUrls: [TARGET_URL],
    }),
  );
  assert.equal(result.status, "CLASSIFIED");
  if (result.status !== "CLASSIFIED") return;
  assert.equal(result.namedPosition, 3);
  assert.deepEqual(result.orderedProviders, [
    "Colour Systems",
    "Colourgenics",
    "Total Image Works",
  ]);
});

test("repeated mentions of the same provider are deduplicated", () => {
  const result = classifyAnswer(
    input({
      mentions: [
        mention({ name: "Colour Systems", normalizedName: "colour systems", firstIndex: 10 }),
        mention({ name: "Colour Systems", normalizedName: "Colour  Systems", firstIndex: 400 }),
        target({ firstIndex: 900 }),
      ],
      citedTargetUrls: [TARGET_URL],
    }),
  );
  assert.equal(result.status, "CLASSIFIED");
  if (result.status !== "CLASSIFIED") return;
  // The repeat does not push the target from second to third.
  assert.equal(result.namedPosition, 2);
  assert.deepEqual(result.orderedProviders, ["Colour Systems", "Total Image Works"]);
});

test("an uncertain answer association is reviewed, never scored", () => {
  // Navigation, sidebar and history mentions are not the answer. If the
  // extraction cannot say the mentions came from the answer body, no score can
  // be justified.
  const result = classifyAnswer(
    input({ association: "UNCERTAIN", mentions: [target()], citedTargetUrls: [TARGET_URL] }),
  );
  assert.equal(result.status, "REVIEW_REQUIRED");
  if (result.status !== "REVIEW_REQUIRED") return;
  assert.ok(result.reasons.includes("ANSWER_ASSOCIATION_UNCERTAIN"));
});

test("an uncertain recommendation of the target is reviewed, never rounded", () => {
  const result = classifyAnswer(
    input({ mentions: [target({ meaningful: "UNCERTAIN" })], citedTargetUrls: [TARGET_URL] }),
  );
  assert.equal(result.status, "REVIEW_REQUIRED");
  if (result.status !== "REVIEW_REQUIRED") return;
  assert.ok(result.reasons.includes("TARGET_RECOMMENDATION_UNCERTAIN"));
});

test("providers that cannot be ordered are reviewed rather than positioned", () => {
  const result = classifyAnswer(
    input({
      mentions: [
        mention({ name: "Colour Systems", normalizedName: "colour systems", firstIndex: 10 }),
        mention({ name: "Colourgenics", normalizedName: "colourgenics", firstIndex: 10 }),
        target({ firstIndex: 900 }),
      ],
      citedTargetUrls: [TARGET_URL],
    }),
  );
  assert.equal(result.status, "REVIEW_REQUIRED");
  if (result.status !== "REVIEW_REQUIRED") return;
  assert.ok(result.reasons.includes("PROVIDER_ORDERING_AMBIGUOUS"));
});

test("an uncertain provider ahead of the target makes the position unreliable", () => {
  const result = classifyAnswer(
    input({
      mentions: [
        mention({
          name: "Maybe Studio",
          normalizedName: "maybe studio",
          firstIndex: 10,
          meaningful: "UNCERTAIN",
        }),
        target({ firstIndex: 900 }),
      ],
      citedTargetUrls: [TARGET_URL],
    }),
  );
  assert.equal(result.status, "REVIEW_REQUIRED");
  if (result.status !== "REVIEW_REQUIRED") return;
  assert.ok(result.reasons.includes("PROVIDER_ORDERING_AMBIGUOUS_BEFORE_TARGET"));
});

test("two conflicting target mentions are reviewed", () => {
  const result = classifyAnswer(
    input({ mentions: [target({ firstIndex: 100 }), target({ firstIndex: 900 })] }),
  );
  assert.equal(result.status, "REVIEW_REQUIRED");
  if (result.status !== "REVIEW_REQUIRED") return;
  assert.ok(result.reasons.includes("MULTIPLE_TARGET_MENTIONS_UNRESOLVED"));
});

test("the completed row 5 answer classifies as score 3 at position 5", () => {
  // Rendered order in the accepted pilot answer: Colour Systems, Colourgenics,
  // QSQ Giclee Boutique, Fine Art Print Studio, then Total Image Works.
  const result = classifyAnswer(
    input({
      mentions: [
        mention({ name: "Colour Systems", normalizedName: "colour systems", firstIndex: 130 }),
        mention({
          name: "Colourgenics Fine Art Imaging",
          normalizedName: "colourgenics fine art imaging",
          firstIndex: 480,
        }),
        mention({
          name: "QSQ Giclee Boutique",
          normalizedName: "qsq giclee boutique",
          firstIndex: 830,
        }),
        mention({
          name: "Fine Art Print Studio",
          normalizedName: "fine art print studio",
          firstIndex: 1010,
        }),
        target({
          name: "Total Image Works Limited",
          normalizedName: "total image works",
          firstIndex: 1400,
        }),
      ],
      citedTargetUrls: [TARGET_URL, "https://totalimageworks.com/"],
    }),
  );
  assert.equal(result.status, "CLASSIFIED");
  if (result.status !== "CLASSIFIED") return;
  assert.equal(result.score, 3);
  assert.equal(result.namedPosition, 5);
});
