import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { AuthorizationError, type McpStaticBearerConfig } from "../../domain/auth.js";

/**
 * Entropy required of a generated token, in bytes.
 *
 * 32 bytes is 256 bits. The brief requires at least that, and there is no reason
 * to offer less: the token is generated once by a machine and pasted into a
 * client's configuration, so its length costs nothing a human notices.
 */
export const TOKEN_ENTROPY_BYTES = 32;

/**
 * The shortest credential that could be one of ours.
 *
 * 32 random bytes encode to 43 base64url characters. A presented credential
 * shorter than that cannot be a token this system generated, so it is refused
 * before it is hashed.
 *
 * This is a cheap guard, not the security property -- the digest comparison is
 * that. What it buys is that a deployment whose digest was somehow computed from
 * a weak human-chosen string still cannot be opened by that string. The bound is
 * a public, documented property of the format, so refusing on it discloses
 * nothing an attacker did not already know.
 */
export const MINIMUM_TOKEN_CHARACTERS = 43;

/**
 * Generates a token and its digest.
 *
 * The raw token is returned exactly once, to be shown to the operator and then
 * forgotten. Nothing in this module stores it, and the caller is expected to
 * persist only `digest`.
 */
export function generateStaticToken(): { readonly token: string; readonly digest: string } {
  // base64url so the value survives a shell, a JSON file, an HTTP header and a
  // copy-paste without escaping.
  const token = randomBytes(TOKEN_ENTROPY_BYTES).toString("base64url");
  return { token, digest: digestToken(token) };
}

/** SHA-256, lowercase hex. The only representation of a token this system keeps. */
export function digestToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export interface StaticTokenAcceptance {
  /** Which generation the presented token belongs to. Safe to log. */
  readonly tokenVersion: number;
  /** True when the token accepted was the retired one, inside its overlap. */
  readonly usedPreviousToken: boolean;
}

/**
 * Verifies a presented credential against the configured digests.
 *
 * Two properties are load-bearing:
 *
 * 1. **Only digests are compared.** The raw token exists in this process for the
 *    lifetime of one function call and is never stored, logged or returned.
 * 2. **The comparison is constant-time, and both candidates are always
 *    evaluated.** Hashing first already makes a timing attack on the comparison
 *    impractical -- an attacker cannot steer a digest -- but short-circuiting on
 *    the current digest would leak, through timing, whether a rotation overlap
 *    was in force. Both branches are computed and combined without branching on
 *    the first result.
 */
export class StaticBearerVerifier {
  private readonly currentDigest: Buffer;
  private readonly previousDigest: Buffer | undefined;

  public constructor(
    private readonly config: McpStaticBearerConfig,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.currentDigest = Buffer.from(config.tokenDigest, "hex");
    this.previousDigest =
      config.previousTokenDigest === undefined
        ? undefined
        : Buffer.from(config.previousTokenDigest, "hex");
  }

  public verify(credential: string): StaticTokenAcceptance {
    const presented = credential.trim();
    if (presented === "") {
      throw new AuthorizationError("MALFORMED_CREDENTIAL", "The bearer token is empty");
    }
    // Refused before hashing. The only thing this reveals is the documented
    // minimum length of the format.
    if (presented.length < MINIMUM_TOKEN_CHARACTERS) {
      throw new AuthorizationError("INVALID_TOKEN", "The bearer token is not valid");
    }

    const candidate = Buffer.from(digestToken(presented), "hex");
    // Both comparisons always run; neither result short-circuits the other.
    const matchesCurrent = equalsConstantTime(candidate, this.currentDigest);
    const overlapOpen = this.previousOverlapOpen();
    const matchesPrevious =
      this.previousDigest === undefined
        ? false
        : equalsConstantTime(candidate, this.previousDigest);

    if (matchesCurrent) {
      return { tokenVersion: this.config.tokenVersion, usedPreviousToken: false };
    }
    if (matchesPrevious && overlapOpen) {
      // The retired token, inside its window. Reported so the operator can see
      // that something is still using it and finish the rotation.
      return { tokenVersion: this.config.tokenVersion - 1, usedPreviousToken: true };
    }
    // A retired token presented after its window is not distinguished from a
    // wrong one. Saying "that token has expired" would confirm to an attacker
    // that the value they hold was once real.
    throw new AuthorizationError("INVALID_TOKEN", "The bearer token is not valid");
  }

  /** Whether a configured rotation overlap is still open. */
  private previousOverlapOpen(): boolean {
    const expiresAt = this.config.previousTokenExpiresAt;
    if (this.previousDigest === undefined || expiresAt === undefined) return false;
    const deadline = Date.parse(expiresAt);
    // An unparseable deadline resolves to closed. Configuration validation has
    // already refused one, so reaching here means something is wrong, and a
    // closed window is the safe reading of an unknown one.
    return !Number.isNaN(deadline) && this.now() < deadline;
  }
}

/**
 * Length-safe constant-time equality.
 *
 * `timingSafeEqual` throws on differing lengths, which would itself be a branch
 * on secret-adjacent data. Both operands here are SHA-256 digests and therefore
 * always 32 bytes, so the guard is belt-and-braces against a future caller.
 */
function equalsConstantTime(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
