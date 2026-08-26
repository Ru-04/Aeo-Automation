import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";

import { createTestLayout } from "./test-layout.js";

test("storage layout creates separate client/workspace boundaries", () => {
  const first = createTestLayout("client-one", "workspace-one");
  const second = createTestLayout("client-two", "workspace-two");
  try {
    for (const directory of [
      first.layout.profiles,
      first.layout.runs,
      first.layout.artifacts,
      first.layout.inputs,
      first.layout.outputs,
    ]) {
      assert.equal(existsSync(directory), true, directory);
    }
    assert.notEqual(first.layout.profiles, second.layout.profiles);
    assert.notEqual(first.layout.artifacts, second.layout.artifacts);
  } finally {
    first.cleanup();
    second.cleanup();
  }
});
