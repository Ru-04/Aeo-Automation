import { mkdirSync } from "node:fs";

import { resolveConfiguredDirectory } from "../config/runtime-config.js";
import { resolveSafeChild } from "../config/path-safety.js";
import { assertSafeId } from "../domain/identifiers.js";
import type { RuntimeConfig } from "../domain/runtime-config.js";

export interface ClientWorkspaceStorage {
  readonly clientId: string;
  readonly workspaceId: string;
  readonly profiles: string;
  readonly runs: string;
  readonly artifacts: string;
  readonly inputs: string;
  readonly outputs: string;
}

function scopedRoot(root: string, clientId: string, workspaceId: string): string {
  return resolveSafeChild(resolveSafeChild(root, clientId), workspaceId);
}

export function resolveClientWorkspaceStorage(
  config: RuntimeConfig,
  clientId: string,
  workspaceId: string,
): ClientWorkspaceStorage {
  assertSafeId(clientId, "client");
  assertSafeId(workspaceId, "workspace");
  return {
    clientId,
    workspaceId,
    profiles: scopedRoot(resolveConfiguredDirectory(config, "profiles"), clientId, workspaceId),
    runs: scopedRoot(resolveConfiguredDirectory(config, "runs"), clientId, workspaceId),
    artifacts: scopedRoot(resolveConfiguredDirectory(config, "artifacts"), clientId, workspaceId),
    inputs: scopedRoot(resolveConfiguredDirectory(config, "input"), clientId, workspaceId),
    outputs: scopedRoot(resolveConfiguredDirectory(config, "output"), clientId, workspaceId),
  };
}

export function initializeClientWorkspaceStorage(layout: ClientWorkspaceStorage): void {
  for (const directory of [
    layout.profiles,
    layout.runs,
    layout.artifacts,
    layout.inputs,
    layout.outputs,
  ]) {
    mkdirSync(directory, { recursive: true });
  }
}

export function resolveRunDirectory(layout: ClientWorkspaceStorage, runId: string): string {
  assertSafeId(runId, "run");
  return resolveSafeChild(layout.runs, runId);
}

export function resolveRunArtifactDirectory(layout: ClientWorkspaceStorage, runId: string): string {
  assertSafeId(runId, "run");
  return resolveSafeChild(layout.artifacts, runId);
}
