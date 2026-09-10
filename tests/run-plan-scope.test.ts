import assert from "node:assert/strict";
import test from "node:test";

import { planExecutionPolicy } from "../src/application/platform-execution-policy.js";
import {
  approveRunPlan,
  createDraftRunPlan,
  hashRunPlanDefinition,
  verifyApprovedRunPlan,
  type DraftRunPlanInput,
} from "../src/application/run-plan-service.js";
import {
  RunPlanScopeMissingError,
  requirePlanScope,
  type RunPlanScope,
} from "../src/domain/run-plan.js";

/**
 * The task scope and the target's approved names travel on the plan.
 *
 * Before this, both lived only in whichever `PlatformExecutionPolicy` a process
 * happened to construct. The MCP service and the worker each built their own
 * with `defaultPlatformExecutionPolicy(sheet)` and no options, so target display
 * names were always empty and every `FULL` job failed its scope-dependency check
 * before it could be queued -- while a workbook benchmarking a different brand
 * could not have been satisfied by any single global value anyway.
 *
 * These tests pin the three properties that make the fix trustworthy: the values
 * survive drafting, approval and reconstruction; changing them invalidates the
 * approval; and a plan that records none refuses to execute rather than
 * inventing them.
 */

const FINGERPRINT = "a".repeat(64);
const PROMPT_SHA = "b".repeat(64);

const FULL_STAGES = [
  "READY",
  "SUBMISSION_ARMED",
  "SUBMITTED",
  "EXTRACTED",
  "CLASSIFIED",
  "CAPTURED",
  "UPLOADED",
  "SHARE_URL",
  "WRITTEN",
  "VERIFIED",
] as const;

function scope(overrides: Partial<RunPlanScope> = {}): RunPlanScope {
  return {
    taskScope: "FULL",
    targetHostname: "totalimageworks.com",
    targetDisplayNames: ["Total Image Works", "totalimageworks"],
    requiredStages: [...FULL_STAGES],
    ...overrides,
  };
}

function planInput(overrides: Partial<DraftRunPlanInput> = {}): DraftRunPlanInput {
  return {
    planId: "plan-scope",
    clientId: "client-one",
    workspaceId: "workspace-one",
    profileId: "chatgpt-profile",
    revision: 1,
    createdAt: "2026-09-07T00:00:00.000Z",
    inputFingerprint: FINGERPRINT,
    failurePolicy: "STOP",
    scope: scope(),
    executions: [
      {
        executionKey: "execution-one",
        workbookFingerprint: FINGERPRINT,
        sheet: "Benchmark",
        row: 3,
        rowId: "P1",
        platform: "chatgpt",
        profileId: "chatgpt-profile",
        model: "NOT_PINNED",
        modelPolicy: "UNPINNED_FREE_TIER",
        mode: "NOT_PINNED",
        exactPrompt: "a prompt that stays local",
        promptSha256: PROMPT_SHA,
        targetHostname: "totalimageworks.com",
        requiredStages: [...FULL_STAGES],
        outputFields: ["citation", "score", "named-position"],
      },
    ],
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/* The values survive the whole path                                          */
/* -------------------------------------------------------------------------- */

test("the scope survives drafting, approval and policy reconstruction", () => {
  const draft = createDraftRunPlan(planInput());
  assert.equal(draft.scope?.taskScope, "FULL");
  assert.deepEqual(draft.scope?.targetDisplayNames, ["Total Image Works", "totalimageworks"]);

  const approved = approveRunPlan(draft, "operator-one", "2026-09-07T00:01:00.000Z");
  assert.equal(approved.scope?.taskScope, "FULL");
  assert.deepEqual(approved.scope?.targetHostname, "totalimageworks.com");
  assert.ok(verifyApprovedRunPlan(approved));

  // What the worker does: rebuild the policy from the plan alone. This is the
  // step that used to produce an empty target-name list no FULL run could pass.
  const policy = planExecutionPolicy(approved);
  assert.equal(policy.taskScope, "FULL");
  assert.deepEqual(policy.targetDisplayNames, ["Total Image Works", "totalimageworks"]);
  assert.deepEqual(policy.requiredStages, [...FULL_STAGES]);
  assert.equal(policy.sheet, "Benchmark");
  // Profile, model and mode come from the plan's own executions, not from a
  // default table this process happens to carry.
  assert.equal(policy.profileFor("chatgpt"), "chatgpt-profile");
  assert.equal(policy.configurationFor("chatgpt")?.modelPolicy, "UNPINNED_FREE_TIER");
  assert.equal(policy.configurationFor("gemini"), undefined);
});

test("the reconstructed policy carries the approved stages, not today's scope table", () => {
  // A plan approved under a narrower stage list keeps it. Recomputing from the
  // scope definition would silently add stages nobody approved if that table
  // ever changed.
  const narrowed = ["READY", "SUBMISSION_ARMED", "SUBMITTED", "ANSWER_STABLE"] as const;
  const approved = approveRunPlan(
    createDraftRunPlan(
      planInput({
        scope: scope({ taskScope: "CITATION_ONLY", requiredStages: [...narrowed] }),
      }),
    ),
    "operator-one",
  );
  assert.deepEqual(planExecutionPolicy(approved).requiredStages, [...narrowed]);
});

/* -------------------------------------------------------------------------- */
/* The hash covers them                                                       */
/* -------------------------------------------------------------------------- */

test("changing a target display name invalidates the plan hash", () => {
  const original = hashRunPlanDefinition(createDraftRunPlan(planInput()));

  for (const changed of [
    ["Total Image Works"],
    ["Total Image Works", "totalimageworks", "TIW"],
    ["totalimageworks", "Total Image Works"],
    ["Total Image Works ltd", "totalimageworks"],
  ]) {
    const other = hashRunPlanDefinition(
      createDraftRunPlan(planInput({ scope: scope({ targetDisplayNames: changed }) })),
    );
    assert.notEqual(
      other,
      original,
      `changing the approved names to [${changed.join(", ")}] must not keep the approval valid`,
    );
  }
});

test("changing the task scope, the hostname or the stage list invalidates the hash", () => {
  const original = hashRunPlanDefinition(createDraftRunPlan(planInput()));

  const differentScope = hashRunPlanDefinition(
    createDraftRunPlan(
      planInput({ scope: scope({ taskScope: "CITATION_ONLY", targetDisplayNames: ["x"] }) }),
    ),
  );
  assert.notEqual(differentScope, original);

  const differentHost = hashRunPlanDefinition(
    createDraftRunPlan(planInput({ scope: scope({ targetHostname: "example.com" }) })),
  );
  assert.notEqual(differentHost, original);

  const differentStages = hashRunPlanDefinition(
    createDraftRunPlan(
      planInput({
        scope: scope({ requiredStages: ["READY", "SUBMISSION_ARMED", "SUBMITTED"] }),
      }),
    ),
  );
  assert.notEqual(differentStages, original);
});

test("an approval issued before the names changed no longer verifies", () => {
  const approved = approveRunPlan(createDraftRunPlan(planInput()), "operator-one");
  // Exactly the attack the hash exists to stop: keep the approval record, change
  // what the run is scored against.
  const rescored = {
    ...approved,
    scope: scope({ targetDisplayNames: ["Some Other Brand"] }),
  };
  assert.equal(verifyApprovedRunPlan(rescored), false);
});

/* -------------------------------------------------------------------------- */
/* Validation refuses what cannot be scored                                   */
/* -------------------------------------------------------------------------- */

test("a scope that scores the answer cannot be approved with no target names", () => {
  // An empty list does not produce a missing score. It produces a confident zero
  // on every row, which reads as a measured result.
  assert.throws(
    () => createDraftRunPlan(planInput({ scope: scope({ targetDisplayNames: [] }) })),
    /at least one target display name/iu,
  );
});

test("a scope that does not score the answer may carry no target names", () => {
  const draft = createDraftRunPlan(
    planInput({ scope: scope({ taskScope: "CITATION_ONLY", targetDisplayNames: [] }) }),
  );
  assert.deepEqual(draft.scope?.targetDisplayNames, []);
});

test("a malformed scope is refused", () => {
  const cases: [Partial<RunPlanScope>, RegExp][] = [
    [{ targetHostname: "https://totalimageworks.com" }, /bare lowercase hostname/iu],
    [{ targetHostname: "TotalImageWorks.com" }, /bare lowercase hostname/iu],
    [{ targetHostname: "localhost" }, /bare lowercase hostname/iu],
    [{ targetDisplayNames: ["Total Image Works", "total image works"] }, /duplicate/iu],
    [{ targetDisplayNames: ["  padded  "] }, /whitespace|space/iu],
    [{ requiredStages: [] }, /requiredStages/u],
  ];
  for (const [overrides, expected] of cases) {
    assert.throws(
      () => createDraftRunPlan(planInput({ scope: scope(overrides) })),
      expected,
      `expected ${JSON.stringify(overrides)} to be refused`,
    );
  }
});

/* -------------------------------------------------------------------------- */
/* Compatibility, and the refusal that replaces it                            */
/* -------------------------------------------------------------------------- */

test("a plan predating the scope keeps its hash and its approval", () => {
  // Compatibility that matters: the hashed projection of an older plan is
  // byte-identical to what it was, so a recorded approval still verifies and the
  // plan stays readable.
  const legacyInput = { ...planInput() };
  delete (legacyInput as { scope?: unknown }).scope;

  const legacy = createDraftRunPlan(legacyInput);
  assert.equal(legacy.scope, undefined);
  const approved = approveRunPlan(legacy, "operator-one");
  assert.ok(verifyApprovedRunPlan(approved), "an older approval must still verify");

  // And the scope's presence is what changes the hash, not merely its content.
  assert.notEqual(
    hashRunPlanDefinition(legacy),
    hashRunPlanDefinition(createDraftRunPlan(planInput())),
  );
});

test("a plan predating the scope refuses to execute, with an actionable message", () => {
  const legacyInput = { ...planInput() };
  delete (legacyInput as { scope?: unknown }).scope;
  const approved = approveRunPlan(createDraftRunPlan(legacyInput), "operator-one");

  // Fails closed. Defaulting would mean choosing a task scope and a set of names
  // on the plan's behalf, and every one of those choices changes what the run
  // measures.
  assert.throws(() => requirePlanScope(approved), RunPlanScopeMissingError);
  assert.throws(() => planExecutionPolicy(approved), /re-plan the workbook/iu);
});
