import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";

import { checkResourceAllowed } from "@modelcontextprotocol/sdk/shared/auth-utils.js";

import { AuthorizationError, type McpOAuthConfig } from "../../../domain/auth.js";

/**
 * What a validated access token establishes.
 *
 * Deliberately does **not** carry the token. The MCP specification forbids
 * passing a client's token through to any downstream service, and the cheapest
 * way to guarantee that is to make the token unavailable past this boundary:
 * nothing downstream can leak, log or forward a value it was never given.
 */
export interface VerifiedToken {
  readonly issuer: string;
  /** The provider's opaque `sub`. Never a path component, never an audit value. */
  readonly subject: string;
  /**
   * The **OAuth** client identifier from the token.
   *
   * Not the application's `clientId`, which is a tenant. Kept separate on
   * purpose: they are two different things that happen to share a word, and
   * conflating them would let a token claim choose a tenant.
   */
  readonly oauthClientId: string;
  readonly scopes: readonly string[];
  /** Seconds since epoch. Always present; a token without one is refused. */
  readonly expiresAt: number;
}

export interface AccessTokenVerifier {
  verify(token: string): Promise<VerifiedToken>;
}

export interface JwtAccessTokenVerifierOptions {
  readonly config: McpOAuthConfig;
  /** The canonical public resource URI, for the RFC 8707 `resource` claim check. */
  readonly resourceUri: string;
  /**
   * Key resolution.
   *
   * Injected so unit tests can verify against locally generated keys without
   * contacting an identity provider. Production builds one from the configured
   * JWKS URI.
   */
  readonly keys?: JWTVerifyGetKey;
}

/**
 * Validates a JWT access token issued by the configured authorization server.
 *
 * Every cryptographic operation is `jose`'s. What this class contributes is the
 * policy around them: which algorithms are acceptable, which issuer, which
 * audience, that an expiry must exist at all, and how a `jose` failure maps onto
 * the challenge the client should receive.
 */
export class JwtAccessTokenVerifier implements AccessTokenVerifier {
  private readonly config: McpOAuthConfig;
  private readonly resourceUri: string;
  private readonly keys: JWTVerifyGetKey;

  public constructor(options: JwtAccessTokenVerifierOptions) {
    this.config = options.config;
    this.resourceUri = options.resourceUri;
    this.keys =
      options.keys ??
      createRemoteJWKSet(new URL(options.config.jwksUri), {
        timeoutDuration: options.config.jwksTimeoutMs,
        cacheMaxAge: options.config.jwksCacheMaxAgeMs,
      });
  }

  public async verify(token: string): Promise<VerifiedToken> {
    if (token.trim() === "") {
      throw new AuthorizationError("MALFORMED_CREDENTIAL", "The bearer token is empty");
    }

    let payload: JWTPayload;
    try {
      const result = await jwtVerify(token, this.keys, {
        issuer: this.config.issuer,
        audience: this.config.audience,
        // The allowlist is asymmetric-only. Passing it explicitly is what stops
        // a token signed with `HS256` -- using the provider's public key as the
        // shared secret -- from ever reaching signature verification.
        algorithms: [...this.config.allowedAlgorithms],
        clockTolerance: this.config.clockToleranceSeconds,
        // `exp` is required rather than optional. A bearer token that never
        // expires is a password, and the SDK's own middleware refuses one for
        // the same reason.
        requiredClaims: ["exp", "sub", "iss", "aud"],
      });
      payload = result.payload;
    } catch (error) {
      throw translateJoseFailure(error);
    }

    // The issuer comparison `jose` performed is exact, but repeating it here is
    // cheap and makes the property visible at the boundary that depends on it:
    // the mapping lookup is keyed on the issuer, so an issuer that drifted would
    // silently address a different set of authorizations.
    if (payload.iss !== this.config.issuer) {
      throw new AuthorizationError("UNTRUSTED_ISSUER", "The token was issued by another authority");
    }

    // RFC 8707: when the provider echoes the resource it minted the token for,
    // it must be this resource. A token whose audience happens to match but
    // whose resource names something else was not issued for this server.
    const resourceClaim = payload.resource;
    if (typeof resourceClaim === "string") {
      if (
        !checkResourceAllowed({
          requestedResource: resourceClaim,
          configuredResource: this.resourceUri,
        })
      ) {
        throw new AuthorizationError(
          "WRONG_AUDIENCE",
          "The token names a different resource and was not issued for this server",
        );
      }
    }

    const subject = payload.sub;
    if (typeof subject !== "string" || subject.trim() === "") {
      throw new AuthorizationError("INVALID_TOKEN", "The token carries no subject");
    }
    const expiresAt = payload.exp;
    if (typeof expiresAt !== "number") {
      throw new AuthorizationError("NO_EXPIRY", "The token carries no expiry");
    }

    return Object.freeze({
      issuer: this.config.issuer,
      subject,
      oauthClientId: readClientId(payload),
      scopes: readScopes(payload, this.config.scopeClaim),
      expiresAt,
    });
  }
}

/**
 * Reads granted scopes from the configured claim.
 *
 * Two shapes are accepted because providers disagree about which is correct: the
 * OAuth-registered `scope` is a space-delimited string, while several providers
 * emit an array. Neither is guessed at -- both are read from the *one* claim the
 * operator configured, so a provider that puts scopes somewhere else produces an
 * empty set and an obvious `insufficient_scope` failure rather than a silent
 * grant from a claim nobody meant to trust.
 */
function readScopes(payload: JWTPayload, claim: string): readonly string[] {
  const raw = payload[claim];
  if (typeof raw === "string") {
    return Object.freeze(raw.split(/\s+/u).filter((entry) => entry !== ""));
  }
  if (Array.isArray(raw)) {
    return Object.freeze(raw.filter((entry): entry is string => typeof entry === "string"));
  }
  return Object.freeze([]);
}

/**
 * The OAuth client identifier, for audit attribution only.
 *
 * `client_id` is the claim RFC 9068 defines for a JWT access token; `azp` is
 * what OIDC providers commonly emit instead. Neither influences authorization --
 * this value never selects a tenant, a workspace or a scope.
 */
function readClientId(payload: JWTPayload): string {
  const clientId = payload.client_id;
  if (typeof clientId === "string" && clientId !== "") return clientId;
  const authorizedParty = payload.azp;
  if (typeof authorizedParty === "string" && authorizedParty !== "") return authorizedParty;
  return "unidentified-client";
}

interface JoseErrorShape {
  readonly code?: unknown;
  readonly claim?: unknown;
  readonly reason?: unknown;
}

/**
 * Maps a `jose` failure onto the challenge the client should receive.
 *
 * The distinctions that matter to a caller are preserved -- an expired token is
 * worth refreshing, a wrong audience is not -- while the message stays generic.
 * A validation error must not describe which claim failed or what value was
 * expected: that turns the endpoint into an oracle for probing the configuration.
 */
function translateJoseFailure(error: unknown): AuthorizationError {
  const shape = error as JoseErrorShape;
  const code = typeof shape.code === "string" ? shape.code : "";
  const claim = typeof shape.claim === "string" ? shape.claim : "";

  if (code === "ERR_JWT_EXPIRED") {
    return new AuthorizationError("EXPIRED_TOKEN", "The access token has expired");
  }
  if (code === "ERR_JWS_SIGNATURE_VERIFICATION_FAILED") {
    return new AuthorizationError("INVALID_TOKEN", "The access token signature is not valid");
  }
  if (code === "ERR_JWT_CLAIM_VALIDATION_FAILED") {
    if (claim === "exp" && shape.reason === "missing") {
      return new AuthorizationError("NO_EXPIRY", "The access token carries no expiry");
    }
    if (claim === "nbf") {
      return new AuthorizationError("NOT_YET_VALID", "The access token is not yet valid");
    }
    if (claim === "iss") {
      return new AuthorizationError(
        "UNTRUSTED_ISSUER",
        "The access token was issued by another authority",
      );
    }
    if (claim === "aud") {
      return new AuthorizationError(
        "WRONG_AUDIENCE",
        "The access token was not issued for this server",
      );
    }
    return new AuthorizationError("INVALID_TOKEN", "The access token is not valid");
  }
  // Includes ERR_JWS_INVALID, ERR_JWT_INVALID, an unlisted `alg`, and a JWKS
  // that could not be reached. All collapse to one answer on purpose: the
  // caller's next move is identical, and the difference is a server-side
  // diagnostic rather than something to publish.
  return new AuthorizationError("INVALID_TOKEN", "The access token is not valid");
}
