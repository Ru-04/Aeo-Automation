import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { AuditLog } from "../src/logging/audit-log.js";
import { createTestLayout } from "./test-layout.js";

test("AuditLog redacts structured and embedded secrets", () => {
  const fixture = createTestLayout();
  try {
    const log = new AuditLog(fixture.layout);
    const event = log.write({
      runId: "run-one",
      category: "security",
      action: "header authorization=top-secret",
      outcome: "INFO",
      details: {
        cookie: "session-cookie-value",
        exactPrompt: "private prompt value",
        accountLabel: "private account label",
        nested: {
          token: "access-token-value",
          password: "password-value",
          browserStorage: { secret: "never-write-this" },
          profileContents: "profile-data",
          message: "Bearer abc.def.ghi password=hunter2",
          safe: "visible",
        },
      },
    });
    assert.equal(event.details.cookie, "[REDACTED]");
    assert.match(event.action, /\[REDACTED\]/u);

    const persisted = readFileSync(join(fixture.layout.runs, "run-one", "audit.jsonl"), "utf8");
    for (const forbidden of [
      "session-cookie-value",
      "access-token-value",
      "password-value",
      "never-write-this",
      "profile-data",
      "hunter2",
      "abc.def.ghi",
      "top-secret",
      "private prompt value",
      "private account label",
    ]) {
      assert.equal(persisted.includes(forbidden), false, forbidden);
    }
    assert.equal(persisted.includes("visible"), true);
  } finally {
    fixture.cleanup();
  }
});
