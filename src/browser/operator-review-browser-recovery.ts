import type { BrowserRecoveryService, BrowserSessionRecoveryResult } from "./contracts.js";
import type { SubmissionRecoveryResult } from "../domain/submission.js";

/**
 * The supervised local command intentionally performs no automatic browser or
 * armed-submission recovery. It wires the recovery boundary while preserving
 * the operator-review gate until the approved recovery service is available.
 */
export class OperatorReviewBrowserRecoveryService implements BrowserRecoveryService {
  public recoverSession(): Promise<BrowserSessionRecoveryResult> {
    return Promise.resolve({
      outcome: "OPERATOR_INTERVENTION_REQUIRED",
      reason: "Browser recovery requires supervised operator review",
    });
  }

  public reconcileSubmission(): Promise<SubmissionRecoveryResult> {
    return Promise.resolve({
      match: "AMBIGUOUS",
      observedAt: new Date().toISOString(),
      reason: "Armed submission recovery requires supervised operator review",
    });
  }
}
