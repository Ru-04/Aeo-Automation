import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";

import { resolveSafeChild } from "../config/path-safety.js";
import type {
  CheckpointEvent,
  CheckpointReplay,
  NewCheckpointEvent,
} from "../domain/checkpoints.js";
import { assertSafeId } from "../domain/identifiers.js";
import { EXECUTION_STAGES } from "../domain/stages.js";
import { canonicalHash } from "../security/canonical-json.js";
import type { WorkstationLease } from "../infrastructure/workstation-lock.js";
import type { ClientWorkspaceStorage } from "./storage-layout.js";
import { resolveRunDirectory } from "./storage-layout.js";

export class CheckpointIntegrityError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "CheckpointIntegrityError";
  }
}

type CheckpointHashInput = Omit<CheckpointEvent, "eventHash">;

export function checkpointEventHash(event: CheckpointHashInput): string {
  return canonicalHash(event);
}

function validateEventShape(event: CheckpointEvent): void {
  if (event.schemaVersion !== "1")
    throw new CheckpointIntegrityError("Unsupported checkpoint schema");
  assertSafeId(event.clientId, "client");
  assertSafeId(event.workspaceId, "workspace");
  assertSafeId(event.runId, "run");
  assertSafeId(event.executionKey, "execution");
  if (!EXECUTION_STAGES.includes(event.stage)) throw new CheckpointIntegrityError("Unknown stage");
}

export class CheckpointStore {
  private readonly checkpointPath: string;

  public constructor(
    private readonly layout: ClientWorkspaceStorage,
    private readonly runId: string,
    private readonly writerLease?: WorkstationLease,
  ) {
    assertSafeId(runId, "run");
    const runDirectory = resolveRunDirectory(layout, runId);
    mkdirSync(runDirectory, { recursive: true });
    this.checkpointPath = resolveSafeChild(runDirectory, "checkpoint.jsonl");
  }

  public path(): string {
    return this.checkpointPath;
  }

  public append(input: NewCheckpointEvent): CheckpointEvent {
    if (this.writerLease === undefined) {
      throw new Error("Checkpoint append requires workstation lock ownership");
    }
    this.writerLease.assertOwnership(this.layout.clientId, this.layout.workspaceId, this.runId);
    if (
      input.clientId !== this.layout.clientId ||
      input.workspaceId !== this.layout.workspaceId ||
      input.runId !== this.runId
    ) {
      throw new Error("Checkpoint event ownership does not match the store");
    }
    const replay = this.replay();
    if (replay.truncatedTail) {
      throw new CheckpointIntegrityError("Cannot append while a truncated checkpoint tail exists");
    }
    const previous = replay.events.at(-1);
    const withoutHash: CheckpointHashInput = {
      schemaVersion: "1",
      eventId: input.eventId ?? randomUUID(),
      sequence: (previous?.sequence ?? 0) + 1,
      previousEventHash: previous?.eventHash ?? null,
      occurredAt: input.occurredAt ?? new Date().toISOString(),
      clientId: input.clientId,
      workspaceId: input.workspaceId,
      runId: input.runId,
      executionKey: input.executionKey,
      stage: input.stage,
      disposition: input.disposition,
      ...(input.artifact === undefined ? {} : { artifact: input.artifact }),
      ...(input.blocker === undefined ? {} : { blocker: input.blocker }),
    };
    const event: CheckpointEvent = { ...withoutHash, eventHash: checkpointEventHash(withoutHash) };
    validateEventShape(event);
    if (replay.events.some((existing) => existing.eventId === event.eventId)) {
      throw new CheckpointIntegrityError(`Duplicate checkpoint event ID: ${event.eventId}`);
    }
    const descriptor = openSync(this.checkpointPath, "a", 0o600);
    try {
      writeFileSync(descriptor, `${JSON.stringify(event)}\n`, "utf8");
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    return Object.freeze(event);
  }

  public replay(): CheckpointReplay {
    if (!existsSync(this.checkpointPath)) return { events: [], truncatedTail: false };
    const text = readFileSync(this.checkpointPath, "utf8");
    if (text === "") return { events: [], truncatedTail: false };
    const terminated = text.endsWith("\n");
    const lines = text.split("\n");
    if (terminated) lines.pop();

    const events: CheckpointEvent[] = [];
    let truncatedTail = false;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line === undefined || line === "") continue;
      if (!terminated && index === lines.length - 1) {
        truncatedTail = true;
        break;
      }
      let event: CheckpointEvent;
      try {
        event = JSON.parse(line) as CheckpointEvent;
      } catch (error) {
        throw new CheckpointIntegrityError(
          `Invalid checkpoint JSON at line ${String(index + 1)}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      validateEventShape(event);
      const expectedSequence = events.length + 1;
      if (event.sequence !== expectedSequence) {
        throw new CheckpointIntegrityError(
          `Invalid sequence at line ${String(index + 1)}: expected ${String(expectedSequence)}`,
        );
      }
      if (events.some((existing) => existing.eventId === event.eventId)) {
        throw new CheckpointIntegrityError(`Duplicate event ID at line ${String(index + 1)}`);
      }
      const expectedPreviousHash = events.at(-1)?.eventHash ?? null;
      if (event.previousEventHash !== expectedPreviousHash) {
        throw new CheckpointIntegrityError(
          `Broken previous-event hash at line ${String(index + 1)}`,
        );
      }
      const { eventHash, ...withoutHash } = event;
      if (eventHash !== checkpointEventHash(withoutHash)) {
        throw new CheckpointIntegrityError(`Invalid event hash at line ${String(index + 1)}`);
      }
      if (
        event.clientId !== this.layout.clientId ||
        event.workspaceId !== this.layout.workspaceId ||
        event.runId !== this.runId
      ) {
        throw new CheckpointIntegrityError(`Ownership mismatch at line ${String(index + 1)}`);
      }
      events.push(Object.freeze(event));
    }
    return { events: Object.freeze(events), truncatedTail };
  }
}
