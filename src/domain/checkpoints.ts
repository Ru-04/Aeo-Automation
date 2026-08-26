import type { ArtifactReference } from "./artifacts.js";
import type { Blocker } from "./blockers.js";
import type { ExecutionStage, StageDisposition } from "./stages.js";

export interface CheckpointEvent {
  readonly schemaVersion: "1";
  readonly eventId: string;
  readonly sequence: number;
  readonly previousEventHash: string | null;
  readonly eventHash: string;
  readonly occurredAt: string;
  readonly clientId: string;
  readonly workspaceId: string;
  readonly runId: string;
  readonly executionKey: string;
  readonly stage: ExecutionStage;
  readonly disposition: StageDisposition;
  readonly artifact?: ArtifactReference;
  readonly blocker?: Blocker;
}

export type NewCheckpointEvent = Omit<
  CheckpointEvent,
  "schemaVersion" | "eventId" | "sequence" | "previousEventHash" | "eventHash" | "occurredAt"
> & {
  readonly eventId?: string;
  readonly occurredAt?: string;
};

export interface CheckpointReplay {
  readonly events: readonly CheckpointEvent[];
  readonly truncatedTail: boolean;
}
