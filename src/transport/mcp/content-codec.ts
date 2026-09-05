export class ContentCodecError extends Error {
  public constructor(
    public readonly code: "MALFORMED_BASE64" | "PAYLOAD_TOO_LARGE" | "EMPTY_PAYLOAD",
    message: string,
  ) {
    super(message);
    this.name = "ContentCodecError";
  }
}

/**
 * Conservative base64 shape.
 *
 * Node's decoder is famously permissive: it silently discards characters it does
 * not recognise, so a corrupted payload decodes to *something* rather than
 * failing. Validating the shape first means a malformed upload is rejected
 * instead of being stored as a truncated workbook that only fails much later.
 */
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/u;

/** Bytes a base64 string will decode to, computed without allocating them. */
export function decodedByteLength(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

/**
 * Decodes an uploaded payload, enforcing the size limit twice.
 *
 * Once before decoding, from the encoded length, so an oversized payload is
 * refused without allocating it; and once after, because the declared and actual
 * sizes must agree before anything is persisted.
 */
export function decodeBase64Payload(value: string, maximumBytes: number): Buffer {
  const normalized = value.replace(/\s+/gu, "");
  if (normalized === "") {
    throw new ContentCodecError("EMPTY_PAYLOAD", "The uploaded payload is empty");
  }
  if (normalized.length % 4 !== 0 || !BASE64.test(normalized)) {
    throw new ContentCodecError("MALFORMED_BASE64", "The payload is not valid base64");
  }
  if (decodedByteLength(normalized) > maximumBytes) {
    throw new ContentCodecError(
      "PAYLOAD_TOO_LARGE",
      `The payload exceeds the ${String(maximumBytes)} byte limit`,
    );
  }

  const decoded = Buffer.from(normalized, "base64");
  // Round-trip check: Node's decoder drops unrecognised characters silently, so
  // a payload that does not re-encode to what arrived was not what it claimed.
  if (decoded.toString("base64").replace(/=+$/u, "") !== normalized.replace(/=+$/u, "")) {
    throw new ContentCodecError("MALFORMED_BASE64", "The payload is not valid base64");
  }
  if (decoded.byteLength > maximumBytes) {
    throw new ContentCodecError(
      "PAYLOAD_TOO_LARGE",
      `The payload exceeds the ${String(maximumBytes)} byte limit`,
    );
  }
  return decoded;
}

export function encodeBase64Payload(content: Buffer): string {
  return content.toString("base64");
}
