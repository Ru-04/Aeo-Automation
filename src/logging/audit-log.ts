import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";

import { resolveSafeChild } from "../config/path-safety.js";
import type { AuditEvent, AuditOutcome } from "../domain/audit-event.js";
import { assertSafeId } from "../domain/identifiers.js";
import type { ClientWorkspaceStorage } from "../persistence/storage-layout.js";
import { resolveRunDirectory } from "../persistence/storage-layout.js";
import { redactAuditDetails, redactTextForAudit } from "../security/redaction.js";

export interface WriteAuditEventInput {
  readonly runId?: string;
  readonly category: string;
  readonly action: string;
  readonly outcome: AuditOutcome;
  readonly details?: Readonly<Record<string, unknown>>;
}

export class AuditLog {
  public constructor(private readonly layout: ClientWorkspaceStorage) {}

  public write(input: WriteAuditEventInput): AuditEvent {
    if (input.category.trim() === "" || input.action.trim() === "") {
      throw new Error("Audit category and action must not be empty");
    }
    const baseDirectory =
      input.runId === undefined ? this.layout.runs : resolveRunDirectory(this.layout, input.runId);
    if (input.runId !== undefined) assertSafeId(input.runId, "run");
    mkdirSync(baseDirectory, { recursive: true });
    const event: AuditEvent = {
      schemaVersion: "1",
      eventId: randomUUID(),
      occurredAt: new Date().toISOString(),
      clientId: this.layout.clientId,
      workspaceId: this.layout.workspaceId,
      ...(input.runId === undefined ? {} : { runId: input.runId }),
      category: redactTextForAudit(input.category),
      action: redactTextForAudit(input.action),
      outcome: input.outcome,
      details: redactAuditDetails(input.details ?? {}),
    };
    appendFileSync(resolveSafeChild(baseDirectory, "audit.jsonl"), `${JSON.stringify(event)}\n`, {
      encoding: "utf8",
      flag: "a",
    });
    return Object.freeze(event);
  }
}
