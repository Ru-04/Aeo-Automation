import { randomUUID } from "node:crypto";

import type {
  BrowserRecoveryService,
  BrowserSession,
  BrowserSessionManager,
  BrowserSessionRecoveryRequest,
  BrowserSessionRecoveryResult,
  OpenBrowserSessionRequest,
  SubmissionReconciliationRequest,
} from "../browser/contracts.js";
import type { SubmissionRecoveryMatch, SubmissionRecoveryResult } from "../domain/submission.js";

class MockBrowserSession implements BrowserSession {
  public readonly sessionId = randomUUID();
  public readonly state = "AVAILABLE" as const;
  public closed = false;

  public constructor(public readonly profileId: string) {}

  public close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
}

export class MockBrowserSessionManager implements BrowserSessionManager {
  public readonly opened: OpenBrowserSessionRequest[] = [];
  public readonly sessions: MockBrowserSession[] = [];

  public constructor(private readonly available = true) {}

  public openSession(request: OpenBrowserSessionRequest): Promise<BrowserSession> {
    this.opened.push(request);
    if (!this.available) return Promise.reject(new Error("mock browser session unavailable"));
    const session = new MockBrowserSession(request.profileId);
    this.sessions.push(session);
    return Promise.resolve(session);
  }
}

export interface MockRecoveryOptions {
  readonly sessionOutcome?: BrowserSessionRecoveryResult["outcome"];
  readonly submissionMatch?: SubmissionRecoveryMatch;
}

export class MockBrowserRecoveryService implements BrowserRecoveryService {
  public sessionRecoveryCalls = 0;
  public submissionReconciliationCalls = 0;

  public constructor(private readonly options: MockRecoveryOptions = {}) {}

  public recoverSession(
    request: BrowserSessionRecoveryRequest,
  ): Promise<BrowserSessionRecoveryResult> {
    this.sessionRecoveryCalls += 1;
    const outcome = this.options.sessionOutcome ?? "RECOVERED";
    if (outcome === "SESSION_UNAVAILABLE") {
      return Promise.resolve({ outcome, reason: "mock session unavailable" });
    }
    if (outcome === "OPERATOR_INTERVENTION_REQUIRED") {
      return Promise.resolve({ outcome, reason: "mock operator intervention required" });
    }
    return Promise.resolve({
      outcome: "RECOVERED",
      session: new MockBrowserSession(request.profileId),
    });
  }

  public reconcileSubmission(
    request: SubmissionReconciliationRequest,
  ): Promise<SubmissionRecoveryResult> {
    this.submissionReconciliationCalls += 1;
    const match = this.options.submissionMatch ?? "AMBIGUOUS";
    return Promise.resolve({
      match,
      observedAt: new Date().toISOString(),
      observationHash: `${request.spec.executionKey}-${match.toLowerCase()}`,
      reason: `mock submission reconciliation: ${match}`,
    });
  }
}
