export type ProfileHealth = "NEW" | "READY" | "UNHEALTHY" | "REAUTH_REQUIRED";

export interface ExpectedPlatformAccount {
  readonly platform: "chatgpt" | "gemini" | "perplexity" | "screencast";
  readonly accountLabel: string;
}

export interface ProfileReadinessMetadata {
  readonly checkedAt: string;
  readonly status: "PASS" | "FAIL";
  readonly checks: readonly string[];
}

export interface ProfileRegistration {
  readonly schemaVersion: "1";
  readonly profileId: string;
  readonly clientId: string;
  readonly workspaceId: string;
  readonly createdAt: string;
  readonly health: ProfileHealth;
  readonly expectedAccounts: readonly ExpectedPlatformAccount[];
  readonly readiness?: ProfileReadinessMetadata;
}

export interface ProfileLeaseMetadata {
  readonly schemaVersion: "1";
  readonly leaseId: string;
  readonly profileId: string;
  readonly clientId: string;
  readonly workspaceId: string;
  readonly activeRunId: string;
  readonly owner: string;
  readonly pid: number;
  readonly acquiredAt: string;
}
