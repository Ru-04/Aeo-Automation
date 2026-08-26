import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultRuntimeConfig, validateRuntimeConfig } from "../src/config/runtime-config.js";
import {
  initializeClientWorkspaceStorage,
  resolveClientWorkspaceStorage,
  type ClientWorkspaceStorage,
} from "../src/persistence/storage-layout.js";
import {
  acquireWorkstationLock,
  type WorkstationLease,
} from "../src/infrastructure/workstation-lock.js";

export interface TestLayout {
  readonly root: string;
  readonly layout: ClientWorkspaceStorage;
  cleanup(): void;
}

export function createTestLayout(
  clientId = "client-one",
  workspaceId = "workspace-one",
): TestLayout {
  const root = mkdtempSync(join(tmpdir(), "seo-phase1-"));
  for (const directory of ["input", "output", "runs", "artifacts", "profiles"]) {
    mkdirSync(join(root, directory));
  }
  const config = validateRuntimeConfig(defaultRuntimeConfig(root));
  const layout = resolveClientWorkspaceStorage(config, clientId, workspaceId);
  initializeClientWorkspaceStorage(layout);
  return {
    root,
    layout,
    cleanup(): void {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

export function acquireTestWorkstationLease(
  fixture: TestLayout,
  runId = "run-one",
): WorkstationLease {
  return acquireWorkstationLock(join(fixture.root, "runs", ".workstation.lock"), {
    owner: "test-runner",
    activeRunId: runId,
    clientId: fixture.layout.clientId,
    workspaceId: fixture.layout.workspaceId,
  });
}
