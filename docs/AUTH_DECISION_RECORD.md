# Authentication decision record — Phase 5A

> **AMENDED 2026-09-05.** A third mode, `STATIC_BEARER`, was added for a private
> trusted deployment that does not need per-user identities. **Nothing in this
> record was removed or weakened** — the OAuth resource server below is intact
> and is the path for Claude.ai multi-user access. See `docs/AUTH_MODES.md`, and
> note in particular the client-compatibility finding: Claude Code supports a
> static `Authorization` header outright, while Claude.ai's request-header
> mechanism is in a gated beta and must be verified in the account before it is
> relied on.

**Status:** proposed, implemented as described below, pending operator decisions in §12.
**Written:** 2026-09-04 · **Applies to:** the remote MCP transport in `src/transport/mcp/`
**Supersedes:** the `DevelopmentLocalPrincipalResolver` note in `HANDOFF.md` §34 item 1.

This record was produced **before** any authentication code was changed, by reading
the current MCP specification and the installed SDK rather than by recalling an
older example. Every requirement below is cited to the document that states it.

---

## 1. What was inspected

| Source | Version / revision | How it was read |
|---|---|---|
| MCP authorization specification | **`2026-07-28`** (current stable) and `draft` | fetched 2026-09-04 from `modelcontextprotocol.io` |
| MCP authorization-server discovery | `2026-07-28` | fetched 2026-09-04 |
| MCP authorization security considerations | `2026-07-28` | fetched 2026-09-04 |
| Claude connector authentication contract | live | `claude.com/docs/connectors/building/authentication`, fetched 2026-09-04 |
| `@modelcontextprotocol/sdk` | **1.30.0**, installed | `node_modules/.../dist/esm/server/auth/**` read directly |
| `jose` | **6.2.10**, installed | already present as an SDK transitive dependency; now a direct dependency |

The spec revision matters: MCP servers have been required to implement RFC 9728
Protected Resource Metadata since `2025-06-18`, and `2026-07-28` **deprecated
Dynamic Client Registration** in favour of Client ID Metadata Documents while
keeping DCR working for compatibility. An implementation copied from a
`2025-03-26`-era example — which put the authorization server *inside* the MCP
server and had no PRM at all — would be two revisions out of date.

---

## 2. Decision 1 — the application is a resource server, and nothing else

**The MCP server implements the OAuth 2.1 _resource server_ role only. It does not
issue tokens, does not hold passwords, and does not become an authorization
server.** An external OAuth 2.0 / OIDC authorization server is a **required
external dependency** for production operation.

Why:

- The spec assigns the roles explicitly: "A protected *MCP server* acts as an
  OAuth 2.1 resource server… The *authorization server* is responsible for
  interacting with the user (if necessary) and issuing access tokens."
- Writing an authorization server here would mean implementing consent screens,
  authorization-code storage, PKCE verification, token signing and refresh-token
  rotation — the homemade login system the brief prohibits.
- The SDK *can* host an authorization server (`mcpAuthRouter`, `OAuthServerProvider`,
  `handlers/authorize|token|register|revoke`). **That path is deliberately not
  taken.** Using it would put credential handling, token minting and user consent
  inside a process that also drives an authenticated Chrome profile. Those two
  responsibilities should not share a blast radius.

**Consequence:** Phase 5B cannot proceed until the operator names an authorization
server (§12, decision A). Until then the resource server is fully implemented,
fully tested against locally generated keys, and refuses to start in production
mode because its issuer/JWKS/audience configuration is absent.

---

## 3. Decision 2 — token validation library

**`jose` 6.2.10, used directly.** No cryptographic protocol is implemented here.

- JWS signature verification, JWKS fetching and caching, `exp`/`nbf`/`iat`
  evaluation and audience matching are all `jose`'s.
- The algorithm list is an **allowlist of asymmetric algorithms**
  (`RS256/384/512`, `PS256/384/512`, `ES256/384/512`). `HS*` and `none` are
  refused before verification. This is the standard defence against the
  key-confusion attack in which a JWKS public key is replayed as an HMAC secret.
- `jose` was already in the tree as an SDK transitive dependency; it is now a
  direct dependency so the version this code depends on is declared where it is
  used.

Opaque (non-JWT) access tokens and RFC 7662 introspection are **not** implemented
in Phase 5A. If the chosen provider issues opaque tokens, that is a Phase 5B
addition and is called out in §12, decision A.

---

## 4. Decision 3 — HTTP layer: `node:http`, not Express

The SDK's authorization helpers — `requireBearerAuth`, `mcpAuthMetadataRouter`,
`mcpAuthRouter` — are **Express 5 middleware**. This project's transport is raw
`node:http`.

**Decision: keep `node:http` and implement the resource-server HTTP behaviour
directly, reusing the SDK's transport-agnostic helpers.**

Reused from the SDK: `checkResourceAllowed` and `resourceUrlFromServerUrl`
(`@modelcontextprotocol/sdk/shared/auth-utils.js`), so the resource-matching rule
is the SDK's and not a re-derivation.

Not reused: the Express middleware. Adopting Express would replace two pieces of
this server that were written *because* they broke in a real protocol test
(`HANDOFF.md` §32): the bounded, force-closing shutdown, and the body reader that
enforces its byte ceiling **while** reading rather than after. Re-earning those
behaviours through Express's stack is a larger risk than reimplementing a
well-specified header exchange.

The one SDK behaviour that is copied deliberately: `requireBearerAuth` rejects a
token with **no expiration** ("Token has no expiration time"). This
implementation does the same — a non-expiring bearer token is a password.

---

## 5. Required MCP authorization behaviour, and where each requirement is met

Requirements quoted from the `2026-07-28` specification.

| # | Normative requirement | Implementation |
|---|---|---|
| 1 | "MCP servers **MUST** implement OAuth 2.0 Protected Resource Metadata (RFC9728)" | `src/transport/mcp/oauth/resource-metadata.ts` |
| 2 | PRM "**MUST** include the `authorization_servers` field containing at least one authorization server" | configuration refuses an empty list; the document always carries it |
| 3 | Well-known URI, path-aware: `https://example.com/public/mcp` → `https://example.com/.well-known/oauth-protected-resource/public/mcp`, **and** the root form | both routes are served with identical content |
| 4 | `WWW-Authenticate` with `resource_metadata` on 401 | `src/transport/mcp/oauth/www-authenticate.ts` |
| 5 | "Invalid or expired tokens **MUST** receive a HTTP 401 response" | missing / malformed / expired / not-yet-valid / wrong-issuer / wrong-audience / bad-signature → 401 |
| 6 | 403 for "Invalid scopes or insufficient permissions", with `error="insufficient_scope"` and a `scope` parameter | pre-dispatch scope challenge on `tools/call` |
| 7 | "Access tokens **MUST NOT** be included in the URI query string" | a request carrying `access_token`/`token`/`apiKey`/`api_key`/`userToken`/`auth` in the query is refused **400** before authentication |
| 8 | "MCP servers **MUST** validate that access tokens were issued specifically for them as the intended audience" | `aud` must contain the configured audience; a present `resource` claim must match the canonical resource URI |
| 9 | "MCP servers **MUST NOT** accept or transit any other tokens" / "**MUST NOT** pass through the token it received" | the access token is never stored, never placed on a `Principal`, never written to an audit record, and no downstream adapter has a parameter that could carry one |
| 10 | Issuer identification | `iss` must equal the configured issuer exactly (string comparison, no normalisation) |
| 11 | `nbf` / `exp` | enforced by `jose` with a configured clock tolerance; a token with no `exp` is refused |
| 12 | Scope hierarchy | there is none: scopes are flat and each is required explicitly |

### Authorization-code + PKCE behaviour

**Not this server's job, and deliberately so.** PKCE (`S256`) is generated and
verified between the MCP *client* (Claude) and the *authorization server*. This
resource server never sees an authorization code or a code verifier. What it
must do is make sure the chosen provider supports PKCE: the deployment preflight
records this as an operator attestation, and Claude itself refuses to proceed
unless the provider advertises `"code_challenge_methods_supported": ["S256"]`.

### Refresh tokens

Never seen by this server. Per the spec, resource servers "**SHOULD NOT** include
`offline_access` in `WWW-Authenticate` scope or Protected Resource Metadata
`scopes_supported`" — this server does not, and `offline_access` is not an
accepted application scope. Claude appends it to the *authorization* request on
its own when the provider advertises it.

---

## 6. Protected Resource Metadata document

Served at **both** discovery locations, identical content:

- `/.well-known/oauth-protected-resource/mcp` (path-aware form, for endpoint `/mcp`)
- `/.well-known/oauth-protected-resource` (root form)

```json
{
  "resource": "https://mcp.example.com/mcp",
  "authorization_servers": ["https://auth.example.com/"],
  "scopes_supported": ["seo:inspect", "seo:status"],
  "bearer_methods_supported": ["header"],
  "resource_name": "SEO Citation Automation"
}
```

Three points that are easy to get wrong and are therefore enforced by
configuration validation rather than by documentation:

1. **`resource` must equal the URL the user types into Claude, exactly, including
   the path.** Claude's connector documentation states this as a hard
   requirement. It is the configured canonical public resource URI, and it is
   *not* derived from the request's `Host` header (see §9).
2. **`authorization_servers[0]` is the one Claude uses.** Claude "uses the first
   entry and does not fall back to later entries". Configuration therefore treats
   the first element as the primary issuer and validates it as an https URL with
   no query or fragment.
3. **`scopes_supported` is the minimum for basic function, not everything.** The
   spec calls it "the minimal set of scopes necessary for basic functionality",
   with more requested through step-up. This server advertises the two read
   scopes and challenges for the rest per operation, which is what produces a
   least-privilege first grant.

`bearer_methods_supported: ["header"]` is stated explicitly because the query and
form-body methods of RFC 6750 are refused (§5 requirement 7).

---

## 7. Authorization-server metadata

**This server does not serve authorization-server metadata.** It only *names* the
authorization server, in `authorization_servers`. Claude then discovers the
provider's metadata itself, trying, per the spec:

- issuer without a path: `/.well-known/oauth-authorization-server`, then
  `/.well-known/openid-configuration`
- issuer with a path `/tenant1`: `/.well-known/oauth-authorization-server/tenant1`,
  then `/.well-known/openid-configuration/tenant1`, then
  `/tenant1/.well-known/openid-configuration`

**Operator requirement:** the provider must serve one of RFC 8414 or OpenID
Connect Discovery at those paths, must advertise
`"code_challenge_methods_supported": ["S256"]`, and — per Claude's connector
documentation — **must be reachable from Anthropic's egress range
`160.79.104.0/21`**, because discovery requests to the provider come from the
same addresses as requests to the MCP server. A WAF in front of the identity
provider breaks the flow even when the MCP server itself is reachable.

The deployment preflight records the configured issuer and the discovery URLs
that will be tried, so they can be checked by hand before Phase 5B, but **it
makes no network request** — Phase 5A creates no external dependency.

---

## 8. Client registration — what Claude supports, and what is recommended

From Claude's connector documentation, fetched 2026-09-04:

| Mechanism | Claude support | Suitability here |
|---|---|---|
| `oauth_dcr` — RFC 7591 Dynamic Client Registration | out of the box | works; deprecated by MCP `2026-07-28`; registers a **new client on every fresh connection** |
| `oauth_cimd` — Client ID Metadata Document | out of the box | provider must advertise **both** `client_id_metadata_document_supported: true` **and** `none` in `token_endpoint_auth_methods_supported` |
| `oauth_anthropic_creds` | requires `mcp-review@anthropic.com` | needs an Anthropic review cycle; wrong shape for a single-operator deployment |
| **Pre-registered client on a custom connector** | supported; the client secret field is **optional** | **recommended** |
| `static_headers` (fixed API key) | beta | rejected — a fixed shared bearer is the password system the brief prohibits |
| `none` | supported | rejected outright |

**Recommendation: a pre-registered OAuth client on the operator's own provider,
added to Claude as a _custom connector_ by URL.**

Rationale: the deployment has one operator and a handful of authorized users, not
a public directory listing. A pre-registered client means the provider needs no
`registration_endpoint` and no CIMD support, the client is stable across
reconnects, and there is no path by which an unknown party self-registers a
client against the provider. DCR remains available as a fallback if the chosen
provider makes pre-registration awkward; nothing in this server's code depends on
which of the three was used.

**Redirect URIs to register** (these are Claude's, and are fixed):

- Hosted Claude surfaces — Claude.ai web, Desktop, mobile, Cowork:
  `https://claude.ai/api/mcp/auth_callback`
- Claude Code, only if it is also to be a client: an RFC 8252 loopback redirect
  on an **ephemeral port**. Claude Code declares `http://localhost/callback` and
  `http://127.0.0.1/callback` in its Client ID Metadata Document, so the provider
  must accept both **with the port component ignored**.

The intended client is Claude.ai custom connectors, so the first is required and
the second is optional (§12, decision F).

---

## 9. Decision 4 — the canonical public resource URI is configuration, never a header

The server is told its **canonical external HTTPS resource URI** explicitly, and
derives every security-relevant URL from it:

- the PRM `resource` value,
- the `resource_metadata` URL in every `WWW-Authenticate` challenge,
- the audience/resource comparison for an inbound token.

It does **not** derive them from `Host`, `X-Forwarded-Host` or `X-Forwarded-Proto`.
An attacker who can set a header must not be able to move the discovery document,
change the advertised issuer, or widen the audience a token is checked against.
`X-Forwarded-*` headers are ignored entirely unless a single trusted proxy is
explicitly configured, and even then they only ever affect the *client address
recorded for rate-limit attribution* — never a security decision. Host validation
is applied as a hardening measure and is explicitly **not** a substitute for
authentication.

The internal bind address stays separate: the process may listen on
`127.0.0.1:3000` behind a tunnel while its canonical identity is
`https://mcp.example.com/mcp`.

---

## 10. Identity model — how an external subject becomes a Principal

A validated token yields `(iss, sub, client_id, scopes)`. That is an *external*
identity. It is mapped to an application `Principal` through a **durable local
mapping table**, and unmapped subjects are refused.

```text
   access token
        |  jose: signature, iss, aud/resource, exp, nbf, alg allowlist
        v
   (issuer, subject)  --lookup-->  auth_principals row
        |                              | principal_id, client_id, workspace_id
        |                              | granted_scopes, enabled
        v                              v
   no row       -> FORBIDDEN         Principal
   disabled row -> FORBIDDEN         scopes = token scopes INTERSECT granted scopes
```

Rules, each of which exists because its absence is a known failure mode:

1. **`principalId`, `clientId` and `workspaceId` come only from the mapping row.**
   They are never read from a token claim and never from a tool argument. A
   provider that lets a user edit their own profile must not thereby let them
   choose a workspace.
2. **An unknown `(issuer, subject)` is `FORBIDDEN`, and creates nothing.** No
   auto-provisioning, no implicit workspace. A valid token from the right issuer
   is proof of authentication, not of authorization.
3. **A disabled row is `FORBIDDEN`**, effective on the next request. Disabling is
   the revocation mechanism this server owns; token revocation belongs to the
   provider and takes effect on the token's own expiry.
4. **Effective scopes are the intersection** of what the token carries and what
   the mapping grants. Neither side can widen the other: a provider
   misconfiguration that issues `seo:admin` grants nothing, and a generous local
   grant cannot exceed what the user consented to.
5. **The Claude account email is never an identifier.** The mapping stores the
   provider's `sub` (opaque) and the operator chooses `principalId` locally. No
   email, no account label and no subject value is ever used as a filesystem
   path, directory name or storage key. Ownership of workbooks, runs and outputs
   continues to resolve through `clientId`/`workspaceId` exactly as it does
   today, so the existing tenancy isolation is unchanged and needed no edit.
6. **The access token itself never leaves the verifier.** It is not placed on the
   `Principal`, not logged, not audited, and not passed to any browser adapter.

---

## 11. Scope vocabulary

The existing internal vocabulary (`workbook:read`, `plan:approve`, …) is replaced
by one vocabulary used as both the OAuth scope string and the application scope,
so there is no translation table to drift.

| Scope | Grants |
|---|---|
| `seo:inspect` | read a workbook's mapping, read readiness |
| `seo:plan` | upload a workbook, create a draft plan |
| `seo:approve` | approve a plan (gate 1) and a pilot (gate 2) |
| `seo:execute` | queue a pilot, a batch or a resume |
| `seo:status` | read sanitized job status |
| `seo:download` | download a verified output workbook |
| `seo:admin` | **grants no MCP tool.** Reserved for local administration |

`seo:admin` deliberately maps to nothing. Administrative provisioning is a local
CLI command, never a remotely callable tool, so there is no token that can create
or enable a user.

Per-tool mapping is in `docs/PRODUCTION_DEPLOYMENT.md` and enforced in two
independent places: a pre-dispatch challenge at the HTTP layer (which produces
the spec's 403 + `insufficient_scope`) and `requireScope` inside the application
service (which is what a future transport would still hit).

---

## 12. Decisions that require the operator's input

These cannot be inferred and are not implemented as defaults. **Phase 5B is
blocked on A–E.**

| # | Decision | Why it cannot be guessed |
|---|---|---|
| **A** | **Which authorization server.** An OIDC provider (Auth0, Okta, Microsoft Entra ID, Keycloak, Authentik, Google Cloud Identity, …). Must support S256 PKCE, publish RFC 8414 or OIDC discovery, publish a JWKS, issue **JWT** access tokens, and allow an audience/`resource` value naming this server. | It determines the issuer, the JWKS URL, the token format, whether DCR/CIMD are available, and whether opaque-token introspection must be added |
| **B** | **The canonical public resource URI** — the exact HTTPS URL a user will type into Claude, e.g. `https://seo-mcp.example.com/mcp`. | It is the PRM `resource`, the audience, and every discovery URL. A wrong value fails discovery with no useful error |
| **C** | **The audience / `resource` value the provider will stamp into tokens.** Normally identical to B. Entra ID additionally requires B registered as an Application ID URI, or the token request fails `AADSTS9010010` | Provider-specific |
| **D** | **Who is authorized**, as a list of provider subject identifiers, and the workspace and scopes each gets | There is no safe default and no auto-provisioning |
| **E** | **The reverse proxy / tunnel** that terminates TLS (Cloudflare Tunnel, an nginx/Caddy host, ngrok, …), and whether it is the single trusted proxy | Determines the trusted-proxy configuration and whether forwarded headers may be read at all |
| F | Whether **Claude Code** is also a client (adds the loopback redirect URIs to register) | Optional |
| G | Whether the **Screencast privacy mismatch** (`HANDOFF.md` §31) is resolved | Independently blocks deployment; the preflight reports it |
| H | Access-token lifetime and refresh-token rotation policy at the provider | Provider policy, not server code |

---

## 13. What Phase 5A deliberately does **not** do

- No authorization server, no consent screen, no token issuance.
- No password, credential or API-key authentication.
- No hand-written cryptography: no JWT parsing, signature checking, JWKS
  handling or constant-time comparison written here.
- No network call to an identity provider — not at startup, not in the preflight,
  not in any test.
- No public endpoint, tunnel, DNS record or cloud resource.
- No opaque-token introspection (RFC 7662). Added in 5B only if decision A
  requires it.
- No `cancel_job` MCP tool (`HANDOFF.md` §34 item 4 remains open).
