import type { ArtifactKind, ArtifactReference } from "../../domain/artifacts.js";
import type { ArtifactRepository } from "../../persistence/artifact-repository.js";

export type ExecutionArtifactLookup =
  | { readonly status: "FOUND"; readonly reference: ArtifactReference }
  | { readonly status: "ABSENT" }
  | {
      readonly status: "AMBIGUOUS";
      readonly count: number;
    }
  | { readonly status: "INTEGRITY_FAILURE"; readonly reason: string };

/**
 * The logical-name prefix every artifact of one execution carries.
 *
 * Adapters name their artifacts `<executionKey>-<what>.<ext>`, which is what
 * makes an execution's own evidence identifiable among a run's artifacts.
 */
export function executionArtifactPrefix(executionKey: string): string {
  return `${executionKey}-`;
}

/**
 * Finds one artifact belonging to THIS execution of THIS run.
 *
 * Three things are checked, and all three matter:
 *
 * - `runId` must match, so a resumed run cannot read a different run's evidence;
 * - the logical name must carry this execution's key, so a multi-row run cannot
 *   classify row 4's answer into row 3's cells;
 * - the stored bytes must still hash to the recorded digest, so a corrupted or
 *   replaced artifact fails rather than being classified.
 *
 * Post-capture stages exist precisely to turn stored evidence into workbook
 * values, so reading the wrong evidence is the failure mode that matters most
 * here -- it produces a confident, wrong, written result.
 */
export function findExecutionArtifact(
  artifacts: readonly ArtifactReference[] | undefined,
  repository: ArtifactRepository,
  criteria: {
    readonly runId: string;
    readonly executionKey: string;
    readonly kind: ArtifactKind;
    /** Distinguishes artifacts of the same kind, e.g. `-upload.json` vs `-share-url.json`. */
    readonly logicalNameSuffix?: string;
  },
): ExecutionArtifactLookup {
  if (artifacts === undefined) return { status: "ABSENT" };
  const prefix = executionArtifactPrefix(criteria.executionKey);
  const matches = artifacts.filter(
    (artifact) =>
      artifact.runId === criteria.runId &&
      artifact.kind === criteria.kind &&
      artifact.logicalName.startsWith(prefix) &&
      (criteria.logicalNameSuffix === undefined ||
        artifact.logicalName.endsWith(criteria.logicalNameSuffix)),
  );
  if (matches.length === 0) return { status: "ABSENT" };

  // Later attempts append newer artifacts of the same kind. The most recent one
  // describes the state the run actually reached, so it wins -- but only when
  // the ordering is unambiguous.
  const ordered = [...matches].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const newest = ordered.at(-1);
  if (newest === undefined) return { status: "ABSENT" };
  const contemporaries = ordered.filter((artifact) => artifact.createdAt === newest.createdAt);
  if (contemporaries.length > 1) {
    return { status: "AMBIGUOUS", count: contemporaries.length };
  }

  const integrity = repository.verify(newest);
  if (!integrity.valid) {
    return { status: "INTEGRITY_FAILURE", reason: integrity.reason ?? "UNKNOWN" };
  }
  return { status: "FOUND", reference: newest };
}

/** Reads and parses a JSON artifact that has already passed its integrity check. */
export function readJsonArtifact<T>(
  repository: ArtifactRepository,
  reference: ArtifactReference,
): T {
  return JSON.parse(repository.read(reference).toString("utf8")) as T;
}
