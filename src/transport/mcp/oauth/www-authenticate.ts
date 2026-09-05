import type { AuthorizationFailureReason } from "../../../domain/auth.js";

/**
 * The RFC 6750 error code a failure maps to.
 *
 * Only three exist, and the mapping is deliberately coarse. A client's next move
 * is the same for every kind of invalid token, and a code that distinguished
 * "wrong audience" from "bad signature" would let an unauthenticated caller
 * probe the server's configuration one request at a time.
 */
function bearerErrorCode(reason: AuthorizationFailureReason): string {
  switch (reason) {
    case "MISSING_CREDENTIAL":
      // RFC 6750 section 3: a challenge to a request with no credentials carries
      // no error code at all. The bare `Bearer` challenge is the invitation to
      // authenticate; naming an error would describe a failure that never
      // happened.
      return "";
    case "INSUFFICIENT_SCOPE":
    case "UNKNOWN_SUBJECT":
    case "SUBJECT_DISABLED":
      return "insufficient_scope";
    default:
      return "invalid_token";
  }
}

/**
 * A safe, non-probing description for the challenge header.
 *
 * `error_description` reaches an unauthenticated caller, so it never names a
 * claim, a configured value, a subject or an internal state. "Not authorized for
 * this resource" is all an unmapped subject learns; whether they exist in the
 * provider is not this server's to disclose.
 */
function challengeDescription(reason: AuthorizationFailureReason): string {
  switch (reason) {
    case "MISSING_CREDENTIAL":
      return "";
    case "EXPIRED_TOKEN":
      return "The access token has expired";
    case "INSUFFICIENT_SCOPE":
      return "The access token does not carry the scopes this operation requires";
    case "UNKNOWN_SUBJECT":
    case "SUBJECT_DISABLED":
      return "Not authorized for this resource";
    default:
      return "The access token is not valid";
  }
}

export interface ChallengeOptions {
  readonly reason: AuthorizationFailureReason;
  /**
   * Absolute URL of the Protected Resource Metadata document, when one is
   * published.
   *
   * Absent in static-bearer mode, where there is no authorization server to
   * point a client at. Naming one that does not exist would send a client into
   * a flow it cannot complete.
   */
  readonly resourceMetadataUrl?: string;
  /**
   * Protection space, used when no metadata document is published.
   *
   * A bare `Bearer` challenge is legal but tells a human operator nothing; a
   * realm names the thing they failed to authenticate to without describing how
   * it is protected.
   */
  readonly realm?: string;
  /** Scopes that would satisfy the request, for a step-up authorization. */
  readonly scopes?: readonly string[];
}

/**
 * Builds the `WWW-Authenticate` header value.
 *
 * The `resource_metadata` parameter is the whole point of the header: it is how
 * a client that has never seen this server discovers which authorization server
 * to use. Claude's connector documentation is explicit that the `401` status is
 * required and that a `WWW-Authenticate` header on a `200` is ignored.
 *
 * The `scope` parameter is included whenever the operation's requirement is
 * known, so a client can request the right scopes in one round trip rather than
 * discovering them one failure at a time.
 */
export function buildWwwAuthenticate(options: ChallengeOptions): string {
  const parameters: string[] = [];
  if (options.realm !== undefined && options.realm !== "") {
    parameters.push(`realm="${quoteSafe(options.realm)}"`);
  }
  const code = bearerErrorCode(options.reason);
  if (code !== "") {
    parameters.push(`error="${code}"`);
    const description = challengeDescription(options.reason);
    if (description !== "") parameters.push(`error_description="${quoteSafe(description)}"`);
  }
  if (options.scopes !== undefined && options.scopes.length > 0) {
    parameters.push(`scope="${quoteSafe(options.scopes.join(" "))}"`);
  }
  if (options.resourceMetadataUrl !== undefined && options.resourceMetadataUrl !== "") {
    parameters.push(`resource_metadata="${quoteSafe(options.resourceMetadataUrl)}"`);
  }
  // A bare `Bearer` is the correct challenge when there is nothing further to
  // say -- notably in static-bearer mode with no credential presented, where any
  // additional parameter would describe the protection rather than invite
  // authentication.
  return parameters.length === 0 ? "Bearer" : `Bearer ${parameters.join(", ")}`;
}

/**
 * Strips what a quoted-string parameter cannot hold.
 *
 * Every value placed in the header is server-controlled today, but a header
 * built by concatenation is one refactor away from carrying caller input, and a
 * CRLF or an unescaped quote there is a response-splitting defect rather than a
 * formatting one.
 */
function quoteSafe(value: string): string {
  return value.replace(/[\r\n"\\]/gu, "");
}
