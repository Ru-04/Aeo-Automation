import assert from "node:assert/strict";
import test from "node:test";

import {
  EvidenceUploadStageExecutor,
  deriveUploadIdentity,
  deriveUploadName,
  type ShareUrlArtifact,
  type UploadReceiptArtifact,
} from "../src/application/stages/evidence-upload-stage.js";
import {
  isScreencastItemUrl,
  type ScreencastAdapter,
} from "../src/browser/adapters/screencast/contracts.js";
import { matchItemAnchors } from "../src/browser/adapters/screencast/screencast-adapter.js";
import type { ArtifactReference } from "../src/domain/artifacts.js";
import { ArtifactRepository } from "../src/persistence/artifact-repository.js";
import { FakeScreencastAdapter } from "../src/testing/fake-screencast-adapter.js";
import { createTestLayout } from "./test-layout.js";
import { EXECUTION_KEY, RUN_ID, stageContext, writeCapture } from "./post-capture-fixture.js";

const PLAN_ID = "plan-post-capture";

function executor(
  artifacts: ArtifactRepository,
  screencast: ScreencastAdapter,
): EvidenceUploadStageExecutor {
  return new EvidenceUploadStageExecutor({
    artifacts,
    screencast,
    clientId: "client-one",
    workspaceId: "workspace-one",
    planId: PLAN_ID,
  });
}

/** Persists a stage's returned artifact so a later stage can find it. */
function persist(
  artifacts: ArtifactRepository,
  draft: { kind: string; logicalName: string; contentType: string; data: string | Uint8Array },
): ArtifactReference {
  return artifacts.write({
    runId: RUN_ID,
    kind: draft.kind as "upload-receipt",
    logicalName: draft.logicalName,
    contentType: draft.contentType,
    data: draft.data,
  });
}

test("a validated capture uploads and yields a per-item share URL", async () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    const capture = writeCapture(artifacts);
    const screencast = new FakeScreencastAdapter();
    const stage = executor(artifacts, screencast);

    const uploaded = await stage.upload(stageContext("UPLOADED", [capture]));
    assert.equal(uploaded.outcome, "SUCCESS");
    const receipt = JSON.parse(String(uploaded.artifact?.data)) as UploadReceiptArtifact;
    assert.equal(receipt.disposition, "UPLOADED");
    assert.equal(receipt.captureSha256, capture.sha256);
    assert.equal(receipt.executionKey, EXECUTION_KEY);
    assert.equal(receipt.folderName, "seo-test");
    assert.equal(screencast.uploadsPerformed, 1);

    const receiptRef = persist(artifacts, uploaded.artifact!);
    const shared = await stage.shareUrl(stageContext("SHARE_URL", [capture, receiptRef]));
    assert.equal(shared.outcome, "SUCCESS");
    const share = JSON.parse(String(shared.artifact?.data)) as ShareUrlArtifact;
    assert.ok(isScreencastItemUrl(share.shareUrl));
    assert.equal(share.itemPath, receipt.itemPath);
    assert.equal(share.uploadIdentity, receipt.uploadIdentity);
  } finally {
    fixture.cleanup();
  }
});

test("a retry reuses the existing item instead of uploading a duplicate", async () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    const capture = writeCapture(artifacts);
    const screencast = new FakeScreencastAdapter();
    const stage = executor(artifacts, screencast);

    const first = await stage.upload(stageContext("UPLOADED", [capture]));
    const second = await stage.upload(stageContext("UPLOADED", [capture]));

    assert.equal(first.outcome, "SUCCESS");
    assert.equal(second.outcome, "SUCCESS");
    assert.equal(screencast.uploadAttempts, 2, "both attempts reached the adapter");
    assert.equal(screencast.uploadsPerformed, 1, "only one item was ever created");

    const a = JSON.parse(String(first.artifact?.data)) as UploadReceiptArtifact;
    const b = JSON.parse(String(second.artifact?.data)) as UploadReceiptArtifact;
    assert.equal(b.disposition, "REUSED");
    assert.equal(a.uploadIdentity, b.uploadIdentity);
    assert.equal(a.itemPath, b.itemPath);
  } finally {
    fixture.cleanup();
  }
});

test("upload identity is bound to the capture, so different evidence never collides", () => {
  const base = {
    clientId: "client-one",
    workspaceId: "workspace-one",
    planId: PLAN_ID,
    executionKey: EXECUTION_KEY,
    captureSha256: "a".repeat(64),
  } as const;
  const same = deriveUploadIdentity(base);
  assert.equal(deriveUploadIdentity(base), same, "identity is deterministic");
  assert.notEqual(
    deriveUploadIdentity({ ...base, captureSha256: "b".repeat(64) }),
    same,
    "a different capture is a different upload",
  );
  assert.notEqual(
    deriveUploadIdentity({ ...base, workspaceId: "workspace-two" }),
    same,
    "another tenant's identical capture is a different upload",
  );
  assert.ok(deriveUploadName(same).endsWith(".png"));
});

test("a signed-out Screencast profile blocks for a human and uploads nothing", async () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    const capture = writeCapture(artifacts);
    const screencast = new FakeScreencastAdapter({ signedOut: true });

    const result = await executor(artifacts, screencast).upload(
      stageContext("UPLOADED", [capture]),
    );
    assert.equal(result.outcome, "BLOCKED");
    assert.equal(result.outcome === "BLOCKED" && result.blocker.code, "BLOCKED_LOGIN");
    // Only a person at the worker can clear it; sign-in is never automated.
    assert.equal(result.outcome === "BLOCKED" && result.blocker.disposition, "HUMAN_CLEARABLE");
    assert.equal(screencast.uploadsPerformed, 0);
  } finally {
    fixture.cleanup();
  }
});

test("an unreachable folder blocks rather than uploading somewhere unknown", async () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    const capture = writeCapture(artifacts);
    const screencast = new FakeScreencastAdapter({ folderUnavailable: true });
    const result = await executor(artifacts, screencast).upload(
      stageContext("UPLOADED", [capture]),
    );
    assert.equal(result.outcome, "BLOCKED");
    assert.equal(result.outcome === "BLOCKED" && result.blocker.code, "BLOCKED_UPLOAD_CAPABILITY");
    assert.equal(screencast.uploadsPerformed, 0);
  } finally {
    fixture.cleanup();
  }
});

test("an upload that never appears in the folder is not reported as evidence", async () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    const capture = writeCapture(artifacts);
    const result = await executor(
      artifacts,
      new FakeScreencastAdapter({ neverConfirms: true }),
    ).upload(stageContext("UPLOADED", [capture]));
    assert.equal(result.outcome, "BLOCKED");
    assert.equal(result.outcome === "BLOCKED" && result.blocker.code, "UPLOAD_FAILED");
  } finally {
    fixture.cleanup();
  }
});

test("an ambiguous uploaded item stops instead of guessing which is the evidence", async () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    const capture = writeCapture(artifacts);
    const screencast = new FakeScreencastAdapter({ ambiguous: true });
    const stage = executor(artifacts, screencast);

    const uploaded = await stage.upload(stageContext("UPLOADED", [capture]));
    assert.equal(uploaded.outcome, "SUCCESS");
    const receiptRef = persist(artifacts, uploaded.artifact!);

    // The folder now reports two indistinguishable matches.
    const shared = await stage.shareUrl(stageContext("SHARE_URL", [capture, receiptRef]));
    assert.equal(shared.outcome, "BLOCKED");
    assert.equal(shared.outcome === "BLOCKED" && shared.blocker.code, "UPLOAD_FAILED");
  } finally {
    fixture.cleanup();
  }
});

test("an address that is not a per-item Screencast URL is refused", () => {
  // The exact defect of 2026-08-31: a folder address recorded as per-item
  // evidence, which looks valid in a workbook and is not.
  assert.equal(isScreencastItemUrl("https://app.screencast.com/folder/6d0TGNWxpv5ak"), false);
  assert.equal(isScreencastItemUrl("https://app.screencast.com/myprofile"), false);
  assert.equal(
    isScreencastItemUrl("http://app.screencast.com/abc123def"),
    false,
    "http is refused",
  );
  assert.equal(isScreencastItemUrl("https://evil.example.com/abc123def"), false);
  assert.equal(isScreencastItemUrl("https://app.screencast.com/a/b"), false, "two segments");
  assert.equal(isScreencastItemUrl("C:/runs/shot.png"), false);
  assert.equal(isScreencastItemUrl("https://app.screencast.com/TOvVI66AkP5TY"), true);
});

test("share URL resolution refuses an item that is not the one this execution uploaded", async () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    const capture = writeCapture(artifacts);
    const screencast = new FakeScreencastAdapter();
    const stage = executor(artifacts, screencast);

    const uploaded = await stage.upload(stageContext("UPLOADED", [capture]));
    const receipt = JSON.parse(String(uploaded.artifact?.data)) as UploadReceiptArtifact;
    // Rewrite the receipt to claim a different item than the folder holds.
    const tampered = persist(artifacts, {
      kind: "upload-receipt",
      logicalName: `${EXECUTION_KEY}-upload.json`,
      contentType: "application/json",
      data: JSON.stringify({ ...receipt, itemPath: "/someOtherItem" }),
    });

    const shared = await stage.shareUrl(stageContext("SHARE_URL", [capture, tampered]));
    assert.equal(shared.outcome, "REVIEW_REQUIRED");
    assert.equal(shared.outcome === "REVIEW_REQUIRED" && shared.blocker.code, "UPLOAD_FAILED");
  } finally {
    fixture.cleanup();
  }
});

test("a capture belonging to another execution is never uploaded as this one's evidence", async () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    const foreign = writeCapture(artifacts, { executionKey: "d".repeat(64) });
    const otherRun = writeCapture(artifacts, { runId: "run-elsewhere" });
    const screencast = new FakeScreencastAdapter();

    const result = await executor(artifacts, screencast).upload(
      stageContext("UPLOADED", [foreign, otherRun]),
    );
    assert.equal(result.outcome, "REVIEW_REQUIRED");
    assert.equal(
      result.outcome === "REVIEW_REQUIRED" && result.blocker.code,
      "MISSING_DURABLE_ARTIFACT",
    );
    assert.equal(screencast.uploadsPerformed, 0);
  } finally {
    fixture.cleanup();
  }
});

test("SHARE_URL reuses a verified address on resume without touching the browser", async () => {
  const fixture = createTestLayout();
  try {
    const artifacts = new ArtifactRepository(fixture.layout);
    const capture = writeCapture(artifacts);
    const screencast = new FakeScreencastAdapter();
    const stage = executor(artifacts, screencast);

    const uploaded = await stage.upload(stageContext("UPLOADED", [capture]));
    const receiptRef = persist(artifacts, uploaded.artifact!);
    const shared = await stage.shareUrl(stageContext("SHARE_URL", [capture, receiptRef]));
    const shareRef = persist(artifacts, shared.artifact!);

    // A signed-out adapter would block any live lookup; reuse must not need one.
    const offline = executor(artifacts, new FakeScreencastAdapter({ signedOut: true }));
    const resumed = await offline.shareUrl(
      stageContext("SHARE_URL", [capture, receiptRef, shareRef]),
    );
    assert.equal(resumed.outcome, "SUCCESS");
    const reused = JSON.parse(String(resumed.artifact?.data)) as ShareUrlArtifact;
    const original = JSON.parse(String(shared.artifact?.data)) as ShareUrlArtifact;
    assert.equal(reused.shareUrl, original.shareUrl);
  } finally {
    fixture.cleanup();
  }
});

test("item matching finds the card that names the file, and refuses two candidates", () => {
  // Confirmed live 2026-08-31: the name is in the card, the anchor text is a counter.
  const anchors = [
    { href: "/iTBwOfILiVuOZ", cardText: "0 evidence-abc.png 3 minutes ago" },
    { href: "/OtherItemXYZ1", cardText: "0 evidence-def.png 5 minutes ago" },
  ];
  assert.deepEqual(matchItemAnchors(anchors, "evidence-abc.png"), {
    status: "FOUND",
    href: "/iTBwOfILiVuOZ",
  });
  assert.deepEqual(matchItemAnchors(anchors, "evidence-zzz.png"), { status: "ABSENT" });

  const duplicated = [
    { href: "/first000000", cardText: "0 evidence-abc.png now" },
    { href: "/second00000", cardText: "0 evidence-abc.png now" },
  ];
  assert.deepEqual(matchItemAnchors(duplicated, "evidence-abc.png"), {
    status: "AMBIGUOUS",
    count: 2,
  });

  // The same item reachable through two anchors is not an ambiguity.
  const sameItemTwice = [
    { href: "/first000000", cardText: "0 evidence-abc.png now" },
    { href: "/first000000", cardText: "evidence-abc.png" },
  ];
  assert.deepEqual(matchItemAnchors(sameItemTwice, "evidence-abc.png"), {
    status: "FOUND",
    href: "/first000000",
  });
});
