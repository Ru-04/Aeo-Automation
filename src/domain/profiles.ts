export type ProfileHealth = "NEW" | "READY" | "UNHEALTHY" | "REAUTH_REQUIRED";

export interface ExpectedPlatformAccount {
  readonly platform: "chatgpt" | "gemini" | "perplexity" | "screencast";
  readonly accountLabel: string;
}

/**
 * The browser build that owns a profile directory.
 *
 * Absent means Playwright's bundled Chromium, which is what every profile used
 * before this field existed. `"chrome"` means the locally installed Google
 * Chrome. The build belongs with the profile record rather than with global
 * config because the directory is written by one build and must be read back by
 * the same one: a profile seeded by Chrome and later opened by bundled Chromium
 * can have its session reset by a profile-schema upgrade.
 */
export type BrowserChannel = "chrome";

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
  readonly browserChannel?: BrowserChannel;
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
