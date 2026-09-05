import { mkdirSync, writeFileSync } from "node:fs";

import { resolveSafeChild } from "../config/path-safety.js";
import type { ClientWorkspaceStorage } from "../persistence/storage-layout.js";
import { resolveRunDirectory } from "../persistence/storage-layout.js";
import type {
  BrowserLaunchDiagnostic,
  BrowserLaunchDiagnosticWriter,
} from "./playwright-session-manager.js";

const DIAGNOSTIC_FILE = "browser-launch-diagnostic.json";

export class DevelopmentBrowserLaunchDiagnosticWriter implements BrowserLaunchDiagnosticWriter {
  public constructor(
    private readonly layout: ClientWorkspaceStorage,
    private readonly enabled = process.env.NODE_ENV !== "production",
  ) {}

  public write(runId: string, diagnostic: BrowserLaunchDiagnostic): void {
    if (!this.enabled) return;
    const runDirectory = resolveRunDirectory(this.layout, runId);
    mkdirSync(runDirectory, { recursive: true });
    writeFileSync(
      resolveSafeChild(runDirectory, DIAGNOSTIC_FILE),
      `${JSON.stringify(diagnostic, undefined, 2)}\n`,
      { encoding: "utf8", flag: "w", mode: 0o600 },
    );
  }
}
