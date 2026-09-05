import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Blocker, BlockerCode } from "../../domain/blockers.js";
import type { StageExecutionContext, StageExecutionResult } from "../../domain/execution.js";
import type { ArtifactRepository } from "../../persistence/artifact-repository.js";
import { canonicalHash } from "../../security/canonical-json.js";
import {
  isScreencastItemUrl,
  type ScreencastAdapter,
  type ScreencastBlockerCode,
} from "../../browser/adapters/screencast/contracts.js";
import { findExecutionArtifact, readJsonArtifact } from "./execution-artifacts.js";

export interface UploadReceiptArtifact {
  readonly schemaVersion: "1";
  readonly executionKey: string;
  readonly runId: string;
  readonly clientId: string;
  readonly workspaceId: string;
  readonly planId: string;
  /** Digest of the validated capture this upload carries. */
  readonly captureSha256: string;
  /** Deterministic identity: the same capture always resolves to the same upload. */
  readonly uploadIdentity: string;
  readonly uploadName: string;
  readonly folderName: string;
  readonly itemPath: string;
  /** `REUSED` when the item was already present, so a retry cannot duplicate it. */
  readonly disposition: "UPLOADED" | "REUSED";
  readonly uploadedAt: string;
}

export interface ShareUrlArtifact {
  readonly schemaVersion: "1";
  readonly executionKey: string;
  readonly runId: string;
  readonly uploadIdentity: string;
  readonly uploadName: string;
  readonly itemPath: string;
  readonly shareUrl: string;
  readonly verifiedAt: string;
}

export interface EvidenceUploadStageDependencies {
  readonly artifacts: ArtifactRepository;
  readonly screencast: ScreencastAdapter;
  readonly clientId: string;
  readonly workspaceId: string;
  readonly planId: string;
}

/**
 * Maps a Screencast blocker onto the approved execution blocker vocabulary.
 *
 * A missing session is `BLOCKED_LOGIN` with a HUMAN_CLEARABLE disposition,
 * because only a person at the worker can resolve it and sign-in is never
 * automated.
 */
function toBlocker(code: ScreencastBlockerCode, safeMessage: string): Blocker {
  const mapping: Readonly<Record<ScreencastBlockerCode, [BlockerCode, Blocker["disposition"]]>> = {
    SCREENCAST_NOT_AUTHENTICATED: ["BLOCKED_LOGIN", "HUMAN_CLEARABLE"],
    SCREENCAST_FOLDER_UNAVAILABLE: ["BLOCKED_UPLOAD_CAPABILITY", "REVIEW"],
    SCREENCAST_UPLOAD_NOT_CONFIRMED: ["UPLOAD_FAILED", "REVIEW"],
    SCREENCAST_ITEM_AMBIGUOUS: ["UPLOAD_FAILED", "REVIEW"],
    SCREENCAST_SHARE_URL_INVALID: ["UPLOAD_FAILED", "REVIEW"],
    SCREENCAST_SESSION_UNAVAILABLE: ["BROWSER_SESSION_UNAVAILABLE", "HUMAN_CLEARABLE"],
  };
  const [blockerCode, disposition] = mapping[code];
  return Object.freeze({
    code: blockerCode,
    disposition,
    observedAt: new Date().toISOString(),
    safeMessage,
  });
}

function reviewBlocker(code: BlockerCode, safeMessage: string): Blocker {
  return Object.freeze({
    code,
    disposition: "REVIEW" as const,
    observedAt: new Date().toISOString(),
    safeMessage,
  });
}

/**
 * The deterministic identity one capture uploads under.
 *
 * Bound to client, workspace, plan, execution and the capture's own digest, so
 * the same evidence always resolves to the same identity and different evidence
 * never collides. This is what makes a retry find its own earlier upload
 * instead of creating a second copy.
 */
export function deriveUploadIdentity(input: {
  readonly clientId: string;
  readonly workspaceId: string;
  readonly planId: string;
  readonly executionKey: string;
  readonly captureSha256: string;
}): string {
  return canonicalHash({
    clientId: input.clientId,
    workspaceId: input.workspaceId,
    planId: input.planId,
    executionKey: input.executionKey,
    captureSha256: input.captureSha256,
  });
}

/**
 * The file name the evidence is uploaded under.
 *
 * Screencast names an item after its file, so the file name IS the lookup key.
 * It carries the upload identity, which makes it unique per capture, stable
 * across retries and meaningless to anyone who sees it.
 */
export function deriveUploadName(uploadIdentity: string): string {
  return `evidence-${uploadIdentity.slice(0, 32)}.png`;
}

export class EvidenceUploadStageExecutor {
  public constructor(private readonly dependencies: EvidenceUploadStageDependencies) {}

  /**
   * UPLOADED: places this execution's validated capture in the approved folder.
   *
   * Nothing here can reach the platform adapter, so an upload failure has no
   * path back to submission -- the prompt cannot be resent by any outcome of
   * this stage.
   */
  public async upload(context: StageExecutionContext): Promise<StageExecutionResult> {
    const capture = findExecutionArtifact(context.priorArtifacts, this.dependencies.artifacts, {
      runId: context.runId,
      executionKey: context.executionKey,
      kind: "evidence",
    });
    if (capture.status !== "FOUND") {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: reviewBlocker(
          capture.status === "AMBIGUOUS" ? "UPLOAD_FAILED" : "MISSING_DURABLE_ARTIFACT",
          capture.status === "ABSENT"
            ? "No validated capture belongs to this execution, so there is nothing to upload"
            : capture.status === "AMBIGUOUS"
              ? "This execution has indistinguishable capture artifacts; which image is its evidence is not established"
              : "The capture artifact failed its integrity check",
        ),
      };
    }

    const uploadIdentity = deriveUploadIdentity({
      clientId: this.dependencies.clientId,
      workspaceId: this.dependencies.workspaceId,
      planId: this.dependencies.planId,
      executionKey: context.executionKey,
      captureSha256: capture.reference.sha256,
    });
    const uploadName = deriveUploadName(uploadIdentity);

    // Materialised under the deterministic name because Screencast names the
    // item after the file. The temporary copy is removed on every path.
    const directory = mkdtempSync(join(tmpdir(), "seo-evidence-"));
    const localPath = join(directory, uploadName);
    let result;
    try {
      writeFileSync(localPath, this.dependencies.artifacts.read(capture.reference));
      result = await this.dependencies.screencast.upload({ localPath, uploadName });
    } catch {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: reviewBlocker(
          "UPLOAD_FAILED",
          "The evidence upload failed and requires operator review",
        ),
      };
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }

    if (result.outcome === "BLOCKED") {
      return { outcome: "BLOCKED", blocker: toBlocker(result.code, result.safeMessage) };
    }

    const receipt: UploadReceiptArtifact = Object.freeze({
      schemaVersion: "1",
      executionKey: context.executionKey,
      runId: context.runId,
      clientId: this.dependencies.clientId,
      workspaceId: this.dependencies.workspaceId,
      planId: this.dependencies.planId,
      captureSha256: capture.reference.sha256,
      uploadIdentity,
      uploadName,
      folderName: result.item.folderName,
      itemPath: result.item.itemPath,
      disposition: result.outcome === "ALREADY_PRESENT" ? "REUSED" : "UPLOADED",
      uploadedAt: new Date().toISOString(),
    });
    return {
      outcome: "SUCCESS",
      artifact: {
        kind: "upload-receipt",
        logicalName: `${context.executionKey}-upload.json`,
        contentType: "application/json",
        data: JSON.stringify(receipt),
      },
    };
  }

  /**
   * SHARE_URL: resolves the confirmed item to its own validated address.
   *
   * The URL is derived from the item recorded at UPLOADED, never from whatever
   * page happens to be open. On resume a previously verified share URL is
   * reused without opening a browser at all.
   */
  public async shareUrl(context: StageExecutionContext): Promise<StageExecutionResult> {
    const existing = findExecutionArtifact(context.priorArtifacts, this.dependencies.artifacts, {
      runId: context.runId,
      executionKey: context.executionKey,
      kind: "upload-receipt",
      logicalNameSuffix: "-share-url.json",
    });
    if (existing.status === "FOUND") {
      const stored = readJsonArtifact<ShareUrlArtifact>(
        this.dependencies.artifacts,
        existing.reference,
      );
      if (isScreencastItemUrl(stored.shareUrl)) {
        // Already established and still valid: no browser, no second lookup.
        // The artifact is re-emitted rather than returned bare, because the
        // orchestrator treats a SUCCESS without a durable artifact as a defect.
        return {
          outcome: "SUCCESS",
          artifact: {
            kind: "upload-receipt",
            logicalName: `${context.executionKey}-share-url.json`,
            contentType: "application/json",
            data: JSON.stringify(stored),
          },
        };
      }
    }

    const receiptLookup = findExecutionArtifact(
      context.priorArtifacts,
      this.dependencies.artifacts,
      {
        runId: context.runId,
        executionKey: context.executionKey,
        kind: "upload-receipt",
        logicalNameSuffix: "-upload.json",
      },
    );
    if (receiptLookup.status !== "FOUND") {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: reviewBlocker(
          "MISSING_DURABLE_ARTIFACT",
          "No upload receipt belongs to this execution, so no item identity is established",
        ),
      };
    }
    const receipt = readJsonArtifact<UploadReceiptArtifact>(
      this.dependencies.artifacts,
      receiptLookup.reference,
    );

    const found = await this.dependencies.screencast.findItem(receipt.uploadName);
    if (found.outcome === "BLOCKED") {
      return { outcome: "BLOCKED", blocker: toBlocker(found.code, found.safeMessage) };
    }
    if (found.outcome === "ABSENT") {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: reviewBlocker(
          "UPLOAD_FAILED",
          "The uploaded item is no longer present in the approved folder",
        ),
      };
    }
    // Identity is re-checked, not assumed: the item found now must be the item
    // the receipt recorded.
    if (found.item.itemPath !== receipt.itemPath) {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: reviewBlocker(
          "UPLOAD_FAILED",
          "The item found in the approved folder is not the item this execution uploaded",
        ),
      };
    }
    if (!isScreencastItemUrl(found.item.shareUrl)) {
      return {
        outcome: "REVIEW_REQUIRED",
        blocker: reviewBlocker(
          "UPLOAD_FAILED",
          "The resolved address is not a per-item HTTPS Screencast URL",
        ),
      };
    }

    const artifact: ShareUrlArtifact = Object.freeze({
      schemaVersion: "1",
      executionKey: context.executionKey,
      runId: context.runId,
      uploadIdentity: receipt.uploadIdentity,
      uploadName: receipt.uploadName,
      itemPath: found.item.itemPath,
      shareUrl: found.item.shareUrl,
      verifiedAt: new Date().toISOString(),
    });
    return {
      outcome: "SUCCESS",
      artifact: {
        kind: "upload-receipt",
        logicalName: `${context.executionKey}-share-url.json`,
        contentType: "application/json",
        data: JSON.stringify(artifact),
      },
    };
  }
}
