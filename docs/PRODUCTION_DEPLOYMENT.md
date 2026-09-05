# Production deployment readiness

> **AMENDED 2026-09-05.** Authentication now has three modes. This document
> describes the `OAUTH` mode throughout; `STATIC_BEARER` is documented in
> `docs/AUTH_MODES.md` and shares everything below except identity, discovery
> and provisioning. Sections 9-14 (rate limits, public binding, proxy model,
> preflight, Windows startup, secrets) apply unchanged to both.

**Status:** Phase 5A complete. **Nothing is deployed.** No public endpoint, DNS
record, tunnel, cloud resource or external account was created.
**Written:** 2026-09-04 · **Companion:** `docs/AUTH_DECISION_RECORD.md`

This document is what Phase 5B executes from. Every step in §12 requires the
operator's explicit approval.

---

## 1. Architecture

```text
                Claude.ai / Desktop / mobile / Cowork
                              |
                              |  HTTPS, Authorization: Bearer <JWT>
                              v
        +-------------------------------------------------+
        |  Reverse proxy or tunnel  (Phase 5B, TLS here)   |
        +-------------------------------------------------+
                              |  http://127.0.0.1:3000
                              v
        +-------------------------------------------------+
        |  MCP / API process         (Windows service)     |
        |    - OAuth 2.1 resource server                   |
        |    - 11 tools, each requiring an explicit scope  |
        |    - runs NO browser                             |
        +-------------------------------------------------+
                              |  SQLite: jobs + auth_principals
                              v
        +-------------------------------------------------+
        |  Worker process     (Task Scheduler, logged on)  |
        |    - claims one job at a time, globally          |
        |    - drives HEADED Chrome, manual sessions       |
        +-------------------------------------------------+
                              |
                    ChatGPT / Gemini / Perplexity / Screencast
```

Token validation happens against the external authorization server's JWKS. The
application **is not** an authorization server and never sees a password, an
authorization code or a refresh token.

**Nothing from the top of this diagram reaches the bottom.** The access token
stops at the resource server: it is not stored, not logged, not audited, not
placed on a `Principal`, and not passed to any platform adapter. A downstream
adapter has no parameter that could carry one.

---

## 2. OAuth provider requirements

The provider (§14 decision A) must:

| Requirement | Why |
|---|---|
| Publish **RFC 8414** or **OpenID Connect Discovery** metadata at its `/.well-known/` paths | Claude discovers the endpoints itself; there is no way to configure them by hand |
| Advertise `"code_challenge_methods_supported": ["S256"]` | Spec-compliant clients refuse to proceed without it |
| Publish a **JWKS** over HTTPS | This server fetches and caches it through `jose` |
| Issue **JWT** access tokens | Opaque tokens would need RFC 7662 introspection, which Phase 5A does not implement |
| Stamp an **audience** (or RFC 8707 `resource`) naming this server | The audience check is what proves a token was issued here and not elsewhere |
| Sign with an **asymmetric** algorithm (`RS*`, `PS*`, `ES*`) | `HS*` and `none` are refused in configuration and again at verification |
| Include `exp` on every access token | A token with no expiry is refused; a non-expiring bearer is a password |
| Be reachable from **`160.79.104.0/21`** | Anthropic's discovery requests come from the same range as its MCP requests; a WAF in front of the IdP breaks the flow even when the MCP server is reachable |
| Accept the redirect URI `https://claude.ai/api/mcp/auth_callback` | The hosted Claude surfaces |
| *(optional)* Accept `http://localhost/callback` and `http://127.0.0.1/callback` **with the port ignored** | Only if Claude Code is also to be a client (RFC 8252 §7.3) |

Client registration: **a pre-registered client is recommended**, added to Claude
as a custom connector by URL. DCR and CIMD both work; the reasoning is in
`AUTH_DECISION_RECORD.md` §8.

---

## 3. Required external values

Five values must be supplied before anything starts. None has a default, and
configuration validation refuses a partial set rather than filling gaps.

| Configuration key | What it is |
|---|---|
| `mcp.auth.issuer` | The provider's issuer identifier, compared to `iss` **exactly** — no case folding, no trailing-slash normalisation |
| `mcp.auth.jwksUri` | HTTPS URL of the provider's JWKS |
| `mcp.auth.audience` | The audience the provider stamps for this server. **Must equal `mcp.publicEndpoint.resourceUri`** |
| `mcp.publicEndpoint.resourceUri` | The exact HTTPS URL a user types into Claude, path included |
| `mcp.publicEndpoint.allowedHosts` | Hostnames accepted in `Host`. Must include the resource URI's host |

Start from `config/runtime.production.example.json`. It contains no secrets and
never may.

---

## 4. Public resource URI, local bind URI

They are separate values and must stay separate.

| | Value | Used for |
|---|---|---|
| **Canonical public** | `mcp.publicEndpoint.resourceUri`, e.g. `https://seo-mcp.example.com/mcp` | PRM `resource`, the `resource_metadata` challenge parameter, the audience comparison |
| **Local bind** | `mcp.host` + `mcp.port`, e.g. `127.0.0.1:3000` | the socket this process actually opens |

The canonical URI is **never derived from a request header**. `Host`,
`X-Forwarded-Host` and `X-Forwarded-Proto` cannot move the discovery document,
change the advertised issuer, or widen the audience a token is checked against.

Configuration enforces three properties of the resource URI: https, no query, no
fragment (RFC 8707 §2 forbids a fragment), and a path equal to the endpoint this
process serves — a configured identity that does not address this server's own
endpoint would discover correctly and then 404.

TLS is **not** terminated in the application. Use a trusted HTTPS reverse proxy
or tunnel (Phase 5B).

---

## 5. OAuth discovery behaviour

### Protected Resource Metadata

Served, unauthenticated, at **both** locations with identical content:

- `/.well-known/oauth-protected-resource/mcp` — the path-aware form
- `/.well-known/oauth-protected-resource` — the root form

```json
{
  "resource": "https://seo-mcp.example.com/mcp",
  "authorization_servers": ["https://auth.example.com/"],
  "scopes_supported": ["seo:inspect", "seo:status"],
  "bearer_methods_supported": ["header"],
  "resource_name": "SEO Citation Automation"
}
```

`scopes_supported` is the minimum for basic function, not the full set — the
specification calls it "the minimal set of scopes necessary for basic
functionality", with the rest requested per operation through step-up. That is
what keeps a first consent prompt from asking for permission to run a browser.

### Challenges

| Situation | Status | `WWW-Authenticate` |
|---|---|---|
| No `Authorization` header | **401** | `Bearer resource_metadata="…"` — no error code, per RFC 6750 §3 |
| Malformed scheme | **401** | `Bearer error="invalid_token", …` |
| Invalid / expired / not-yet-valid / wrong issuer / wrong audience / bad signature / no `exp` | **401** | `Bearer error="invalid_token", …` |
| Valid token, unmapped or disabled subject | **403** | `Bearer error="insufficient_scope", …` |
| Valid token, missing per-tool scope | **403** | `Bearer error="insufficient_scope", scope="seo:execute", resource_metadata="…"` |
| Credential in the query string | **400** | none — the request is refused, not served |
| Unrecognised `Host` | **400** | none |
| Rate limit reached | **429** | `Retry-After` |

The `scope` parameter always carries **all** scopes the operation needs, in one
challenge. Challenging one at a time forces a round trip per scope.

---

## 6. Token validation and Principal mapping

```text
   Authorization: Bearer <jwt>
        |
        |  jose: JWS signature against the cached JWKS
        |        alg in the asymmetric allowlist  (HS*/none refused)
        |        iss == configured issuer, exactly
        |        aud contains the configured audience
        |        resource claim, if present, matches the canonical URI
        |        exp present and in the future; nbf respected
        v
   (issuer, subject)  --lookup-->  auth_principals
        |                              |
   no row       -> 403 UNKNOWN_SUBJECT |  principal_id, client_id, workspace_id
   disabled     -> 403 SUBJECT_DISABLED|  granted_scopes, enabled
        |                              v
        +---------------------------> Principal
                scopes = token scopes INTERSECT granted scopes
```

- `principalId`, `clientId` and `workspaceId` come **only** from the mapping row.
  Never from a token claim, never from a tool argument.
- An unknown subject is `FORBIDDEN` and **creates nothing** — no workspace, no
  storage directory, no row.
- Disabling a mapping is revocation this server owns, effective on the next
  request without waiting for the token to expire.
- Scopes are an intersection: neither the provider nor the local grant can widen
  the other.
- The Claude account email is never an identifier. `principalId`, `clientId` and
  `workspaceId` are constrained to a safe identifier shape because they become
  directory names; anything email-shaped is refused at the boundary. The
  provider's `sub` is exempt from that shape and is never a path component.

---

## 7. Scope-to-tool mapping

| Tool | Required scope |
|---|---|
| `upload_workbook` | `seo:plan` |
| `inspect_workbook` | `seo:inspect` |
| `create_run_plan` | `seo:plan` |
| `approve_run_plan` | `seo:approve` |
| `check_readiness` | `seo:inspect` |
| `start_pilot` | `seo:execute` |
| `approve_pilot` | `seo:approve` |
| `start_batch` | `seo:execute` |
| `resume_run` | `seo:execute` |
| `get_run_status` | `seo:status` |
| `download_output` | `seo:download` |
| — | `seo:admin` **grants no tool** |

Enforced in two independent places:

1. **Before dispatch**, at the HTTP layer, by reading the JSON-RPC body. This is
   what produces the specification's 403 with `insufficient_scope` and the
   scopes needed, which a client can step up from.
2. **Inside the tool**, in `invokeTool`, and again in the application service's
   `requireScope`. A tool with no entry in the scope table returns `undefined`
   and is **refused** — a tool added without a scope fails closed.

`seo:admin` maps to nothing on purpose: provisioning is a local CLI command, so
no token can create or enable a user.

---

## 8. Identity provisioning

Administrative commands. **Local CLI only — never an MCP tool**, because
creating a mapping is the one operation that grants access to everything else.

```bash
npm run auth:user:add -- --config config/runtime.production.json \
  --issuer  https://auth.example.com/ \
  --subject "auth0|68f3c1d2e4b09a77c0114455" \
  --principal operator-one \
  --client   client-one \
  --workspace workspace-one \
  --scopes   "seo:inspect seo:status seo:plan seo:approve seo:execute seo:download"

npm run auth:user:list    -- --config config/runtime.production.json
npm run auth:user:disable -- --config config/runtime.production.json --issuer … --subject …
npm run auth:user:enable  -- --config config/runtime.production.json --issuer … --subject …
```

`--principal`, `--client`, `--workspace` and `--scopes` have **no defaults**. A
record created with an assumed workspace or an assumed scope set is an
authorization decision nobody made.

Output is sanitized in both text and `--json` form: the provider subject is
abbreviated to a recognisable prefix, and the operator note is never emitted.

**Where the subject comes from:** it is the `sub` claim the provider issues. Read
it from the provider's own user administration, not from a token pasted into a
terminal.

---

## 9. Rate and resource controls

| Control | Key | Note |
|---|---|---|
| Max request body | `mcp.maximumRequestBytes` | enforced **while** reading, not after |
| Max response payload | `mcp.maximumResponseBytes` | |
| Max workbook upload | `rateLimits.maximumWorkbookBytes` | the tighter of this and the request ceiling applies |
| Requests per principal | `rateLimits.requestsPerMinutePerPrincipal` | charged after authentication, before the body is read |
| Status polls per principal | `rateLimits.statusPollsPerMinutePerPrincipal` | charged **in addition to** the general budget |
| Unauthenticated requests | `rateLimits.unauthenticatedRequestsPerMinute` | **global**, not per-address |
| Queued jobs per principal | `rateLimits.queuedJobsPerPrincipal` | checked before enqueue |
| Queued jobs globally | `rateLimits.queuedJobsGlobal` | counted in the database |
| Request timeout | `rateLimits.requestTimeoutMs` | plus a headers timeout |
| Shutdown grace | `rateLimits.shutdownGraceMs` | bounded; sockets force-closed after |

**Rate limiting is keyed on the authenticated principal, never on the source
address.** Requests from Claude originate from shared Anthropic infrastructure
(`160.79.104.0/21`), so an address identifies neither a user nor a tenant: an
address-only limiter would either throttle every user of the connector together
or, sized to accommodate them all, throttle nobody. The unauthenticated bucket is
the one exception and is deliberately **global**, because before a token is
validated there is no trustworthy key to bucket on.

Every request carries a **correlation ID**, present in error bodies and in the
access log. Audit attribution uses `principalId` only — never a subject, an email
or a token. Error text is passed through the audit redactor before it reaches
stderr.

---

## 10. Public-binding protections

A non-loopback bind is permitted only when **all** of these hold. Each is refused
at load time, and the socket-opening path repeats the checks — a defence living
only in a validator is one refactor from being bypassed.

| Condition | Where refused |
|---|---|
| Production OAuth validation configured | `validateMcpConfig`, `startMcpServer` |
| `developmentLocalIdentity` absent | `validateMcpConfig`, `DevelopmentLocalPrincipalResolver`, `startMcpServer` |
| Durable SQLite queue configured | `transport/mcp/main.ts` (refused outright in production) |
| Worker-compatible storage configured | shared storage root and database path |
| Canonical public HTTPS resource URI configured | `validateMcpConfig` |
| Trusted proxy behaviour explicit | `validatePublicEndpointConfig` |
| Screencast policy supported | deployment preflight |
| Deployment gates pass | `npm run deploy:preflight` |

`--allow-in-memory-queue` is refused with production authentication. A public
endpoint that accepts work into a queue no worker shares reports progress that
will never happen.

---

## 11. Trusted proxy model

Default: **trust nothing.** With no `trustedProxy` configured, every
`X-Forwarded-*` header is ignored and the socket address is used.

With one proxy configured, both conditions must hold before a forwarded value is
read:

1. the socket peer is one of the named `trustedProxyAddresses` — so a direct
   connection cannot present a forwarded header at all;
2. the value is taken `hopCount` entries from the **right** of
   `X-Forwarded-For` — so a client-supplied prefix, appended on the left, cannot
   shift which entry is read.

Even then, a forwarded value affects **only** the client address recorded for
rate-limit attribution and logging. It never selects a tenant, grants a scope, or
changes a discovery URL.

`allowedHosts` is hardening and is **explicitly not** a substitute for
authentication: a request that passes the host check has proven nothing about who
is calling, and every authorization check still runs.

Configuration refuses `trustForwardedFor: true` with an empty peer list —
trusting a header from any peer is the same as trusting nothing in front.

---

## 12. Deployment preflight

```bash
npm run deploy:preflight -- --config config/runtime.production.json
npm run deploy:preflight -- --config config/runtime.production.json --json
```

Exit code `0` for GO, `1` for NO-GO. It **opens no browser, contacts no network,
creates nothing and migrates nothing**; its only write is one temporary file in
the storage root, removed immediately.

Checks: Node version · `node:sqlite` availability · storage root writable · queue
database present, readable, correct schema · development identity absent ·
production OAuth configuration · canonical public resource URI · OAuth discovery
surface · trusted proxy behaviour · bind address · no raw Playwright/CDP endpoint
· rate and queue ceilings · MCP request/response limits · every tool has an
explicit scope · user and workspace mappings · worker-compatible storage ·
registered browser profiles · profile lease conflicts · Screencast privacy policy
· evidence privacy review.

Two checks are **operator attestations**, not observations, and are NO-GO until
asserted:

```bash
npm run deploy:preflight -- --config … \
  --attest-screencast-privacy-reviewed \
  --attest-evidence-privacy-reviewed
```

They are kept separate from the code's own checks deliberately: a value the
operator asserts is evidence of a decision, not evidence of a fact.

**Verified 2026-09-04:** run against the intentionally incomplete
`config/runtime.production.example.json`, the gate returned **NO-GO** with five
sanitized blocking reasons and created nothing.

---

## 13. Processes and Windows startup

| Process | Command | Startup |
|---|---|---|
| MCP / API | `npm run mcp:start -- --config …` | **Windows service** |
| Worker | `npm run worker:start -- --config …` | **Task Scheduler**, logged-on interactive session |

Both must use the **same** `--config` and therefore the same storage root and
queue database.

### The headed-browser limitation, stated plainly

Windows services run in **Session 0**, which has no interactive desktop. The
worker drives **headed** Chrome against **manually authenticated** profiles, so
it cannot run as an ordinary service. The legacy "Allow service to interact with
desktop" setting does not fix this: it is disabled by default by policy, was
never compatible with a modern compositor, and is deprecated.

The supported arrangement is a **Task Scheduler task with
`LogonType = Interactive`**, running as the account whose browser profiles were
authenticated by hand. A Chrome profile is bound to the user that created it;
pointing a service account at the same directory does not inherit the session.

**Consequence: the worker requires a logged-on Windows session.** A locked screen
is fine; a signed-out machine is not.

Preparation scripts are in `deploy/windows/`. All default to a dry run and change
nothing without an explicit `-Install`. Restart policy: the service backs off
30 s → 120 s → 600 s with the counter resetting daily; the task restarts three
times at five-minute intervals with no execution time limit.

---

## 14. Secrets

- **No secret in `runtime.example.json`, `runtime.production.example.json`, or
  anywhere in git.** A test asserts the committed production example contains no
  credential-shaped key.
- Two mechanisms: **environment variables**, or a **protected JSON file outside
  the repository** named by `SEO_MCP_SECRETS_FILE`. A secret file that resolves
  **inside** the repository is refused at load, so the mistake is caught rather
  than warned about.
- Reference a secret by writing `${env:NAME}` as the **whole** value. Partial
  interpolation is not supported: a secret concatenated into a URL reaches a log.
- An unresolved placeholder **fails the load**. It never becomes `""` — a server
  that starts with an unset secret fails every request instead of failing to
  start, which is a far worse diagnostic.
- Startup output and the preflight report resolved secrets **by name only**.
- The tunnel or reverse proxy receives HTTP requests to `/mcp` and the metadata
  documents. It must never be given the browser profiles, any platform cookie or
  credential, any Claude credential, or the storage root.

Rotation and revocation are tabulated in `deploy/windows/README.md`. The one
worth repeating: revoking a person's access to this server is
`npm run auth:user:disable`, effective on their next request, independent of the
provider and of the token's own lifetime.

---

## 15. Phase 5B — steps requiring approval

Each of these is outside Phase 5A and needs the operator's explicit go-ahead.

1. **Choose the authorization server** and register the OAuth client with the
   redirect URI `https://claude.ai/api/mcp/auth_callback`.
2. **Choose the canonical public resource URI** and provision DNS for it.
3. **Stand up the reverse proxy or tunnel** terminating TLS, forwarding to
   `127.0.0.1:3000`.
4. Write the production configuration outside the repository and place the secret
   file with its ACL.
5. **Provision authorized identities** with `npm run auth:user:add`.
6. **Resolve the Screencast privacy mismatch** (`HANDOFF.md` §31), including the
   decision about the nine already-published share URLs in column M.
7. Run `npm run deploy:preflight` with both attestations and get **GO**.
8. Install the Windows service and the worker task (`-Install`).
9. **Create the custom connector in Claude** and complete one OAuth flow.
10. Run one read-only tool call end to end (`check_readiness`) before any
    execution.

Steps 1–3 and 9 create external, publicly reachable resources. None was created
in Phase 5A.
