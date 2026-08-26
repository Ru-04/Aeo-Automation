import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, relative } from "node:path";

import { resolveSafeChild } from "../config/path-safety.js";
import type {
  ArtifactIntegrityResult,
  ArtifactKind,
  ArtifactMetadata,
  ArtifactReference,
} from "../domain/artifacts.js";
import { APPROVED_ARTIFACT_KINDS } from "../domain/artifacts.js";
import { assertSafeId } from "../domain/identifiers.js";
import { sha256 } from "../security/canonical-json.js";
import type { ClientWorkspaceStorage } from "./storage-layout.js";
import { resolveRunArtifactDirectory } from "./storage-layout.js";

const SAFE_LOGICAL_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u;
const FORBIDDEN_NAME =
  /(cookie|password|credential|storage[-_]?state|browser[-_]?storage|profile[-_]?content|token|secret|exact[-_]?prompt|account[-_]?label)/iu;

export interface WriteArtifactInput {
  readonly runId: string;
  readonly kind: ArtifactKind;
  readonly logicalName: string;
  readonly contentType: string;
  readonly data: string | Uint8Array;
}

function writeDurably(path: string, data: string | Uint8Array): void {
  const descriptor = openSync(path, "wx", 0o600);
  try {
    writeFileSync(descriptor, data);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function validateLogicalName(name: string): void {
  if (!SAFE_LOGICAL_NAME.test(name) || basename(name) !== name) {
    throw new Error(`Unsafe artifact logical name: ${name}`);
  }
  if (FORBIDDEN_NAME.test(name)) {
    throw new Error(`Artifact name describes prohibited sensitive browser data: ${name}`);
  }
}

export class ArtifactRepository {
  public constructor(private readonly layout: ClientWorkspaceStorage) {}

  public write(input: WriteArtifactInput): ArtifactReference {
    assertSafeId(input.runId, "run");
    if (!APPROVED_ARTIFACT_KINDS.includes(input.kind)) {
      throw new Error(`Artifact type is not architecture-approved: ${String(input.kind)}`);
    }
    validateLogicalName(input.logicalName);
    if (input.contentType.trim() === "") throw new Error("Artifact contentType must not be empty");

    const data =
      typeof input.data === "string" ? Buffer.from(input.data, "utf8") : Buffer.from(input.data);
    const artifactId = randomUUID();
    const runDirectory = resolveRunArtifactDirectory(this.layout, input.runId);
    const kindDirectory = resolveSafeChild(runDirectory, input.kind);
    const temporaryDirectory = resolveSafeChild(kindDirectory, `.tmp-${artifactId}`);
    const finalDirectory = resolveSafeChild(kindDirectory, artifactId);
    mkdirSync(kindDirectory, { recursive: true });
    mkdirSync(temporaryDirectory, { recursive: false });

    const finalPayloadPath = resolveSafeChild(finalDirectory, input.logicalName);
    const metadata: ArtifactMetadata = {
      schemaVersion: "1",
      artifactId,
      clientId: this.layout.clientId,
      workspaceId: this.layout.workspaceId,
      runId: input.runId,
      kind: input.kind,
      logicalName: input.logicalName,
      contentType: input.contentType,
      bytes: data.byteLength,
      sha256: sha256(data),
      createdAt: new Date().toISOString(),
      relativePath: relative(this.layout.artifacts, finalPayloadPath).replaceAll("\\", "/"),
    };

    writeDurably(resolveSafeChild(temporaryDirectory, input.logicalName), data);
    writeDurably(
      resolveSafeChild(temporaryDirectory, "metadata.json"),
      `${JSON.stringify(metadata, null, 2)}\n`,
    );
    renameSync(temporaryDirectory, finalDirectory);

    return Object.freeze({ ...metadata, immutable: true as const });
  }

  public verify(reference: ArtifactReference): ArtifactIntegrityResult {
    if (
      reference.clientId !== this.layout.clientId ||
      reference.workspaceId !== this.layout.workspaceId
    ) {
      throw new Error("Artifact reference belongs to a different client/workspace");
    }
    const path = resolveSafeChild(this.layout.artifacts, reference.relativePath);
    if (!existsSync(path)) {
      return { valid: false, expectedSha256: reference.sha256, reason: "MISSING" };
    }
    const bytes = readFileSync(path);
    const observedSha256 = sha256(bytes);
    if (statSync(path).size !== reference.bytes) {
      return {
        valid: false,
        expectedSha256: reference.sha256,
        observedSha256,
        reason: "SIZE_MISMATCH",
      };
    }
    if (observedSha256 !== reference.sha256) {
      return {
        valid: false,
        expectedSha256: reference.sha256,
        observedSha256,
        reason: "CHECKSUM_MISMATCH",
      };
    }
    return { valid: true, expectedSha256: reference.sha256, observedSha256 };
  }

  public read(reference: ArtifactReference): Buffer {
    const integrity = this.verify(reference);
    if (!integrity.valid)
      throw new Error(`Artifact integrity failure: ${String(integrity.reason)}`);
    return readFileSync(resolveSafeChild(this.layout.artifacts, reference.relativePath));
  }
}
