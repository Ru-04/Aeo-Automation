import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { WorkbookStageExecutor } from "../src/application/stages/workbook-stage.js";
import type { ArtifactReference } from "../src/domain/artifacts.js";
import { WorkbookGateway } from "../src/infrastructure/workbook-gateway.js";
import { PythonToolRunner } from "../src/infrastructure/python-tool-runner.js";
import { WorkbookRowGuardReader } from "../src/infrastructure/workbook-row-guard-reader.js";
import { ArtifactRepository } from "../src/persistence/artifact-repository.js";
import { OutputRepository } from "../src/persistence/output-repository.js";
import { createTestLayout, type TestLayout } from "./test-layout.js";
import { EXECUTION_KEY, RUN_ID, TARGET, stageContext } from "./post-capture-fixture.js";

/**
 * The write path against the real tools, on a real workbook.
 *
 * The layout fix in §46 passed its whole suite and was then refused by the live
 * workbook anyway, because every one of those tests drove a *fake* writer. The
 * fake stored what it was told and read back exactly that, so an update
 * intending `""` round-tripped as `""` and verified. openpyxl does not: it
 * stores an empty string as a blank cell, which reads back as `None`, and the
 * writer's own read-back then reports WRITE_VALIDATION_FAILED for a cell it
 * wrote precisely as asked.
 *
 * No fake can find that. Only the real `update_workbook.py`, on a real `.xlsx`,
 * round-trips values the way production does -- so this file spawns Python and
 * uses `PythonToolRunner`, `WorkbookGateway` and `WorkbookRowGuardReader`
 * exactly as the worker composes them.
 *
 * Python and openpyxl are not optional here: the application cannot inspect or
 * write a workbook without them, so a run that cannot start them is a broken
 * environment rather than a reason to skip.
 */

const PYTHON = process.env.SEO_TEST_PYTHON ?? "python";
const TOOLS = fileURLToPath(new URL("../../tools/workbook/", import.meta.url));

/** The benchmark workbook's headers: prompt at B, outputs at F-K. */
const HEADERS = [
  "ID",
  "Prompt",
  "Platform",
  "Model",
  "Target Domain",
  "Cited",
  "Citation URL",
  "Competitors",
  "Screencast URL",
  "Score",
  "Named Position",
  "Status",
  "Notes",
  "Run At",
  "Prompt Hash",
];

const SHEET = "Sheet1";
const ROW = 2;
const PROMPT = "Which criteria do facilities teams weigh when comparing filtration units?";
const JOB_ID = "job-real-writer";
const WORKBOOK_ID = "workbook-real-writer";

/**
 * Builds a production-shaped workbook with openpyxl, the same library the
 * writer uses. Generated rather than committed so the fixture cannot drift from
 * the headers it claims to have.
 */
function buildWorkbook(path: string): void {
  const script = [
    "import sys, json",
    "from openpyxl import Workbook",
    "path, headers, prompt = sys.argv[1], json.loads(sys.argv[2]), sys.argv[3]",
    "wb = Workbook(); ws = wb.active; ws.title = 'Sheet1'",
    "ws.append(headers)",
    "row = [''] * len(headers)",
    "row[0] = 'R1'; row[1] = prompt; row[2] = 'ChatGPT'; row[4] = 'example.invalid'",
    "ws.append(row)",
    "wb.save(path)",
  ].join("\n");
  execFileSync(PYTHON, ["-c", script, path, JSON.stringify(HEADERS), PROMPT], {
    stdio: "pipe",
    env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
  });
}

interface Harness {
  readonly stage: WorkbookStageExecutor;
  readonly artifacts: ArtifactRepository;
  readonly outputs: OutputRepository;
  readonly sourcePath: string;
  readonly fingerprint: string;
}

function harness(fixture: TestLayout): Harness {
  const artifacts = new ArtifactRepository(fixture.layout);
  const outputs = new OutputRepository(fixture.layout);
  const sourcePath = join(fixture.root, "input", "benchmark.xlsx");
  buildWorkbook(sourcePath);
  const fingerprint = createHash("sha256").update(readFileSync(sourcePath)).digest("hex");

  // Composed exactly as the worker composes it: the real runner, the real
  // scripts, no substitute anywhere in the path under test.
  const runner = new PythonToolRunner(PYTHON, 60_000);
  return {
    stage: new WorkbookStageExecutor({
      artifacts,
      outputs,
      gateway: new WorkbookGateway(
        runner,
        join(TOOLS, "inspect_workbook.py"),
        join(TOOLS, "update_workbook.py"),
      ),
      guards: new WorkbookRowGuardReader(runner, join(TOOLS, "read_row_guards.py")),
      sourceWorkbookPath: sourcePath,
      outputDisplayName: "benchmark - completed.xlsx",
      workbookExtension: ".xlsx",
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      jobId: JOB_ID,
      workbookId: WORKBOOK_ID,
    }),
    artifacts,
    outputs,
    sourcePath,
    fingerprint,
  };
}

/** The live classification: cited, scored, and nothing else to say. */
function writeClassification(artifacts: ArtifactRepository): ArtifactReference {
  return artifacts.write({
    runId: RUN_ID,
    kind: "classification",
    logicalName: `${EXECUTION_KEY}-classification.json`,
    contentType: "application/json",
    data: JSON.stringify({
      schemaVersion: "1",
      executionKey: EXECUTION_KEY,
      runId: RUN_ID,
      citation: "Y",
      citationStatus: "CLASSIFIED",
      // Empty, exactly as the live row was: no cited URLs and no competitors.
      targetUrls: [],
      competitors: [],
      score: 3,
      namedPosition: null,
      answerClassificationStatus: "CLASSIFIED",
      reviewReasons: [],
    }),
  });
}

function writeShareUrl(artifacts: ArtifactRepository): ArtifactReference {
  return artifacts.write({
    runId: RUN_ID,
    kind: "upload-receipt",
    logicalName: `${EXECUTION_KEY}-share-url.json`,
    contentType: "application/json",
    data: JSON.stringify({
      schemaVersion: "1",
      executionKey: EXECUTION_KEY,
      runId: RUN_ID,
      shareUrl: "https://app.screencast.com/example",
      verifiedAt: new Date().toISOString(),
    }),
  });
}

function persist(
  artifacts: ArtifactRepository,
  draft: NonNullable<{
    kind: string;
    logicalName: string;
    contentType: string;
    data: string | Uint8Array;
  }>,
): ArtifactReference {
  return artifacts.write({
    runId: RUN_ID,
    kind: draft.kind as "workbook-write-plan",
    logicalName: draft.logicalName,
    contentType: draft.contentType,
    data: draft.data,
  });
}

const OUTPUT_FIELDS = [
  "citation",
  "target-urls",
  "competitors",
  "score",
  "named-position",
  "screencast-url",
] as const;

function contextFor(
  stage: "WRITTEN" | "VERIFIED",
  artifacts: readonly ArtifactReference[],
  fingerprint: string,
): ReturnType<typeof stageContext> {
  return stageContext(stage, artifacts, {
    workbookFingerprint: fingerprint,
    sheet: SHEET,
    row: ROW,
    exactPrompt: PROMPT,
    outputFields: OUTPUT_FIELDS,
    targetHostname: TARGET,
  });
}

test("a row with nothing to report writes and verifies through the real writer", async () => {
  const fixture = createTestLayout();
  try {
    const { stage, artifacts, outputs, sourcePath, fingerprint } = harness(fixture);
    const sourceBefore = readFileSync(sourcePath);
    const classification = writeClassification(artifacts);
    const shareUrl = writeShareUrl(artifacts);

    const written = await stage.write(
      contextFor("WRITTEN", [classification, shareUrl], fingerprint),
    );

    // This is the assertion the fake could not make. With an empty string the
    // real writer exits 4 with one mismatch per empty cell, and the stage
    // reports WRITE_VALIDATION_FAILED -- which is what the live resume did.
    assert.equal(
      written.outcome,
      "SUCCESS",
      written.outcome === "REVIEW_REQUIRED"
        ? `${written.blocker.code}: ${written.blocker.safeMessage}`
        : "",
    );

    const writeArtifact = JSON.parse(String(written.artifact?.data)) as {
      outputId: string;
      intendedCells: Record<string, string | number | null>;
    };
    // Fields with nothing to say are blank cells, not empty strings.
    assert.equal(writeArtifact.intendedCells.G2, null, "no cited URLs means a blank cell");
    assert.equal(writeArtifact.intendedCells.H2, null, "no competitors means a blank cell");
    assert.equal(writeArtifact.intendedCells.K2, null, "no named position means a blank cell");
    assert.equal(writeArtifact.intendedCells.F2, "Y");
    assert.equal(writeArtifact.intendedCells.J2, 3);

    const verified = await stage.verify(
      contextFor(
        "VERIFIED",
        [classification, shareUrl, persist(artifacts, written.artifact!)],
        fingerprint,
      ),
    );
    assert.equal(
      verified.outcome,
      "SUCCESS",
      verified.outcome === "REVIEW_REQUIRED"
        ? `${verified.blocker.code}: ${verified.blocker.safeMessage}`
        : "",
    );
    const report = JSON.parse(String(verified.artifact?.data)) as {
      verified: boolean;
      mismatches: unknown[];
      sourceFingerprintUnchanged: boolean;
      protectedColumnsUnchanged: boolean;
    };
    assert.equal(report.verified, true);
    assert.deepEqual(report.mismatches, []);
    assert.equal(report.sourceFingerprintUnchanged, true);
    assert.equal(report.protectedColumnsUnchanged, true);

    // The source is never opened for writing; the copy is a separate file.
    assert.deepEqual(readFileSync(sourcePath), sourceBefore, "the source workbook is untouched");
    assert.equal(outputs.listForJob(JOB_ID).length, 1, "one verified output copy");
  } finally {
    fixture.cleanup();
  }
});

test("the real writer round-trips an empty string as a blank cell", async () => {
  const fixture = createTestLayout();
  try {
    const { stage, artifacts, sourcePath, fingerprint } = harness(fixture);
    const classification = writeClassification(artifacts);
    const written = await stage.write(
      contextFor("WRITTEN", [classification, writeShareUrl(artifacts)], fingerprint),
    );
    assert.equal(written.outcome, "SUCCESS");

    // Read the produced copy with openpyxl and confirm what a blank cell is.
    // This is the fact the whole failure turned on, stated directly.
    const outputPath = join(fixture.root, "output");
    const observed = execFileSync(
      PYTHON,
      [
        "-c",
        [
          "import sys, glob, json",
          "from openpyxl import load_workbook",
          "path = sorted(glob.glob(sys.argv[1] + '/**/*.xlsx', recursive=True))[-1]",
          "ws = load_workbook(path).active",
          "print(json.dumps({c: (ws[c].value if ws[c].value is not None else None) for c in ['F2','G2','H2','J2','K2','I2']}))",
        ].join("\n"),
        outputPath,
      ],
      { encoding: "utf8", env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" } },
    );
    const cells = JSON.parse(observed) as Record<string, string | number | null>;
    assert.equal(cells.G2, null, "an unwritten multi-value field is blank, never an empty string");
    assert.equal(cells.H2, null);
    assert.equal(cells.F2, "Y");

    assert.ok(readFileSync(sourcePath).length > 0, "the source is still readable and untouched");
  } finally {
    fixture.cleanup();
  }
});
