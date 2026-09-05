import { existsSync } from "node:fs";
import { join } from "node:path";

import { ConfigurationError } from "../domain/runtime-config.js";
import type { RuntimeConfig } from "../domain/runtime-config.js";

/**
 * Where the application's Python workbook tools live.
 *
 * `tools/workbook/` is application-owned and canonical. The Claude skill keeps
 * thin wrappers at its documented paths that delegate here, so the skill's
 * command lines still work while there remains exactly one implementation to
 * maintain -- the runtime does not depend on the skill packaging directory
 * being present at all.
 */
export const CANONICAL_WORKBOOK_TOOLS_DIRECTORY = join("tools", "workbook");

export interface WorkbookToolPaths {
  readonly inspectScript: string;
  readonly updateScript: string;
  readonly classifyScript: string;
  readonly guardScript: string;
}

const REQUIRED_TOOLS = Object.freeze([
  "inspect_workbook.py",
  "update_workbook.py",
  "classify_citations.py",
  "read_row_guards.py",
]);

/**
 * Resolves the canonical tool paths, failing closed if any is missing.
 *
 * Checked at composition rather than at first use: a run that discovers a
 * missing writer only when it reaches WRITTEN has already submitted a prompt
 * that must never be resubmitted.
 */
export function resolveWorkbookToolPaths(config: RuntimeConfig): WorkbookToolPaths {
  const directory = join(config.workspaceDir, CANONICAL_WORKBOOK_TOOLS_DIRECTORY);
  const missing = REQUIRED_TOOLS.filter((tool) => !existsSync(join(directory, tool)));
  if (missing.length > 0) {
    throw new ConfigurationError(
      `Canonical workbook tools are missing from ${CANONICAL_WORKBOOK_TOOLS_DIRECTORY}: ${missing.join(", ")}`,
    );
  }
  return {
    inspectScript: join(directory, "inspect_workbook.py"),
    updateScript: join(directory, "update_workbook.py"),
    classifyScript: join(directory, "classify_citations.py"),
    guardScript: join(directory, "read_row_guards.py"),
  };
}
