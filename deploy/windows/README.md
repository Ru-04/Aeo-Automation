# Windows startup preparation — Phase 5A

**Nothing in this directory installs, registers or enables anything.** Every
script defaults to a dry run and requires an explicit `-Install` switch, which
Phase 5A does not authorize you to pass. They exist so that Phase 5B is a review
of prepared definitions rather than a session of improvised `sc.exe` commands.

---

## The constraint that decides the architecture

Since Windows Vista, services run in **Session 0**, which has no interactive
desktop. A headed Chrome launched from a Session 0 service has no window
station to draw on. The old "Allow service to interact with desktop" checkbox
does not fix this: it is disabled by default by the
`NoInteractiveServices` policy, it was never compatible with a modern GPU
compositor, and Microsoft documents it as deprecated.

This project's worker drives **headed** Chrome against **manually
authenticated** profiles. That is not incidental — it is the whole design
(`HANDOFF.md` part II section 5): the operator signs in by hand, and no
credential is ever scripted. So:

| Process | Drives a browser? | How it starts |
|---|---|---|
| **MCP / API server** (`npm run mcp:start`) | no | a **Windows service** — correct, and the right answer |
| **Worker** (`npm run worker:start`) | **yes, headed Chrome** | a **Task Scheduler task in a logged-on interactive session** |

Running the worker as an ordinary service would produce a run that fails at the
first browser launch, or worse, one that launches something with no desktop and
times out at a stage that has already submitted a prompt — and a submitted
prompt must never be resubmitted.

### Why not headless

Headless was ruled out during the pilot and nothing has changed: Google refuses
its sign-in inside Playwright's bundled Chromium (`HANDOFF.md` §14 item 2), and
the platforms' anti-automation behaviour under a headless profile has never been
characterised. Switching to headless to make a service work would trade a
documented limitation for an uncharacterised one.

---

## Files

| File | Purpose |
|---|---|
| `install-mcp-service.ps1` | Prepares the MCP/API Windows service definition. Dry run by default |
| `install-worker-task.ps1` | Prepares the worker Task Scheduler task. Dry run by default |
| `seo-automation-worker.task.xml` | Task Scheduler XML template for the worker |
| `secrets.template.json` | Shape of the protected secret file. **Copy it outside the repository** |

---

## Restart and backoff

The service definition sets, through `sc.exe failure`:

- restart after **30 s** on the first failure,
- **120 s** on the second,
- **600 s** on the third and subsequent,
- with the failure count resetting after **86400 s** (one day).

Bounded and increasing, rather than the default immediate retry. A process that
fails because its configuration is wrong should not spend a core retrying twice a
second, and a queue whose worker is crash-looping should be visibly stopped
rather than quietly thrashing.

The worker task uses Task Scheduler's own restart settings: 3 restarts at 5-minute
intervals, with no execution time limit — a batch of thirty rows takes hours, and
a task killed mid-run at an arbitrary boundary is exactly the crash the recovery
path treats as `REVIEW_REQUIRED`.

---

## Accounts

Run both under a **dedicated local account** rather than an administrator or the
operator's own login. The account needs:

- read and execute on the application directory,
- **full control on the storage root** (`workspaceDir`) — the queue database, the
  run artifacts, the outputs and the browser profiles all live under it,
- read on the runtime configuration file,
- read on the protected secret file, and **nothing else should have read on it**,
- `SeServiceLogonRight` (Log on as a service) for the MCP service.

The worker's account additionally has to be the account that is **interactively
logged on**, because that is where the browser profiles were authenticated. A
Chrome profile is bound to the user that created it; pointing a different account
at the same profile directory does not inherit the session, and re-authenticating
under a service account would mean signing in to ChatGPT, Gemini and Perplexity
as that account — which is a different set of accounts, not the same automation.

The practical consequence, stated plainly: **the worker requires a logged-on
Windows session.** A locked screen is fine; a signed-out machine is not. If the
machine must run unattended, the supported arrangement is an always-on session
(a console session left logged in, or an RDP session kept alive by
`tscon`-style reattachment) — not a service.

---

## Secrets

No secret is stored in this directory, in the runtime configuration, or anywhere
in the repository. Two supported mechanisms, in order of preference:

1. **A protected local secret file outside the repository**, named by the
   `SEO_MCP_SECRETS_FILE` environment variable. Copy `secrets.template.json`
   to, for example, `C:\ProgramData\SeoAutomation\secrets.json`, and ACL it to
   the service account alone:

   ```powershell
   icacls C:\ProgramData\SeoAutomation\secrets.json /inheritance:r
   icacls C:\ProgramData\SeoAutomation\secrets.json /grant "SeoAutomationSvc:(R)"
   ```

   The loader **refuses** a secret file that resolves inside the repository, so
   the mistake of putting it beside the config is caught rather than warned
   about.

2. **Environment variables**, referenced from configuration as `${env:NAME}`.
   Set them on the service with `sc.exe` or through the registry's
   `Environment` value, never in a committed script.

Configuration references a secret by writing `${env:NAME}` as the *whole* value.
Partial interpolation is not supported: a secret concatenated into a URL is a
secret that ends up in a log.

The startup banner and the deployment preflight report resolved secrets **by
name only**. No code path prints a value, and exception text is passed through
the audit redactor before it reaches stderr.

### What must never reach the tunnel or the proxy

The reverse proxy or tunnel terminating TLS sees HTTP requests to `/mcp` and the
metadata documents. It must **never** be given, and never needs:

- the browser profile directories or any cookie from them,
- ChatGPT, Gemini, Perplexity or Screencast credentials,
- any Claude credential,
- the queue database or the storage root.

Point it at `http://127.0.0.1:3000` and nothing else. Do not expose the storage
root over any file share the tunnel host can reach.

---

## Rotation and revocation

| Item | Rotate | Revoke |
|---|---|---|
| Access tokens | provider policy; short-lived is correct | expiry; nothing to do here |
| Refresh tokens | provider rotates them on public clients | provider |
| A user's access to this server | n/a | `npm run auth:user:disable -- --issuer … --subject …`, effective on the **next request** |
| The OAuth client | re-register at the provider, update Claude's connector | delete the client at the provider |
| Values in the secret file | edit the file, restart both processes | delete the file, restart |
| Browser platform sessions | operator re-authenticates by hand | sign out in the platform's own UI |

Disabling a mapping is this server's own revocation and takes effect
immediately, without waiting for a token to expire — which is why the mapping
table exists at all rather than trusting the token alone.

---

## Phase 5B checklist (each item requires the operator's approval)

1. Create the dedicated account and grant the rights above.
2. Place the secret file and ACL it.
3. Place the production runtime configuration (from
   `config/runtime.production.example.json`) outside the repository or in a
   read-only location, with the real issuer, JWKS, audience and resource URI.
4. Provision authorized identities with `npm run auth:user:add`.
5. Run `npm run deploy:preflight` and get **GO**.
6. Run `install-mcp-service.ps1 -Install`.
7. Run `install-worker-task.ps1 -Install`.
8. Stand up the reverse proxy or tunnel, pointing at `127.0.0.1:3000`.
9. Only then add the connector in Claude.
