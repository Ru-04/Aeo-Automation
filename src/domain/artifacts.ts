export const APPROVED_ARTIFACT_KINDS = [
  "submission-observation",
  "extraction",
  "classification",
  "completion-trace",
  "evidence",
  "upload-receipt",
  "workbook-write-plan",
  "read-back-report",
  "diagnostic",
] as const;

export type ArtifactKind = (typeof APPROVED_ARTIFACT_KINDS)[number];

export interface ArtifactMetadata {
  readonly schemaVersion: "1";
  readonly artifactId: string;
  readonly clientId: string;
  readonly workspaceId: string;
  readonly runId: string;
  readonly kind: ArtifactKind;
  readonly logicalName: string;
  readonly contentType: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly createdAt: string;
  readonly relativePath: string;
}

export interface ArtifactReference extends ArtifactMetadata {
  readonly immutable: true;
}

export interface ArtifactIntegrityResult {
  readonly valid: boolean;
  readonly expectedSha256: string;
  readonly observedSha256?: string;
  readonly reason?: "MISSING" | "CHECKSUM_MISMATCH" | "SIZE_MISMATCH";
}
