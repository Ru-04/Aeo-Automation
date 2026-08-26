import assert from "node:assert/strict";
import test from "node:test";

import { parseRunChatGPTArgs } from "../src/cli/run-chatgpt-command.js";

test("run-chatgpt CLI parser requires explicit scoped and supervised inputs", () => {
  const parsed = parseRunChatGPTArgs([
    "--client",
    "client-one",
    "--workspace",
    "workspace-one",
    "--plan",
    "plan-one",
    "--revision",
    "1",
    "--profile",
    "profile-one",
    "--execution",
    "execution-one",
    "--confirm",
    "--completion-policy-version",
    "chatgpt-completion-v1",
    "--stable-polls",
    "2",
    "--maximum-polls",
    "4",
  ]);
  assert.equal(parsed.operatorConfirmed, true);
  assert.equal(parsed.planId, "plan-one");
  assert.equal(parsed.completionPolicy.stablePollsRequired, 2);
  assert.match(parsed.runId, /^run-/u);
});

test("run-chatgpt CLI parser rejects an incomplete policy or unsafe poll bound", () => {
  assert.throws(
    () =>
      parseRunChatGPTArgs([
        "--client",
        "client-one",
        "--workspace",
        "workspace-one",
        "--plan",
        "plan-one",
        "--revision",
        "1",
        "--profile",
        "profile-one",
        "--execution",
        "execution-one",
        "--completion-policy-version",
        "chatgpt-completion-v1",
        "--stable-polls",
        "5",
        "--maximum-polls",
        "4",
      ]),
    /stable-polls/u,
  );
});
