import type { McpOAuthConfig, McpPublicEndpointConfig } from "../../../domain/auth.js";
import { ADVERTISED_SCOPES } from "../../../domain/principal.js";

/**
 * The RFC 9728 Protected Resource Metadata document.
 *
 * The MCP specification makes this mandatory: "MCP servers **MUST** implement
 * OAuth 2.0 Protected Resource Metadata (RFC9728)", and the document "**MUST**
 * include the `authorization_servers` field containing at least one
 * authorization server".
 */
export interface ProtectedResourceMetadata {
  readonly resource: string;
  readonly authorization_servers: readonly string[];
  readonly scopes_supported: readonly string[];
  readonly bearer_methods_supported: readonly string[];
  readonly resource_name: string;
}

export function buildProtectedResourceMetadata(
  auth: McpOAuthConfig,
  endpoint: McpPublicEndpointConfig,
): ProtectedResourceMetadata {
  return Object.freeze({
    // Exactly the URI a user types into Claude, path included. Claude compares
    // the two, and it comes from configuration rather than from the request so
    // that no `Host` header can move it.
    resource: endpoint.resourceUri,
    // The configured issuer is always first: Claude uses the first entry and
    // does not fall back to later ones.
    authorization_servers: Object.freeze([auth.issuer, ...auth.additionalAuthorizationServers]),
    // The minimal set for basic functionality, per the specification. More is
    // requested per operation through the step-up flow, which is what keeps a
    // first consent prompt from asking for permission to run a browser.
    scopes_supported: ADVERTISED_SCOPES,
    // Stated explicitly because the query-string and form-body methods of
    // RFC 6750 are refused outright.
    bearer_methods_supported: Object.freeze(["header"]),
    resource_name: auth.resourceName,
  });
}

/**
 * Every path at which the metadata document is served.
 *
 * The specification allows a client that received no `resource_metadata`
 * pointer to probe two locations, in order: the path-aware form derived from the
 * MCP endpoint's own path, then the root. Both are served with identical content
 * so that discovery succeeds whichever route the client takes -- including the
 * fallback probing Claude performs when a `401` is missed.
 *
 * `https://example.com/public/mcp`
 *   -> `/.well-known/oauth-protected-resource/public/mcp`
 *   -> `/.well-known/oauth-protected-resource`
 */
export function protectedResourceMetadataPaths(resourceUri: string): readonly string[] {
  const path = new URL(resourceUri).pathname.replace(/^\/+/u, "").replace(/\/+$/u, "");
  const root = "/.well-known/oauth-protected-resource";
  return path === "" ? Object.freeze([root]) : Object.freeze([`${root}/${path}`, root]);
}

/**
 * The absolute URL advertised in the `resource_metadata` challenge parameter.
 *
 * Built from the configured canonical URI, never from the request, so a spoofed
 * `Host` or `X-Forwarded-Host` cannot point a client at an attacker's metadata
 * document -- which would hand them the choice of authorization server.
 */
export function protectedResourceMetadataUrl(resourceUri: string): string {
  const canonical = new URL(resourceUri);
  const [primary] = protectedResourceMetadataPaths(resourceUri);
  return new URL(primary ?? "/.well-known/oauth-protected-resource", canonical.origin).toString();
}
