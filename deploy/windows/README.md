# Windows VM deployment

Target: a dedicated, always-on Windows VM. Not a developer workstation.

**Nothing in this directory installs, registers or enables anything by itself.**
Both scripts default to a dry run and require an explicit `-Install` switch.

---

## The constraint that decides the architecture

Since Windows Vista, services run in **Session 0**, which has no interactive
desktop. A headed Chrome launched from a Session 0 service has no window station
to draw on. The "Allow service to interact with desktop" checkbox does not fix
this: it is disabled by the `NoInteractiveServices` policy, was never compatible
with a modern GPU compositor, and Microsoft documents it as deprecated.

This project's worker drives **headed** Chrome against **manually
authenticated** profiles. That is the whole design (`HANDOFF.md` part II
section 5): the operator signs in by hand and no credential is ever scripted.

| Process | Drives a browser? | How it starts |
|---|---|---|
| **MCP / API server** | no | a **Windows service**, hosted by WinSW |
| **Worker** | **yes, headed Chrome** | a **Task Scheduler task** in a logged-on session |

### Why the MCP service needs a wrapper

A Windows service binary must connect to the Service Control Manager by calling
`StartServiceCtrlDispatcher` within about 30 seconds of launch. `node.exe` is a
console program and never does. An earlier version of `install-mcp-service.ps1`
pointed `sc.exe create` straight at `node.exe`; that registers cleanly and then
fails **every** start with error **1053**.

[WinSW](https://github.com/winsw/winsw) hosts the process and speaks the SCM
protocol. It is **not vendored here** — download the release binary yourself,
check its hash against the release page, and pass `-WinswExe`. A service host is
exactly the kind of binary that should not arrive as an unverified blob inside
someone else's repository.

No wrapper helps the worker. It needs a desktop, not a supervisor.

### The worker requires a logged-on session

A locked screen is fine; a signed-out machine is not. For an always-on VM, leave
a console session logged in and set the VM to never sign out on idle. Do not
"solve" this by moving the worker to a service.

---

## Files

| File | Purpose |
|---|---|
| `install-mcp-service.ps1` | Prepares the WinSW-hosted MCP service. Dry run by default |
| `install-worker-task.ps1` | Prepares the worker scheduled task. Dry run by default |
| `secrets.template.json` | Shape of the protected secret file. **Copy it outside the application directory** |

---

## VM prerequisites

| Requirement | Why |
|---|---|
| Node.js 22 ≤ major < 25 | `package.json` engines; preflight checks it |
| **Google Chrome** | The Gemini, Perplexity and Screencast profiles are registered with `browserChannel: "chrome"`. Google refuses its sign-in inside Playwright's bundled Chromium (`HANDOFF.md` §14 item 2) |
| **Playwright Chromium** (`npx playwright install chromium`) | The ChatGPT profile uses the bundled browser |
| Python 3 with `openpyxl` | The workbook read/write tools |
| A TLS terminator | Only if the connector is used remotely — see below |

---

## Layout: code and storage are separate

Both installers **refuse** a workspace nested inside the application root.

```
C:\SeoAutomation\
  app\                      <- unpacked release. Read + execute for both accounts.
                               Replaced wholesale on upgrade.
  data\                     <- workspaceDir. Full control for both accounts.
    runs\queue.db             the durable queue, shared by service and worker
    artifacts\  output\  profiles\
    service\                  WinSW host, definition, worker launcher
    logs\
  config\runtime.vm.json    <- from config/runtime.vm.example.json
C:\ProgramData\SeoAutomation\secrets.json   <- ACLed; never inside app\
```

Previously `workspaceDir` pointed inside the git working tree, which put the
queue database, browser profiles and outputs one `git clean -xdf` from deletion.

---

## Accounts

Both processes share one configuration file and one queue database, so a job
queued over the API is the job the worker claims.

- **Worker account** — must be the account whose browser profiles were signed in
  by hand. A Chrome profile directory does not transfer between users; pointing
  another account at it yields a signed-out browser. This account must be
  interactively logged on.
- **MCP service account** — may be the same account (simplest, one ACL story) or
  a dedicated one. A dedicated account needs `SeServiceLogonRight`, full control
  of `data\`, read on `app\` and the config, and read on the secret file.

Non-built-in service accounts need a password. By default this script does
**not** write it to disk: it registers the service and prints the command to set
the password afterwards. `-EmbedPasswordInDefinition` opts into a credential at
rest, and then ACLs the definition to Administrators and the service account.

---

## Secrets

The runtime configuration references the token digest as
`${env:SEO_MCP_STATIC_TOKEN_DIGEST}` — whole value only; partial interpolation
is not supported, because a secret concatenated into a URL is a secret that ends
up in a log. The digest lives in a protected file outside the application
directory, named by `SEO_MCP_SECRETS_FILE`.

The path is set **per process**, not machine-wide: in the WinSW `<env>` element
for the service, and in the generated launcher for the worker task. An earlier
version printed a `setx /M` line and then skipped it at install time, so the
service could never find its secret.

```powershell
Copy-Item deploy\windows\secrets.template.json C:\ProgramData\SeoAutomation\secrets.json
icacls C:\ProgramData\SeoAutomation\secrets.json /inheritance:r
icacls C:\ProgramData\SeoAutomation\secrets.json /grant "SeoAutomationSvc:(R)"
```

The loader refuses a secret file that resolves inside the repository, and so do
both installers.

### Token rotation

`npm run token:rotate` prints the token **once** and stores only its SHA-256.
Nothing can print it again; if it is lost, rotate.

```powershell
$env:SEO_MCP_SECRETS_FILE = 'C:\ProgramData\SeoAutomation\secrets.json'
npm run token:rotate -- --secrets-file C:\ProgramData\SeoAutomation\secrets.json --overlap-minutes 0
```

Then bump `mcp.staticBearer.tokenVersion` in the configuration (it is what
distinguishes the current token from the retired one in audit records), update
the connector, and restart both processes.

Use `--overlap-minutes 0` when rotating a credential that has been exposed. An
overlap keeps the retired token working, which is the opposite of what a
compromise calls for.

---

## HTTPS endpoint and connector

The server binds `127.0.0.1:3000` and terminates no TLS.

**Local use** (Claude Code on the VM itself) needs nothing further:

```json
{ "type": "http", "url": "http://127.0.0.1:3000/mcp",
  "headers": { "Authorization": "Bearer <token>" } }
```

**Remote use** (a claude.ai connector, or Claude Code on another machine)
requires a public HTTPS endpoint. Loopback is not reachable from outside, so:

1. Put a reverse proxy or tunnel in front of `http://127.0.0.1:3000` — and point
   it at that and nothing else.
2. Set `mcp.publicEndpoint.resourceUri` to the exact public URL. The example
   ships `https://REPLACE-ME.example.com/mcp`; the old value was
   `https://seo-mcp.invalid/mcp`, and `.invalid` is RFC 2606 reserved and can
   never resolve. Preflight only validates the shape of this string, so it will
   pass a placeholder.
3. Add the real hostname to `mcp.publicEndpoint.allowedHosts`, or the server
   answers `Unrecognised Host header`.
4. Whatever a user types into Claude must be **exactly** the `resourceUri`.

The proxy must never be given, and never needs: the browser profile directories
or any cookie from them; ChatGPT, Gemini, Perplexity or Screencast credentials;
any Claude credential; the queue database or the storage root.

One caution before exposing this: static bearer is a single long-lived shared
credential, and preflight says so — *"All token holders are indistinguishable in
audit records."* For genuinely remote use, prefer the OAuth mode.

---

## Installation

Run every step in an **elevated** shell on the VM. Steps 1–6 change nothing that
needs approval; 7 and 8 do.

1. Unpack `seo-automation-<tag>.zip` into `C:\SeoAutomation\app`. Verify the
   SHA-256 against the `.manifest.json` beside it.
2. `npm ci` then `npm run build` then `npm run test:unit`. Building on the VM is
   deliberate: it proves the toolchain before anything is installed as a service.
3. Install Google Chrome, and `npx playwright install chromium`.
4. Create `C:\SeoAutomation\data`, grant the account(s) full control.
5. Copy `config\runtime.vm.example.json` to `C:\SeoAutomation\config\runtime.vm.json`
   and set `workspaceDir`, the public endpoint and allowed hosts.
6. Place and ACL the secret file, then `npm run token:generate`.
7. **Register the browser profiles and sign in by hand** — see below.
8. `npm run deploy:preflight` until it reports **GO**.
9. `install-mcp-service.ps1 -Install`, then set the service account password.
10. `install-worker-task.ps1 -Install`.
11. Stand up the TLS terminator, if remote access is wanted.
12. Add the connector in Claude.

### Fresh browser-profile sign-ins

Profiles do not transfer from another machine. Copying them would move live
session cookies onto the VM, and they are bound to the originating user anyway.
On the VM, logged on as the **worker account**:

```powershell
npm run register-profile -- --client user --workspace main `
  --profile chatgpt-user-profile --platform chatgpt `
  --account-label <label> --profile-path C:\SeoAutomation\data\profiles\user\main\chatgpt-user-profile
```

Repeat for `gemini-user-profile` (platform `gemini`), `perplexity-profile`
(`perplexity`) and `screencast-profile` (`screencast`). The Gemini, Perplexity
and Screencast profiles need `browserChannel: "chrome"`.

Then open each profile's browser and **sign in yourself**. No credential is
scripted, and none should be stored anywhere on the VM outside the profile.
Confirm with `npm run probe` and `npm run diagnose:perplexity`.

Sign-ins expire. When a platform signs the profile out, a run blocks as
`BLOCKED_LOGIN` and an operator re-authenticates by hand — the worker never
does.

---

## Backup

**A file copy of `queue.db` is not a backup.** The database runs in WAL mode, so
committed transactions live in `queue.db-wal` until a checkpoint folds them in.
Copying the `.db` alone silently loses them; copying the three files one after
another can catch a checkpoint mid-flight and produce a torn set. Either
restores a queue that disagrees with the artifacts on disk about which jobs
completed.

**Scheduled, writers running:**

```powershell
node scripts\backup-queue.mjs --database C:\SeoAutomation\data\runs\queue.db --out E:\Backups\seo
```

`VACUUM INTO` runs in a read transaction and yields one self-consistent file
with no sidecars. The script reopens the snapshot and compares job counts before
reporting success.

**Before an upgrade or a restore — stop the writers, then copy everything:**

```powershell
Stop-ScheduledTask -TaskName SeoAutomationWorker    # let any in-flight job finish first
Stop-Service SeoAutomationMcp
$stamp = Get-Date -Format yyyyMMdd-HHmmss
Copy-Item C:\SeoAutomation\data "E:\Backups\seo\data-$stamp" -Recurse
Start-Service SeoAutomationMcp
Start-ScheduledTask -TaskName SeoAutomationWorker
```

Order matters on the way down: the worker holds job claims and a profile lease,
and killing it mid-stage is the crash the recovery path files as
`REVIEW_REQUIRED`.

### Backing up secrets — don't

Do **not** copy `secrets.json` into the backup set. It multiplies the number of
places a credential exists, and it is not needed for recovery: the file holds a
digest, not a token, and losing it costs one `token:rotate` plus a connector
update.

If a copy already exists, ACL it to Administrators alone and delete it once the
token has been rotated.

**Never restore a secret file taken before a rotation.** It carries the digest of
the retired token, and restoring it re-enables a credential you deliberately
retired — including one that was exposed. The same applies to configuration:
rolling back `runtime.vm.json` must not roll back `tokenVersion` or the digest
reference.

---

## Restart and rollback

**Restart** — down in the order worker, service; up in the reverse:

```powershell
Stop-ScheduledTask   -TaskName SeoAutomationWorker
Restart-Service      SeoAutomationMcp
Start-ScheduledTask  -TaskName SeoAutomationWorker
```

**Rollback.** Each install step reverses independently:

```powershell
Stop-ScheduledTask -TaskName SeoAutomationWorker
Unregister-ScheduledTask -TaskName SeoAutomationWorker -Confirm:$false
Stop-Service SeoAutomationMcp
& C:\SeoAutomation\data\service\SeoAutomationMcp.exe uninstall
# application code only -- data\ and the secret file are untouched
Remove-Item C:\SeoAutomation\app -Recurse -Force
# restore the previous release and rebuild
```

Restoring a queue snapshot: stop both writers, move the live `queue.db`,
`queue.db-wal` and `queue.db-shm` aside, put the snapshot in place as
`queue.db` with no sidecars, and start the service first so the schema check
runs before the worker claims anything.

A rollback of code does **not** roll back the queue. A job that completed under
the newer code stays completed, which is correct: its evidence is on disk.

**Token rotation does not roll back.** The retired token cannot be recovered,
and should not be.

---

## Verification

| # | Check | Expected |
|---|---|---|
| 1 | `npm run deploy:preflight` | **GO**, with both privacy attestations made by a human |
| 2 | `Get-Service SeoAutomationMcp` | Running — a 1053 or 1069 surfaces here |
| 3 | `Get-Content C:\SeoAutomation\data\logs\SeoAutomationMcp.err.log` | empty |
| 4 | `POST http://127.0.0.1:3000/mcp` with no auth | 401 with a bearer challenge |
| 5 | same with the new token | MCP `initialize` succeeds |
| 6 | `Get-ScheduledTaskInfo SeoAutomationWorker` | LastTaskResult 0 |
| 7 | `npm run probe` | all four profiles healthy and signed in |
| 8 | `check_readiness` / `inspect_workbook` over the connector | succeed — neither submits a prompt |

Step 8 is deliberately a no-submission check. Verifying a deployment by running
a benchmark row would send a real prompt to a real platform, and a submitted
prompt is never resubmitted.

---

## Privacy attestations are not a formality

`deploy:preflight` reports **NO_GO** until two flags are passed:

- `--attest-screencast-privacy-reviewed` — evidence upload is enabled with
  policy `PUBLIC_LINK`. `HANDOFF.md` §31 records an anonymous check finding an
  uploaded item publicly accessible against a configured `ACCOUNT_ONLY` policy.
  The destination folder's own sharing decides this and the application cannot
  observe it. **Open the Screencast folder and look at its sharing settings.**
- `--attest-evidence-privacy-reviewed` — evidence retention and PII policy.

These flags assert that a person checked. Passing them is not the check, and a
preflight run with the flags supplied is not evidence that the review happened —
it only records that someone claimed it did. Neither is attested in this
release; the tag says so.
