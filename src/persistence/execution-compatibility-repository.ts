import { existsSync, readFileSync } from "node:fs";

import {
  isExecutionCompatibilityFile,
  type ExecutionCompatibilityRecord,
} from "../domain/execution-compatibility.js";
import { immutableClone } from "../security/immutable.js";

export const DEFAULT_EXECUTION_COMPATIBILITY_PATH = "config/execution-key-compatibility.json";

/**
 * Loads the execution-key compatibility records.
 *
 * These are approval records rather than run output, so they live in `config/`
 * and are version controlled: the mapping from a completed run's legacy key to
 * its corrected canonical key is a decision, and losing it would make the
 * completed execution look like unstarted work.
 *
 * A missing file is legitimate -- a workspace with no legacy executions has
 * nothing to reconcile -- but a malformed one is not, because silently reading
 * it as empty would reintroduce exactly the resubmission risk it prevents.
 */
export class ExecutionCompatibilityRepository {
  public constructor(private readonly path: string = DEFAULT_EXECUTION_COMPATIBILITY_PATH) {}

  public load(): readonly ExecutionCompatibilityRecord[] {
    if (!existsSync(this.path)) return Object.freeze([]);
    const parsed: unknown = JSON.parse(readFileSync(this.path, "utf8"));
    if (!isExecutionCompatibilityFile(parsed)) {
      throw new Error(`EXECUTION_COMPATIBILITY_SCHEMA_INVALID: ${this.path}`);
    }
    return immutableClone(parsed.records);
  }
}
