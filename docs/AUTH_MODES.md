# Authentication modes

**Amends** `docs/AUTH_DECISION_RECORD.md` (Phase 5A). **Written:** 2026-09-05.

Three modes exist. **Exactly one is ever active**, and configuration refuses
anything that selects none or more than one — the safe reading and the dangerous
reading of an ambiguous configuration are equally available, and choosing
between them would be a guess.

| Mode | Selected by | Bind | Identity | Discovery |
|---|---|---|---|---|
| `DEVELOPMENT_LOCAL` | `mcp.developmentLocalIdentity` | **loopback only** | one fixed, unauthenticated | none |
| `STATIC_BEARER` | `mcp.staticBearer` | any, with an HTTPS canonical URI | **one shared** principal | **none** |
| `OAUTH` | `mcp.auth` | any, with an HTTPS canonical URI | per-user, via an external provider | RFC 9728 PRM |

`OAUTH` is unchanged from Phase 5A. Nothing in it was removed or weakened: JWT
validation, Protected Resource Metadata, `AuthPrincipalStore`, per-user
workspaces, scope enforcement and all 37 OAuth tests are intact and still green.

---

## 1 · `STATIC_BEARER` — what it is and what it costs

One strong server-generated token authenticates one shared Principal. No login
page, no identity provider, no Auth0 dependency.

**The cost, stated plainly: every holder of the token is the same principal.**
Audit records attribute all of their work to one `principalId`, and nothing in
the system can tell two holders apart. If someone leaves, the only revocation is
rotating the token for everyone. That is an acceptable trade for a handful of
trusted operators and unacceptable the moment it stops being one — `OAUTH` is
the answer then, and it is still here, fully implemented.

The startup banner says this out loud on every start.

### What the caller cannot set

Nothing about the identity comes from the request. `principalId`, `clientId`,
`workspaceId`, `scopes`, the browser profile and every storage path are server
configuration. `PrincipalResolver.resolve` takes a credential and nothing else —
there is no parameter through which a tenant could be named, which is a
type-level guarantee rather than a runtime check that could be forgotten.

### Credential handling

| Rule | How it is enforced |
|---|---|
| The raw token is never in configuration | There is **no field it could occupy**. Only `tokenDigest` exists, and it must be 64 lowercase hex characters, so a configuration carrying a token fails to validate |
| The raw token is never stored | `token:generate` prints it once and writes only the SHA-256 digest |
| Only `Authorization: Bearer <token>` is accepted | A query-string credential is refused **400** before authentication runs; cookies are never read for authentication anywhere |
| Constant-time comparison | `timingSafeEqual` over the two digests. Both candidates are always evaluated, so the timing does not reveal whether a rotation overlap is open |
| ≥ 256 bits of entropy | `randomBytes(32)` at generation; a presented credential shorter than 43 characters (base64url of 32 bytes) is refused before it is hashed |
| Never in logs, errors, audit records, SQLite, status or correlation details | The verifier never returns it, the `Principal` never carries it, and `redactTextForAudit` strips `Bearer …`, `token=…` and JWT shapes as a second barrier |
| Never in the distributable skill | `.claude/skills/` contains no token, no digest and no reference to either |

The **digest** is not a credential — presenting it does not authenticate, and a
test asserts that. It is still the one stored form of the secret, so it lives in
the protected secret file and is never printed by the banner.

---

## 2 · Generating a token

```bash
npm run token:generate -- --secrets-file C:\ProgramData\SeoAutomation\secrets.json
```

Output (the token is shown **once**, and nothing can print it again):

```
================================================================
  BEARER TOKEN -- SHOWN ONCE, NOW. IT IS NOT STORED ANYWHERE.
================================================================

  <43-character base64url token>

================================================================

Entropy:      256 bits from the OS random source
Digest:       <64 hex characters>
Written to:   C:\ProgramData\SeoAutomation\secrets.json
Secret keys:  SEO_MCP_STATIC_TOKEN_DIGEST
```

The secret file must be an **absolute path outside the repository** — the
command refuses one inside the working tree, the same refusal the configuration
loader makes, applied at the moment the file is created rather than the moment
it is read. Restrict it to the service account:

```powershell
icacls C:\ProgramData\SeoAutomation\secrets.json /inheritance:r
icacls C:\ProgramData\SeoAutomation\secrets.json /grant "<service-account>:(R)"
```

Then in the production configuration:

```jsonc
"staticBearer": {
  "tokenDigest": "${env:SEO_MCP_STATIC_TOKEN_DIGEST}",
  "tokenVersion": 1,
  "principalId": "shared-operator",
  "clientId": "user",
  "workspaceId": "main",
  "scopes": ["seo:inspect", "seo:plan", "seo:approve",
             "seo:execute", "seo:status", "seo:download"]
}
```

`${env:NAME}` resolves from the environment **or** from the secret file, as a
whole value only. A partial interpolation is not supported: a secret
concatenated into a URL is a secret that reaches a log. An unresolved
placeholder **fails the load** rather than becoming `""`.

See `config/runtime.static-bearer.example.json`.

---

## 3 · Rotation

```bash
# Default: the old token stops working immediately.
npm run token:rotate -- --secrets-file C:\ProgramData\SeoAutomation\secrets.json

# Or with a bounded overlap, to re-point clients without an outage.
npm run token:rotate -- --secrets-file ... --overlap-minutes 30
```

- Without `--overlap-minutes`, the retired digest is **removed from the file
  entirely** and the old token is refused on the next request.
- With it, the retired digest is kept under `SEO_MCP_STATIC_TOKEN_DIGEST_PREVIOUS`
  and accepted until the deadline, then refused. The maximum is seven days —
  longer is not a rotation, it is two live tokens with a note attached.
- Configuration **requires** `previousTokenExpiresAt` alongside
  `previousTokenDigest`. An overlap without an end is not an overlap.
- A retired token presented after its window is **not distinguished from a wrong
  one**. Saying "that token has expired" would confirm to an attacker that the
  value they hold was once real.

After rotating, set `tokenVersion` to the next integer (and the two `previous*`
fields if you took an overlap), then restart the MCP process. The command prints
exactly what to set; it does not edit the trusted configuration file itself.

**If the token is lost, rotate.** There is no command that can print it again.

---

## 4 · Client compatibility — read this before choosing a mode

### Claude Code — supported

Claude Code supports remote HTTP MCP servers with arbitrary request headers:

```bash
claude mcp add --transport http seo-automation https://<hostname>/mcp \
  --header "Authorization: Bearer REPLACE_WITH_TOKEN"
```

Notes from Claude Code's documentation:

- `--scope local` (default) / `project` / `user` controls where the entry is
  stored. **Do not use `--scope project`** here: that writes `.mcp.json` into the
  repository, which is a token in version control.
- In a `.mcp.json` the header value may be `"Bearer ${SEO_MCP_TOKEN}"`, so the
  token can come from the environment rather than the file.
- Claude Code warns about leading or trailing whitespace in a header value,
  which usually comes from pasting a token with a newline.
- Verify with `claude mcp get seo-automation`.

### Claude.ai web / desktop / mobile — **not yet verified, do not assume**

Claude's connector documentation **does** describe a request-header mechanism,
and it is more capable than we assumed when this amendment was requested. To be
accurate about it:

- The **Add custom connector** dialog has a **Request headers** section. Setting
  Authentication to **None** and adding the credential there is the documented
  path for a server that uses a fixed token rather than OAuth.
- `authorization` is explicitly one of the **standard header names every
  connector can use** — no Anthropic approval needed for that name.
- The value is sent **exactly as entered**, so it must be `Bearer <token>`,
  including the space. Entering the bare token sends `Authorization: <token>`,
  which this server refuses.

**But:** the documentation states that request-header authentication is **in
beta and available to a limited set of organizations**, and that if the
**Request headers** section is not visible in the dialog, the organization does
not have access yet. Authentication settings also **cannot be edited after a
connector is added** — changing them means removing and re-adding it.

**Therefore: this deployment must not be described as compatible with Claude.ai
web or the desktop and mobile apps until it has been tested against the actual
connector dialog in your account.** The correct sequence is:

1. Deploy in `STATIC_BEARER` mode and connect **Claude Code** first. That path is
   documented, unambiguous and does not depend on a beta rollout.
2. Only then open the Claude.ai Add-custom-connector dialog and look for the
   **Request headers** section.
3. **If it is not there**, Claude.ai cannot supply the header, and OAuth with
   Auth0 remains necessary for Claude.ai access. The `OAUTH` mode is complete and
   waiting; switching is a configuration change, not new code.

Nothing about `STATIC_BEARER` forecloses that: the two modes share the storage
root, the queue, the scope vocabulary and every tool. Moving from one to the
other is swapping one configuration section for another and re-provisioning
identities.

---

## 5 · Public binding in `STATIC_BEARER`

A non-loopback bind is permitted only when **all** of these hold. Each is refused
at configuration load **and** again at the moment a socket would open — a defence
living only in a validator is one refactor from being bypassed.

| Condition | Refused by |
|---|---|
| Canonical public resource URI is HTTPS, no query, no fragment, path-matched | `validatePublicEndpointConfig` |
| Durable SQLite queue configured | `transport/mcp/main.ts`, deployment preflight |
| In-memory queue disabled (`--allow-in-memory-queue` refused) | `transport/mcp/main.ts` |
| Token digest configured, as a 64-hex digest and not a raw token | `validateStaticBearerConfig` |
| Shared Principal configured, with safe identifier shapes | `validateStaticBearerConfig` |
| Trusted proxy behaviour explicit | `validatePublicEndpointConfig` |
| Rate and resource ceilings configured | `validateMcpConfig` |
| No development identity, no OAuth section | `validateMcpConfig`, `startMcpServer` |
| Deployment preflight GO | `npm run deploy:preflight` |
| Screencast `PUBLIC_LINK` policy and evidence review attested | deployment preflight |

### The challenge

`STATIC_BEARER` **does not advertise OAuth discovery**. There is no authorization
server to point a client at, so publishing Protected Resource Metadata would name
one that does not exist and send a client into a flow it cannot complete. The
well-known paths return **404**.

Missing or invalid credentials return **401** with a generic challenge that
reveals nothing about the token:

```http
HTTP/1.1 401 Unauthorized
WWW-Authenticate: Bearer realm="SEO Automation MCP"
```

```http
HTTP/1.1 401 Unauthorized
WWW-Authenticate: Bearer realm="SEO Automation MCP", error="invalid_token",
                  error_description="The access token is not valid"
```

A missing per-tool scope is **403** with `error="insufficient_scope"` and the
scopes needed — the same per-tool enforcement as OAuth mode, applied to the
shared Principal.
