import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import test from "node:test";

import { OutputRepository, OutputAccessError } from "../src/persistence/output-repository.js";
import {
  DEFAULT_MAXIMUM_WORKBOOK_BYTES,
  WorkbookRepository,
  WorkbookUploadError,
} from "../src/persistence/workbook-repository.js";
import { createTestLayout } from "./test-layout.js";

const XLSX = Buffer.from("PK pretend workbook", "utf8");

test("an uploaded workbook is stored opaquely with its fingerprint retained", () => {
  const fixture = createTestLayout();
  try {
    const repository = new WorkbookRepository(fixture.layout);
    const stored = repository.store({
      filename: "Task #35.3 _ LLM brand mention test.xlsx",
      content: XLSX,
      uploadedBy: "principal-one",
    });

    assert.equal(stored.fingerprint, createHash("sha256").update(XLSX).digest("hex"));
    assert.equal(stored.bytes, XLSX.byteLength);
    assert.equal(stored.extension, ".xlsx");
    assert.equal(stored.clientId, "client-one");
    // The display name is sanitized but still recognisable to a human.
    assert.equal(stored.displayName, "Task #35.3 _ LLM brand mention test.xlsx");
    assert.equal(repository.verifyFingerprint(stored.workbookId), true);

    // The stored path is derived from the server-generated id, never the name.
    const path = repository.resolvePayloadPath(stored.workbookId);
    assert.ok(path.includes(stored.workbookId));
    assert.ok(!path.includes("Task #35.3"));
    assert.deepEqual(readFileSync(path), XLSX);
  } finally {
    fixture.cleanup();
  }
});

test("only approved workbook formats within the size limit are accepted", () => {
  const fixture = createTestLayout();
  try {
    const repository = new WorkbookRepository(fixture.layout, 64);
    assert.throws(
      () => repository.store({ filename: "notes.txt", content: XLSX, uploadedBy: "principal-one" }),
      (error: unknown) =>
        error instanceof WorkbookUploadError && error.code === "UNSUPPORTED_FORMAT",
    );
    assert.throws(
      () =>
        repository.store({ filename: "payload.exe", content: XLSX, uploadedBy: "principal-one" }),
      (error: unknown) =>
        error instanceof WorkbookUploadError && error.code === "UNSUPPORTED_FORMAT",
    );
    assert.throws(
      () =>
        repository.store({
          filename: "big.xlsx",
          content: Buffer.alloc(65),
          uploadedBy: "principal-one",
        }),
      (error: unknown) => error instanceof WorkbookUploadError && error.code === "FILE_TOO_LARGE",
    );
    assert.throws(
      () =>
        repository.store({
          filename: "empty.xlsx",
          content: Buffer.alloc(0),
          uploadedBy: "principal-one",
        }),
      (error: unknown) => error instanceof WorkbookUploadError && error.code === "EMPTY_FILE",
    );
    assert.equal(
      new WorkbookRepository(fixture.layout).maximumWorkbookBytes,
      DEFAULT_MAXIMUM_WORKBOOK_BYTES,
    );
  } finally {
    fixture.cleanup();
  }
});

test("a traversal identifier cannot reach outside the workbook namespace", () => {
  const fixture = createTestLayout();
  try {
    const repository = new WorkbookRepository(fixture.layout);
    // Reported as absence, never as a path error that would confirm a location.
    assert.equal(repository.get("../../etc/passwd"), undefined);
    assert.equal(repository.get(".."), undefined);
    assert.equal(repository.get("nope"), undefined);
  } finally {
    fixture.cleanup();
  }
});

test("one tenant cannot read another tenant's workbook by identifier", () => {
  const first = createTestLayout("client-one", "workspace-one");
  const second = createTestLayout("client-two", "workspace-two");
  try {
    const stored = new WorkbookRepository(first.layout).store({
      filename: "book.xlsx",
      content: XLSX,
      uploadedBy: "principal-one",
    });
    // A different tenant holding a valid identifier still sees nothing.
    assert.equal(new WorkbookRepository(second.layout).get(stored.workbookId), undefined);
    assert.equal(new WorkbookRepository(second.layout).list().length, 0);
    assert.equal(new WorkbookRepository(first.layout).list().length, 1);
  } finally {
    first.cleanup();
    second.cleanup();
  }
});

test("a workbook edited after upload fails its fingerprint check", () => {
  const fixture = createTestLayout();
  try {
    const repository = new WorkbookRepository(fixture.layout);
    const stored = repository.store({
      filename: "book.xlsx",
      content: XLSX,
      uploadedBy: "principal-one",
    });
    writeFileSync(repository.resolvePayloadPath(stored.workbookId), "tampered");
    assert.equal(repository.verifyFingerprint(stored.workbookId), false);
  } finally {
    fixture.cleanup();
  }
});

test("an output is retrievable only through its own job", () => {
  const fixture = createTestLayout();
  try {
    const repository = new OutputRepository(fixture.layout);
    const input = {
      jobId: "job-one",
      workbookId: "workbook-one",
      displayName: "results.xlsx",
      extension: ".xlsx",
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    } as const;
    const allocated = repository.allocate(input);
    writeFileSync(allocated.destinationPath, XLSX);
    const record = repository.register(allocated, input);

    assert.equal(record.sha256, createHash("sha256").update(XLSX).digest("hex"));
    assert.deepEqual(repository.read(record.outputId, "job-one").content, XLSX);
    assert.throws(
      () => repository.read(record.outputId, "job-two"),
      (error: unknown) => error instanceof OutputAccessError && error.code === "OWNERSHIP_MISMATCH",
    );
    assert.equal(repository.listForJob("job-one").length, 1);
    assert.equal(repository.listForJob("job-two").length, 0);
  } finally {
    fixture.cleanup();
  }
});

test("a tampered output is refused rather than served", () => {
  const fixture = createTestLayout();
  try {
    const repository = new OutputRepository(fixture.layout);
    const input = {
      jobId: "job-one",
      workbookId: "workbook-one",
      displayName: "results.xlsx",
      extension: ".xlsx",
      contentType: "application/octet-stream",
    } as const;
    const allocated = repository.allocate(input);
    writeFileSync(allocated.destinationPath, XLSX);
    const record = repository.register(allocated, input);

    writeFileSync(allocated.destinationPath, Buffer.alloc(XLSX.byteLength, 0));
    assert.throws(
      () => repository.read(record.outputId, "job-one"),
      (error: unknown) => error instanceof OutputAccessError && error.code === "INTEGRITY_FAILURE",
    );
  } finally {
    fixture.cleanup();
  }
});

test("another tenant cannot read an output even with a valid identifier", () => {
  const first = createTestLayout("client-one", "workspace-one");
  const second = createTestLayout("client-two", "workspace-two");
  try {
    const repository = new OutputRepository(first.layout);
    const input = {
      jobId: "job-one",
      workbookId: "workbook-one",
      displayName: "results.xlsx",
      extension: ".xlsx",
      contentType: "application/octet-stream",
    } as const;
    const allocated = repository.allocate(input);
    writeFileSync(allocated.destinationPath, XLSX);
    const record = repository.register(allocated, input);

    assert.throws(
      () => new OutputRepository(second.layout).read(record.outputId, "job-one"),
      (error: unknown) => error instanceof OutputAccessError && error.code === "UNKNOWN_OUTPUT",
    );
  } finally {
    first.cleanup();
    second.cleanup();
  }
});
