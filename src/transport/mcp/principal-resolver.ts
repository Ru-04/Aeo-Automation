import { isLoopbackHost } from "../../config/runtime-config.js";
import { AuthorizationError, type McpStaticBearerConfig } from "../../domain/auth.js";
import type { McpRuntimeConfig } from "../../domain/runtime-config.js";
import { isPrincipalScope, type Principal, type PrincipalScope } from "../../domain/principal.js";
import type { AuthPrincipalStore } from "../../persistence/auth-principal-store.js";
import type { AccessTokenVerifier, VerifiedToken } from "./oauth/token-verifier.js";
import { StaticBearerVerifier, type StaticTokenAcceptance } from "./static-bearer.js";

export class PrincipalResolutionError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "PrincipalResolutionError";
  }
}

export type PrincipalResolverMode = "DEVELOPMENT_LOCAL" | "STATIC_BEARER" | "PRODUCTION_OAUTH";

/**
 * Produces the Principal a request runs as.
 *
 * `resolve` takes a credential and nothing else. There is deliberately no
 * parameter through which a caller could name a tenant, a workspace or a scope:
 * those are the authorization boundary for every namespace the request can
 * reach, so they are derived from the credential and from server-side records,
 * never from request content.
 */
export interface PrincipalResolver {
  readonly mode: PrincipalResolverMode;
  /**
   * @param credential the raw bearer token, or `undefined` when none was sent.
   *   The development resolver ignores it entirely.
   */
  resolve(credential?: string): Promise<Principal>;
}

/**
 * DEVELOPMENT ONLY -- a fixed principal for a loopback server with no
 * authentication.
 *
 * **This must never be used for a public deployment.** It grants a real tenant's
 * scopes to anyone who can reach the port, so its only safety property is that
 * the port is unreachable from the network. Construction therefore refuses a
 * non-loopback host, refuses to coexist with production authentication, and
 * refuses to start at all when the identity is missing: a server that fell back
 * to some default identity would be worse than one that does not start.
 */
export class DevelopmentLocalPrincipalResolver implements PrincipalResolver {
  public readonly mode = "DEVELOPMENT_LOCAL" as const;
  /**
   * The fixed identity, available without awaiting.
   *
   * Exposed because it genuinely is a constant: this resolver performs no
   * verification, so callers that need the principal during synchronous setup --
   * test fixtures, and the startup banner -- should not have to pretend it is
   * being computed.
   */
  public readonly principal: Principal;

  public constructor(config: McpRuntimeConfig) {
    if (!isLoopbackHost(config.host)) {
      throw new PrincipalResolutionError(
        "The development local identity cannot be used on a non-loopback host. It is unauthenticated; binding it to a network interface would expose a tenant to anyone who can reach the port.",
      );
    }
    if (config.auth !== undefined || config.staticBearer !== undefined) {
      throw new PrincipalResolutionError(
        "The development local identity cannot be used alongside config.mcp.auth or config.mcp.staticBearer. Production authentication and a fixed unauthenticated identity are contradictory, and resolving the contradiction in either direction would be a guess.",
      );
    }
    const identity = config.developmentLocalIdentity;
    if (identity === undefined) {
      // Fail closed. There is no safe default identity.
      throw new PrincipalResolutionError(
        "config.mcp.developmentLocalIdentity is required to start the local MCP server, and has no default",
      );
    }
    const scopes = identity.scopes.filter(isPrincipalScope);
    if (scopes.length !== identity.scopes.length) {
      throw new PrincipalResolutionError(
        "config.mcp.developmentLocalIdentity.scopes contains an unrecognised scope",
      );
    }
    this.principal = Object.freeze({
      principalId: identity.principalId,
      clientId: identity.clientId,
      workspaceId: identity.workspaceId,
      scopes: Object.freeze(scopes),
    });
  }

  public resolve(): Promise<Principal> {
    return Promise.resolve(this.principal);
  }
}

/**
 * Resolves the one shared Principal from the one configured bearer token.
 *
 * The whole identity is server configuration. There is no lookup, no directory
 * and no claim: a request either presents the token and becomes the configured
 * Principal, or it does not and becomes nothing. That is the simplification the
 * mode exists for.
 *
 * **Every holder of the token is the same principal.** Audit records will
 * attribute all of their work to one `principalId`, and nothing in the system
 * can tell two holders apart. That is acceptable for a small trusted deployment
 * and unacceptable the moment it stops being one; `ProductionOAuthPrincipalResolver`
 * is the answer then, and it is still here.
 */
export class StaticBearerPrincipalResolver implements PrincipalResolver {
  public readonly mode = "STATIC_BEARER" as const;
  private readonly verifier: StaticBearerVerifier;
  private readonly shared: Principal;

  public constructor(config: McpStaticBearerConfig, now?: () => number) {
    this.verifier = new StaticBearerVerifier(config, now);
    this.shared = Object.freeze({
      principalId: config.principalId,
      clientId: config.clientId,
      workspaceId: config.workspaceId,
      scopes: Object.freeze([...config.scopes]),
    });
  }

  // `async` rather than a synchronous throw wrapped in a Promise return type.
  // A declared Promise that throws before the promise exists cannot be caught
  // by `.catch()`, so it escapes any caller that is not inside an `await` in a
  // try block. The failure mode is a rejection either way; this makes it one.
  // A unit test caught exactly this, which is why the keyword is here.
  //
  // There is nothing to await, and there should not be: verification is pure
  // computation over a digest. The keyword is the behaviour, not an oversight.
  // eslint-disable-next-line @typescript-eslint/require-await
  public async resolve(credential?: string): Promise<Principal> {
    if (credential === undefined) {
      throw new AuthorizationError("MISSING_CREDENTIAL", "This resource requires authorization");
    }
    // Throws on anything that is not the configured token. The acceptance record
    // is deliberately dropped here: the token version is useful to an operator
    // reading a log, and `verifyDetailed` exposes it for that, but nothing about
    // the credential belongs on a Principal.
    this.verifier.verify(credential);
    return this.shared;
  }

  /**
   * Verification with the acceptance detail, for the access log.
   *
   * Carries the token *version* and whether the retired token was used. Neither
   * is secret, and the second is the only way an operator learns that something
   * is still using a token they thought they had rotated away.
   */
  public verifyDetailed(credential: string): {
    readonly principal: Principal;
    readonly acceptance: StaticTokenAcceptance;
  } {
    const acceptance = this.verifier.verify(credential);
    return { principal: this.shared, acceptance };
  }
}

export interface ProductionOAuthPrincipalResolverOptions {
  readonly verifier: AccessTokenVerifier;
  readonly store: AuthPrincipalStore;
}

/**
 * Resolves a Principal from a validated access token.
 *
 * Two independent steps, and both must pass:
 *
 * 1. **Authentication** -- the verifier proves the token was signed by the
 *    configured authority, for this audience, and is currently valid.
 * 2. **Authorization** -- the durable mapping says who that verified subject is
 *    *in this application*.
 *
 * A valid token is not authorization. An unmapped subject is refused and nothing
 * is created for them: automatic provisioning would mean that anyone the
 * identity provider will authenticate becomes a tenant of this system, which is
 * a decision the provider was never asked to make.
 */
export class ProductionOAuthPrincipalResolver implements PrincipalResolver {
  public readonly mode = "PRODUCTION_OAUTH" as const;

  public constructor(private readonly options: ProductionOAuthPrincipalResolverOptions) {}

  public async resolve(credential?: string): Promise<Principal> {
    if (credential === undefined) {
      throw new AuthorizationError("MISSING_CREDENTIAL", "This resource requires authorization");
    }
    const token = await this.options.verifier.verify(credential);
    return this.toPrincipal(token);
  }

  /**
   * Maps a verified external identity onto an application principal.
   *
   * Separate from `resolve` so the mapping rules can be exercised without
   * constructing a token, and so the one place tenancy is decided is a single
   * readable function.
   */
  public toPrincipal(token: VerifiedToken): Principal {
    const mapping = this.options.store.find(token.issuer, token.subject);
    if (mapping === undefined) {
      // Reported as an authorization failure, not as "no such user". Confirming
      // which subjects exist would turn the endpoint into a directory.
      throw new AuthorizationError(
        "UNKNOWN_SUBJECT",
        "This identity is not authorized for this resource",
      );
    }
    if (!mapping.enabled) {
      throw new AuthorizationError(
        "SUBJECT_DISABLED",
        "This identity is not authorized for this resource",
      );
    }

    // The intersection of what the token carries and what the mapping grants.
    // Neither side can widen the other: a provider misconfiguration that issues
    // a scope nobody granted locally gives nothing, and a generous local grant
    // cannot exceed what the user actually consented to.
    const granted = new Set<PrincipalScope>(mapping.grantedScopes);
    const effective = token.scopes.filter(
      (scope): scope is PrincipalScope => isPrincipalScope(scope) && granted.has(scope),
    );

    return Object.freeze({
      // Every one of these comes from the mapping row. None is read from a token
      // claim, because a provider that lets a user edit their own profile must
      // not thereby let them choose a workspace.
      principalId: mapping.principalId,
      clientId: mapping.clientId,
      workspaceId: mapping.workspaceId,
      scopes: Object.freeze([...new Set(effective)]),
    });
  }
}
