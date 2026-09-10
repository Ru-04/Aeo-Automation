import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { WorkbookStageExecutor } from "../src/application/stages/workbook-stage.js";
import {
  PROTECTED_WORKBOOK_COLUMNS,
  resolveWorkbookColumnLayout,
  STANDARD_WORKBOOK_LAYOUT,
  WorkbookLayoutError,
  WRITABLE_WORKBOOK_COLUMNS,
  type WorkbookHeaderMapping,
} from "../src/domain/workbook.js";
import { WorkbookGateway } from "../src/infrastructure/workbook-gateway.js";
import { WorkbookRowGuardReader } from "../src/infrastructure/workbook-row-guard-reader.js";
import { ArtifactRepository } from "../src/persistence/artifact-repository.js";
import { OutputRepository } from "../src/persistence/output-repository.js";
import type { ArtifactReference } from "../src/domain/artifacts.js";
import { createTestLayout, type TestLayout } from "./test-layout.js";
import { FakeWorkbookTools, STANDARD_MAPPING } from "./fake-workbook-tools.js";
import { EXECUTION_KEY, RUN_ID, SHEET, TARGET, stageContext } from "./post-capture-fixture.js";

/**
 * The live WRITE_PLAN_REJECTED, reproduced.
 *
 * A pilot ran to SHARE_URL and was then refused at WRITTEN. Everything before
 * that had already happened: the prompt was submitted, the answer classified,
 * the screenshot captured and uploaded. Only the workbook write was refused, and
 * the sanitized blocker said nothing more than that it had been.
 *
 * The cause was an assumption. The write path hard-coded the standard
 * workbook's column letters -- prompt at G, outputs at H/I/J/K/L/N -- and the
 * benchmark workbook keeps its prompt at B. So the projection hashed the
 * approved prompt and compared it against whatever column G happened to hold,
 * which was an empty output cell. The digests differed and the writer refused
 * the plan, correctly: it could not prove it was writing to the right row.
 *
 * The refusal was the system working. Had the guard passed, the run would have
 * written every value into the wrong column instead -- score into "Competitors",
 * citation into "Score" -- which is the failure this fixture also pins.
 */

/** The benchmark workbook's real layout, as `inspect_workbook.py` maps it. */
const LIVE_MAPPING: Readonly<Record<string, string>> = Object.freeze({
  row_id: "A",
  prompt: "B",
  platform: "C",
  model: "D",
  target_domain: "E",
  citation: "F",
  target_url: "G",
  other_providers: "H",
  screenshot: "I",
  score: "J",
  named_position: "K",
  status: "L",
  notes: "M",
  timestamp: "N",
  prompt_hash: "O",
});

function asMapping(columns: Readonly<Record<string, string>>): WorkbookHeaderMapping {
  return Object.fromEntries(
    Object.entries(columns).map(([logical, column]) => [logical, { column }]),
  );
}

/** Live cells for the protected columns of a row that has not been run yet. */
const LIVE_PROTECTED = Object.freeze({
  A: "row-1",
  B: "the approved prompt for this row",
  C: "ChatGPT",
  E: "example.invalid",
  L: null,
  N: null,
  O: null,
});
const LIVE_PROMPT = LIVE_PROTECTED.B;

const SOURCE_BYTES = Buffer.from("live-layout source workbook bytes");
const FINGERPRINT = createHash("sha256").update(SOURCE_BYTES).digest("hex");
const JOB_ID = "job-live-layout";
const WORKBOOK_ID = "workbook-live-layout";

interface Harness {
  readonly stage: WorkbookStageExecutor;
  readonly artifacts: ArtifactRepository;
  readonly outputs: OutputRepository;
  readonly sourcePath: string;
}

function harness(fixture: TestLayout, tools: FakeWorkbookTools): Harness {
  const artifacts = new ArtifactRepository(fixture.layout);
  const outputs = new OutputRepository(fixture.layout);
  const sourcePath = join(fixture.root, "input", "source.xlsx");
  writeFileSync(sourcePath, SOURCE_BYTES);
  return {
    stage: new WorkbookStageExecutor({
      artifacts,
      outputs,
      gateway: new WorkbookGateway(tools, "inspect_workbook.py", "update_workbook.py"),
      guards: new WorkbookRowGuardReader(tools, "read_row_guards.py"),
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
  };
}

function liveTools(overrides: Record<string, unknown> = {}): FakeWorkbookTools {
  return new FakeWorkbookTools({
    sourceFingerprint: FINGERPRINT,
    mapping: LIVE_MAPPING,
    protectedValues: LIVE_PROTECTED,
    promptCellValue: LIVE_PROMPT,
    ...overrides,
  });
}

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
      targetUrls: [`https://${TARGET}/services/`],
      score: 3,
      namedPosition: 1,
      competitors: [],
      answerClassificationStatus: "CLASSIFIED",
      reviewReasons: [],
    }),
  });
}

/** The scope the live plan was approved under. */
const LIVE_OUTPUT_FIELDS = [
  "citation",
  "target-urls",
  "competitors",
  "score",
  "named-position",
  "screencast-url",
] as const;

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

/* ------------------------------ the resolver ------------------------------ */

test("the standard workbook resolves to exactly the constants that describe it", () => {
  const layout = resolveWorkbookColumnLayout(asMapping(STANDARD_MAPPING));

  // If this drifts, the constants stop describing the workbook they are named
  // for, and every claim made about the standard layout becomes unfounded.
  assert.equal(layout.promptColumn, "G");
  assert.deepEqual([...layout.protectedColumns], [...PROTECTED_WORKBOOK_COLUMNS]);
  assert.deepEqual([...layout.writableColumns], [...WRITABLE_WORKBOOK_COLUMNS]);
  assert.deepEqual(layout.outputColumns, STANDARD_WORKBOOK_LAYOUT.outputColumns);
  assert.equal(layout.modelColumn, STANDARD_WORKBOOK_LAYOUT.modelColumn);
});

test("the benchmark workbook resolves to its own columns, not the standard ones", () => {
  const layout = resolveWorkbookColumnLayout(asMapping(LIVE_MAPPING));

  // The prompt is at B here. Guarding G -- an empty output cell -- is what
  // refused the live write.
  assert.equal(layout.promptColumn, "B");
  assert.notEqual(layout.promptColumn, STANDARD_WORKBOOK_LAYOUT.promptColumn);
  assert.deepEqual(layout.outputColumns, {
    citation: "F",
    "target-urls": "G",
    competitors: "H",
    screenshot: "I",
    "screencast-url": "I",
    score: "J",
    "named-position": "K",
  });
  assert.deepEqual([...layout.writableColumns], ["D", "F", "G", "H", "I", "J", "K", "M"]);
  // Identity columns, and every column the run does not fill.
  assert.deepEqual([...layout.protectedColumns], ["A", "B", "C", "E", "L", "N", "O"]);
  assert.ok(
    layout.protectedColumns.includes(layout.promptColumn),
    "the prompt column is never a write target",
  );
});

test("a sheet with no prompt column is refused rather than guessed at", () => {
  assert.throws(
    () => resolveWorkbookColumnLayout(asMapping({ citation: "F", platform: "C" })),
    (error: unknown) =>
      error instanceof WorkbookLayoutError && error.reason === "WORKBOOK_LAYOUT_NO_PROMPT_COLUMN",
  );
});

/* --------------------------- the live rejection --------------------------- */

test("the benchmark workbook's row writes, where the hard-coded layout refused it", async () => {
  const fixture = createTestLayout();
  try {
    const tools = liveTools();
    const { stage, artifacts, outputs, sourcePath } = harness(fixture, tools);
    const sourceBefore = readFileSync(sourcePath);

    const classification = writeClassification(artifacts);
    const shareUrl = writeShareUrl(artifacts);
    const written = await stage.write(
      stageContext("WRITTEN", [classification, shareUrl], {
        workbookFingerprint: FINGERPRINT,
        sheet: SHEET,
        exactPrompt: LIVE_PROMPT,
        outputFields: LIVE_OUTPUT_FIELDS,
      }),
    );

    assert.equal(
      written.outcome,
      "SUCCESS",
      written.outcome === "REVIEW_REQUIRED" ? written.blocker.safeMessage : "",
    );

    // Every value in the column this workbook actually keeps it in.
    assert.deepEqual(tools.writtenCells, {
      F: "Y",
      G: `https://${TARGET}/services/`,
      // No competitors means a blank cell, not an empty string: openpyxl stores
      // "" as blank and reads it back as null, so an update intending "" can
      // never verify. See tests/workbook-real-writer.test.ts.
      H: null,
      I: "https://app.screencast.com/example",
      J: 3,
      K: 1,
    });

    // The original is never opened for writing, and the copy is a new file.
    assert.deepEqual(readFileSync(sourcePath), sourceBefore, "the source workbook is untouched");
    assert.equal(
      createHash("sha256").update(readFileSync(sourcePath)).digest("hex"),
      FINGERPRINT,
      "the source still hashes to the approved fingerprint",
    );

    const writeArtifact = JSON.parse(String(written.artifact?.data)) as {
      outputId: string;
      sheet: string;
      row: number;
      intendedCells: Record<string, unknown>;
    };
    assert.equal(writeArtifact.sheet, SHEET);
    assert.deepEqual(
      Object.keys(writeArtifact.intendedCells).sort(),
      ["F3", "G3", "H3", "I3", "J3", "K3"],
      "the approved scope's columns for this workbook, and no others",
    );

    // Registration is what verification earns: an unverified copy is not an
    // output, so a refused read-back can never be downloaded.
    assert.equal(outputs.get(writeArtifact.outputId), undefined, "not registered before read-back");
    assert.equal(outputs.listForJob(JOB_ID).length, 0);

    const verified = await stage.verify(
      stageContext("VERIFIED", [classification, shareUrl, persist(artifacts, written.artifact!)], {
        workbookFingerprint: FINGERPRINT,
        sheet: SHEET,
        exactPrompt: LIVE_PROMPT,
        outputFields: LIVE_OUTPUT_FIELDS,
      }),
    );
    assert.equal(
      verified.outcome,
      "SUCCESS",
      verified.outcome === "REVIEW_REQUIRED" ? verified.blocker.safeMessage : "",
    );
    const report = JSON.parse(String(verified.artifact?.data)) as {
      verified: boolean;
      mismatches: unknown[];
      sourceFingerprintUnchanged: boolean;
      protectedColumnsUnchanged: boolean;
    };
    assert.equal(report.verified, true, "every intended cell read back as intended");
    assert.deepEqual(report.mismatches, []);
    assert.equal(report.sourceFingerprintUnchanged, true, "the source was not modified");
    assert.equal(report.protectedColumnsUnchanged, true, "no protected column was disturbed");
    assert.equal(outputs.listForJob(JOB_ID).length, 1, "exactly one verified output copy");
  } finally {
    fixture.cleanup();
  }
});

test("the approved prompt is hashed against the column that holds it, and never read from the sheet", async () => {
  const fixture = createTestLayout();
  try {
    const tools = liveTools();
    const { stage, artifacts } = harness(fixture, tools);

    await stage.write(
      stageContext("WRITTEN", [writeClassification(artifacts), writeShareUrl(artifacts)], {
        workbookFingerprint: FINGERPRINT,
        sheet: SHEET,
        exactPrompt: LIVE_PROMPT,
        outputFields: LIVE_OUTPUT_FIELDS,
      }),
    );

    // The guard reader is told which column holds the prompt and never asks for
    // it. Asking would copy prompt text out of the sheet and into a plan file.
    const guardCall = tools.calls.find((call) => call.script.includes("read_row_guards"));
    assert.ok(guardCall !== undefined, "the guard was read");
    const columns = (guardCall.args[guardCall.args.indexOf("--columns") + 1] ?? "").split(",");
    assert.ok(!columns.includes("B"), "the prompt column is never requested");
    assert.equal(guardCall.args[guardCall.args.indexOf("--prompt-column") + 1], "B");

    // And the projection hashed that column rather than a fixed one.
    const plan = tools.lastPlan;
    assert.ok(plan !== undefined, "a plan was projected");
    const expected = plan.guards.expected_cells;
    assert.deepEqual(Object.keys(expected[`${SHEET}!B3`] ?? {}), ["sha256"]);
    assert.equal(
      (expected[`${SHEET}!B3`] as { sha256: string }).sha256,
      createHash("sha256").update(LIVE_PROMPT).digest("hex"),
    );
    for (const [cell, value] of Object.entries(expected)) {
      assert.ok(
        cell === `${SHEET}!B3` || typeof value !== "object" || value === null,
        `${cell} must not be hashed; only the prompt column is`,
      );
    }
  } finally {
    fixture.cleanup();
  }
});

test("a write that reaches the wrong column is still refused", async () => {
  const fixture = createTestLayout();
  try {
    // The sheet's prompt cell says something else: the row moved, or was edited,
    // since approval. The digest comparison must still stop the write.
    const tools = liveTools({ promptCellValue: "a different question entirely" });
    const { stage, artifacts, outputs } = harness(fixture, tools);

    const written = await stage.write(
      stageContext("WRITTEN", [writeClassification(artifacts), writeShareUrl(artifacts)], {
        workbookFingerprint: FINGERPRINT,
        sheet: SHEET,
        exactPrompt: LIVE_PROMPT,
        outputFields: LIVE_OUTPUT_FIELDS,
      }),
    );

    assert.equal(written.outcome, "REVIEW_REQUIRED");
    assert.equal(
      written.outcome === "REVIEW_REQUIRED" && written.blocker.code,
      "WRITE_PLAN_REJECTED",
    );
    assert.deepEqual(tools.writtenCells, {}, "nothing was written");
    assert.equal(outputs.listForJob(JOB_ID).length, 0, "no output was registered");
  } finally {
    fixture.cleanup();
  }
});
