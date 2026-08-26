import assert from "node:assert/strict";
import test from "node:test";

import { createReleaseGateReport, gate } from "../src/domain/release-gate.js";

test("release gate report passes only when every item passes", () => {
  const passing = createReleaseGateReport([gate("one", "One", true, "ok")]);
  assert.equal(passing.overall, "PASS");

  const failing = createReleaseGateReport([
    gate("one", "One", true, "ok"),
    gate("two", "Two", false, "failed"),
  ]);
  assert.equal(failing.overall, "FAIL");
  assert.deepEqual(
    failing.items.map((item) => item.status),
    ["PASS", "FAIL"],
  );
});
