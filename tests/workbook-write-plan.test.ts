import assert from "node:assert/strict";
import test from "node:test";

import {
  WorkbookWritePlanBuilder,
  UNDEFINED_OUTPUT_RULES,
  type BuildWritePlanRequest,
} from "../src/application/workbook-write-plan-builder.js";
import {
  assertApprovedWritePlan,
  STANDARD_WORKBOOK_LAYOUT,
  workbookRowKey,
} from "../src/domain/workbook.js";
import {
  READABLE_PROTECTED_COLUMNS,
  WorkbookRowGuardReader,
} from "../src/infrastructure/workbook-row-guard-reader.js";
import type {
  PythonToolExecutor,
  PythonToolResult,
} from "../src/infrastructure/python-tool-runner.js";

const FINGERPRINT = "4c6775fb0bd3deadb6c4e7b041538933ddd3606a8d87956c9f630de59017f017";
const PROMPT = "Where can I get giclee prints made in Toronto?";

const rowGuard = {
  sheet: "Sheet1",
  row: 5,
  protectedValues: {
    A: "2026-08-01T00:00:00",
    B: "2026-08-17T00:00:00",
    C: "ChatGPT",
    E: "P2",
    F: "Discovery",
  },
} as const;

function request(overrides: Partial<BuildWritePlanRequest> = {}): BuildWritePlanRequest {
  return {
    sourceFingerprint: FINGERPRINT,
    sheet: "Sheet1",
    row: 5,
    outputFields: ["citation", "target-urls", "competitors", "screenshot"],
    layout: STANDARD_WORKBOOK_LAYOUT,
    outputs: {
      citation: "Y",
      targetUrls: ["https://totalimageworks.com/services/giclee"],
      competitors: ["Colour Systems", "Colourgenics"],
      screenshotFile: "chatgpt_row5.png",
      observedModel: "GPT-5.6 Sol",
    },
    rowGuard,
    exactPrompt: PROMPT,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Write-plan construction
// ---------------------------------------------------------------------------

test("an approved execution produces updates only in its scoped columns", () => {
  const result = new WorkbookWritePlanBuilder().build(request());
  assert.equal(result.status, "PLANNED");
  if (result.status !== "PLANNED") return;
  const cells = result.plan.updates.map((update) => update.cell);
  assert.deepEqual(cells, ["D5", "J5", "K5", "L5", "N5"]);
  assert.ok(
    cells.every((cell) => !/^[ABCEFG]/u.test(cell)),
    "no protected column may be written",
  );
});

test("multi-value output is newline joined, never semicolon or hyphen separated", () => {
  const result = new WorkbookWritePlanBuilder().build(request());
  assert.equal(result.status, "PLANNED");
  if (result.status !== "PLANNED") return;
  const competitors = result.plan.updates.find((update) => update.cell === "L5");
  assert.equal(competitors?.value, "Colour Systems\nColourgenics");
  assert.ok(!String(competitors?.value).includes(";"));
});

test("a value containing punctuation keeps it intact", () => {
  // Hyphens and semicolons inside a single value are data, not separators.
  const result = new WorkbookWritePlanBuilder().build(
    request({
      outputs: {
        citation: "Y",
        targetUrls: ["https://totalimageworks.com/fine-art; archival"],
        competitors: ["Smith-Jones Studio"],
        screenshotFile: "shot.png",
      },
    }),
  );
  assert.equal(result.status, "PLANNED");
  if (result.status !== "PLANNED") return;
  assert.equal(
    result.plan.updates.find((update) => update.cell === "K5")?.value,
    "https://totalimageworks.com/fine-art; archival",
  );
  assert.equal(
    result.plan.updates.find((update) => update.cell === "L5")?.value,
    "Smith-Jones Studio",
  );
});

test("the row guard carries the approved prompt rather than a second workbook read", () => {
  const result = new WorkbookWritePlanBuilder().build(request());
  assert.equal(result.status, "PLANNED");
  if (result.status !== "PLANNED") return;
  const guard = result.plan.rowGuards[0];
  assert.equal(guard?.protectedValues["G"], PROMPT);
  assert.equal(guard?.protectedValues["C"], "ChatGPT");
});

test("the produced plan satisfies the domain write guard against the live row", () => {
  const result = new WorkbookWritePlanBuilder().build(request());
  assert.equal(result.status, "PLANNED");
  if (result.status !== "PLANNED") return;
  const observed = {
    [workbookRowKey("Sheet1", 5)]: {
      ...rowGuard.protectedValues,
      G: PROMPT,
      D: "",
      J: "",
      K: "",
      L: "",
      N: "",
    },
  };
  assert.doesNotThrow(() => assertApprovedWritePlan(result.plan, observed));
});

test("a changed prompt since approval stops the write", () => {
  const result = new WorkbookWritePlanBuilder().build(request());
  assert.equal(result.status, "PLANNED");
  if (result.status !== "PLANNED") return;
  const observed = {
    [workbookRowKey("Sheet1", 5)]: { ...rowGuard.protectedValues, G: "an edited prompt", J: "" },
  };
  assert.throws(() => assertApprovedWritePlan(result.plan, observed), /ROW_IDENTITY_CHANGED/);
});

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

test("output fields whose rules are still undefined are rejected, never invented", () => {
  // Score, named position and screencast-url were all here until the operator
  // approved rules for them. The mechanism still has to hold for whatever is
  // added next, so it is asserted against the list rather than a fixed name.
  for (const field of UNDEFINED_OUTPUT_RULES) {
    const result = new WorkbookWritePlanBuilder().build(request({ outputFields: [field] }));
    assert.equal(result.status, "REJECTED", `${field} must not be writable`);
    if (result.status === "REJECTED") {
      assert.ok(result.reasons.some((reason) => reason.includes("OUTPUT_RULE_UNDEFINED")));
    }
  }
});

test("the Screencast share URL is written to column N, and only a real share URL is", () => {
  const shareUrl = "https://www.screencast.com/t/abc123XYZ";
  const planned = new WorkbookWritePlanBuilder().build(
    request({
      outputFields: ["screencast-url"],
      outputs: { citation: "Y", targetUrls: [], competitors: [], screencastUrl: shareUrl },
    }),
  );
  assert.equal(planned.status, "PLANNED");
  if (planned.status === "PLANNED") {
    const byCell = Object.fromEntries(planned.plan.updates.map((u) => [u.cell, u.value]));
    assert.equal(byCell["N5"], shareUrl);
  }

  // The column used to hold a local artifact path, so anything that is not an
  // HTTPS Screencast link must be refused rather than written where a reader
  // expects openable evidence.
  for (const bad of [
    "artifacts/user/main/run-x/evidence/abc/shot.png",
    "http://www.screencast.com/t/abc123XYZ",
    "https://example.com/t/abc123XYZ",
    "",
  ]) {
    const result = new WorkbookWritePlanBuilder().build(
      request({
        outputFields: ["screencast-url"],
        outputs: { citation: "Y", targetUrls: [], competitors: [], screencastUrl: bad },
      }),
    );
    assert.equal(result.status, "REJECTED", `${bad} must not be writable`);
    if (result.status === "REJECTED") {
      assert.ok(result.reasons.includes("SCREENCAST_URL_INVALID"));
    }
  }
});

test("the two evidence fields cannot both be written, because they share column N", () => {
  const result = new WorkbookWritePlanBuilder().build(
    request({
      outputFields: ["screenshot", "screencast-url"],
      outputs: {
        citation: "Y",
        targetUrls: [],
        competitors: [],
        screenshotFile: "artifacts/shot.png",
        screencastUrl: "https://www.screencast.com/t/abc123XYZ",
      },
    }),
  );
  assert.equal(result.status, "REJECTED");
  if (result.status === "REJECTED") {
    assert.ok(result.reasons.includes("CONFLICTING_EVIDENCE_FIELDS"));
  }
});

test("an approved score and named position are placed in columns H and I", () => {
  const result = new WorkbookWritePlanBuilder().build(
    request({
      outputFields: ["score", "named-position"],
      outputs: { citation: "Y", score: 3, namedPosition: 5, targetUrls: [], competitors: [] },
    }),
  );
  assert.equal(result.status, "PLANNED");
  if (result.status !== "PLANNED") return;
  const byCell = Object.fromEntries(result.plan.updates.map((u) => [u.cell, u.value]));
  assert.equal(byCell.H5, 3);
  assert.equal(byCell.I5, 5);
});

test("a score under review is never written as a number", () => {
  const result = new WorkbookWritePlanBuilder().build(
    request({
      outputFields: ["score"],
      outputs: { citation: "Y", score: null, targetUrls: [], competitors: [] },
    }),
  );
  assert.equal(result.status, "REJECTED");
  if (result.status === "REJECTED") {
    assert.ok(result.reasons.includes("SCORE_REVIEW_REQUIRED"));
  }
});

test("a blank named position is legitimate but an out-of-range one is refused", () => {
  // The target can be absent, or mentioned without being recommended.
  const blank = new WorkbookWritePlanBuilder().build(
    request({
      outputFields: ["named-position"],
      outputs: { citation: "Y", namedPosition: null, targetUrls: [], competitors: [] },
    }),
  );
  assert.equal(blank.status, "PLANNED");

  const invalid = new WorkbookWritePlanBuilder().build(
    request({
      outputFields: ["named-position"],
      outputs: { citation: "Y", namedPosition: 0, targetUrls: [], competitors: [] },
    }),
  );
  assert.equal(invalid.status, "REJECTED");
  if (invalid.status === "REJECTED") {
    assert.ok(invalid.reasons.includes("NAMED_POSITION_INVALID"));
  }
});

test("a citation review outcome is never written as Y or N", () => {
  const result = new WorkbookWritePlanBuilder().build(
    request({
      outputs: {
        citation: null,
        targetUrls: [],
        competitors: [],
        screenshotFile: "shot.png",
      },
    }),
  );
  assert.equal(result.status, "REJECTED");
  if (result.status === "REJECTED") assert.ok(result.reasons.includes("CITATION_REVIEW_REQUIRED"));
});

test("a screenshot output without evidence is rejected", () => {
  const result = new WorkbookWritePlanBuilder().build(
    request({ outputs: { citation: "N", targetUrls: [], competitors: [] } }),
  );
  assert.equal(result.status, "REJECTED");
  if (result.status === "REJECTED")
    assert.ok(result.reasons.includes("SCREENSHOT_EVIDENCE_MISSING"));
});

test("a guard for a different row is rejected", () => {
  const result = new WorkbookWritePlanBuilder().build(request({ row: 4 }));
  assert.equal(result.status, "REJECTED");
  if (result.status === "REJECTED") {
    assert.ok(result.reasons.includes("ROW_GUARD_DOES_NOT_MATCH_TARGET_ROW"));
  }
});

test("existing output is preserved unless replacement was approved", () => {
  const planned = new WorkbookWritePlanBuilder().build(request());
  assert.equal(planned.status, "PLANNED");
  if (planned.status !== "PLANNED") return;
  assert.ok(planned.plan.updates.every((update) => update.replaceNonEmpty === false));

  const observed = {
    [workbookRowKey("Sheet1", 5)]: { ...rowGuard.protectedValues, G: PROMPT, J: "Y" },
  };
  assert.throws(() => assertApprovedWritePlan(planned.plan, observed), /NON_EMPTY_OUTPUT/);
});

// ---------------------------------------------------------------------------
// Row-guard reader boundary
// ---------------------------------------------------------------------------

function reader(stdout: unknown, exitCode = 0): WorkbookRowGuardReader {
  const runner: PythonToolExecutor = {
    run<T>(): Promise<PythonToolResult<T>> {
      return Promise.resolve({ exitCode, stdout: stdout as T, stderr: "" });
    },
  };
  return new WorkbookRowGuardReader(runner, "read_row_guards.py");
}

test("the reader never requests the prompt column", () => {
  assert.ok(
    !READABLE_PROTECTED_COLUMNS.includes("G"),
    "column G must never be read from the sheet",
  );
  assert.deepEqual([...READABLE_PROTECTED_COLUMNS], ["A", "B", "C", "E", "F"]);
});

test("a fingerprint that changed since approval stops the read", async () => {
  const tool = reader({
    schema_version: "1.0.0",
    status: "OK",
    sha256: "b".repeat(64),
    sheet: "Sheet1",
    row_guards: [{ row: 5, values: rowGuard.protectedValues }],
  });
  await assert.rejects(
    tool.read("input/pilot1.xlsx", "Sheet1", [5], FINGERPRINT),
    /WORKBOOK_FINGERPRINT_CHANGED/,
  );
});

test("a missing protected column is a contract failure", async () => {
  const tool = reader({
    schema_version: "1.0.0",
    status: "OK",
    sha256: FINGERPRINT,
    sheet: "Sheet1",
    row_guards: [{ row: 5, values: { A: "x", B: "y", C: "ChatGPT", E: "P2" } }],
  });
  await assert.rejects(
    tool.read("input/pilot1.xlsx", "Sheet1", [5], FINGERPRINT),
    /ROW_GUARD_MISSING_COLUMN: F/,
  );
});

test("a row the caller did not ask for is rejected", async () => {
  const tool = reader({
    schema_version: "1.0.0",
    status: "OK",
    sha256: FINGERPRINT,
    sheet: "Sheet1",
    row_guards: [{ row: 9, values: rowGuard.protectedValues }],
  });
  await assert.rejects(
    tool.read("input/pilot1.xlsx", "Sheet1", [5], FINGERPRINT),
    /ROW_GUARD_UNEXPECTED_ROW: 9/,
  );
});

test("a successful read returns normalised guard values", async () => {
  const tool = reader({
    schema_version: "1.0.0",
    status: "OK",
    sha256: FINGERPRINT,
    sheet: "Sheet1",
    row_guards: [{ row: 5, values: { ...rowGuard.protectedValues, F: null } }],
  });
  const result = await tool.read("input/pilot1.xlsx", "Sheet1", [5], FINGERPRINT);
  assert.equal(result.fingerprint, FINGERPRINT);
  assert.equal(result.guards.length, 1);
  assert.equal(result.guards[0]?.protectedValues["C"], "ChatGPT");
  assert.equal(result.guards[0]?.protectedValues["F"], null);
});

test("a tool error surfaces rather than yielding empty guards", async () => {
  const tool = reader(
    { schema_version: "1.0.0", status: "ERROR", detail: "Sheet not found: Nope" },
    3,
  );
  await assert.rejects(
    tool.read("input/pilot1.xlsx", "Nope", [5], FINGERPRINT),
    /ROW_GUARD_READ_FAILED/,
  );
});

test("duplicate requested rows are rejected before the tool runs", async () => {
  const tool = reader({
    schema_version: "1.0.0",
    status: "OK",
    sha256: FINGERPRINT,
    row_guards: [],
  });
  await assert.rejects(
    tool.read("input/pilot1.xlsx", "Sheet1", [5, 5], FINGERPRINT),
    /ROW_GUARDS_DUPLICATE_ROW/,
  );
});
