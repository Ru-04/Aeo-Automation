import type { ExecutionStage } from "../domain/stages.js";
import type { ModelPolicy, OutputField, Platform, RunPlanDefinition } from "../domain/run-plan.js";
import {
  requirePlanScope,
  resolveExecutionProfileId,
  resolveModelPolicy,
} from "../domain/run-plan.js";
import { taskScopeDefinition, type TaskScope } from "./task-scope.js";

export interface PlatformExecutionEntry {
  readonly profileId: string;
  /** A policy marker under an unpinned policy, never an invented model name. */
  readonly model: string;
  readonly mode?: string;
  readonly modelPolicy: ModelPolicy;
}

/**
 * The operator-approved execution facts the planner needs but a remote caller
 * must never supply.
 *
 * Model, mode and profile decide which account answers and under what
 * conditions, so they are operating policy, not request input. A remote user
 * choosing them would be choosing whose account to spend and which benchmark
 * the numbers describe.
 *
 * The defaults below are transcriptions of recorded decisions, not guesses:
 * DECISIONS.md decision 6 (Perplexity unpinned free tier), decision 7 (ChatGPT
 * unpinned free tier), decision 12 (whichever model the account already has
 * selected, so column D is never written).
 */
export interface PlatformExecutionPolicy {
  readonly sheet: string;
  /** The frozen task scope this policy plans for. */
  readonly taskScope: TaskScope;
  /** Approved names the target is known by; empty makes score/position unestablishable. */
  readonly targetDisplayNames: readonly string[];
  readonly outputFields: readonly OutputField[];
  readonly requiredStages: readonly ExecutionStage[];
  readonly failurePolicy: RunPlanDefinition["failurePolicy"];
  configurationFor(platform: Platform): PlatformExecutionEntry | undefined;
  profileFor(platform: Platform): string | undefined;
}

export interface PlatformExecutionPolicyOptions {
  readonly sheet: string;
  readonly platforms: Readonly<Partial<Record<Platform, PlatformExecutionEntry>>>;
  /** Defaults to FULL; the scope decides output fields and required stages. */
  readonly taskScope?: TaskScope;
  readonly targetDisplayNames?: readonly string[];
  /** Overrides the scope's fields. Supply only when the operator narrowed them. */
  readonly outputFields?: readonly OutputField[];
  readonly requiredStages?: readonly ExecutionStage[];
  readonly failurePolicy?: RunPlanDefinition["failurePolicy"];
}

/**
 * Stages the system can execute end to end.
 *
 * The platform adapters own READY through CAPTURED; the post-capture executors
 * own CLASSIFIED, UPLOADED, SHARE_URL, WRITTEN and VERIFIED, and
 * `CompositeStageExecutor` routes between them. This list moved forward only
 * once every one of those executors existed and was tested, because a plan that
 * requires a stage nothing implements stops mid-run and reads as a failure.
 *
 * The order is `EXECUTION_STAGES` order, which places CLASSIFIED before
 * CAPTURED: `planExecutionStages` refuses any other ordering, and classification
 * depends on the extraction artifact rather than on the capture, so nothing is
 * lost by it.
 */
export const CURRENTLY_EXECUTABLE_STAGES: readonly ExecutionStage[] = Object.freeze([
  "READY",
  "SUBMISSION_ARMED",
  "SUBMITTED",
  "ANSWER_STABLE",
  "SOURCES_SETTLED",
  "EXTRACTED",
  "CLASSIFIED",
  "CAPTURED",
  "UPLOADED",
  "SHARE_URL",
  "WRITTEN",
  "VERIFIED",
]);

/**
 * Output fields written by default.
 *
 * `screencast-url` rather than `screenshot`: both resolve to column N, the
 * builder refuses a plan requesting both, and a share URL is what makes the
 * evidence openable by a reader of the workbook.
 *
 * `score` and `named-position` are deliberately absent. They require an approved
 * provider judgment, which is a human decision rather than a measurement; a plan
 * that demanded them without one would stop every row for review. A deployment
 * that supplies judgments can add them explicitly.
 */
export const DEFAULT_OUTPUT_FIELDS: readonly OutputField[] = Object.freeze([
  "citation",
  "target-urls",
  "competitors",
  "screencast-url",
]);

export class StaticPlatformExecutionPolicy implements PlatformExecutionPolicy {
  public readonly sheet: string;
  public readonly taskScope: TaskScope;
  public readonly targetDisplayNames: readonly string[];
  public readonly outputFields: readonly OutputField[];
  public readonly requiredStages: readonly ExecutionStage[];
  public readonly failurePolicy: RunPlanDefinition["failurePolicy"];
  private readonly platforms: Readonly<Partial<Record<Platform, PlatformExecutionEntry>>>;

  public constructor(options: PlatformExecutionPolicyOptions) {
    if (options.sheet.trim() === "") throw new Error("policy sheet must not be empty");
    this.sheet = options.sheet;
    this.taskScope = options.taskScope ?? "FULL";
    this.targetDisplayNames = Object.freeze(
      [...(options.targetDisplayNames ?? [])].filter((name) => name.trim() !== ""),
    );
    this.platforms = Object.freeze({ ...options.platforms });
    // The scope is the authority for both, so a narrowed scope automatically
    // stops requiring the stages its outputs do not depend on.
    const definition = taskScopeDefinition(this.taskScope);
    this.outputFields = Object.freeze([...(options.outputFields ?? definition.outputFields)]);
    this.requiredStages = Object.freeze([...(options.requiredStages ?? definition.requiredStages)]);
    // STOP is the default because an unattended remote batch that continues past
    // a failure can burn an account's quota reproducing the same fault on every
    // remaining row. Continuing is an explicit operator choice.
    this.failurePolicy = options.failurePolicy ?? "STOP";
  }

  public configurationFor(platform: Platform): PlatformExecutionEntry | undefined {
    return this.platforms[platform];
  }

  public profileFor(platform: Platform): string | undefined {
    return this.platforms[platform]?.profileId;
  }
}

/**
 * The policy this workstation currently runs under.
 *
 * Profile identifiers match the registry entries recorded in the handoff:
 * `chatgpt-user-profile`, `gemini-user-profile` (real Chrome, decision 11) and
 * `perplexity-profile`. Perplexity's mode is pinned to `Search` because mode
 * changes what the platform does, while models stay unpinned per decisions 6, 7
 * and 12.
 */
export function defaultPlatformExecutionPolicy(
  sheet: string,
  options: { readonly taskScope?: TaskScope; readonly targetDisplayNames?: readonly string[] } = {},
): StaticPlatformExecutionPolicy {
  return new StaticPlatformExecutionPolicy({
    sheet,
    ...(options.taskScope === undefined ? {} : { taskScope: options.taskScope }),
    ...(options.targetDisplayNames === undefined
      ? {}
      : { targetDisplayNames: options.targetDisplayNames }),
    platforms: {
      chatgpt: {
        profileId: "chatgpt-user-profile",
        model: "NOT_PINNED",
        mode: "NOT_PINNED",
        modelPolicy: "UNPINNED_FREE_TIER",
      },
      gemini: {
        profileId: "gemini-user-profile",
        model: "NOT_PINNED",
        mode: "NOT_PINNED",
        modelPolicy: "UNPINNED_FREE_TIER",
      },
      perplexity: {
        profileId: "perplexity-profile",
        model: "NOT_PINNED",
        mode: "Search",
        modelPolicy: "UNPINNED_FREE_TIER",
      },
    },
  });
}

/**
 * Rebuilds the execution policy a plan was approved under, from the plan itself.
 *
 * The worker used to call `defaultPlatformExecutionPolicy(sheet)` with no
 * options, which produced a `FULL` scope with no target display names -- a
 * policy no `FULL` job could satisfy, and one that had nothing to do with what
 * the plan was actually approved for. Reading the policy back out of the
 * immutable plan means the run executes under the terms a human reviewed, and
 * two workbooks benchmarking two different brands do not have to agree.
 *
 * Every value here comes from the plan. Nothing is defaulted, and nothing is
 * read from a request or from global configuration.
 */
export function planExecutionPolicy(plan: RunPlanDefinition): StaticPlatformExecutionPolicy {
  const scope = requirePlanScope(plan);
  const platforms: Partial<Record<Platform, PlatformExecutionEntry>> = {};
  // Built from the executions rather than from configuration: these are the
  // exact profile, model and mode each platform was planned with.
  for (const execution of plan.executions) {
    if (platforms[execution.platform] !== undefined) continue;
    platforms[execution.platform] = {
      profileId: resolveExecutionProfileId(plan, execution),
      model: execution.model,
      ...(execution.mode === undefined ? {} : { mode: execution.mode }),
      modelPolicy: resolveModelPolicy(execution),
    };
  }

  const sheet = plan.executions[0]?.sheet;
  if (sheet === undefined) throw new Error("A run plan with no executions has no sheet");

  return new StaticPlatformExecutionPolicy({
    sheet,
    taskScope: scope.taskScope,
    targetDisplayNames: scope.targetDisplayNames,
    // The approved stage list, not what this build would derive today. A plan
    // approved under one stage set must not silently acquire another because
    // the scope definition changed after approval.
    requiredStages: scope.requiredStages,
    failurePolicy: plan.failurePolicy,
    platforms,
  });
}
