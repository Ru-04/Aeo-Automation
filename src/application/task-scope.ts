import type { OutputField } from "../domain/run-plan.js";
import { EXECUTION_STAGES, type ExecutionStage } from "../domain/stages.js";

/**
 * What one approved run is scoped to produce.
 *
 * The scope is frozen with the run plan and decides which stages must run.
 * Requiring a stage the scope does not need costs an account's quota and a
 * browser session for nothing; omitting one the scope does need produces a blank
 * cell that reads as a measured result.
 *
 * The names themselves live in `domain/task-scope.ts` -- a run plan records the
 * scope it was approved under, and the domain may not import the application
 * layer. They are re-exported here so every existing importer is unaffected.
 */
export {
  TASK_SCOPES,
  isTaskScope,
  type ScopeDependency,
  type TaskScope,
} from "../domain/task-scope.js";

import {
  type ScopeDependency as _ScopeDependency,
  type TaskScope as _TaskScope,
} from "../domain/task-scope.js";

type TaskScope = _TaskScope;
type ScopeDependency = _ScopeDependency;

export interface TaskScopeDefinition {
  readonly scope: TaskScope;
  readonly outputFields: readonly OutputField[];
  readonly requiredStages: readonly ExecutionStage[];
  readonly dependencies: readonly ScopeDependency[];
}

/** Stages every scope runs: reach the platform, submit once, settle the answer. */
const BASE_STAGES: readonly ExecutionStage[] = Object.freeze([
  "READY",
  "SUBMISSION_ARMED",
  "SUBMITTED",
  "ANSWER_STABLE",
]);

/**
 * Orders a stage set canonically.
 *
 * `planExecutionStages` refuses any other ordering, and the canonical order
 * places CLASSIFIED before CAPTURED. Sorting here means a scope definition can
 * list what it needs without also having to remember that.
 */
function canonical(stages: readonly ExecutionStage[]): readonly ExecutionStage[] {
  const wanted = new Set(stages);
  return Object.freeze(EXECUTION_STAGES.filter((stage) => wanted.has(stage)));
}

const DEFINITIONS: Readonly<Record<TaskScope, TaskScopeDefinition>> = Object.freeze<
  Record<TaskScope, TaskScopeDefinition>
>({
  /**
   * Everything the workbook contract defines: the citation verdict, the cited
   * target URLs, the competitors named in the answer, the deterministic score
   * and position, and a durable evidence link.
   */
  FULL: {
    scope: "FULL",
    outputFields: Object.freeze([
      "citation",
      "target-urls",
      "competitors",
      "score",
      "named-position",
      "screencast-url",
    ]),
    requiredStages: canonical([
      ...BASE_STAGES,
      "SOURCES_SETTLED",
      "EXTRACTED",
      "CLASSIFIED",
      "CAPTURED",
      "UPLOADED",
      "SHARE_URL",
      "WRITTEN",
      "VERIFIED",
    ]),
    // Score and position describe how the answer treated the target, so the
    // target's approved names are a hard dependency of this scope.
    dependencies: Object.freeze([
      "PLATFORM_PROFILE",
      "SCREENCAST",
      "WORKBOOK_WRITE",
      "TARGET_NAMES",
    ]),
  },

  /**
   * Capture the conversation and nothing else.
   *
   * No classification, no Screencast, no workbook write: the run exists to
   * produce a validated image. Requiring EXTRACTED here would settle sources for
   * an output nobody asked for.
   */
  SCREENSHOT_ONLY: {
    scope: "SCREENSHOT_ONLY",
    outputFields: Object.freeze([]),
    requiredStages: canonical([...BASE_STAGES, "CAPTURED"]),
    dependencies: Object.freeze(["PLATFORM_PROFILE"]),
  },

  /** The citation verdict alone: no evidence upload, no capture, no URLs. */
  CITATION_ONLY: {
    scope: "CITATION_ONLY",
    outputFields: Object.freeze(["citation"]),
    requiredStages: canonical([
      ...BASE_STAGES,
      "SOURCES_SETTLED",
      "EXTRACTED",
      "CLASSIFIED",
      "WRITTEN",
      "VERIFIED",
    ]),
    dependencies: Object.freeze(["PLATFORM_PROFILE", "WORKBOOK_WRITE"]),
  },

  /** The verdict plus the qualifying cited URLs. Still no evidence hosting. */
  CITATION_AND_URLS: {
    scope: "CITATION_AND_URLS",
    outputFields: Object.freeze(["citation", "target-urls"]),
    requiredStages: canonical([
      ...BASE_STAGES,
      "SOURCES_SETTLED",
      "EXTRACTED",
      "CLASSIFIED",
      "WRITTEN",
      "VERIFIED",
    ]),
    dependencies: Object.freeze(["PLATFORM_PROFILE", "WORKBOOK_WRITE"]),
  },
});

export function taskScopeDefinition(scope: TaskScope): TaskScopeDefinition {
  return DEFINITIONS[scope];
}

/**
 * Whether a scope needs evidence hosting.
 *
 * Used by readiness so that a missing Screencast configuration blocks a FULL run
 * before a browser opens, and does not block a CITATION_ONLY run at all.
 */
export function scopeRequiresScreencast(scope: TaskScope): boolean {
  return DEFINITIONS[scope].dependencies.includes("SCREENCAST");
}

export function scopeRequiresTargetNames(scope: TaskScope): boolean {
  return DEFINITIONS[scope].dependencies.includes("TARGET_NAMES");
}

export function scopeRequiresWorkbookWrite(scope: TaskScope): boolean {
  return DEFINITIONS[scope].dependencies.includes("WORKBOOK_WRITE");
}
