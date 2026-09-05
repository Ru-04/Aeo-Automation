import { deriveExecutionKey, type ExecutionIdentity } from "./execution-key.js";
import type { Platform } from "./run-plan.js";

/**
 * Reconciliation for executions whose key was derived before the placeholder
 * defect was fixed.
 *
 * Correcting the derivation changes the key of every already-planned execution.
 * Row 5 was submitted, answered, captured and written under its legacy key, and
 * its checkpoints, artifacts and audit chain are all recorded against that key.
 * Silently re-deriving it would present a completed execution as new work, and
 * the only way to "complete" it again would be to submit the prompt a second
 * time -- the one thing that must never happen.
 *
 * So the legacy key is not rewritten. It is recorded here alongside the
 * corrected key, and a preparation that lands on either one reconciles to the
 * completed execution and skips it.
 */

export interface ExecutionCompatibilityRecord {
  readonly workbookFingerprint: string;
  readonly sheet: string;
  readonly row: number;
  readonly platform: Platform;
  readonly promptSha256: string;
  /** The key the completed run's checkpoints and artifacts are recorded under. */
  readonly legacyExecutionKey: string;
  /** The key the corrected derivation produces for the same identity. */
  readonly canonicalExecutionKey: string;
  readonly status: "COMPLETED";
  readonly durableConversationUrl: string;
  /** Always false. A completed execution is never submitted again. */
  readonly resubmissionPermitted: false;
  readonly reason: string;
}

export interface ExecutionCompatibilityFile {
  readonly schemaVersion: "1";
  readonly records: readonly ExecutionCompatibilityRecord[];
}

export type ExecutionReconciliation =
  | { readonly status: "NEW"; readonly executionKey: string }
  | {
      readonly status: "COMPLETED_LEGACY";
      readonly executionKey: string;
      readonly legacyExecutionKey: string;
      readonly canonicalExecutionKey: string;
      readonly promptSha256: string;
      readonly durableConversationUrl: string;
      readonly resubmissionPermitted: false;
      readonly reason: string;
    };

function matchesIdentity(
  record: ExecutionCompatibilityRecord,
  identity: ExecutionIdentity,
): boolean {
  return (
    record.workbookFingerprint === identity.workbookFingerprint &&
    record.sheet === identity.sheet &&
    record.row === identity.row &&
    record.platform === identity.platform &&
    record.promptSha256 === identity.promptSha256
  );
}

export function isExecutionCompatibilityFile(value: unknown): value is ExecutionCompatibilityFile {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== "1" || !Array.isArray(record.records)) return false;
  return record.records.every((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return false;
    const candidate = entry as Record<string, unknown>;
    return (
      typeof candidate.workbookFingerprint === "string" &&
      typeof candidate.sheet === "string" &&
      typeof candidate.row === "number" &&
      typeof candidate.platform === "string" &&
      typeof candidate.promptSha256 === "string" &&
      typeof candidate.legacyExecutionKey === "string" &&
      typeof candidate.canonicalExecutionKey === "string" &&
      candidate.status === "COMPLETED" &&
      typeof candidate.durableConversationUrl === "string" &&
      candidate.resubmissionPermitted === false
    );
  });
}

/**
 * Resolves the execution key for an identity, reconciling completed work.
 *
 * A record whose stored canonical key disagrees with the derivation is a
 * contract break, not something to paper over: it means the record was written
 * against a different derivation than the one now in force, and continuing
 * would risk treating a completed execution as new.
 */
export function reconcileExecution(
  records: readonly ExecutionCompatibilityRecord[],
  identity: ExecutionIdentity,
): ExecutionReconciliation {
  const canonical = deriveExecutionKey(identity);
  const match = records.find((record) => matchesIdentity(record, identity));
  if (match === undefined) return Object.freeze({ status: "NEW", executionKey: canonical });
  if (match.canonicalExecutionKey !== canonical) {
    throw new Error(
      `EXECUTION_COMPATIBILITY_STALE: recorded canonical key ${match.canonicalExecutionKey} does not match the derived key ${canonical}`,
    );
  }
  return Object.freeze({
    status: "COMPLETED_LEGACY",
    // The completed execution keeps the key its checkpoints already use.
    executionKey: match.legacyExecutionKey,
    legacyExecutionKey: match.legacyExecutionKey,
    canonicalExecutionKey: canonical,
    promptSha256: match.promptSha256,
    durableConversationUrl: match.durableConversationUrl,
    resubmissionPermitted: false,
    reason: match.reason,
  });
}
