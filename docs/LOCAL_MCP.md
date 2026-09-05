# Local MCP development server

The SEO automation application exposed over the Model Context Protocol, on
loopback only, for development.

> **This server must not be exposed publicly.** It runs with a fixed,
> unauthenticated development identity whose only safety property is that the
> port is unreachable from the network. Real authentication arrives in Phase 5.

---

## Architecture boundary

```
Claude (MCP client)
  -> MCP transport            src/transport/mcp/       narrow, validates, sanitizes
  -> SeoAutomationService     src/application/         all workflow rules and gates
  -> ExecutionOrchestrator    src/application/         stages, checkpoints, leases
  -> Playwright adapters      src/browser/adapters/    the ONLY browser engine
  -> profiles / runs / artifacts / output
```

The transport contains **no browser selectors, no Playwright navigation and no
workbook rules**. It validates input, calls one application method, sanitizes the
result and maps failures. Claude never drives a browser: it asks the application
to, and the application decides whether that is allowed.

Generic Playwright MCP and Claude-in-Chrome are **not** part of this
architecture and must not be substituted for the adapters.

**VS Code is not part of the runtime architecture.** It is one way to edit the
source. The server runs as a Node process; nothing at runtime depends on an
editor, an extension, or an IDE being installed.

---

## Install and build

```bash
npm install
npm run mcp:build      # tsc -p tsconfig.json
```

## Configure

Copy the example and edit it. The server **fails closed** if `config.mcp` is
absent — there is no default host, port or identity, because each of those would
be a guess about who may reach the server.

```bash
cp config/runtime.example.json config/runtime.local.json
```

`config/runtime.local.json` is gitignored: it points at real profile directories
and folders.

```jsonc
"mcp": {
  "host": "127.0.0.1",          // loopback only while the dev identity is set
  "port": 3000,
  "maximumRequestBytes": 8388608,
  "maximumResponseBytes": 8388608,
  "developmentLocalIdentity": {  // DEVELOPMENT ONLY — never for public use
    "principalId": "local-developer",
    "clientId": "user",
    "workspaceId": "main",
    "scopes": ["seo:inspect", "seo:plan", "seo:approve",
               "seo:execute", "seo:status", "seo:download"]
  }
}
```

Configuration load **refuses** `developmentLocalIdentity` together with a
non-loopback host, and `startMcpServer` refuses the bind again at the moment a
socket would open. A defence that lives only in a validator is one refactor away
from being bypassed.

It also refuses `developmentLocalIdentity` together with `mcp.auth`. Exactly one
identity mode may be configured: this fixed unauthenticated one for loopback
development, or production OAuth token validation. A configuration carrying both
does not say which the operator meant, so it is refused rather than resolved.

For production operation see `docs/PRODUCTION_DEPLOYMENT.md` and
`docs/AUTH_DECISION_RECORD.md`. `seo:admin` exists in the vocabulary but grants
no MCP tool; administrative provisioning is `npm run auth:user:add`, a local CLI
command.

## Start

```bash
npm run mcp:dev        # build, then start with config/runtime.local.json
npm run mcp:start -- --config config/runtime.local.json   # start only
```

Endpoint: **`http://127.0.0.1:3000/mcp`** (Streamable HTTP).

Startup prints host, port, transport, identity mode and which queue is in use —
no secrets, no profile paths, no folder URLs, no database path.

## Client configuration

```json
{
  "mcpServers": {
    "seo-automation": {
      "type": "http",
      "url": "http://127.0.0.1:3000/mcp"
    }
  }
}
```

No credential is configured because none is checked yet. That is exactly why the
endpoint must stay on loopback.

---

## Tools

| Tool | Does | Mutates |
|---|---|---|
| `upload_workbook` | Stores base64 workbook bytes, returns an opaque ID and fingerprint | yes |
| `inspect_workbook` | Read-only inspection: mapping, eligible rows, warnings | no |
| `create_run_plan` | Builds a draft plan, returns its immutable plan hash | yes |
| `approve_run_plan` | Gate 1 — mapping approval, bound to the plan hash | yes |
| `check_readiness` | Profiles, leases and scope dependencies | no |
| `start_pilot` | Queues the first approved execution | yes |
| `approve_pilot` | Gate 2 — pilot acceptance, bound to a completed pilot job | yes |
| `start_batch` | Queues all approved executions; requires gate 2 | yes |
| `resume_run` | Queues a resume from checkpoints | yes |
| `get_run_status` | Sanitized job and stage progress | no |
| `download_output` | Verified output workbook as base64 | no |

There is deliberately no `browser_click`, `browser_navigate`, `browser_evaluate`,
`run_shell`, `read_file`, `write_file`, `select_profile_path` or
`execute_script`. They are not filtered out; they are never defined.

### What a caller may not send

Every schema is strict, so an unknown field is rejected rather than ignored.
Callers supply business identifiers only. Filesystem paths, profile identifiers,
Screencast folder URLs, platform login URLs, model policy, checkpoint/artifact/
output paths, commands and environment variables all come from trusted
server-side configuration and the Principal-derived workspace.

### Example

```jsonc
// upload_workbook
{ "filename": "benchmark.xlsx", "contentBase64": "UEsDBBQ..." }
// ->
{ "status": "STORED", "workbookId": "3f2a…", "displayName": "benchmark.xlsx",
  "fingerprint": "9c1b…", "bytes": 22469, "uploadedAt": "2026-09-03T…" }

// get_run_status
{ "jobId": "job-8f1c…" }
// ->
{ "jobId": "job-8f1c…", "state": "QUEUED",
  "stateDescription": "Accepted and waiting for the worker; no browser has been opened.",
  "stateReason": "Accepted and waiting for a worker to claim it.",
  "totalExecutions": 3, "completedExecutions": 0,
  "reviewRequiredExecutions": 0, "failedExecutions": 0,
  "cancellationRequested": false,
  "executions": [], "outputs": [] }
```

Responses never contain prompt text, page content, cookies, tokens, account
identifiers or local paths. A response that would have carried one is withheld
rather than trimmed, because a leak means the layer that produced it has a
defect worth seeing.

### Errors

Stable categories: `INVALID_REQUEST`, `NOT_FOUND`, `FORBIDDEN`, `CONFLICT`,
`PRECONDITION_FAILED`, `NOT_READY`, `REVIEW_REQUIRED`,
`TEMPORARILY_UNAVAILABLE`, `INTERNAL_ERROR`.

Expected failures keep their application code (`APPROVAL_STALE`,
`PILOT_NOT_APPROVED`, `SCOPE_DEPENDENCY_UNAVAILABLE` …) so Claude can tell the
user what to do. Unexpected failures return `INTERNAL_ERROR` with a correlation
ID; the detail goes to the server log only — never a stack trace, a path or raw
Python stderr.

---

## Two processes: MCP and worker

The MCP server accepts work. The worker performs it. They are separate processes
sharing one SQLite database and one storage root, and neither executes a browser
job inside an MCP request.

```bash
# Terminal 1 — accepts tool calls, never runs a browser
npm run mcp:start -- --config config/runtime.local.json

# Terminal 2 — claims jobs and drives the browser
npm run worker:build
npm run worker:start -- --config config/runtime.local.json

# Or, for deterministic local testing: claim at most one job, then exit
npm run worker:once -- --config config/runtime.local.json
```

Both must use the **same** `--config`, so they share the storage root, the queue
database, the schema version and the server-controlled platform policy. Their
lifecycles are independent: either can restart without losing state.

### The queue

```jsonc
"queue": {
  "databasePath": "runs/queue.db",   // workspace-relative; absolute is refused
  "claimLeaseMs": 60000,             // an un-renewed claim is recoverable after this
  "busyTimeoutMs": 5000,             // wait on contention rather than failing
  "operatorWaitHoldsSlot": false     // see below
}
```

SQLite via Node's built-in `node:sqlite` — no native build step, no separate
database server. **Requires Node 23.4+, or Node 22 started with
`--experimental-sqlite`**; the server says so explicitly if the module is
unavailable rather than failing with a module-not-found stack.

The MCP server **fails closed** without `config.queue`. Passing
`--allow-in-memory-queue` opts into the non-durable development queue instead,
whose jobs no worker can ever claim — useful only for isolated transport testing.

### One job at a time

At most one browser execution runs globally, enforced in the database (a
`BEGIN IMMEDIATE` transaction plus a conditional state update), so two worker
processes cannot both claim the same job. The workstation lock and the profile
leases remain authoritative for browser and profile ownership; the queue only
decides what may start.

`WAITING_FOR_OPERATOR` **releases** the slot by default. A job blocked on a human
can wait indefinitely, and holding the only execution slot would stall every
other run behind it. Set `operatorWaitHoldsSlot: true` to keep the slot instead.

### Crash recovery

A worker that dies mid-run leaves a `STARTING`/`RUNNING` row with a stale claim.
A newly started worker finds it and moves it to **`REVIEW_REQUIRED`** with a
recovery reason — **never back to `QUEUED`**.

That is deliberate. The browser may have submitted a prompt in the moment before
the process died, and an absent checkpoint never proves the browser did nothing.
Re-running from the beginning would submit the prompt twice. Recovery states the
uncertainty and leaves the decision to a human or an explicit `resume_run`, which
replays the original checkpoints rather than starting over.

Recovery is recorded as metadata (`recoveryReason`, a recovery count) rather than
as a ninth job state: the eight states are the caller-visible contract, and
"recovered" is *why* a job is in `REVIEW_REQUIRED`, not a different thing to be
in.

### Cancellation

Cooperative, and observed only at safe stage boundaries. Requesting cancellation
sets a flag; it does not change the job's state or interrupt anything. Before
execution begins the job stops immediately as `CANCELLED`. Once a stage is under
way it finishes atomically — a filesystem transaction is never torn in half, and
Chrome is never killed in a way that would leave a submission's effect unknown
without recording it. Cancelling after `SUBMITTED` retains every checkpoint and
artifact. Terminal jobs are immutable and cannot be cancelled.

There is no `cancel_job` MCP tool in this phase; the persistence and worker
behaviour come first.

## Troubleshooting

**`config.mcp is required to start the MCP server`** — no `mcp` section. Copy it
from `config/runtime.example.json`. The server will not invent a host or an
identity.

**`EADDRINUSE`** — port 3000 is taken. Change `mcp.port`, or find the holder:

```bash
netstat -ano | findstr :3000     # Windows
```

**`developmentLocalIdentity may only be used with a loopback host`** — `mcp.host`
is not `127.0.0.1`, `::1` or `localhost`. This is the intended refusal: the
development identity is unauthenticated.

**`Refusing to bind`** at startup — same cause, caught at the socket. Fix the
host rather than the check.

**Tool call returns `NOT_READY`** — the approved task scope needs configuration
the server does not have (Screencast, target display names). Run
`check_readiness`; it names each unmet dependency.

**Client connects but lists no tools** — you are probably talking to a different
process. Confirm the startup banner's endpoint matches the client URL.

**`config.queue is required`** — the MCP server refuses to start without a
durable queue. Add the section, or pass `--allow-in-memory-queue` knowingly.

**`node:sqlite module is unavailable`** — the runtime is older than Node 23.4.
Upgrade Node, or start with `--experimental-sqlite`.

**`The queue database is at schema version N`** — the database was written by a
newer build. Upgrade the application; the database is never downgraded.

**Jobs stay `QUEUED` forever** — no worker is running, or it uses a different
`--config` and therefore a different database. Start
`npm run worker:start -- --config <same file>`.

**A job is `REVIEW_REQUIRED` with a recovery reason** — a worker died while it
was running. Inspect the run's evidence, then resume it explicitly. It will not
restart on its own, by design.
