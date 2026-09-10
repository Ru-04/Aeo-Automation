/**
 * The vocabulary of task scopes, and nothing else.
 *
 * The scope *definitions* -- which stages a scope runs, which output fields it
 * writes, which production capabilities it depends on -- are application policy
 * and live in `application/task-scope.ts`, which re-exports everything here so
 * existing importers are unaffected.
 *
 * Only the names live in the domain, because a run plan records the scope it was
 * approved under and the domain may not import from the application layer.
 */

export const TASK_SCOPES = Object.freeze([
  "FULL",
  "SCREENSHOT_ONLY",
  "CITATION_ONLY",
  "CITATION_AND_URLS",
] as const);

export type TaskScope = (typeof TASK_SCOPES)[number];

export function isTaskScope(value: unknown): value is TaskScope {
  return TASK_SCOPES.includes(value as TaskScope);
}

/** Production capabilities a scope depends on, checked before any browser opens. */
export type ScopeDependency = "PLATFORM_PROFILE" | "SCREENCAST" | "WORKBOOK_WRITE" | "TARGET_NAMES";
