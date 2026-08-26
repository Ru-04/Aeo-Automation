import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { ArtifactRepository } from "../src/persistence/artifact-repository.js";
import { createTestLayout } from "./test-layout.js";

test("ArtifactRepository writes atomically and returns an immutable checksummed reference", () => {
  const fixture = createTestLayout();
  try {
    const repository = new ArtifactRepository(fixture.layout);
    const reference = repository.write({
      runId: "run-one",
      kind: "diagnostic",
      logicalName: "observation.json",
      contentType: "application/json",
      data: '{"safe":true}',
    });
    assert.equal(reference.immutable, true);
    assert.equal(Object.isFrozen(reference), true);
    assert.equal(repository.read(reference).toString("utf8"), '{"safe":true}');
    assert.equal(repository.verify(reference).valid, true);

    const metadataPath = join(
      fixture.layout.artifacts,
      "run-one",
      "diagnostic",
      reference.artifactId,
      "metadata.json",
    );
    const metadata = JSON.parse(readFileSync(metadataPath, "utf8")) as { sha256: string };
    assert.equal(metadata.sha256, reference.sha256);
  } finally {
    fixture.cleanup();
  }
});

test("ArtifactRepository detects corrupted content", () => {
  const fixture = createTestLayout();
  try {
    const repository = new ArtifactRepository(fixture.layout);
    const reference = repository.write({
      runId: "run-one",
      kind: "diagnostic",
      logicalName: "same-size.txt",
      contentType: "text/plain",
      data: "hello",
    });
    writeFileSync(join(fixture.layout.artifacts, reference.relativePath), "jello", "utf8");
    const integrity = repository.verify(reference);
    assert.equal(integrity.valid, false);
    assert.equal(integrity.reason, "CHECKSUM_MISMATCH");
    assert.throws(() => repository.read(reference), /integrity failure/u);
  } finally {
    fixture.cleanup();
  }
});

test("ArtifactRepository rejects sensitive browser-data names and cross-client references", () => {
  const first = createTestLayout("client-one", "workspace-one");
  const second = createTestLayout("client-two", "workspace-two");
  try {
    const firstRepository = new ArtifactRepository(first.layout);
    const secondRepository = new ArtifactRepository(second.layout);
    assert.throws(
      () =>
        firstRepository.write({
          runId: "run-one",
          kind: "diagnostic",
          logicalName: "cookies.json",
          contentType: "application/json",
          data: "{}",
        }),
      /prohibited sensitive/u,
    );
    const reference = firstRepository.write({
      runId: "run-one",
      kind: "diagnostic",
      logicalName: "safe.txt",
      contentType: "text/plain",
      data: "safe",
    });
    assert.throws(() => secondRepository.verify(reference), /different client/u);
    assert.throws(
      () =>
        firstRepository.write({
          runId: "run-one",
          kind: "unapproved" as "diagnostic",
          logicalName: "unknown.json",
          contentType: "application/json",
          data: "{}",
        }),
      /not architecture-approved/u,
    );
    assert.throws(
      () =>
        firstRepository.write({
          runId: "run-one",
          kind: "diagnostic",
          logicalName: "account-label.json",
          contentType: "application/json",
          data: "{}",
        }),
      /prohibited sensitive/u,
    );
  } finally {
    first.cleanup();
    second.cleanup();
  }
});
