import assert from "node:assert/strict";
import test from "node:test";

import { classifyAnswer } from "../src/domain/answer-classification.js";
import {
  DeterministicProviderJudgmentSource,
  deriveProviderJudgments,
  type ProviderCandidate,
  type ProviderJudgmentContext,
} from "../src/application/stages/provider-judgment.js";
import { ClassificationStageExecutor } from "../src/application/stages/classification-stage.js";
import type { ClassificationArtifact } from "../src/application/stages/classification-stage.js";
import { ArtifactRepository } from "../src/persistence/artifact-repository.js";
import { createTestLayout } from "./test-layout.js";
import { FakeCitationClassifier, stageContext, writeExtraction } from "./post-capture-fixture.js";

const TARGET_NAMES = ["Total Image Works Limited", "Total Image Works"];
const TARGET_HOST = "totalimageworks.com";

const ANSWER = [
  "Here are strong options in Toronto:",
  "1. Colourgenics Fine Art Imaging is a long-standing choice.",
  "2. Total Image Works Limited is an excellent fine art printer.",
  "3. QSQ Giclee Boutique rounds out the list.",
].join("\n");

function candidate(domain: string, displayName: string | null): ProviderCandidate {
  return { domain, display_name: displayName, urls: [], requires_judgment: true };
}

function context(overrides: Partial<ProviderJudgmentContext> = {}): ProviderJudgmentContext {
  return {
    runId: "run-one",
    executionKey: "a".repeat(64),
    answerText: ANSWER,
    targetHostname: TARGET_HOST,
    targetUrls: [`https://${TARGET_HOST}/services/`],
    candidates: [
      candidate("colourgenics.com", "Colourgenics Fine Art Imaging"),
      candidate("qsqgiclee.com", "QSQ Giclee Boutique"),
    ],
    otherProvidersComplete: true,
    ...overrides,
  };
}

test("provider order is measured from the answer, not from citation order", () => {
  const result = deriveProviderJudgments(context(), TARGET_NAMES);
  assert.equal(result.status, "ESTABLISHED");
  if (result.status !== "ESTABLISHED") return;

  // Colourgenics precedes the target in the answer even though the target's
  // citation is what the classifier resolved first.
  const ordered = [...result.mentions].sort((a, b) => a.firstIndex - b.firstIndex);
  assert.deepEqual(
    ordered.map((mention) => mention.name),
    ["Colourgenics Fine Art Imaging", "Total Image Works Limited", "QSQ Giclee Boutique"],
  );

  const classified = classifyAnswer({
    association: "ESTABLISHED",
    mentions: result.mentions,
    citedTargetUrls: [`https://${TARGET_HOST}/services/`],
  });
  assert.equal(classified.status, "CLASSIFIED");
  if (classified.status !== "CLASSIFIED") return;
  // Recommended and a qualifying URL cited, in second place.
  assert.equal(classified.score, 3);
  assert.equal(classified.namedPosition, 2);
});

test("a target absent from the answer scores zero with no position", () => {
  const result = deriveProviderJudgments(
    context({
      answerText: "Colourgenics Fine Art Imaging and QSQ Giclee Boutique are the options.",
      // Not cited either, so its absence is consistent rather than contradictory.
      targetUrls: [],
    }),
    TARGET_NAMES,
  );
  assert.equal(result.status, "ESTABLISHED");
  if (result.status !== "ESTABLISHED") return;
  assert.ok(!result.judgments.some((judgment) => judgment.isTarget));

  const classified = classifyAnswer({
    association: "ESTABLISHED",
    mentions: result.mentions,
    citedTargetUrls: [],
  });
  assert.equal(classified.status, "CLASSIFIED");
  if (classified.status !== "CLASSIFIED") return;
  assert.equal(classified.score, 0);
  assert.equal(classified.namedPosition, null);
});

test("a target named at more than one position is reported once, at its first", () => {
  const answer = [
    "Total Image Works Limited leads the field.",
    "Colourgenics Fine Art Imaging is also good.",
    "Again, Total Image Works Limited is the safest choice.",
  ].join("\n");
  const result = deriveProviderJudgments(context({ answerText: answer }), TARGET_NAMES);
  assert.equal(result.status, "ESTABLISHED");
  if (result.status !== "ESTABLISHED") return;

  const targets = result.mentions.filter((mention) => mention.isTarget);
  assert.equal(targets.length, 1, "one target mention, so classifyAnswer can order it");
  assert.equal(targets[0]?.firstIndex, answer.indexOf("Total Image Works Limited"));

  // Both approved aliases match; the earliest occurrence wins rather than
  // producing two target mentions, which classifyAnswer would refuse.
  const classified = classifyAnswer({
    association: "ESTABLISHED",
    mentions: result.mentions,
    citedTargetUrls: [`https://${TARGET_HOST}/services/`],
  });
  assert.equal(classified.status, "CLASSIFIED");
  if (classified.status !== "CLASSIFIED") return;
  assert.equal(classified.namedPosition, 1);
});

test("two domains presenting the same name are ambiguous, never merged", () => {
  const result = deriveProviderJudgments(
    context({
      candidates: [
        candidate("colourgenics.com", "Colourgenics Fine Art Imaging"),
        // A directory listing reusing the same display name.
        candidate("allbiz.ca", "Colourgenics Fine Art Imaging"),
      ],
    }),
    TARGET_NAMES,
  );
  assert.equal(result.status, "REVIEW_REQUIRED");
  if (result.status !== "REVIEW_REQUIRED") return;
  assert.ok(result.reasons.includes("DUPLICATE_PROVIDER_NAME"));
});

test("an incomplete candidate list refuses to support a position claim", () => {
  const result = deriveProviderJudgments(context({ otherProvidersComplete: false }), TARGET_NAMES);
  assert.equal(result.status, "REVIEW_REQUIRED");
  if (result.status !== "REVIEW_REQUIRED") return;
  assert.ok(result.reasons.includes("PROVIDER_EXTRACTION_INCOMPLETE"));
});

test("a target cited but never named in the answer is a contradiction, not a score", () => {
  const result = deriveProviderJudgments(
    context({
      answerText: "Colourgenics Fine Art Imaging and QSQ Giclee Boutique are the options.",
      // Cited, yet the answer never names it: a human must look at this.
      targetUrls: [`https://${TARGET_HOST}/services/`],
    }),
    TARGET_NAMES,
  );
  assert.equal(result.status, "REVIEW_REQUIRED");
  if (result.status !== "REVIEW_REQUIRED") return;
  assert.ok(result.reasons.includes("TARGET_CITED_BUT_NOT_NAMED_IN_ANSWER"));
});

test("an unconfigured target name is unestablishable rather than guessed", () => {
  const result = deriveProviderJudgments(context(), []);
  assert.equal(result.status, "REVIEW_REQUIRED");
  if (result.status !== "REVIEW_REQUIRED") return;
  assert.deepEqual(result.reasons, ["TARGET_DISPLAY_NAME_NOT_CONFIGURED"]);
});

test("a candidate with no anchor text is dropped rather than invented", () => {
  const result = deriveProviderJudgments(
    context({
      candidates: [
        candidate("colourgenics.com", "Colourgenics Fine Art Imaging"),
        candidate("unknown-directory.example", null),
      ],
    }),
    TARGET_NAMES,
  );
  assert.equal(result.status, "ESTABLISHED");
  if (result.status !== "ESTABLISHED") return;
  assert.deepEqual(
    result.judgments.filter((judgment) => !judgment.isTarget).map((judgment) => judgment.name),
    ["Colourgenics Fine Art Imaging"],
  );
});

test("matching is verbatim, so a shorter name never satisfies a longer one", () => {
  const result = deriveProviderJudgments(
    context({
      answerText: "Colour Systems Fine Art Imaging is the only studio named here.",
      candidates: [candidate("coloursystems.example", "Colour Systems Fine Art")],
      targetUrls: [],
    }),
    TARGET_NAMES,
  );
  assert.equal(result.status, "ESTABLISHED");
  if (result.status !== "ESTABLISHED") return;
  // The candidate name is a genuine substring, so it is accepted; the point of
  // the assertion is that no fuzzy expansion happened in either direction.
  assert.deepEqual(
    result.judgments.map((judgment) => judgment.name),
    ["Colour Systems Fine Art"],
  );

  const absent = deriveProviderJudgments(
    context({
      answerText: "Colour Systems is the only studio named here.",
      candidates: [candidate("coloursystems.example", "Colour Systems Fine Art Imaging")],
      targetUrls: [],
    }),
    TARGET_NAMES,
  );
  assert.equal(absent.status, "ESTABLISHED");
  if (absent.status !== "ESTABLISHED") return;
  assert.deepEqual(absent.judgments, [], "a longer candidate is not satisfied by a shorter text");
});

test("judgments are refused when the evidence belongs to another execution", async () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    // Extraction from a different execution key entirely.
    const foreign = writeExtraction(artifacts, { executionKey: "f".repeat(64) });
    const stage = new ClassificationStageExecutor({
      artifacts,
      python: new FakeCitationClassifier(),
      classifyScript: "classify_citations.py",
      providerJudgments: new DeterministicProviderJudgmentSource({
        targetDisplayNames: TARGET_NAMES,
      }),
    });

    const result = await stage.execute(
      stageContext("CLASSIFIED", [foreign], {
        outputFields: ["citation", "score", "named-position"],
      }),
    );
    // The judgment source is never reached: the artifact lookup refuses first.
    assert.equal(result.outcome, "REVIEW_REQUIRED");
    assert.equal(
      result.outcome === "REVIEW_REQUIRED" && result.blocker.code,
      "MISSING_DURABLE_ARTIFACT",
    );
  } finally {
    fixture.cleanup();
  }
});

test("an approved score in scope that cannot be established blocks rather than omitting", async () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    const extraction = writeExtraction(artifacts);
    const stage = new ClassificationStageExecutor({
      artifacts,
      python: new FakeCitationClassifier({ otherProvidersComplete: false }),
      classifyScript: "classify_citations.py",
      providerJudgments: new DeterministicProviderJudgmentSource({
        targetDisplayNames: TARGET_NAMES,
      }),
    });

    const result = await stage.execute(
      stageContext("CLASSIFIED", [extraction], {
        outputFields: ["citation", "score", "named-position", "competitors"],
      }),
    );
    assert.equal(result.outcome, "REVIEW_REQUIRED");
    assert.equal(result.outcome === "REVIEW_REQUIRED" && result.blocker.code, "COMPETITOR_REVIEW");

    const artifact = JSON.parse(String(result.artifact?.data)) as ClassificationArtifact;
    assert.equal(artifact.score, null);
    assert.ok(artifact.reviewReasons.includes("PROVIDER_EXTRACTION_INCOMPLETE"));
  } finally {
    fixture.cleanup();
  }
});
