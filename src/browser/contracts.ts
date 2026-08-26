import type { ArtifactReference } from "../domain/artifacts.js";
import type { CheckpointEvent } from "../domain/checkpoints.js";
import type { ExecutionSpec } from "../domain/run-plan.js";
import type { SubmissionRecoveryResult } from "../domain/submission.js";
import type { ProfileLeaseMetadata } from "../domain/profiles.js";

export type BrowserSessionState = "AVAILABLE" | "UNAVAILABLE" | "UNSAFE";

export interface BrowserSession {
  readonly sessionId: string;
  readonly profileId: string;
  readonly state: BrowserSessionState;
  close(): Promise<void>;
}

/**
 * The browser runtime receives a lease assertion, rather than a filesystem path.
 * This preserves the ProfileLeaseManager as the only authority for profile use.
 */
export interface ActiveProfileLease {
  readonly metadata: ProfileLeaseMetadata;
  assertOwnership(clientId: string, workspaceId: string, runId: string): void;
}

export interface OpenBrowserSessionRequest {
  readonly clientId: string;
  readonly workspaceId: string;
  readonly runId: string;
  readonly profileId: string;
  readonly profileLease: ActiveProfileLease;
}

export interface BrowserSessionManager {
  openSession(request: OpenBrowserSessionRequest): Promise<BrowserSession>;
}

export class BrowserSessionLostError extends Error {
  public constructor(public readonly submissionMayHaveOccurred: boolean) {
    super("Browser session was lost");
    this.name = "BrowserSessionLostError";
  }
}

export type BrowserFailurePhase = "LAUNCH" | "PAGE_ACCESS" | "SHUTDOWN";

export interface BrowserFailureReport {
  readonly phase: BrowserFailurePhase;
  readonly occurredAt: string;
  readonly safeMessage: string;
}

export class BrowserSessionRuntimeError extends Error {
  public constructor(public readonly report: BrowserFailureReport) {
    super(report.safeMessage);
    this.name = "BrowserSessionRuntimeError";
  }
}

export interface BrowserSessionFailureReporter {
  latestFailure(): BrowserFailureReport | undefined;
}

export interface BrowserSessionRecoveryRequest extends OpenBrowserSessionRequest {
  readonly priorSessionId?: string;
  readonly reason: string;
  readonly checkpointEvents: readonly CheckpointEvent[];
  readonly artifacts: readonly ArtifactReference[];
}

export type BrowserSessionRecoveryResult =
  | { readonly outcome: "RECOVERED"; readonly session: BrowserSession }
  | { readonly outcome: "SESSION_UNAVAILABLE"; readonly reason: string }
  | { readonly outcome: "OPERATOR_INTERVENTION_REQUIRED"; readonly reason: string };

export interface SubmissionReconciliationRequest {
  readonly runId: string;
  readonly spec: ExecutionSpec;
  readonly session: BrowserSession;
  readonly checkpointEvents: readonly CheckpointEvent[];
  readonly artifacts: readonly ArtifactReference[];
}

export interface BrowserRecoveryService {
  recoverSession(request: BrowserSessionRecoveryRequest): Promise<BrowserSessionRecoveryResult>;
  reconcileSubmission(request: SubmissionReconciliationRequest): Promise<SubmissionRecoveryResult>;
}
