export type AuditOutcome = "SUCCESS" | "FAILURE" | "BLOCKED" | "INFO";

export interface AuditEvent {
  readonly schemaVersion: "1";
  readonly eventId: string;
  readonly occurredAt: string;
  readonly clientId: string;
  readonly workspaceId: string;
  readonly runId?: string;
  readonly category: string;
  readonly action: string;
  readonly outcome: AuditOutcome;
  readonly details: Readonly<Record<string, unknown>>;
}
