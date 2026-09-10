import { randomUUID } from "node:crypto";

import { SeoAutomationError } from "../../application/seo-automation-service.js";
import type { SeoAutomationErrorCode } from "../../application/seo-automation-service.js";
import { JobQueueError } from "../../application/job-queue.js";
import { OutputAccessError } from "../../persistence/output-repository.js";
import { WorkbookUploadError } from "../../persistence/workbook-repository.js";
import { PilotApprovalError } from "../../persistence/pilot-approval-repository.js";
import { AuthorizationError } from "../../domain/auth.js";
import { AuthPrincipalStoreError } from "../../persistence/auth-principal-store.js";

/**
 * The stable error vocabulary a remote caller sees.
 *
 * Deliberately small and behavioural. It tells Claude what to do next -- retry,
 * ask the user for an approval, wait for an operator -- without describing how
 * the server is built.
 */
export const MCP_ERROR_CATEGORIES = Object.freeze([
  "INVALID_REQUEST",
  "NOT_FOUND",
  "FORBIDDEN",
  "CONFLICT",
  "PRECONDITION_FAILED",
  "NOT_READY",
  "REVIEW_REQUIRED",
  "TEMPORARILY_UNAVAILABLE",
  "INTERNAL_ERROR",
] as const);

export type McpErrorCategory = (typeof MCP_ERROR_CATEGORIES)[number];

export interface MappedError {
  readonly category: McpErrorCategory;
  /** Safe, actionable message. Never a stack trace, path or raw tool output. */
  readonly message: string;
  /** Preserved application code where it guides the caller. */
  readonly code?: string;
  /** Present only for unexpected failures; matches a server log entry. */
  readonly correlationId?: string;
}

const APPLICATION_CATEGORIES: Readonly<Record<SeoAutomationErrorCode, McpErrorCategory>> =
  Object.freeze({
    FORBIDDEN_SCOPE: "FORBIDDEN",
    UNKNOWN_WORKBOOK: "NOT_FOUND",
    UNKNOWN_PLAN: "NOT_FOUND",
    UNKNOWN_JOB: "NOT_FOUND",
    UNKNOWN_OUTPUT: "NOT_FOUND",
    // The plan or workbook moved after approval: re-plan and re-approve.
    WORKBOOK_CHANGED: "PRECONDITION_FAILED",
    APPROVAL_STALE: "PRECONDITION_FAILED",
    // A gate the caller can satisfy by obtaining the missing approval.
    PLAN_NOT_APPROVED: "PRECONDITION_FAILED",
    PILOT_NOT_APPROVED: "PRECONDITION_FAILED",
    // Configuration the operator must supply; no remote action helps.
    SCOPE_DEPENDENCY_UNAVAILABLE: "NOT_READY",
    PROFILE_NOT_REGISTERED: "NOT_READY",
    // The plan predates the recorded scope. Re-planning is the fix, and it is
    // something the caller can do, so this is a precondition rather than a
    // readiness problem the operator has to resolve for them.
    PLAN_SCOPE_MISSING: "PRECONDITION_FAILED",
    // The caller can fix this by naming the target's display names explicitly.
    TARGET_NAMES_AMBIGUOUS: "INVALID_REQUEST",
    // The request was understood but describes nothing runnable.
    NO_ELIGIBLE_ROWS: "INVALID_REQUEST",
    PLANNING_CONFIGURATION_ERROR: "INVALID_REQUEST",
    // A ceiling, not a fault: the same request will succeed once work drains.
    QUEUE_LIMIT_REACHED: "TEMPORARILY_UNAVAILABLE",
  });

/** Sink for the server-side half of an unexpected failure. */
export interface ErrorLogSink {
  record(correlationId: string, error: unknown): void;
}

/**
 * Maps an internal failure onto the remote contract.
 *
 * Known application errors keep their code and safe message, because those are
 * what let Claude tell a user *why* a run stopped. Everything else collapses to
 * INTERNAL_ERROR with a correlation ID: the detail goes to the server log, and
 * the caller gets an identifier to quote rather than a stack trace, a filesystem
 * path or raw Python stderr.
 */
export function mapError(error: unknown, log?: ErrorLogSink): MappedError {
  if (error instanceof AuthorizationError) {
    // Carries the reason code but never the token, the subject, the issuer or
    // any configured value: an authorization failure must not become a way to
    // read the configuration one request at a time.
    return { category: "FORBIDDEN", message: error.message, code: error.reason };
  }
  if (error instanceof AuthPrincipalStoreError) {
    return { category: "FORBIDDEN", message: "Not authorized for this resource", code: error.code };
  }
  if (error instanceof SeoAutomationError) {
    return {
      category: APPLICATION_CATEGORIES[error.code] ?? "INTERNAL_ERROR",
      message: error.message,
      code: error.code,
    };
  }
  if (error instanceof WorkbookUploadError) {
    return {
      category: error.code === "UNKNOWN_WORKBOOK" ? "NOT_FOUND" : "INVALID_REQUEST",
      message: error.message,
      code: error.code,
    };
  }
  if (error instanceof OutputAccessError) {
    return {
      // An ownership mismatch is reported as absence: a distinguishable error
      // would confirm the identifier exists in some other workspace.
      category: error.code === "INTEGRITY_FAILURE" ? "CONFLICT" : "NOT_FOUND",
      message:
        error.code === "INTEGRITY_FAILURE"
          ? "The requested output failed its integrity check and was not returned"
          : "No such output for this job",
      code: error.code,
    };
  }
  if (error instanceof PilotApprovalError) {
    return {
      category: error.code === "ALREADY_APPROVED_DIFFERENTLY" ? "CONFLICT" : "INVALID_REQUEST",
      message: error.message,
      code: error.code,
    };
  }
  if (error instanceof JobQueueError) {
    const category: McpErrorCategory =
      error.code === "IDEMPOTENCY_KEY_CONFLICT"
        ? "CONFLICT"
        : error.code === "PROFILE_BUSY" || error.code === "CONCURRENCY_LIMIT"
          ? "TEMPORARILY_UNAVAILABLE"
          : error.code === "UNKNOWN_JOB"
            ? "NOT_FOUND"
            : "CONFLICT";
    return { category, message: error.message, code: error.code };
  }

  const correlationId = randomUUID();
  log?.record(correlationId, error);
  return {
    category: "INTERNAL_ERROR",
    message:
      "The server could not complete this request. Quote the correlation ID when reporting it.",
    correlationId,
  };
}
