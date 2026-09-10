import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  WorkbookStageExecutor,
  type ReadBackArtifact,
  type WorkbookWriteArtifact,
} from "../src/application/stages/workbook-stage.js";
import type { ArtifactReference } from "../src/domain/artifacts.js";
import { WorkbookGateway } from "../src/infrastructure/workbook-gateway.js";
import { WorkbookRowGuardReader } from "../src/infrastructure/workbook-row-guard-reader.js";
import { ArtifactRepository } from "../src/persistence/artifact-repository.js";
import { OutputRepository } from "../src/persistence/output-repository.js";
import { createTestLayout, type TestLayout } from "./test-layout.js";
import { FakeWorkbookTools } from "./fake-workbook-tools.js";
import {
  EXECUTION_KEY,
  PROMPT,
  RUN_ID,
  SHEET,
  TARGET,
  stageContext,
} from "./post-capture-fixture.js";

/**
 * The fingerprint is the source file's real digest, not an invented constant.
 *
 * VERIFIED re-hashes the source on disk to prove it is still byte-identical, so
 * a fixture whose declared fingerprint disagrees with its bytes fails that check
 * for the right reason -- as this one did until it was made consistent.
 */
const SOURCE_BYTES = Buffer.from("source workbook bytes");
const FINGERPRINT = createHash("sha256").update(SOURCE_BYTES).digest("hex");
const JOB_ID = "job-post-capture";
const WORKBOOK_ID = "workbook-post-capture";

interface Harness {
  readonly stage: WorkbookStageExecutor;
  readonly artifacts: ArtifactRepository;
  readonly outputs: OutputRepository;
  readonly tools: FakeWorkbookTools;
  readonly sourcePath: string;
}

function harness(fixture: TestLayout, tools: FakeWorkbookTools): Harness {
  const artifacts = new ArtifactRepository(fixture.layout);
  const outputs = new OutputRepository(fixture.layout);
  const sourcePath = join(fixture.root, "input", "source.xlsx");
  writeFileSync(sourcePath, SOURCE_BYTES);
  const stage = new WorkbookStageExecutor({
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
  });
  return { stage, artifacts, outputs, tools, sourcePath };
}

function writeClassification(
  artifacts: ArtifactRepository,
  overrides: Record<string, unknown> = {},
): ArtifactReference {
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
      score: null,
      namedPosition: null,
      competitors: [],
      answerClassificationStatus: "NOT_ATTEMPTED",
      reviewReasons: [],
      ...overrides,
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

test("an approved execution writes a new copy and verifies it cell by cell", async () => {
  const fixture = createTestLayout();
  try {
    const tools = new FakeWorkbookTools({ sourceFingerprint: FINGERPRINT, promptCellValue: PROMPT });
    const { stage, artifacts, outputs } = harness(fixture, tools);
    const classification = writeClassification(artifacts);

    const written = await stage.write(
      stageContext("WRITTEN", [classification], { workbookFingerprint: FINGERPRINT }),
    );
    assert.equal(written.outcome, "SUCCESS");
    const writeArtifact = JSON.parse(String(written.artifact?.data)) as WorkbookWriteArtifact;
    assert.equal(writeArtifact.sheet, SHEET);
    assert.equal(writeArtifact.row, 3);
    // Only the approved scope's columns: J (citation) and K (target URLs).
    assert.deepEqual(Object.keys(writeArtifact.intendedCells).sort(), ["J3", "K3"]);
    assert.equal(writeArtifact.intendedCells.J3, "Y");

    // Not registered yet: registration is what verification earns.
    assert.equal(outputs.get(writeArtifact.outputId), undefined);

    const writeRef = persist(artifacts, written.artifact!);
    const verified = await stage.verify(
      stageContext("VERIFIED", [classification, writeRef], { workbookFingerprint: FINGERPRINT }),
    );
    assert.equal(verified.outcome, "SUCCESS");
    const report = JSON.parse(String(verified.artifact?.data)) as ReadBackArtifact;
    assert.equal(report.verified, true);
    assert.deepEqual(report.mismatches, []);
    assert.equal(report.sourceFingerprintUnchanged, true);
    assert.equal(report.protectedColumnsUnchanged, true);

    // Registered only now, and owned by this job.
    const record = outputs.get(writeArtifact.outputId);
    assert.equal(record?.jobId, JOB_ID);
    assert.equal(record?.workbookId, WORKBOOK_ID);
    assert.equal(record?.displayName, "benchmark - completed.xlsx");
    assert.equal(outputs.read(writeArtifact.outputId, JOB_ID).record.outputId, record?.outputId);
  } finally {
    fixture.cleanup();
  }
});

test("a workbook that changed after approval stops the write with nothing written", async () => {
  const fixture = createTestLayout();
  try {
    const tools = new FakeWorkbookTools({
      sourceFingerprint: FINGERPRINT,
      fingerprintAfterChange: "e".repeat(64),
    });
    const { stage, artifacts } = harness(fixture, tools);
    const classification = writeClassification(artifacts);
    tools.simulateSourceChange();

    const written = await stage.write(
      stageContext("WRITTEN", [classification], { workbookFingerprint: FINGERPRINT }),
    );
    assert.equal(written.outcome, "REVIEW_REQUIRED");
    assert.equal(
      written.outcome === "REVIEW_REQUIRED" && written.blocker.code,
      "WRITE_PLAN_REJECTED",
    );
    assert.equal(tools.updateCalls, 0, "the writer was never invoked");
  } finally {
    fixture.cleanup();
  }
});

test("a stale row guard stops the write rather than writing positionally", async () => {
  const fixture = createTestLayout();
  try {
    // The guard the plan carries is read from the source, but the row has since
    // changed platform. The writer compares expected_cells against the live row
    // and refuses, which is what stops a positional write.
    const tools = new FakeWorkbookTools({ sourceFingerprint: FINGERPRINT, promptCellValue: PROMPT });
    const { stage, artifacts, outputs } = harness(fixture, tools);
    const classification = writeClassification(artifacts);
    tools.mutateRowAfterGuardRead({ C: "Perplexity" });

    const written = await stage.write(
      stageContext("WRITTEN", [classification], { workbookFingerprint: FINGERPRINT }),
    );
    assert.equal(written.outcome, "REVIEW_REQUIRED");
    assert.equal(
      written.outcome === "REVIEW_REQUIRED" && written.blocker.code,
      "WRITE_PLAN_REJECTED",
    );
    assert.equal(outputs.listForJob(JOB_ID).length, 0, "no output was produced");
  } finally {
    fixture.cleanup();
  }
});

test("a plan the writer refuses leaves nothing written and no output registered", async () => {
  const fixture = createTestLayout();
  try {
    const tools = new FakeWorkbookTools({ sourceFingerprint: FINGERPRINT, rejectPlan: true });
    const { stage, artifacts, outputs } = harness(fixture, tools);
    const classification = writeClassification(artifacts);

    const written = await stage.write(
      stageContext("WRITTEN", [classification], { workbookFingerprint: FINGERPRINT }),
    );
    assert.equal(written.outcome, "REVIEW_REQUIRED");
    assert.equal(
      written.outcome === "REVIEW_REQUIRED" && written.blocker.code,
      "WRITE_PLAN_REJECTED",
    );
    assert.equal(outputs.listForJob(JOB_ID).length, 0);
  } finally {
    fixture.cleanup();
  }
});

test("a citation under review is never written as Y or N", async () => {
  const fixture = createTestLayout();
  try {
    const tools = new FakeWorkbookTools({ sourceFingerprint: FINGERPRINT, promptCellValue: PROMPT });
    const { stage, artifacts } = harness(fixture, tools);
    const classification = writeClassification(artifacts, {
      citation: null,
      citationStatus: "EXTRACTION_REVIEW",
    });

    const written = await stage.write(
      stageContext("WRITTEN", [classification], { workbookFingerprint: FINGERPRINT }),
    );
    assert.equal(written.outcome, "REVIEW_REQUIRED");
    assert.equal(
      written.outcome === "REVIEW_REQUIRED" && written.blocker.code,
      "WRITE_PLAN_REJECTED",
    );
    assert.equal(tools.updateCalls, 0);
  } finally {
    fixture.cleanup();
  }
});

test("a read-back mismatch is a typed failure and never registers the output", async () => {
  const fixture = createTestLayout();
  try {
    const tools = new FakeWorkbookTools({
      sourceFingerprint: FINGERPRINT,
      promptCellValue: PROMPT,
      // The copy reads back a different citation than was intended.
      readBackOverrides: { J: "N" },
    });
    const { stage, artifacts, outputs } = harness(fixture, tools);
    const classification = writeClassification(artifacts);

    const written = await stage.write(
      stageContext("WRITTEN", [classification], { workbookFingerprint: FINGERPRINT }),
    );
    const writeRef = persist(artifacts, written.artifact!);
    const verified = await stage.verify(
      stageContext("VERIFIED", [classification, writeRef], { workbookFingerprint: FINGERPRINT }),
    );

    assert.equal(verified.outcome, "REVIEW_REQUIRED");
    assert.equal(
      verified.outcome === "REVIEW_REQUIRED" && verified.blocker.code,
      "WRITE_VALIDATION_FAILED",
    );
    const report = JSON.parse(String(verified.artifact?.data)) as ReadBackArtifact;
    assert.equal(report.verified, false);
    assert.equal(report.mismatches.length, 1);
    assert.equal(report.mismatches[0]?.cell, "J3");
    assert.equal(report.mismatches[0]?.intended, "Y");
    assert.equal(report.mismatches[0]?.observed, "N");

    const writeArtifact = JSON.parse(String(written.artifact?.data)) as WorkbookWriteArtifact;
    assert.equal(
      outputs.get(writeArtifact.outputId),
      undefined,
      "an unverified copy must never be reachable as a result",
    );
  } finally {
    fixture.cleanup();
  }
});

test("a protected column disturbed in the copy fails verification", async () => {
  const fixture = createTestLayout();
  try {
    const tools = new FakeWorkbookTools({
      sourceFingerprint: FINGERPRINT,
      promptCellValue: PROMPT,
      outputProtectedOverrides: { C: "Gemini" },
    });
    const { stage, artifacts, outputs } = harness(fixture, tools);
    const classification = writeClassification(artifacts);

    const written = await stage.write(
      stageContext("WRITTEN", [classification], { workbookFingerprint: FINGERPRINT }),
    );
    const writeRef = persist(artifacts, written.artifact!);
    const verified = await stage.verify(
      stageContext("VERIFIED", [classification, writeRef], { workbookFingerprint: FINGERPRINT }),
    );

    assert.equal(verified.outcome, "REVIEW_REQUIRED");
    const report = JSON.parse(String(verified.artifact?.data)) as ReadBackArtifact;
    assert.equal(report.protectedColumnsUnchanged, false);
    assert.equal(outputs.listForJob(JOB_ID).length, 0);
  } finally {
    fixture.cleanup();
  }
});

test("a source workbook modified after the write fails verification", async () => {
  const fixture = createTestLayout();
  try {
    const tools = new FakeWorkbookTools({ sourceFingerprint: FINGERPRINT, promptCellValue: PROMPT });
    const { stage, artifacts, sourcePath, outputs } = harness(fixture, tools);
    const classification = writeClassification(artifacts);

    const written = await stage.write(
      stageContext("WRITTEN", [classification], { workbookFingerprint: FINGERPRINT }),
    );
    const writeRef = persist(artifacts, written.artifact!);
    // The recorded fingerprint describes the approved source; the file on disk
    // is what verification hashes, so a change here must be caught.
    writeFileSync(sourcePath, Buffer.from("tampered source"));

    const verified = await stage.verify(
      stageContext("VERIFIED", [classification, writeRef], { workbookFingerprint: FINGERPRINT }),
    );
    assert.equal(verified.outcome, "REVIEW_REQUIRED");
    const report = JSON.parse(String(verified.artifact?.data)) as ReadBackArtifact;
    assert.equal(report.sourceFingerprintUnchanged, false);
    assert.equal(outputs.listForJob(JOB_ID).length, 0);
  } finally {
    fixture.cleanup();
  }
});

test("WRITTEN refuses to run without this execution's classification", async () => {
  const fixture = createTestLayout();
  try {
    const tools = new FakeWorkbookTools({ sourceFingerprint: FINGERPRINT, promptCellValue: PROMPT });
    const { stage, artifacts } = harness(fixture, tools);
    // A classification belonging to a different execution must not be adopted.
    const foreign = artifacts.write({
      runId: RUN_ID,
      kind: "classification",
      logicalName: `${"9".repeat(64)}-classification.json`,
      contentType: "application/json",
      data: JSON.stringify({ citation: "Y", targetUrls: [], competitors: [] }),
    });

    const written = await stage.write(
      stageContext("WRITTEN", [foreign], { workbookFingerprint: FINGERPRINT }),
    );
    assert.equal(written.outcome, "REVIEW_REQUIRED");
    assert.equal(
      written.outcome === "REVIEW_REQUIRED" && written.blocker.code,
      "MISSING_DURABLE_ARTIFACT",
    );
    assert.equal(tools.updateCalls, 0);
  } finally {
    fixture.cleanup();
  }
});

test("a scope requiring a share URL will not write without one", async () => {
  const fixture = createTestLayout();
  try {
    const tools = new FakeWorkbookTools({ sourceFingerprint: FINGERPRINT, promptCellValue: PROMPT });
    const { stage, artifacts } = harness(fixture, tools);
    const classification = writeClassification(artifacts);

    const written = await stage.write(
      stageContext("WRITTEN", [classification], {
        workbookFingerprint: FINGERPRINT,
        outputFields: ["citation", "target-urls", "screencast-url"],
      }),
    );
    assert.equal(written.outcome, "REVIEW_REQUIRED");
    assert.equal(
      written.outcome === "REVIEW_REQUIRED" && written.blocker.code,
      "MISSING_DURABLE_ARTIFACT",
    );
    assert.equal(tools.updateCalls, 0);
  } finally {
    fixture.cleanup();
  }
});
