import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { extname } from "node:path";

import { resolveSafeChild } from "../config/path-safety.js";
import { assertSafeId } from "../domain/identifiers.js";
import { sha256 } from "../security/canonical-json.js";
import { immutableClone } from "../security/immutable.js";
import { writeJsonOnceAtomically } from "./atomic-json.js";
import type { ClientWorkspaceStorage } from "./storage-layout.js";

/**
 * Workbook formats this system will accept from a remote caller.
 *
 * `.xlsm` is accepted for inspection because a client may legitimately hold
 * one, but the Python writer refuses to write a macro-enabled workbook by
 * design, so a run that would write to it stops at planning rather than
 * part-way through a batch.
 */
export const APPROVED_WORKBOOK_EXTENSIONS = Object.freeze([".xlsx", ".xlsm", ".csv"] as const);
export type ApprovedWorkbookExtension = (typeof APPROVED_WORKBOOK_EXTENSIONS)[number];

/** Default ceiling on an uploaded workbook, in bytes. */
export const DEFAULT_MAXIMUM_WORKBOOK_BYTES = 5 * 1024 * 1024;

export class WorkbookUploadError extends Error {
  public constructor(
    public readonly code:
      | "UNSUPPORTED_FORMAT"
      | "FILE_TOO_LARGE"
      | "EMPTY_FILE"
      | "UNSAFE_FILENAME"
      | "UNKNOWN_WORKBOOK",
    message: string,
  ) {
    super(message);
    this.name = "WorkbookUploadError";
  }
}

export interface StoredWorkbook {
  readonly schemaVersion: "1";
  readonly workbookId: string;
  readonly clientId: string;
  readonly workspaceId: string;
  /** Sanitized display name. Never used to build a path. */
  readonly displayName: string;
  readonly extension: ApprovedWorkbookExtension;
  readonly bytes: number;
  readonly fingerprint: string;
  readonly uploadedAt: string;
  readonly uploadedBy: string;
}

export interface StoreWorkbookInput {
  /** Client-supplied name, used for display only. */
  readonly filename: string;
  readonly content: Uint8Array;
  /** Audit attribution for the principal that uploaded it. */
  readonly uploadedBy: string;
}

/**
 * A display name is sanitized rather than rejected outright, because a real
 * client filename ("Task #35.3 _ LLM brand mention test.xlsx") is full of
 * characters that are legitimate on disk but that we still refuse to place in
 * a path. The sanitized value is metadata; the stored path never uses it.
 */
function sanitizeDisplayName(filename: string): string {
  const base = filename.replace(/^.*[\\/]/u, "").trim();
  const cleaned = base.replace(/[^A-Za-z0-9 ._()#&+-]/gu, "_").slice(0, 128);
  return cleaned === "" || /^\.+$/u.test(cleaned) ? "workbook" : cleaned;
}

function approvedExtension(filename: string): ApprovedWorkbookExtension {
  const extension = extname(filename).toLowerCase();
  const approved = APPROVED_WORKBOOK_EXTENSIONS.find((candidate) => candidate === extension);
  if (approved === undefined) {
    throw new WorkbookUploadError(
      "UNSUPPORTED_FORMAT",
      `Workbook format is not approved: ${extension === "" ? "<none>" : extension}`,
    );
  }
  return approved;
}

/**
 * Stores uploaded workbooks inside one client/workspace namespace.
 *
 * The stored path is derived entirely from a server-generated identifier: the
 * caller's filename never reaches the filesystem. A remote caller therefore has
 * no way to express a path at all, which is stronger than validating one.
 */
export class WorkbookRepository {
  private readonly maximumBytes: number;

  public constructor(
    private readonly layout: ClientWorkspaceStorage,
    maximumBytes: number = DEFAULT_MAXIMUM_WORKBOOK_BYTES,
  ) {
    if (!Number.isInteger(maximumBytes) || maximumBytes < 1) {
      throw new Error("maximumBytes must be a positive integer");
    }
    this.maximumBytes = maximumBytes;
    mkdirSync(layout.inputs, { recursive: true });
  }

  public get maximumWorkbookBytes(): number {
    return this.maximumBytes;
  }

  public store(input: StoreWorkbookInput): StoredWorkbook {
    const extension = approvedExtension(input.filename);
    if (input.content.byteLength === 0) {
      throw new WorkbookUploadError("EMPTY_FILE", "Uploaded workbook is empty");
    }
    if (input.content.byteLength > this.maximumBytes) {
      throw new WorkbookUploadError(
        "FILE_TOO_LARGE",
        `Workbook exceeds the ${String(this.maximumBytes)} byte limit`,
      );
    }
    if (input.uploadedBy.trim() === "") throw new Error("uploadedBy must not be empty");

    const workbookId = randomUUID();
    assertSafeId(workbookId, "workbook");
    const directory = resolveSafeChild(this.layout.inputs, workbookId);
    mkdirSync(directory, { recursive: false });

    const content = Buffer.from(input.content);
    const metadata: StoredWorkbook = {
      schemaVersion: "1",
      workbookId,
      clientId: this.layout.clientId,
      workspaceId: this.layout.workspaceId,
      displayName: sanitizeDisplayName(input.filename),
      extension,
      bytes: content.byteLength,
      fingerprint: sha256(content),
      uploadedAt: new Date().toISOString(),
      uploadedBy: input.uploadedBy,
    };

    writeWorkbookPayload(this.payloadPath(workbookId, extension), content);
    writeJsonOnceAtomically(resolveSafeChild(directory, "metadata.json"), metadata);
    return immutableClone(metadata);
  }

  public get(workbookId: string): StoredWorkbook | undefined {
    let path: string;
    try {
      path = resolveSafeChild(resolveSafeChild(this.layout.inputs, workbookId), "metadata.json");
    } catch {
      return undefined;
    }
    if (!existsSync(path)) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isStoredWorkbook(parsed)) throw new Error("Invalid stored workbook metadata");
    if (
      parsed.clientId !== this.layout.clientId ||
      parsed.workspaceId !== this.layout.workspaceId
    ) {
      // A namespace mismatch means the caller reached across tenants, which is
      // reported as absence rather than as a different error: a distinguishable
      // error would confirm the identifier exists somewhere.
      return undefined;
    }
    return immutableClone(parsed);
  }

  public require(workbookId: string): StoredWorkbook {
    const workbook = this.get(workbookId);
    if (workbook === undefined) {
      throw new WorkbookUploadError("UNKNOWN_WORKBOOK", `Unknown workbook: ${workbookId}`);
    }
    return workbook;
  }

  public list(): readonly StoredWorkbook[] {
    if (!existsSync(this.layout.inputs)) return Object.freeze([]);
    const stored: StoredWorkbook[] = [];
    for (const entry of readdirSync(this.layout.inputs, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const workbook = this.get(entry.name);
      if (workbook !== undefined) stored.push(workbook);
    }
    stored.sort((left, right) => right.uploadedAt.localeCompare(left.uploadedAt));
    return Object.freeze(stored);
  }

  /**
   * Absolute path of the stored payload. Internal use only: this value is a
   * server filesystem path and must never appear in a transport response.
   */
  public resolvePayloadPath(workbookId: string): string {
    const workbook = this.require(workbookId);
    return this.payloadPath(workbook.workbookId, workbook.extension);
  }

  /**
   * Confirms the stored bytes still hash to the fingerprint recorded at upload.
   *
   * Planning and execution both bind to the fingerprint, so a workbook that
   * changed underneath them must stop the run rather than be re-fingerprinted.
   */
  public verifyFingerprint(workbookId: string): boolean {
    const workbook = this.require(workbookId);
    const path = this.payloadPath(workbook.workbookId, workbook.extension);
    if (!existsSync(path)) return false;
    return sha256(readFileSync(path)) === workbook.fingerprint;
  }

  private payloadPath(workbookId: string, extension: ApprovedWorkbookExtension): string {
    return resolveSafeChild(
      resolveSafeChild(this.layout.inputs, workbookId),
      `workbook${extension}`,
    );
  }
}

/** Durable create-exclusive write, matching ArtifactRepository's persistence rule. */
function writeWorkbookPayload(path: string, content: Buffer): void {
  const descriptor = openSync(path, "wx", 0o600);
  try {
    writeFileSync(descriptor, content);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function isStoredWorkbook(value: unknown): value is StoredWorkbook {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.schemaVersion === "1" &&
    typeof record.workbookId === "string" &&
    typeof record.clientId === "string" &&
    typeof record.workspaceId === "string" &&
    typeof record.displayName === "string" &&
    typeof record.extension === "string" &&
    APPROVED_WORKBOOK_EXTENSIONS.includes(record.extension as ApprovedWorkbookExtension) &&
    typeof record.bytes === "number" &&
    typeof record.fingerprint === "string" &&
    typeof record.uploadedAt === "string" &&
    typeof record.uploadedBy === "string"
  );
}
