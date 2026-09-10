import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  WorkbookRowPlanner,
  type ApprovedPlanningConfiguration,
} from "../src/application/workbook-row-planner.js";
import {
  assertApprovedWritePlan,
  assertStandardWorkbookHeaders,
  serializeWorkbookValues,
  STANDARD_WORKBOOK_HEADERS,
  type WorkbookWritePlan,
} from "../src/domain/workbook.js";
import { WorkbookGateway } from "../src/infrastructure/workbook-gateway.js";
import type {
  PythonToolExecutor,
  PythonToolResult,
} from "../src/infrastructure/python-tool-runner.js";

const FINGERPRINT = "a".repeat(64);
const blank = { D: "", H: "", I: "", J: "", K: "", L: "", M: "", N: "" };

function configuration(
  overrides: Partial<ApprovedPlanningConfiguration> = {},
): ApprovedPlanningConfiguration {
  return {
    targetHostname: "totalimageworks.com",
    sheet: "Sheet1",
    outputFields: ["citation", "target-urls", "competitors", "screenshot"],
    platforms: {
      chatgpt: { profileId: "chatgpt-profile", model: "approved" },
      gemini: { profileId: "gemini-profile", model: "approved" },
      perplexity: { profileId: "perplexity-profile", model: "Model", mode: "Search" },
    },
    ...overrides,
  };
}

function row(number: number, engine: string, promptId: string, prompt: string) {
  return {
    row: number,
    engine,
    promptId,
    promptType: "Discovery",
    exactPrompt: prompt,
    existingOutputs: blank,
  };
}

test("standard workbook mapping is exact and multiline values use newlines", () => {
  assert.doesNotThrow(() => assertStandardWorkbookHeaders(STANDARD_WORKBOOK_HEADERS));
  assert.throws(() =>
    assertStandardWorkbookHeaders([...STANDARD_WORKBOOK_HEADERS.slice(0, 13), "Other"]),
  );
  assert.equal(
    serializeWorkbookValues(["One — one.example", "Two — two.example"]),
    "One — one.example\nTwo — two.example",
  );
});

// ---------------------------------------------------------------------------
// Planner configuration: no client-specific defaults
// ---------------------------------------------------------------------------

test("two clients with different targets and sheets produce distinct plans", () => {
  const planner = new WorkbookRowPlanner();
  const rows = [row(3, "Gemini", "P1", "Same prompt")];

  const first = planner.plan(FINGERPRINT, rows, configuration());
  const second = planner.plan(
    FINGERPRINT,
    rows,
    configuration({ targetHostname: "example-studio.ca", sheet: "Client B Prompts" }),
  );

  assert.equal(first.status, "PLANNED");
  assert.equal(second.status, "PLANNED");
  if (first.status !== "PLANNED" || second.status !== "PLANNED") return;
  const a = first.rows[0];
  const b = second.rows[0];
  assert.equal(a?.status, "PLANNED");
  assert.equal(b?.status, "PLANNED");
  if (a?.status !== "PLANNED" || b?.status !== "PLANNED") return;

  assert.equal(a.execution.targetHostname, "totalimageworks.com");
  assert.equal(b.execution.targetHostname, "example-studio.ca");
  assert.equal(a.execution.sheet, "Sheet1");
  assert.equal(b.execution.sheet, "Client B Prompts");
  // The sheet participates in execution identity, so the same row on a
  // different sheet must not collide with the first client's execution.
  assert.notEqual(a.execution.executionKey, b.execution.executionKey);
});

test("a missing target hostname is a configuration error, never a default", () => {
  const result = new WorkbookRowPlanner().plan(
    FINGERPRINT,
    [row(3, "Gemini", "P1", "Prompt")],
    configuration({ targetHostname: "  " }),
  );
  assert.equal(result.status, "CONFIGURATION_ERROR");
  if (result.status === "CONFIGURATION_ERROR") {
    assert.ok(result.reasons.includes("TARGET_HOSTNAME_REQUIRED"));
  }
});

test("a missing sheet or empty output-field set is a configuration error", () => {
  const noSheet = new WorkbookRowPlanner().plan(FINGERPRINT, [], configuration({ sheet: "" }));
  assert.equal(noSheet.status, "CONFIGURATION_ERROR");
  if (noSheet.status === "CONFIGURATION_ERROR")
    assert.ok(noSheet.reasons.includes("SHEET_REQUIRED"));

  const noFields = new WorkbookRowPlanner().plan(
    FINGERPRINT,
    [],
    configuration({ outputFields: [] }),
  );
  assert.equal(noFields.status, "CONFIGURATION_ERROR");
  if (noFields.status === "CONFIGURATION_ERROR") {
    assert.ok(noFields.reasons.includes("OUTPUT_FIELDS_REQUIRED"));
  }
});

test("a malformed target hostname is rejected before any row is planned", () => {
  const result = new WorkbookRowPlanner().plan(
    FINGERPRINT,
    [row(3, "Gemini", "P1", "Prompt")],
    configuration({ targetHostname: "https://totalimageworks.com/services" }),
  );
  assert.equal(result.status, "CONFIGURATION_ERROR");
});

test("a row naming a platform the plan did not approve needs mapping", () => {
  const result = new WorkbookRowPlanner().plan(
    FINGERPRINT,
    [row(3, "Gemini", "P1", "Prompt")],
    configuration({ platforms: { chatgpt: { profileId: "chatgpt-profile", model: "approved" } } }),
  );
  assert.equal(result.status, "PLANNED");
  if (result.status !== "PLANNED") return;
  assert.equal(result.rows[0]?.status, "NEEDS_MAPPING");
});

test("row planner executes only Column C platform and permits cross-platform prompt reuse", () => {
  const result = new WorkbookRowPlanner().plan(
    FINGERPRINT,
    [
      row(3, "Gemini", "P1", "Same prompt"),
      row(4, "Perplexity", "P1", "Same prompt"),
      row(5, "Gemini", "P2", "Same prompt"),
    ],
    configuration(),
  );
  assert.equal(result.status, "PLANNED");
  if (result.status !== "PLANNED") return;
  assert.equal(result.rows[0]?.status, "PLANNED");
  assert.equal(result.rows[1]?.status, "PLANNED");
  assert.equal(result.rows[2]?.status, "NEEDS_REVIEW");
  const first = result.rows[0];
  if (first?.status === "PLANNED") assert.equal(first.execution.profileId, "gemini-profile");
});

test("a partially populated row is still planned rather than skipped as complete", () => {
  const result = new WorkbookRowPlanner().plan(
    FINGERPRINT,
    [
      {
        ...row(3, "Gemini", "P1", "Prompt"),
        // Only the model column carries a prior value; the run has not happened.
        existingOutputs: { ...blank, D: "Gemini Flash" },
      },
    ],
    configuration(),
  );
  assert.equal(result.status, "PLANNED");
  if (result.status !== "PLANNED") return;
  assert.equal(result.rows[0]?.status, "PLANNED");
});

test("a fully populated row is skipped as already completed", () => {
  const filled = Object.fromEntries(Object.keys(blank).map((column) => [column, "done"]));
  const result = new WorkbookRowPlanner().plan(
    FINGERPRINT,
    [{ ...row(3, "Gemini", "P1", "Prompt"), existingOutputs: filled }],
    configuration(),
  );
  assert.equal(result.status, "PLANNED");
  if (result.status !== "PLANNED") return;
  assert.equal(result.rows[0]?.status, "SKIPPED_ALREADY_COMPLETED");
});

// ---------------------------------------------------------------------------
// Write guards: every row carries its own identity
// ---------------------------------------------------------------------------

const guardValues = { A: "Aug", B: null, C: "Gemini", E: "P1", F: "Discovery", G: "Prompt" };

function multiRowPlan(): WorkbookWritePlan {
  return {
    schemaVersion: "1",
    sourceFingerprint: FINGERPRINT,
    promptColumn: "G",
    protectedColumns: ["A", "B", "C", "E", "F", "G"],
    writableColumns: ["D", "H", "I", "J", "K", "L", "M", "N"],
    rowGuards: [
      { sheet: "Sheet1", row: 3, protectedValues: guardValues },
      {
        sheet: "Sheet1",
        row: 4,
        protectedValues: { ...guardValues, C: "Perplexity", G: "Second prompt" },
      },
    ],
    updates: [
      { sheet: "Sheet1", cell: "J3", value: "N", replaceNonEmpty: false },
      { sheet: "Sheet1", cell: "J4", value: "Y", replaceNonEmpty: false },
    ],
  };
}

function observed(): Record<string, Record<string, string | number | null>> {
  return {
    "Sheet1!3": { ...guardValues, J: "" },
    "Sheet1!4": { ...guardValues, C: "Perplexity", G: "Second prompt", J: "" },
  };
}

test("write plans protect inputs and require approval to replace output", () => {
  const plan = multiRowPlan();
  assert.doesNotThrow(() => assertApprovedWritePlan(plan, observed()));

  const populated = observed();
  populated["Sheet1!3"]!.J = "Y";
  assert.throws(() => assertApprovedWritePlan(plan, populated), /NON_EMPTY_OUTPUT/);
});

test("a row 3 and row 4 update validates both rows independently", () => {
  const plan = multiRowPlan();
  const changedSecondRow = observed();
  // Row 3 is untouched; only row 4's prompt changed since approval.
  changedSecondRow["Sheet1!4"]!.G = "Prompt was edited after approval";
  assert.throws(() => assertApprovedWritePlan(plan, changedSecondRow), /ROW_IDENTITY_CHANGED/);
});

test("a row that moved since approval stops the write", () => {
  const plan = multiRowPlan();
  const moved = observed();
  delete moved["Sheet1!4"];
  assert.throws(() => assertApprovedWritePlan(plan, moved), /ROW_IDENTITY_CHANGED/);
});

test("an update targeting an unguarded row is rejected", () => {
  const plan: WorkbookWritePlan = {
    ...multiRowPlan(),
    updates: [
      { sheet: "Sheet1", cell: "J3", value: "N", replaceNonEmpty: false },
      { sheet: "Sheet1", cell: "J9", value: "Y", replaceNonEmpty: false },
    ],
  };
  assert.throws(() => assertApprovedWritePlan(plan, observed()), /WRITE_PLAN_REJECTED/);
});

test("a protected column can never appear as an update target", () => {
  const plan: WorkbookWritePlan = {
    ...multiRowPlan(),
    updates: [{ sheet: "Sheet1", cell: "G3", value: "rewritten", replaceNonEmpty: true }],
  };
  assert.throws(() => assertApprovedWritePlan(plan, observed()), /WRITE_PLAN_REJECTED/);
});

test("python guards cover every approved row and hash the prompt column", () => {
  const gateway = new WorkbookGateway({} as PythonToolExecutor, "inspect.py", "update.py");
  const projected = gateway.toPythonPlan(multiRowPlan()) as {
    guards: { expected_cells: Record<string, unknown> };
  };
  const cells = Object.keys(projected.guards.expected_cells);
  // Both rows are guarded, not just the row of the first update.
  assert.ok(cells.includes("Sheet1!A3"), "row 3 guard missing");
  assert.ok(cells.includes("Sheet1!A4"), "row 4 guard missing");
  assert.ok(cells.includes("Sheet1!G3") && cells.includes("Sheet1!G4"));
  assert.deepEqual(projected.guards.expected_cells["Sheet1!G3"], {
    sha256: createHash("sha256").update("Prompt").digest("hex"),
  });
  assert.deepEqual(projected.guards.expected_cells["Sheet1!G4"], {
    sha256: createHash("sha256").update("Second prompt").digest("hex"),
  });
});

test("python plan projection rejects an update outside the approved rows", () => {
  const gateway = new WorkbookGateway({} as PythonToolExecutor, "inspect.py", "update.py");
  const plan: WorkbookWritePlan = {
    ...multiRowPlan(),
    updates: [{ sheet: "Sheet1", cell: "J7", value: "Y", replaceNonEmpty: false }],
  };
  assert.throws(() => gateway.toPythonPlan(plan), /WRITE_PLAN_REJECTED/);
});

test("gateway uses a staging workbook and promotes only verified output", async () => {
  const directory = mkdtempSync(join(tmpdir(), "workbook-gateway-"));
  const input = join(directory, "in.xlsx");
  const output = join(directory, "out.xlsx");
  const plan = join(directory, "plan.json");
  writeFileSync(input, "source");
  writeFileSync(plan, "{}");
  const verifiedHash = createHash("sha256").update("verified").digest("hex");
  const runner: PythonToolExecutor = {
    run<T>(_script: string, args: readonly string[]): Promise<PythonToolResult<T>> {
      if (args.length === 1)
        return Promise.resolve({
          exitCode: 0,
          stdout: { schema_version: "1.2.0", sha256: "a".repeat(64) } as T,
          stderr: "",
        });
      const staging = args[3]!;
      writeFileSync(staging, "verified");
      return Promise.resolve({
        exitCode: 0,
        stdout: {
          schema_version: "1.2.0",
          status: "WRITE_VERIFIED",
          output_sha256: verifiedHash,
        } as T,
        stderr: "",
      });
    },
  };
  await new WorkbookGateway(runner, "inspect.py", "update.py").writeCopy(
    input,
    output,
    plan,
    "a".repeat(64),
  );
  assert.equal(readFileSync(output, "utf8"), "verified");
});
