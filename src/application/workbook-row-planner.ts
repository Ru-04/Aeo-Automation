import {
  deriveExecutionKey,
  ExecutionIdentityError,
  promptDigest,
} from "../domain/execution-key.js";
import type { ExecutionSpec, ModelPolicy, OutputField, Platform } from "../domain/run-plan.js";
import type { ExecutionStage } from "../domain/stages.js";
import { normalizeWorkbookPlatform, WRITABLE_WORKBOOK_COLUMNS } from "../domain/workbook.js";

export interface ApprovedPlatformConfiguration {
  readonly profileId: string;
  readonly model: string;
  readonly mode?: string;
  /**
   * Absent resolves to PINNED at execution time (`resolveModelPolicy`), so an
   * unpinned run must say so here explicitly. It is carried per platform
   * because the platforms differ: Perplexity and ChatGPT run unpinned on free
   * tiers (DECISIONS.md decisions 6 and 7) while a pinned platform must not
   * inherit that.
   */
  readonly modelPolicy?: ModelPolicy;
}

/**
 * Every value here is an operator-approved run-plan fact (ARCHITECTURE.md
 * section 14). None of them has a default: a planner that falls back to a
 * built-in hostname or sheet silently produces a valid-looking plan aimed at
 * the wrong client, which no downstream check would catch.
 */
export interface ApprovedPlanningConfiguration {
  readonly targetHostname: string;
  readonly sheet: string;
  readonly outputFields: readonly OutputField[];
  readonly platforms: Readonly<Partial<Record<Platform, ApprovedPlatformConfiguration>>>;
  /**
   * Stages every planned execution must complete.
   *
   * Absent keeps the original ten-stage set. It is configurable because a plan
   * must not require a stage no executor implements: such a plan stops for
   * operator review part-way through and reads as a failure rather than as the
   * scope limit it actually is.
   */
  readonly requiredStages?: readonly ExecutionStage[];
}

export interface ApprovedWorkbookRow {
  readonly row: number;
  readonly engine: string;
  readonly promptId: string;
  readonly promptType: string;
  readonly exactPrompt: string;
  readonly existingOutputs: Readonly<Record<string, string | number | null>>;
}

export type WorkbookRowPlanResult =
  | { readonly status: "PLANNED"; readonly execution: ExecutionSpec }
  | {
      readonly status:
        "INVALID_ROW" | "NEEDS_MAPPING" | "NEEDS_REVIEW" | "SKIPPED_ALREADY_COMPLETED";
      readonly row: number;
      readonly reason: string;
    };

export type WorkbookPlanResult =
  | { readonly status: "PLANNED"; readonly rows: readonly WorkbookRowPlanResult[] }
  | { readonly status: "CONFIGURATION_ERROR"; readonly reasons: readonly string[] };

const REQUIRED_STAGES = Object.freeze([
  "READY",
  "SUBMISSION_ARMED",
  "SUBMITTED",
  "ANSWER_STABLE",
  "SOURCES_SETTLED",
  "EXTRACTED",
  "CLASSIFIED",
  "CAPTURED",
  "WRITTEN",
  "VERIFIED",
] as const);

const HOSTNAME_PATTERN = /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/u;
const OUTPUT_FIELDS: readonly OutputField[] = Object.freeze([
  "citation",
  "target-urls",
  "competitors",
  "screenshot",
  "screencast-url",
  "score",
  "named-position",
]);

function validateConfiguration(configuration: ApprovedPlanningConfiguration): readonly string[] {
  const reasons: string[] = [];
  const hostname = configuration.targetHostname.trim().toLowerCase();
  if (hostname === "") reasons.push("TARGET_HOSTNAME_REQUIRED");
  else if (!HOSTNAME_PATTERN.test(hostname))
    reasons.push(`TARGET_HOSTNAME_INVALID: ${configuration.targetHostname}`);
  if (configuration.sheet.trim() === "") reasons.push("SHEET_REQUIRED");
  if (configuration.outputFields.length === 0) reasons.push("OUTPUT_FIELDS_REQUIRED");
  if (configuration.requiredStages !== undefined && configuration.requiredStages.length === 0) {
    reasons.push("REQUIRED_STAGES_MUST_NOT_BE_EMPTY");
  }
  for (const field of configuration.outputFields) {
    if (!OUTPUT_FIELDS.includes(field)) reasons.push(`OUTPUT_FIELD_NOT_APPROVED: ${field}`);
  }
  if (new Set(configuration.outputFields).size !== configuration.outputFields.length) {
    reasons.push("OUTPUT_FIELDS_DUPLICATED");
  }
  if (Object.keys(configuration.platforms).length === 0)
    reasons.push("PLATFORM_CONFIGURATION_REQUIRED");
  for (const [platform, entry] of Object.entries(configuration.platforms)) {
    if (entry === undefined) continue;
    if (entry.profileId.trim() === "") reasons.push(`PROFILE_REQUIRED: ${platform}`);
    if (entry.model.trim() === "") reasons.push(`MODEL_REQUIRED: ${platform}`);
  }
  return Object.freeze(reasons);
}

export class WorkbookRowPlanner {
  /**
   * Builds approved execution specs from inspected workbook rows. All
   * client-specific values arrive through `configuration`; supplying an
   * incomplete configuration is a configuration error, never a default.
   */
  public plan(
    fingerprint: string,
    rows: readonly ApprovedWorkbookRow[],
    configuration: ApprovedPlanningConfiguration,
  ): WorkbookPlanResult {
    const configurationErrors = validateConfiguration(configuration);
    if (configurationErrors.length > 0) {
      return { status: "CONFIGURATION_ERROR", reasons: configurationErrors };
    }
    const targetHostname = configuration.targetHostname.trim().toLowerCase();
    const sheet = configuration.sheet;
    const outputFields = Object.freeze([...configuration.outputFields]);
    const requiredStages = Object.freeze([...(configuration.requiredStages ?? REQUIRED_STAGES)]);
    const scopedColumns = new Set(WRITABLE_WORKBOOK_COLUMNS);
    const identities = new Set<string>();

    const planned = rows.map((row): WorkbookRowPlanResult => {
      if (row.exactPrompt === "")
        return { status: "INVALID_ROW", row: row.row, reason: "PROMPT_EMPTY" };
      const platform = normalizeWorkbookPlatform(row.engine);
      if (platform === undefined)
        return { status: "NEEDS_MAPPING", row: row.row, reason: "PLATFORM_UNRECOGNIZED" };
      const platformConfiguration = configuration.platforms[platform];
      if (platformConfiguration === undefined) {
        return {
          status: "NEEDS_MAPPING",
          row: row.row,
          reason: `PLATFORM_NOT_APPROVED: ${platform}`,
        };
      }
      // Only cells this run is scoped to write count as prior work. A row whose
      // unrelated column happens to be populated is not a completed execution.
      const scopedOutputs = Object.entries(row.existingOutputs).filter(([column]) =>
        scopedColumns.has(column as (typeof WRITABLE_WORKBOOK_COLUMNS)[number]),
      );
      if (
        scopedOutputs.length > 0 &&
        scopedOutputs.every(([, value]) => value !== null && value !== "")
      ) {
        return {
          status: "SKIPPED_ALREADY_COMPLETED",
          row: row.row,
          reason: "OUTPUT_ALREADY_PRESENT",
        };
      }
      // Digest and key both come from the shared derivation, which refuses a
      // "sha256:..." stand-in outright. A caller that holds only a digest must
      // reach the same key without inventing prompt text to hash.
      let promptSha256: string;
      try {
        promptSha256 = promptDigest(row.exactPrompt);
      } catch (error) {
        if (error instanceof ExecutionIdentityError) {
          return { status: "INVALID_ROW", row: row.row, reason: error.code };
        }
        throw error;
      }
      const duplicateIdentity = `${platform}:${promptSha256}`;
      if (identities.has(duplicateIdentity))
        return { status: "NEEDS_REVIEW", row: row.row, reason: "DUPLICATE_PLATFORM_PROMPT" };
      identities.add(duplicateIdentity);
      const executionKey = deriveExecutionKey({
        workbookFingerprint: fingerprint,
        sheet,
        row: row.row,
        platform,
        promptSha256,
      });
      return {
        status: "PLANNED",
        execution: {
          executionKey,
          workbookFingerprint: fingerprint,
          sheet,
          row: row.row,
          ...(row.promptId === "" ? {} : { rowId: row.promptId }),
          platform,
          profileId: platformConfiguration.profileId,
          model: platformConfiguration.model,
          ...(platformConfiguration.mode === undefined ? {} : { mode: platformConfiguration.mode }),
          ...(platformConfiguration.modelPolicy === undefined
            ? {}
            : { modelPolicy: platformConfiguration.modelPolicy }),
          exactPrompt: row.exactPrompt,
          promptSha256,
          targetHostname,
          requiredStages,
          outputFields,
        },
      };
    });
    return { status: "PLANNED", rows: Object.freeze(planned) };
  }
}
