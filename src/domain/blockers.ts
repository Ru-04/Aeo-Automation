import type { ExecutionStage } from "./stages.js";

export const BLOCKER_CODES = [
  "BLOCKED_LOGIN",
  "BLOCKED_OTP_OR_CAPTCHA",
  "BLOCKED_SECURITY_CHALLENGE",
  "BLOCKED_USAGE_LIMIT",
  "BLOCKED_UPLOAD_CAPABILITY",
  "FAILED_SUBMISSION_ZERO_TURNS",
  "CONTAMINATED_DUPLICATE_SUBMISSION",
  "SUBMISSION_REVIEW",
  "RESPONSE_TIMEOUT",
  "EXTRACTION_REVIEW",
  "COMPETITOR_REVIEW",
  "CAPTURE_VALIDATION_FAILED",
  /** The capture layout transaction could not resolve the containers it has to
   * mutate, so it refused before taking a screenshot. Distinct from
   * CAPTURE_VALIDATION_FAILED: that one judges an image that was produced. */
  "CAPTURE_LAYOUT_NOT_READY",
  "UPLOAD_FAILED",
  "WRITE_PLAN_REJECTED",
  "WRITE_VALIDATION_FAILED",
  "UI_CONTRACT_CHANGED",
  /** The platform exposes no positive marker for the selected model/mode, so the
   * approved configuration cannot be verified. Distinct from UI_CONTRACT_CHANGED:
   * the controls are present and readable, they simply do not state a selection. */
  "MODEL_STATE_UNKNOWN",
  "MISSING_DURABLE_ARTIFACT",
  "BROWSER_SESSION_UNAVAILABLE",
  "OPERATOR_REVIEW_REQUIRED",
] as const;

export type BlockerCode = (typeof BLOCKER_CODES)[number];

/**
 * REVIEW blockers an explicit resume may retry, and the one stage each may be
 * retried from.
 *
 * A REVIEW blocker normally stops a resume dead, because a human has to decide
 * what happened before anything runs again. That is right when what happened is
 * uncertain -- an unestablishable submission, a capture that may or may not have
 * landed.
 *
 * These two are not uncertain, and only at WRITTEN:
 *
 * - `WRITE_PLAN_REJECTED` -- the writer validates the whole plan before it opens
 *   anything and exits 3 having written nothing.
 * - `WRITE_VALIDATION_FAILED` -- raised at WRITTEN when the staged copy could
 *   not be confirmed. The staging file is deleted, the rename never happens and
 *   no output is registered, so the destination and the source are both as they
 *   were.
 *
 * The stage is part of the key because the codes are not safe everywhere. The
 * same `WRITE_VALIDATION_FAILED` raised at VERIFIED means a copy was produced
 * and renamed into place and then failed its read-back -- a copy in an unknown
 * state, which is precisely the case a human must look at. Keying on the code
 * alone would have let that through.
 *
 * The human decision is still required: it is the operator calling resume, which
 * is the only thing that sets `resumeHumanClearable`. This map says which
 * REVIEW blockers that decision is allowed to cover.
 */
const RESUMABLE_REVIEW_BLOCKERS: Readonly<Record<string, ExecutionStage>> = Object.freeze({
  WRITE_PLAN_REJECTED: "WRITTEN",
  WRITE_VALIDATION_FAILED: "WRITTEN",
  // Classification is a pure function of an extraction artifact already on
  // disk. At CLASSIFIED the prompt is checkpointed SUBMITTED and is never sent
  // again, nothing has been written to a workbook and no evidence has been
  // uploaded, so re-running it re-reads stored content and computes again.
  //
  // Stage-scoped like the others: EXTRACTION_REVIEW raised anywhere else --
  // notably by an adapter at SOURCES_SETTLED, where what the page showed is
  // genuinely uncertain -- still stops for a human.
  EXTRACTION_REVIEW: "CLASSIFIED",
  // Raised at the capture container gate, which runs before the screenshot and
  // before any style is mutated. Nothing was photographed, no mutation was
  // applied and no evidence was registered, so the conversation is exactly as
  // the reload left it and re-attempting it observes rather than repeats.
  //
  // It is its own code for this reason. It used to be reported as
  // OPERATOR_REVIEW_REQUIRED, and that bucket also carries captures whose
  // outcome is genuinely uncertain -- a screenshot that may or may not have
  // landed -- so keying the bucket at CAPTURED would have resumed those too.
  CAPTURE_LAYOUT_NOT_READY: "CAPTURED",
});

/** The stage a blocker code may be explicitly resumed from, if any. */
export function resumableReviewStage(code: string): ExecutionStage | undefined {
  return RESUMABLE_REVIEW_BLOCKERS[code];
}

/**
 * A ledger written before CAPTURE_LAYOUT_NOT_READY had a code of its own.
 *
 * The capture gate used to report its refusal as OPERATOR_REVIEW_REQUIRED and
 * carry the real code in the message. Replay reads what was written, not what
 * today's adapter would write, so an execution blocked back then stayed
 * unresumable even once the code existed: every resume finalised in
 * milliseconds without opening a browser and re-emitted the stored sentence.
 *
 * The message is read only where it cannot mean anything else. That prefix is
 * written at CAPTURED by one thing, the container gate, which throws before the
 * screenshot and before the first style mutation -- the same proof of "nothing
 * landed" the code itself carries. At any other stage, or under any other code,
 * this says nothing.
 *
 * Delete it once no ledger still in service predates the code.
 */
function isLegacyCaptureLayoutRefusal(
  code: string,
  blockedStage: ExecutionStage,
  safeMessage: string | undefined,
): boolean {
  return (
    code === "OPERATOR_REVIEW_REQUIRED" &&
    blockedStage === "CAPTURED" &&
    safeMessage?.startsWith("CAPTURE_LAYOUT_NOT_READY:") === true
  );
}

export function isResumableReviewBlocker(
  code: string,
  blockedStage: ExecutionStage | undefined,
  safeMessage?: string,
): boolean {
  if (blockedStage === undefined) return false;
  if (RESUMABLE_REVIEW_BLOCKERS[code] === blockedStage) return true;
  return isLegacyCaptureLayoutRefusal(code, blockedStage, safeMessage);
}
export type BlockerDisposition = "TERMINAL" | "HUMAN_CLEARABLE" | "SAME_STAGE_RETRY" | "REVIEW";

export interface Blocker {
  readonly code: BlockerCode;
  readonly disposition: BlockerDisposition;
  readonly observedAt: string;
  readonly safeMessage: string;
}
