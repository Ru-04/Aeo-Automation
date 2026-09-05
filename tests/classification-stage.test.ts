import assert from "node:assert/strict";
import test from "node:test";

import {
  ClassificationStageExecutor,
  type ClassificationArtifact,
} from "../src/application/stages/classification-stage.js";
import { DeterministicProviderJudgmentSource } from "../src/application/stages/provider-judgment.js";
import { ArtifactRepository } from "../src/persistence/artifact-repository.js";
import { createTestLayout } from "./test-layout.js";
import {
  ANSWER_TEXT,
  EXECUTION_KEY,
  FakeCitationClassifier,
  RUN_ID,
  TARGET,
  stageContext,
  writeExtraction,
} from "./post-capture-fixture.js";

/** The operator-approved names the target is known by. */
const TARGET_NAMES = ["Total Image Works Limited", "Total Image Works"];

function executor(
  artifacts: ArtifactRepository,
  python: FakeCitationClassifier,
  targetDisplayNames?: readonly string[],
): ClassificationStageExecutor {
  return new ClassificationStageExecutor({
    artifacts,
    python,
    classifyScript: "classify_citations.py",
    ...(targetDisplayNames === undefined
      ? {}
      : {
          providerJudgments: new DeterministicProviderJudgmentSource({ targetDisplayNames }),
        }),
  });
}

function parse(data: string): ClassificationArtifact {
  return JSON.parse(data) as ClassificationArtifact;
}

test("classification is derived from this execution's own extraction artifact", async () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    const extraction = writeExtraction(artifacts);
    const result = await executor(artifacts, new FakeCitationClassifier(), TARGET_NAMES).execute(
      stageContext("CLASSIFIED", [extraction], {
        outputFields: ["citation", "target-urls", "competitors", "score", "named-position"],
      }),
    );

    assert.equal(result.outcome, "SUCCESS");
    assert.notEqual(result.artifact, undefined);
    const classification = parse(String(result.artifact?.data));

    assert.equal(classification.executionKey, EXECUTION_KEY);
    assert.equal(classification.runId, RUN_ID);
    // Bound to the exact evidence it read, so a later reviewer can prove which
    // answer produced these values.
    assert.equal(classification.extractionSha256, extraction.sha256);
    assert.equal(classification.citation, "Y");
    assert.deepEqual(classification.targetUrls, [
      `https://${TARGET}/services/fine-art-and-photo-printing/`,
    ]);
    // Recommended and a qualifying URL cited -> score 3, first named position.
    assert.equal(classification.score, 3);
    assert.equal(classification.namedPosition, 1);
    assert.deepEqual(classification.competitors, [
      "Colourgenics Fine Art Imaging",
      "QSQ Giclee Boutique",
    ]);
  } finally {
    fixture.cleanup();
  }
});

test("a previous run's extraction is never classified into this execution", async () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    // Same kind, different run and different execution: neither may be adopted.
    const otherRun = writeExtraction(artifacts, { runId: "run-somebody-else" });
    const otherExecution = writeExtraction(artifacts, { executionKey: "c".repeat(64) });

    const result = await executor(artifacts, new FakeCitationClassifier()).execute(
      stageContext("CLASSIFIED", [otherRun, otherExecution]),
    );
    assert.equal(result.outcome, "REVIEW_REQUIRED");
    assert.equal(
      result.outcome === "REVIEW_REQUIRED" && result.blocker.code,
      "MISSING_DURABLE_ARTIFACT",
    );
  } finally {
    fixture.cleanup();
  }
});

test("an unknown citation state is never converted into Y or N", async () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    const extraction = writeExtraction(artifacts, { citationState: "UNKNOWN" });
    const result = await executor(artifacts, new FakeCitationClassifier()).execute(
      stageContext("CLASSIFIED", [extraction]),
    );

    assert.equal(result.outcome, "REVIEW_REQUIRED");
    assert.equal(result.outcome === "REVIEW_REQUIRED" && result.blocker.code, "EXTRACTION_REVIEW");
    // The artifact still travels with the review, and records null rather than a verdict.
    const classification = parse(String(result.artifact?.data));
    assert.equal(classification.citation, null);
    assert.equal(classification.citationStatus, "EXTRACTION_REVIEW");
    assert.ok(classification.reviewReasons.includes("CITATION_EXTRACTION_REVIEW"));
  } finally {
    fixture.cleanup();
  }
});

test("a genuinely absent citation is recorded as N, not as review", async () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    const extraction = writeExtraction(artifacts, {
      citationState: "ABSENT",
      links: [],
    });
    const result = await executor(artifacts, new FakeCitationClassifier()).execute(
      stageContext("CLASSIFIED", [extraction]),
    );
    assert.equal(result.outcome, "SUCCESS");
    const classification = parse(String(result.artifact?.data));
    assert.equal(classification.citation, "N");
    assert.equal(classification.citationState, "ABSENT");
  } finally {
    fixture.cleanup();
  }
});

test("a cited domain never named in the answer is not ranked as a provider", async () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    const extraction = writeExtraction(artifacts);
    // `alternativearts.ca` is cited but its name never appears in the answer, so
    // it was a source rather than a provider the model put forward.
    const python = new FakeCitationClassifier({
      candidates: [
        { domain: "alternativearts.ca", display_name: "Alternative Arts", urls: [] },
        {
          domain: "colourgenics.com",
          display_name: "Colourgenics Fine Art Imaging",
          urls: [],
        },
      ],
    });
    const result = await executor(artifacts, python, TARGET_NAMES).execute(
      stageContext("CLASSIFIED", [extraction], {
        outputFields: ["citation", "competitors", "score", "named-position"],
      }),
    );

    assert.equal(result.outcome, "SUCCESS");
    const classification = parse(String(result.artifact?.data));
    assert.deepEqual(
      classification.competitors,
      ["Colourgenics Fine Art Imaging"],
      "only providers named in the answer are competitors",
    );
    assert.ok(ANSWER_TEXT.includes("Colourgenics Fine Art Imaging"));
    assert.ok(!ANSWER_TEXT.includes("Alternative Arts"));
  } finally {
    fixture.cleanup();
  }
});

test("without a configured judgment source, score and position stay unset", async () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    const extraction = writeExtraction(artifacts);
    const result = await executor(artifacts, new FakeCitationClassifier()).execute(
      stageContext("CLASSIFIED", [extraction]),
    );
    assert.equal(result.outcome, "SUCCESS");
    const classification = parse(String(result.artifact?.data));
    assert.equal(classification.answerClassificationStatus, "NOT_ATTEMPTED");
    assert.equal(classification.score, null);
    assert.ok(classification.reviewReasons.includes("NO_PROVIDER_JUDGMENT_SOURCE_CONFIGURED"));
  } finally {
    fixture.cleanup();
  }
});

test("a scope that requires a score stops for review when the answer did not settle it", async () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    const extraction = writeExtraction(artifacts);
    const result = await executor(artifacts, new FakeCitationClassifier()).execute(
      stageContext("CLASSIFIED", [extraction], {
        outputFields: ["citation", "score"],
      }),
    );
    assert.equal(result.outcome, "REVIEW_REQUIRED");
    assert.equal(result.outcome === "REVIEW_REQUIRED" && result.blocker.code, "COMPETITOR_REVIEW");
  } finally {
    fixture.cleanup();
  }
});

test("a corrupted extraction artifact fails its integrity check instead of being classified", async () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    const extraction = writeExtraction(artifacts);
    // Claim a different digest for the same stored bytes.
    const tampered = { ...extraction, sha256: "0".repeat(64) };
    const result = await executor(artifacts, new FakeCitationClassifier()).execute(
      stageContext("CLASSIFIED", [tampered]),
    );
    assert.equal(result.outcome, "REVIEW_REQUIRED");
    assert.equal(
      result.outcome === "REVIEW_REQUIRED" && result.blocker.code,
      "MISSING_DURABLE_ARTIFACT",
    );
  } finally {
    fixture.cleanup();
  }
});

test("classification opens no browser and can therefore resume freely", async () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    const extraction = writeExtraction(artifacts);
    const python = new FakeCitationClassifier();
    const stage = executor(artifacts, python, TARGET_NAMES);

    const first = await stage.execute(stageContext("CLASSIFIED", [extraction]));
    const second = await stage.execute(stageContext("CLASSIFIED", [extraction]));

    assert.equal(first.outcome, "SUCCESS");
    assert.equal(second.outcome, "SUCCESS");
    // Deterministic across repeats: the same evidence yields the same verdict.
    const a = parse(String(first.artifact?.data));
    const b = parse(String(second.artifact?.data));
    assert.equal(a.citation, b.citation);
    assert.equal(a.score, b.score);
    assert.equal(a.extractionSha256, b.extractionSha256);
  } finally {
    fixture.cleanup();
  }
});
