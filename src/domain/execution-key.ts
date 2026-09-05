import { canonicalHash, sha256 } from "../security/canonical-json.js";
import type { Platform } from "./run-plan.js";

/**
 * The single authority for what identifies one execution.
 *
 * Preparation, execution, checkpointing, recovery and workbook writing must all
 * arrive at the same key for the same row, prompt and platform. They did not:
 * preparation never reads prompt text (Decision 2 keeps exact prompts out of
 * the Python boundary), so it substituted the literal string
 * `sha256:<digest>` as a stand-in prompt and hashed *that*. The prepared key
 * therefore identified a prompt that does not exist, and the key derived from
 * the real prompt during execution was a different value.
 *
 * The fix is to make the digest the input rather than the text, so a caller
 * that holds only a digest and a caller that holds the full prompt derive the
 * same key by construction.
 */

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

/**
 * The placeholder that produced the original defect.
 *
 * It is matched explicitly so that a stand-in prompt can never be hashed into
 * an identity again, rather than being rejected only incidentally by some other
 * validation that a future change might relax.
 */
const PLACEHOLDER_PROMPT_PATTERN = /^sha256:/iu;

export interface ExecutionIdentity {
  readonly workbookFingerprint: string;
  readonly sheet: string;
  readonly row: number;
  readonly platform: Platform;
  /** SHA-256 of the exact prompt text. Never a digest of a placeholder. */
  readonly promptSha256: string;
}

export class ExecutionIdentityError extends Error {
  public constructor(
    public readonly code:
      "PROMPT_DIGEST_INVALID" | "PROMPT_PLACEHOLDER_REJECTED" | "IDENTITY_INVALID",
    message: string,
  ) {
    super(message);
    this.name = "ExecutionIdentityError";
  }
}

/**
 * Hashes real prompt text into the digest used as execution identity.
 *
 * Refuses the placeholder form outright. A caller holding only a digest must
 * pass it to `deriveExecutionKey` directly instead of wrapping it back into a
 * pseudo-prompt.
 */
export function promptDigest(exactPrompt: string): string {
  if (exactPrompt === "") {
    throw new ExecutionIdentityError("IDENTITY_INVALID", "exactPrompt must not be empty");
  }
  if (PLACEHOLDER_PROMPT_PATTERN.test(exactPrompt)) {
    throw new ExecutionIdentityError(
      "PROMPT_PLACEHOLDER_REJECTED",
      "A 'sha256:...' placeholder is not prompt text and must never be hashed into an execution identity",
    );
  }
  return sha256(exactPrompt);
}

export function assertPromptDigest(value: string): void {
  if (!SHA256_PATTERN.test(value)) {
    throw new ExecutionIdentityError(
      "PROMPT_DIGEST_INVALID",
      "promptSha256 must be a lowercase 64-character SHA-256 digest",
    );
  }
}

/**
 * Derives the canonical execution key.
 *
 * Deliberately takes the digest, not the text: the prompt itself never needs to
 * reach this function, so no caller is ever tempted to invent a stand-in for it.
 */
export function deriveExecutionKey(identity: ExecutionIdentity): string {
  if (!SHA256_PATTERN.test(identity.workbookFingerprint)) {
    throw new ExecutionIdentityError(
      "IDENTITY_INVALID",
      "workbookFingerprint must be a lowercase 64-character SHA-256 digest",
    );
  }
  if (identity.sheet.trim() === "") {
    throw new ExecutionIdentityError("IDENTITY_INVALID", "sheet must not be empty");
  }
  if (!Number.isInteger(identity.row) || identity.row < 1) {
    throw new ExecutionIdentityError("IDENTITY_INVALID", "row must be a positive integer");
  }
  assertPromptDigest(identity.promptSha256);
  // The shape is fixed: changing it changes every key, so it is written once,
  // here, and never re-expressed at a call site.
  return canonicalHash({
    fingerprint: identity.workbookFingerprint,
    sheet: identity.sheet,
    row: identity.row,
    platform: identity.platform,
    promptSha256: identity.promptSha256,
  });
}
