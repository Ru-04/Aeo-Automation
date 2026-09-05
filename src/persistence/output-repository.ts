import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";

import { resolveSafeChild } from "../config/path-safety.js";
import { assertSafeId } from "../domain/identifiers.js";
import { sha256 } from "../security/canonical-json.js";
import { immutableClone } from "../security/immutable.js";
import { writeJsonOnceAtomically } from "./atomic-json.js";
import type { ClientWorkspaceStorage } from "./storage-layout.js";

export class OutputAccessError extends Error {
  public constructor(
    public readonly code: "UNKNOWN_OUTPUT" | "OWNERSHIP_MISMATCH" | "INTEGRITY_FAILURE",
    message: string,
  ) {
    super(message);
    this.name = "OutputAccessError";
  }
}

export interface OutputRecord {
  readonly schemaVersion: "1";
  readonly outputId: string;
  readonly clientId: string;
  readonly workspaceId: string;
  /** The job that produced this output. Half of the ownership chain. */
  readonly jobId: string;
  /** The workbook the run was planned against. */
  readonly workbookId: string;
  readonly displayName: string;
  readonly contentType: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly createdAt: string;
}

export interface AllocateOutputInput {
  readonly jobId: string;
  readonly workbookId: string;
  /** Sanitized name shown to the caller; not used to build the stored path. */
  readonly displayName: string;
  readonly extension: string;
  readonly contentType: string;
}

export interface AllocatedOutput {
  readonly outputId: string;
  /**
   * Absolute destination the workbook writer must create. Internal only: the
   * Python writer requires a real path, and it must not already exist, so the
   * repository allocates the name and lets the writer produce the file.
   */
  readonly destinationPath: string;
}

const SAFE_EXTENSION = /^\.[a-z0-9]{1,8}$/u;

/**
 * Owns produced output workbooks and the authorization chain that reaches them.
 *
 * Retrieval requires user -> workspace -> job -> output: the layout supplies the
 * first two, the record's `jobId` the third. An output is never addressable by
 * path, only by an opaque server-generated `outputId`.
 */
export class OutputRepository {
  public constructor(private readonly layout: ClientWorkspaceStorage) {
    mkdirSync(layout.outputs, { recursive: true });
  }

  /**
   * Reserves an output identity and destination path before the write runs.
   *
   * Allocation is separate from registration because `WorkbookGateway.writeCopy`
   * refuses a destination that already exists -- it stages and renames -- so the
   * repository must name the file without creating it.
   */
  public allocate(input: AllocateOutputInput): AllocatedOutput {
    assertSafeId(input.jobId, "job");
    const extension = input.extension.toLowerCase();
    if (!SAFE_EXTENSION.test(extension)) {
      throw new Error(`Unsafe output extension: ${input.extension}`);
    }
    const outputId = randomUUID();
    const directory = resolveSafeChild(this.layout.outputs, outputId);
    mkdirSync(directory, { recursive: false });
    return Object.freeze({
      outputId,
      destinationPath: resolveSafeChild(directory, `output${extension}`),
    });
  }

  /**
   * Records a completed output after its file exists.
   *
   * The hash is computed from the file on disk rather than accepted from the
   * caller, so the recorded fingerprint always describes what was actually
   * produced.
   */
  public register(allocated: AllocatedOutput, input: AllocateOutputInput): OutputRecord {
    if (!existsSync(allocated.destinationPath)) {
      throw new OutputAccessError(
        "UNKNOWN_OUTPUT",
        "Output file was not produced at the allocated destination",
      );
    }
    const content = readFileSync(allocated.destinationPath);
    const record: OutputRecord = {
      schemaVersion: "1",
      outputId: allocated.outputId,
      clientId: this.layout.clientId,
      workspaceId: this.layout.workspaceId,
      jobId: input.jobId,
      workbookId: input.workbookId,
      displayName: input.displayName,
      contentType: input.contentType,
      bytes: content.byteLength,
      sha256: sha256(content),
      createdAt: new Date().toISOString(),
    };
    writeJsonOnceAtomically(this.metadataPath(allocated.outputId), record);
    return immutableClone(record);
  }

  public get(outputId: string): OutputRecord | undefined {
    let path: string;
    try {
      path = this.metadataPath(outputId);
    } catch {
      return undefined;
    }
    if (!existsSync(path)) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isOutputRecord(parsed)) throw new Error("Invalid output metadata");
    // Cross-tenant reads report absence rather than a distinguishable error.
    if (
      parsed.clientId !== this.layout.clientId ||
      parsed.workspaceId !== this.layout.workspaceId
    ) {
      return undefined;
    }
    return immutableClone(parsed);
  }

  public listForJob(jobId: string): readonly OutputRecord[] {
    assertSafeId(jobId, "job");
    if (!existsSync(this.layout.outputs)) return Object.freeze([]);
    const records: OutputRecord[] = [];
    for (const entry of readdirSync(this.layout.outputs, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const record = this.get(entry.name);
      if (record?.jobId === jobId) records.push(record);
    }
    records.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    return Object.freeze(records);
  }

  /**
   * Reads an output after verifying the full ownership chain and its integrity.
   *
   * `expectedJobId` is required, not optional: retrieval always names the job it
   * believes produced the output, so a mismatch is caught rather than silently
   * serving a different run's file to a caller that guessed an identifier.
   */
  public read(outputId: string, expectedJobId: string): { record: OutputRecord; content: Buffer } {
    const record = this.get(outputId);
    if (record === undefined) {
      throw new OutputAccessError("UNKNOWN_OUTPUT", `Unknown output: ${outputId}`);
    }
    if (record.jobId !== expectedJobId) {
      throw new OutputAccessError(
        "OWNERSHIP_MISMATCH",
        "Output does not belong to the requested job",
      );
    }
    const payloadPath = this.payloadPath(record);
    if (!existsSync(payloadPath)) {
      throw new OutputAccessError("INTEGRITY_FAILURE", "Output payload is missing");
    }
    if (statSync(payloadPath).size !== record.bytes) {
      throw new OutputAccessError("INTEGRITY_FAILURE", "Output size does not match its record");
    }
    const content = readFileSync(payloadPath);
    if (sha256(content) !== record.sha256) {
      throw new OutputAccessError("INTEGRITY_FAILURE", "Output checksum does not match its record");
    }
    return { record, content };
  }

  /**
   * Absolute path of an allocated payload, registered or not.
   *
   * The VERIFIED stage needs to read back a copy that WRITTEN produced but that
   * is not registered yet -- registration is what verification earns. Returns
   * undefined when nothing was produced, so a missing file is a typed absence
   * rather than a thrown path error.
   *
   * Internal only: this is a server filesystem path and must never appear in a
   * transport response.
   */
  public resolveAllocatedPath(outputId: string): string | undefined {
    let directory: string;
    try {
      directory = resolveSafeChild(this.layout.outputs, outputId);
    } catch {
      return undefined;
    }
    if (!existsSync(directory)) return undefined;
    const payload = readdirSync(directory).find((name) => name.startsWith("output."));
    return payload === undefined ? undefined : resolveSafeChild(directory, payload);
  }

  private payloadPath(record: OutputRecord): string {
    const directory = resolveSafeChild(this.layout.outputs, record.outputId);
    const entries = readdirSync(directory).filter((name) => name.startsWith("output."));
    const payload = entries[0];
    if (payload === undefined) {
      throw new OutputAccessError("INTEGRITY_FAILURE", "Output payload is missing");
    }
    return resolveSafeChild(directory, payload);
  }

  private metadataPath(outputId: string): string {
    return resolveSafeChild(resolveSafeChild(this.layout.outputs, outputId), "metadata.json");
  }
}

function isOutputRecord(value: unknown): value is OutputRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.schemaVersion === "1" &&
    typeof record.outputId === "string" &&
    typeof record.clientId === "string" &&
    typeof record.workspaceId === "string" &&
    typeof record.jobId === "string" &&
    typeof record.workbookId === "string" &&
    typeof record.displayName === "string" &&
    typeof record.contentType === "string" &&
    typeof record.bytes === "number" &&
    typeof record.sha256 === "string" &&
    typeof record.createdAt === "string"
  );
}
