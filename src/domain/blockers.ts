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
export type BlockerDisposition = "TERMINAL" | "HUMAN_CLEARABLE" | "SAME_STAGE_RETRY" | "REVIEW";

export interface Blocker {
  readonly code: BlockerCode;
  readonly disposition: BlockerDisposition;
  readonly observedAt: string;
  readonly safeMessage: string;
}
