import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { STANDARD_WORKBOOK_LAYOUT } from "../src/domain/workbook.js";

import { WorkbookRowPlanner } from "../src/application/workbook-row-planner.js";
import {
  reconcileExecution,
  type ExecutionCompatibilityRecord,
} from "../src/domain/execution-compatibility.js";
import {
  deriveExecutionKey,
  ExecutionIdentityError,
  promptDigest,
  type ExecutionIdentity,
} from "../src/domain/execution-key.js";
import { ExecutionCompatibilityRepository } from "../src/persistence/execution-compatibility-repository.js";

const FINGERPRINT = "4c6775fb0bd3deadb6c4e7b041538933ddd3606a8d87956c9f630de59017f017";
const PROMPT = "Where can I get giclee prints made in Toronto?";
const PROMPT_SHA256 = createHash("sha256").update(PROMPT, "utf8").digest("hex");

function identity(overrides: Partial<ExecutionIdentity> = {}): ExecutionIdentity {
  return {
    workbookFingerprint: FINGERPRINT,
    sheet: "Sheet1",
    row: 5,
    platform: "chatgpt",
    promptSha256: PROMPT_SHA256,
    ...overrides,
  };
}

function planned(
  prompt: string,
  engine = "ChatGPT",
  row = 5,
): { executionKey: string; promptSha256: string } {
  const result = new WorkbookRowPlanner().plan(
    FINGERPRINT,
    [
      {
        row,
        engine,
        promptId: "P2",
        promptType: "Discovery",
        exactPrompt: prompt,
        existingOutputs: { D: "", H: "", I: "", J: "", K: "", L: "", M: "", N: "" },
      },
    ],
    {
      targetHostname: "totalimageworks.com",
      sheet: "Sheet1",
      outputFields: ["citation"],
      platforms: {
        chatgpt: { profileId: "chatgpt-user-profile", model: "NOT_PINNED" },
        gemini: { profileId: "gemini-user-profile", model: "NOT_PINNED" },
        perplexity: { profileId: "perplexity-profile", model: "NOT_PINNED" },
      },
    },
  );
  assert.equal(result.status, "PLANNED");
  const first = result.status === "PLANNED" ? result.rows[0] : undefined;
  assert.equal(first?.status, "PLANNED");
  if (first?.status !== "PLANNED") throw new Error("unreachable");
  return { executionKey: first.execution.executionKey, promptSha256: first.execution.promptSha256 };
}

test("the same row, prompt and platform derive one key everywhere", () => {
  // The planner holds prompt text; preparation holds only a digest. Both must
  // land on the same key, which is what the placeholder defect broke.
  const fromPlanner = planned(PROMPT);
  const fromDigestOnly = deriveExecutionKey(identity());

  assert.equal(fromPlanner.promptSha256, PROMPT_SHA256);
  assert.equal(fromPlanner.executionKey, fromDigestOnly);
  // Deriving twice is stable.
  assert.equal(deriveExecutionKey(identity()), fromDigestOnly);
});

test("different platforms on the same row derive different keys", () => {
  const chatgpt = deriveExecutionKey(identity({ platform: "chatgpt" }));
  const gemini = deriveExecutionKey(identity({ platform: "gemini" }));
  const perplexity = deriveExecutionKey(identity({ platform: "perplexity" }));
  assert.equal(new Set([chatgpt, gemini, perplexity]).size, 3);
});

test("a changed prompt derives a different key", () => {
  const original = planned(PROMPT).executionKey;
  const edited = planned(`${PROMPT} `).executionKey;
  assert.notEqual(original, edited);
});

test("a changed row or workbook derives a different key", () => {
  assert.notEqual(deriveExecutionKey(identity()), deriveExecutionKey(identity({ row: 6 })));
  assert.notEqual(
    deriveExecutionKey(identity()),
    deriveExecutionKey(identity({ workbookFingerprint: "b".repeat(64) })),
  );
});

test("a sha256 placeholder can never influence key generation", () => {
  const placeholder = `sha256:${PROMPT_SHA256}`;
  // Hashing the placeholder as prompt text is what produced a key for a prompt
  // that does not exist. It is refused rather than silently hashed.
  assert.throws(
    () => promptDigest(placeholder),
    (error: unknown) =>
      error instanceof ExecutionIdentityError && error.code === "PROMPT_PLACEHOLDER_REJECTED",
  );
  // And the planner surfaces it as an invalid row rather than planning it.
  const result = new WorkbookRowPlanner().plan(
    FINGERPRINT,
    [
      {
        row: 5,
        engine: "ChatGPT",
        promptId: "P2",
        promptType: "Discovery",
        exactPrompt: placeholder,
        existingOutputs: { J: "" },
      },
    ],
    {
      targetHostname: "totalimageworks.com",
      sheet: "Sheet1",
      outputFields: ["citation"],
      platforms: { chatgpt: { profileId: "chatgpt-user-profile", model: "NOT_PINNED" } },
    },
  );
  const first = result.status === "PLANNED" ? result.rows[0] : undefined;
  assert.equal(first?.status, "INVALID_ROW");
  assert.equal(first?.status === "INVALID_ROW" ? first.reason : "", "PROMPT_PLACEHOLDER_REJECTED");
});

test("a digest that is not a real SHA-256 is refused as an identity", () => {
  assert.throws(
    () => deriveExecutionKey(identity({ promptSha256: `sha256:${PROMPT_SHA256}` })),
    (error: unknown) =>
      error instanceof ExecutionIdentityError && error.code === "PROMPT_DIGEST_INVALID",
  );
});

const LEGACY_KEY = "421c7cfc78c897d0e00138d812ed200af6aa5835c4a34ba057d48dae09283ed3";

function compatibilityRecord(
  overrides: Partial<ExecutionCompatibilityRecord> = {},
): ExecutionCompatibilityRecord {
  return {
    workbookFingerprint: FINGERPRINT,
    sheet: "Sheet1",
    row: 5,
    platform: "chatgpt",
    promptSha256: PROMPT_SHA256,
    legacyExecutionKey: LEGACY_KEY,
    canonicalExecutionKey: deriveExecutionKey(identity()),
    status: "COMPLETED",
    durableConversationUrl: "https://chatgpt.com/c/6a9010cf-14dc-83ee-8f64-c206eb1fc0df",
    resubmissionPermitted: false,
    reason: "Phase 6 pilot, submitted exactly once.",
    ...overrides,
  };
}

test("a completed legacy execution reconciles without permitting resubmission", () => {
  const reconciliation = reconcileExecution([compatibilityRecord()], identity());
  assert.equal(reconciliation.status, "COMPLETED_LEGACY");
  if (reconciliation.status !== "COMPLETED_LEGACY") throw new Error("unreachable");
  // The completed run keeps the key its checkpoints already use, so existing
  // checkpoints are never silently reassigned to the corrected key.
  assert.equal(reconciliation.executionKey, LEGACY_KEY);
  assert.equal(reconciliation.canonicalExecutionKey, deriveExecutionKey(identity()));
  assert.notEqual(reconciliation.legacyExecutionKey, reconciliation.canonicalExecutionKey);
  assert.equal(reconciliation.resubmissionPermitted, false);
  assert.equal(
    reconciliation.durableConversationUrl,
    "https://chatgpt.com/c/6a9010cf-14dc-83ee-8f64-c206eb1fc0df",
  );
});

test("an unrelated row is new work rather than a reconciliation", () => {
  const reconciliation = reconcileExecution([compatibilityRecord()], identity({ row: 3 }));
  assert.equal(reconciliation.status, "NEW");
  assert.equal(reconciliation.executionKey, deriveExecutionKey(identity({ row: 3 })));
});

test("a compatibility record written against a different derivation is refused", () => {
  // Rather than quietly treating completed work as new -- which could only be
  // "completed" again by submitting the prompt a second time.
  assert.throws(
    () =>
      reconcileExecution(
        [compatibilityRecord({ canonicalExecutionKey: "c".repeat(64) })],
        identity(),
      ),
    /EXECUTION_COMPATIBILITY_STALE/u,
  );
});

test("the shipped compatibility record matches the current derivation", () => {
  // Guards against the record and the derivation drifting apart in future edits.
  const records = new ExecutionCompatibilityRepository().load();
  const row5 = records.find((record) => record.row === 5 && record.platform === "chatgpt");
  assert.ok(row5 !== undefined, "row 5 compatibility record is missing");
  assert.equal(row5.canonicalExecutionKey, deriveExecutionKey(identity()));
  assert.equal(row5.legacyExecutionKey, LEGACY_KEY);
  assert.equal(row5.resubmissionPermitted, false);
});

test("a malformed compatibility file is refused rather than read as empty", () => {
  const directory = mkdtempSync(join(tmpdir(), "execution-compatibility-"));
  const path = join(directory, "compat.json");
  writeFileSync(path, JSON.stringify({ schemaVersion: "1", records: [{ row: 5 }] }), "utf8");
  assert.throws(
    () => new ExecutionCompatibilityRepository(path).load(),
    /EXECUTION_COMPATIBILITY_SCHEMA_INVALID/u,
  );
});

test("a missing compatibility file is legitimately empty", () => {
  const directory = mkdtempSync(join(tmpdir(), "execution-compatibility-"));
  assert.deepEqual(new ExecutionCompatibilityRepository(join(directory, "none.json")).load(), []);
});

test("prompt text never crosses the Python boundary", async () => {
  const { WorkbookWritePlanBuilder } =
    await import("../src/application/workbook-write-plan-builder.js");
  const { WorkbookGateway } = await import("../src/infrastructure/workbook-gateway.js");
  const { READABLE_PROTECTED_COLUMNS } =
    await import("../src/infrastructure/workbook-row-guard-reader.js");

  // The reader can never even ask for the prompt column.
  assert.equal(READABLE_PROTECTED_COLUMNS.includes("G"), false);

  const built = new WorkbookWritePlanBuilder().build({
    sourceFingerprint: FINGERPRINT,
    sheet: "Sheet1",
    row: 5,
    outputFields: ["citation"],
    layout: STANDARD_WORKBOOK_LAYOUT,
    outputs: { citation: "Y", targetUrls: [], competitors: [] },
    rowGuard: {
      sheet: "Sheet1",
      row: 5,
      protectedValues: {
        A: "2026-08-01T00:00:00",
        B: "2026-08-17T00:00:00",
        C: "ChatGPT",
        E: "P2",
        F: "Discovery",
      },
    },
    exactPrompt: PROMPT,
  });
  assert.equal(built.status, "PLANNED");
  if (built.status !== "PLANNED") throw new Error("unreachable");

  const gateway = new WorkbookGateway(
    { run: () => Promise.reject(new Error("the tool must not run in this test")) },
    "inspect.py",
    "update.py",
  );
  const projected = JSON.stringify(gateway.toPythonPlan(built.plan));

  // The prompt reaches Python as a digest and never as text.
  assert.equal(projected.includes(PROMPT), false, "prompt text leaked into the Python plan");
  assert.equal(projected.includes("giclee"), false, "prompt fragment leaked into the Python plan");
  assert.equal(projected.includes(PROMPT_SHA256), true, "prompt digest should be present");
});

test("the real prompt is hashed exactly once and the digest is never re-hashed", async () => {
  const { sha256 } = await import("../src/security/canonical-json.js");
  const fromPlanner = planned(PROMPT);

  // One hash of the prompt text, and that digest is what identity consumes.
  assert.equal(fromPlanner.promptSha256, sha256(PROMPT));
  assert.equal(
    fromPlanner.executionKey,
    deriveExecutionKey(identity({ promptSha256: fromPlanner.promptSha256 })),
  );
  // Hashing the digest a second time would silently produce a different
  // execution, which is the shape the placeholder defect took.
  assert.notEqual(
    fromPlanner.executionKey,
    deriveExecutionKey(identity({ promptSha256: sha256(fromPlanner.promptSha256) })),
  );
});

test("a completed historical execution remains addressable by its approved key", () => {
  // Row 5's checkpoints, artifacts and audit chain are all recorded under the
  // legacy key. Reconciliation must keep pointing at them rather than at a
  // corrected key nothing was ever written under.
  const records = new ExecutionCompatibilityRepository().load();
  const reconciliation = reconcileExecution(records, identity());
  assert.equal(reconciliation.status, "COMPLETED_LEGACY");
  if (reconciliation.status !== "COMPLETED_LEGACY") throw new Error("unreachable");
  assert.equal(reconciliation.executionKey, LEGACY_KEY);

  const historical = records.find((record) => record.legacyExecutionKey === LEGACY_KEY);
  assert.ok(historical !== undefined, "the historical execution must remain recoverable");
  assert.equal(historical.status, "COMPLETED");
  assert.equal(historical.promptSha256, PROMPT_SHA256);
  assert.match(historical.durableConversationUrl, /^https:\/\/chatgpt\.com\/c\/[0-9a-f-]+$/u);
  assert.equal(historical.resubmissionPermitted, false);
});
