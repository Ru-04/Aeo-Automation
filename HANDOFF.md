# SEO Citation Automation — Project Handoff

**The single authoritative handoff for this project.** It absorbs and replaces
`HANDOFF-2026-08-27.md`, which was deleted on 2026-09-03; that document's content
is Part III below, unchanged in substance.

**Last work session:** 2026-09-10 · **Document verified:** 2026-09-10

---

## How to read this document

| Part | Covers | Numbering |
|---|---|---|
| **I** | Current state — what works, what is verified, what is outstanding | unnumbered |
| **II** | The manual pilot of 2026-08-24 — platform recipes and the original blockers | **sections 1–10** |
| **III** | Local production implementation, 2026-08-27 → 2026-08-31 | sections 11–28 |
| **IV** | Remote MCP application, 2026-09-03 → 2026-09-04 | sections 29–35 |
| **V** | Deployment and live running, 2026-09-05 → — source control, static bearer, bring-up, the Desktop extension, the skill, and the first live three-platform benchmark | sections 36–52 |

> **Part II's numbering is load-bearing and must not be renumbered.** Source and
> test comments in `src/`, `tests/` and `e2e/` cite it by number:
> **4.2** completion detection · **4.3** Gemini · **4.4** Playwright click
> unreliability · **6** platform recipes · **7** screenshot validation.
> `ARCHITECTURE.md` also cites the locked decisions in section 5.
>
> Parts II and III carry their own status lines, which are historical. Part I is
> the only place to read current state.
>
> **Two sections are numbered 44.** "First Claude Desktop workflow attempt" and
> "Three-platform integration test prepared" were written in separate sessions
> and collided. The single internal citation, in §46, refers to the
> three-platform one. Left as they are rather than renumbered under their
> authors; renumber deliberately if it ever becomes confusing.

---

## Where the project stands

The system is a **remotely callable application**. Claude connects to a local MCP
server and asks it to run a citation benchmark; the application decides whether
that is allowed and performs every browser action itself through the existing
Playwright adapters. Claude never drives a browser, and generic Playwright MCP
and Claude-in-Chrome are excluded by architecture, not by policy.

Two processes: an MCP server that accepts work on loopback, and a worker that
claims jobs from a durable SQLite queue and executes them. Neither runs a browser
job inside an MCP request.

The full pipeline runs end to end — `READY → SUBMISSION_ARMED → SUBMITTED →
ANSWER_STABLE → SOURCES_SETTLED → EXTRACTED → CLASSIFIED → CAPTURED → UPLOADED →
SHARE_URL → WRITTEN → VERIFIED` — with two human approval gates (mapping, then
pilot) that no remote caller can bypass.

**Every blocker from the original pilot is closed**, including Screencast upload
(§4.1, closed §31). A 30-row production benchmark was delivered on 2026-08-31
(§25).

**One thing blocks deployment**: the Screencast privacy mismatch in §31.

**Phase 5A is complete and approved (§35).** Production OAuth resource-server
authentication, authorization mapping, per-tool scopes, rate and queue ceilings,
secrets, a deployment preflight and prepared Windows startup definitions all
exist.

**Phase 5B is in progress (§38).** The operator chose to defer per-user OAuth and
deploy first with a shared static token, so a third authentication mode was
added (§37). The work is a **local loopback bring-up** that proves the whole path
with no public exposure. The token was generated on 2026-09-05 and the service
was brought up on loopback.

**The MCP protocol surface is validated on the real service, and it was
validated without Claude Code (§39).** Claude Code access is disabled by the
operator's Claude organization, so the bring-up no longer depends on it: a
PowerShell validator drives the Streamable HTTP endpoint directly. The operator
ran it against `127.0.0.1:3000` on 2026-09-07 — **97 of 97, exit 0, no token or
digest exposed**. **Model-driven invocation is now possible through Claude Desktop** (§42): a
loopback stdio bridge, packaged as an installable `.mcpb`, forwards the same
eleven tools unchanged. Claude Code remains blocked by organization policy.

**The execution path is proven end to end (§§44–52).** MCP requests have reached
the durable queue, been claimed by a worker, driven real browsers and produced
verified workbook output. Thirteen jobs exist. Two executions have reached
`VERIFIED` on live platforms: ChatGPT row 2 (2026-09-10) and Gemini row 3
(2026-09-10). The third, Perplexity row 4, is complete through `CLASSIFIED` and
blocked at `CAPTURED` — see "The live three-platform run" below.

Getting there cost seven defects, each found by a live run and none caught by a
green suite: a hard-coded workbook layout (§46), an empty string that cannot
round-trip through openpyxl (§47), a resume gate that read a job record instead
of a checkpoint (§48), a Gemini history read from a collapsed sidebar (§49), an
attribution guard that only applied within one process (§49), two adapters
disagreeing on an artifact's shape (§51), and a capture that reloads whatever
page is open (§52). The common thread is recorded in each: **something asserted
rather than verified**, usually by a test double that could not express the
failure.

**Still true: nothing is deployed publicly.** No public endpoint, tunnel, DNS
record, cloud resource or external account exists. Everything runs on loopback
with a manually authenticated browser on the operator's machine.

**The project is under version control (§36) and pushed.** Four commits on
`feature/remote-mcp-deployment`, now on `origin` with an upstream set.

### The live three-platform run — where it stands

Plan `plan-365c5b48` revision 1, scope `FULL`, over the synthetic benchmark
workbook `three-platform-mcpint3-20260907t172941.xlsx` (target
`mcpint3-20260907t172941.invalid`, one row per platform).

| Row | Platform | State | Result |
|---|---|---|---|
| 2 | ChatGPT | **VERIFIED** | `Cited=N`, `Score=0`, Screencast URL written |
| 3 | Gemini | **VERIFIED** | recovered after §49; identity resolved from the expanded sidebar |
| 4 | Perplexity | blocked at `CAPTURED` | classified `N`, score 0, no review reasons |

Row 4's prompt was submitted once, its answer extracted (19 answer-associated
links across 12 hosts) and classified cleanly. Only the screenshot remains.

**It cannot currently be resumed.** §52 taught capture to navigate back to the
conversation address recorded in its own `SUBMITTED` artifact, and that fix is
correct and deployed — but the stored blocker is the adapter's generic
`OPERATOR_REVIEW_REQUIRED`, which is not in `RESUMABLE_REVIEW_BLOCKERS`, so the
orchestrator refuses the resume before any stage runs. `job-b4312154` did exactly
that at 13:37 UTC: finalized in place, no checkpoint added, the old message
echoed.

The fix is for capture to raise a specific blocker code rather than the generic
one, and for that code to be resumable at `CAPTURED` — safe on the same grounds
as the other two entries, since nothing is submitted, written or uploaded at that
point. **Not implemented: the resume allow-list is an operator decision each
time.**

Row 2's uncertainty is recorded in §50: an earlier Gemini submission may have
reached the platform even though no conversation could ever be attributed to it,
and the operator authorised one fresh execution accepting that.

### What works end to end

| Capability | State |
|---|---|
| Exactly-once prompt submission | Live-verified on ChatGPT, Gemini, Perplexity |
| Completion detection by signal quorum | All three; trace written whatever the verdict |
| Citation extraction and classification | Deterministic; `PRESENT`/`ABSENT`/review distinguished |
| Score, position, competitors | Deterministic from evidence (§30a); review, never a guess |
| Full-page capture + validation | All three platforms |
| Screencast upload → durable share URL | **Live-verified 2026-09-03** (§31) |
| Guarded workbook write + read-back | xlsx and CSV; output registered only after VERIFIED |
| Durable job queue + worker | SQLite, one execution globally, crash-safe (§33) |
| Remote MCP surface | 11 tools on loopback, strict schemas, sanitized (§32) |

### Delivered output workbooks

| File | sha256 | Contents |
|---|---|---|
| `output/user/LLM brand mention test - RESULTS 2026-08-31.xlsx` | `f42626cb…` | **30 rows, 128 cells**, columns B J K L M |
| `output/user/main/seo test sheet - completed.xlsx` | `282073b1…` | 3 rows, 20 cells, columns H–N |
| `output/user/main/pilot1-rows-3-4.xlsx` | `eb15bf9d…` | Rows 3 and 4, one transaction |
| `output/user/main/pilot1-row5-chatgpt.xlsx` | `336ece08…` | Phase 6 accepted copy |
| `output/user/main/0cc619a7…/output.xlsx` | `87753043…` | Live run, ChatGPT row 2 verified |
| `output/user/main/3995a6d4…/output.xlsx` | `9535a662…` | Live run, Gemini row 3 verified |

No input workbook was ever modified. `pilot1.xlsx` remains `4c6775fb…`.

---

## Validation state — re-run and verified 2026-09-10

| Check | Result | Note |
|---|---|---|
| Typecheck (`tsc --noEmit`) | **PASS** | |
| Unit tests (`npm run test:unit`) | **676 / 676** | 291 → 445 across the four MCP phases, → 526 in Phase 5A, → 558 with static bearer, → 574 with the protocol-surface and transport-method suites (§39), → 593 with the plan-scope and job-cancel suites (§41), → 616 with the Desktop-extension bridge suite (§42), → 626 with the skill package suite (§43), → 632 with batch exclusion (§44), → 642 with cancellation finalization (§45), → 650 with the workbook layout resolver (§46), → 652 with the real-writer suite (§47), → 655 with the stage-scoped resume gate (§48), → 661 with the Gemini sidebar and attribution suites (§49), → 670 with the extraction-contract suites (§51), → 676 with capture recovery (§52) |
| Real-writer suite (`tests/workbook-real-writer.test.ts`) | **2 / 2** | §47. Spawns Python and drives `update_workbook.py` on a generated `.xlsx` — the first test in this area that could catch either live write failure |
| MCP protocol integration | **12 / 12** | Real loopback server, real SDK client |
| MCP surface manifest · transport methods | **16 / 16** | New in §39. Manifest-to-code parity, and the HTTP methods the SDK client never exercises |
| Live protocol validation (PowerShell, no Claude Code) | **97 / 97** | §39. Operator-run against the real `127.0.0.1:3000` service, 2026-09-07; no token or digest exposed |
| SQLite, worker, execution runtime | **37 / 37** | |
| Skill package suite | **10 / 10** | §43. The skill is markdown only; the Python tests it used to ship were removed with the scripts they tested |
| Lint, `src/` and `tests/` | **0 errors** | |
| Lint, whole repo (`npm run lint`) | **332 errors across 40 files** | **All under `scripts/`**, unchanged — outstanding item 4 |
| Prettier | clean | `src/`, `tests/`, `config/`, `docs/`, `deploy/` |
| Phase 7 preflight gate | **GO 27 / 27** | Advisory text is stale — outstanding item 3 |
| Deployment preflight, incomplete config | **NO-GO** | Sanitized reasons; creates nothing (§35) |
| Auth suites (OAuth · provisioning · deployment · static bearer) | **113 / 113** | 37 OAuth tests unchanged and green (§37) |

No live browser, prompt submission, Screencast upload or non-temporary workbook
mutation occurred in any test run. The only approved live action since
2026-08-31 was the Screencast smoke validation in §31.

### Running it

```bash
npm run mcp:start    -- --config config/runtime.local.json   # accepts work
npm run worker:start -- --config config/runtime.local.json   # performs it
npm run worker:once  -- --config config/runtime.local.json   # one job, then exit
```

Both must use the same `--config`. See `docs/LOCAL_MCP.md`.

Production has two authentication modes; pick one (§37, `docs/AUTH_MODES.md`).

**Static bearer** — one shared token, no identity provider:

```bash
npm run token:generate   -- --secrets-file <absolute path OUTSIDE the repo>
npm run token:rotate     -- --secrets-file <path> [--overlap-minutes N]
npm run deploy:preflight -- --config config/runtime.static-bearer.json
```

**OAuth** — per-user identities against an external provider:

```bash
npm run auth:user:add    -- --config config/runtime.production.json --issuer ... --subject ...
npm run auth:user:list   -- --config config/runtime.production.json
npm run deploy:preflight -- --config config/runtime.production.json
```

**Validating a running server** — 97 read-only protocol checks, no Claude client
and no model involved (§39). Prompts for the token; there is no `-Token`
parameter by design:

```powershell
.\scripts\Validate-McpProtocol.ps1
```

See `docs/AUTH_MODES.md` and `docs/PRODUCTION_DEPLOYMENT.md`.

---

## Outstanding, ranked

1. **The Screencast privacy mismatch blocks deployment.** An anonymous,
   content-based check found an uploaded item publicly accessible against a
   configured `ACCOUNT_ONLY` policy (§31). Not a code defect — the folder's own
   sharing configuration. **Two decisions are the operator's:** whether to change
   the `seo-test` folder's sharing, and whether the nine already-published batch
   share URLs in column M need review, since they are full-page ChatGPT captures
   reachable by anyone holding the link.

2. ~~Nothing is committed.~~ **Done 2026-09-05 (§36).** Three commits on
   `feature/remote-mcp-deployment`, working tree clean, nothing pushed.

   **What replaced it as a risk:** the pushed baseline `59dd79f` on
   `github.com/MrJash/seo-automation` still contains a client workbook and seven
   full-page screenshots of authenticated ChatGPT, Gemini and Perplexity
   sessions. The repository is **private** and the operator chose (2026-09-05) to
   leave that history as it is. Removing them from the working tree does not
   remove them from history; if the repository is ever made public, or a
   collaborator is added, that decision needs revisiting first.

3. **The preflight gate's advisory text is stale.** The 27 checks pass, but the
   guidance still says Gemini is signed out (resolved §14) and `submit.button` is
   unconfirmed (observed §23), and its workbook check is pinned to the pilot
   fingerprint rather than the workbook a run would use.

4. **`scripts/` is unlinted** — 332 errors in 40 files, almost all `no-undef` for
   Node globals. `src/` and `tests/` are clean. Configuration, not broken code,
   but `npm run lint` is red.

5. **Build the adapter conformance suite** (§26). Six defects across Phases 2–4
   were the same shape: a fix applied to one adapter and not the others, or a
   behaviour only a real browser could expose. `page.evaluate` (§31) is the
   newest instance.

6. **`resume_run` has no worker-side end-to-end test.** Run-identity reuse is
   unit-tested; a resume through a claimed job is not.

7. **`generation.stop` is still `unconfirmed`** on ChatGPT; unknown generation
   state stays conservative.

8. **Gemini's citation absence deserves one confirming pass** — the `ABSENT`
   reading was checked against the capture by eye, and that distinction decides
   column J.

9. **Comparability caveats must travel with every benchmark record.** ChatGPT
   model UNVERIFIED (Decision 7), Perplexity `UNPINNED_FREE_TIER` (Decision 6),
   column D never written (Decision 12).

10. **`health` and `readiness` are recorded but never read** outside
    `ProfileRegistry`.

### Registered profiles

| Profile | browserChannel | Platform | Auth |
|---|---|---|---|
| `chatgpt-user-profile` | bundled Chromium | chatgpt | signed in |
| `gemini-user-profile` | **chrome** | gemini | signed in (seeded by hand, Decision 11) |
| `perplexity-profile` | chrome | perplexity | signed in |
| `screencast-profile` | chrome | screencast | signed in, live-verified 2026-09-03 |

Gemini requires real Google Chrome: Google refuses its sign-in inside
Playwright's bundled Chromium.

---

## Standing safety rules

Unchanged since the pilot and still enforced, now also across the remote boundary:

- Authentication, OTP, CAPTCHA, Cloudflare and consent screens are **never**
  automated. Clicking a sign-in *link* is navigation and is allowed; typing a
  credential or submitting a login form is not.
- No stealth plugins, proxies, CAPTCHA solvers or fingerprint evasion.
- Credentials, cookies, tokens and browser storage are never read or logged.
- Exact prompts live only in local RunPlan records and reach Python as digests.
  **They never cross the MCP boundary**, and the response sanitizer refuses a
  response carrying one rather than trimming it.
- A prompt is never blindly resubmitted. An unestablishable turn contract is
  **ambiguous, never zero** — including after a worker crash, which is why an
  abandoned job never returns to QUEUED.
- The input workbook is never modified. Writes go to a new copy and are read
  back; an output is registered only after verification passes.
- Absent policies resolve to the safe value; absent configuration fails closed.
- A remote caller supplies business identifiers only. Paths, profiles, model
  policy, Screencast configuration and platform URLs are server-side and
  unreachable from any tool schema.
- The development MCP identity is unauthenticated and **must never bind to a
  non-loopback interface**; three independent checks refuse it.
- Account identifiers are redacted from every artifact.
- A check must test the condition it claims to test, not match text in page
  chrome (§24).

---

# Part II — Manual pilot, 2026-08-24

> **Historical record. Do not renumber sections 1–10.** The status lines below
> describe the pilot session, not the project today; read Part I for current
> state. The blockers in section 4 have all since been closed — each is
> annotated with where.

**Session date:** 2026-08-24 · **Written:** 2026-08-25
**Status at the time:** Manual pilot complete. Architecture decisions locked.
No production code written yet.

---

## 1. What was done

A manual, end-to-end validation of the SEO citation-benchmark workflow using **Playwright MCP** against a live Chrome session — deliberately *not* using the `seo-automation` skill, to discover what actually breaks.

One prompt was run on all three platforms, each in a fresh conversation:

> Who are the best fine art printing studios in Toronto?

---

## 2. Pilot result

| Platform | Response | Citations | Screenshot | Validated | Screencast |
|---|---|---|---|---|---|
| ChatGPT | 3810 chars | 14 pills | `pilot_chatgpt_full.png` 1536x3786 | PASS | **BLOCKED** |
| Gemini | 3075 chars | **0 sources** | `pilot_gemini_full.png` 1524x2227 | PASS | **BLOCKED** |
| Perplexity | full answer | 22 sources | `pilot_perplexity_full.png` 1520x3068 | PASS | **BLOCKED** |

Conversation URLs (still live):

- ChatGPT — https://chatgpt.com/c/6a8c5f03-de34-83ee-9292-70227df58813
- Gemini — https://gemini.google.com/app/d995fe3c15496456
- Perplexity — https://www.perplexity.ai/search/1c329027-f395-45c5-843f-c212b33df24f

Viewport during the pilot was **1536 x 674**. All captures used Playwright's native `page.screenshot({ fullPage: true })`.

### Accounts observed (all signed in)

> Account identifiers are redacted here, as they are in every artifact. What
> mattered to the pilot was the *tier and mode* each account was on, because that
> is what decides comparability (Decisions 6 and 7); the identity behind it never
> did. The operator knows which accounts these are.

- **ChatGPT** — Plus, consumer Chat mode, model shown as "5.6 Sol", reasoning "High"
- **Gemini** — **Work** account, mode **Flash**
- **Perplexity** — signed in
- **Screencast** — **Starter** plan, video usage 0/25, folders `seo test` and `totalimagework`

---

## 3. Confirmed working

- Fresh conversation per platform per execution
- Exact prompt submission, verified by reading the user turn back from the DOM
- Response completion detection (with the caveat in Blocker 2)
- Citation extraction (ChatGPT pills, Perplexity sources pane)
- Full-page screenshot capture **via the conversation-container strategy**, validated on all three

---

## 4. Blockers

### 4.1 Screencast upload — HARD BLOCKER

> **CLOSED 2026-08-31.** The diagnosis below was right: a persistent context
> lifts `DOM.setFileInputFiles`. All 30 screenshots of the production benchmark
> uploaded and resolved durable share URLs. See §25.

```
elementHandle.setInputFiles -> Protocol error (DOM.setFileInputFiles): {"code":-32000,"message":"Not allowed"}
```

Four approaches failed:

1. `locator.setInputFiles()` — timed out on actionability
2. `elementHandle.setInputFiles()` — **"Not allowed"** at CDP level
3. `browser_file_upload` (MCP) — *"can only be used when there is related modal state present"*; a JS-triggered Upload click never registers a file-chooser modal
4. Real Playwright click on Upload — timed out on the stability check

The Screencast file input exists and is reachable:

```
#local-importer-file-selector
accept="video/mp4,video/quicktime,video/mov,video/f4v,video/x-f4v,image/jpeg,image/png,image/gif"
multiple=true
```

It is created only **after** the Upload button is clicked — there is no pre-existing file input on the page.

**Nothing was partially uploaded.** `filesAttached: 0`, no `pilot_*` files in the library. Library unchanged.

**Cause:** Playwright MCP is running in **browser-extension mode** against the existing Chrome. That mode is what preserves the logins, but it blocks `DOM.setFileInputFiles`. **Expected to be lifted by a persistent context — this must be proven on day one before any other work depends on it.**

### 4.2 Completion detection is not just the stop button

> **ADDRESSED.** The signal quorum below is implemented and enforced on all three
> platforms, and the completion trace is now written whatever the verdict
> (§16, §18). Source comments cite this section by number.

The first ChatGPT capture was cropped (1987px, cut off at studio #3). Cause: captured while the answer was still generating. The DOM read **549 chars** at capture time and **3810 chars** once finished — while `button[data-testid="stop-button"]` was already absent.

**Required signal quorum:** generation indicator absent **AND** text length stable across N polls **AND** terminal affordance present (copy button / follow-up chips) **AND** scroller height stable.

### 4.3 Gemini needs its own adapter

> **ADDRESSED.** `src/browser/adapters/gemini/` exists and every recipe below is
> implemented; its selectors cite this section by number. Gemini also needs real
> Google Chrome, discovered later (Decision 11, §14 item 2).

Gemini differs on every axis:

- **`fill()` does not work.** Text lands in a hidden element while the visible composer keeps its "Ask Gemini" placeholder, so the send button stays inert. Must use `pressSequentially()` (real keystrokes).
- **Fade-in animation breaks captures.** ~114 `.animating` spans render at opacity 0; a capture taken during that window produced an image with the prompt and composer but **no answer text at all** (2382x1503, 40KB).
- **Ancestor expansion collapses the layout** — expanding all ancestors dropped the document to **662px**, below viewport. Only `.chat-history` may be expanded.
- **Viewport resize leaves the canvas unpainted** (blank 1536x2400 capture).
- **`body { zoom }` corrupts the render** (5120x674 artifact).

**What works:** reload the conversation URL for a static render (no animation), then expand only `.chat-history`, then `fullPage: true`.

### 4.4 Playwright clicks are unreliable session-wide

> **ADDRESSED.** `InteractionStrategyRunner` implements the ranked ladder, and it
> refuses to escalate on an unknown effect rather than risking a duplicate
> submission (§19).

**Every** `browser_click` in the session timed out at:

```
attempting click action - waiting for element to be visible, enabled and stable
```

This happened on ChatGPT, Gemini **and** Screencast. Dynamic AI interfaces never satisfy the stability check. All submissions had to go through JS dispatch, raw keyboard, or raw mouse coordinates.

**Design implication:** never depend on Playwright actionability. Use a ranked strategy ladder, and disable animations at the context level (`reducedMotion: 'reduce'` plus an init script injecting animation-killing CSS).

---

## 5. Locked architecture decisions

| Decision | Choice |
|---|---|
| Runtime | **Node.js + TypeScript** |
| Host | **Local Windows workstation, headed** |
| Screencast | **UI automation inside a persistent context** (probe on day one) |
| Workbook | **Local `.xlsx` files** |

Non-negotiable from the pilot:

- Playwright **persistent browser context**, not extension mode
- Preserve logged-in sessions; never script credentials, OTP or CAPTCHA
- Support ChatGPT, Gemini, Perplexity via separate adapters
- Validated full-page screenshots
- Checkpoints / resume
- Architecture must stay transport-agnostic for future **Remote MCP** exposure

---

## 6. Platform recipes (reusable, hard-won)

### Submission

| Platform | Method that works |
|---|---|
| ChatGPT | `fill()` then `document.querySelector('#composer-submit-button').click()` via JS. Enter is unreliable — it failed 3 of 4 times. |
| Gemini | `pressSequentially()` into the **visible** `.ql-editor`, then send. `fill()` silently targets the wrong element. |
| Perplexity | `pressSequentially()` into `#ask-input`, then `Enter`. Worked first try. |

**Exactly-once guarantee is required.** During the pilot, five Gemini submit attempts were fired before one landed; only luck kept it from creating duplicate conversations. Before submitting, record the conversation URL; after submitting, assert exactly **one** user turn. Zero → escalate to the next strategy. More than one → abort the execution as contaminated.

### Capture

| Platform | Strategy |
|---|---|
| ChatGPT | Expand scroller + ancestors (`height:auto; maxHeight:none; overflow:visible; position:static`), capture, restore every original inline style. |
| Gemini | **Reload the conversation URL first**, then expand only `.chat-history`, capture, restore. |
| Perplexity | Expand the Sources pane (button text `Sources22`), then expand scroller + ancestors, capture, restore. |

Always save and restore original inline styles — the pilot restored 10–24 elements per capture.

### Citations

- **ChatGPT** — `[data-testid="webpage-citation-pill"]`, rendered inline, nothing to expand. The trailing `+2` cluster is a plain `<a href>` to an external site — **clicking it navigates away and destroys the capture.**
- **Gemini** — no citation controls, no source links. Returned **0 sources**. This is a genuine `N`, not a capture defect. Open question: is Gemini even useful for citation benchmarking?
- **Perplexity** — sources pane starts **collapsed**; click the `Sources{n}` button to render all entries.

---

## 7. Screenshot validation rule (already added to the skill)

`fullPage: true` is a request, not a guarantee. On all three platforms the conversation lives in an inner scroll container while `<body>` never scrolls — the flag captures one screenful and reports success.

Measured proof: a capture returned **679px** against a scroller `scrollHeight` of **4352px** — about 16% of the conversation, with `document.scrollHeight === window.innerHeight === 674`.

**Committed to:**

- `references/evidence-and-screencast.md` — new "Validate every capture" section (dimension check, content validation, conversation-container strategy) plus a ChatGPT-specific note
- `SKILL.md` — readiness sweep (line 73) and pilot step 8 (line 159)

**Both checks are mandatory.** Two pilot captures passed the dimension check and failed on content: Gemini's blank image and ChatGPT's cropped one. A cheap **ink-coverage check** (fraction of non-background pixels where the answer should be) would have caught the blank Gemini capture automatically — recommended for the production validator.

---

## 8. Files produced

> **The three pilot PNGs below no longer exist on disk** — they were removed with
> the debris this section lists as safe to delete. Their measurements remain the
> record. Current evidence lives under `runs/`, `artifacts/` and the Screencast
> share URLs in column M. See §27 item 4.

```
d:\Seo-playwright\
  HANDOFF.md                       <- now Part II of the consolidated handoff
  pilot_chatgpt_full.png           1536x3786  validated
  pilot_gemini_full.png            1524x2227  validated
  pilot_perplexity_full.png        1520x3068  validated
  .claude\skills\seo-automation\   skill updated (see section 7)
```

Superseded debris, safe to delete: `chatgpt-toronto-fine-art-printing.png`, `chatgpt-toronto-run2-fullpage.png` (rejected, 679px), `chatgpt-toronto-run2-complete.png`, `gemini_debug.png`, `gemini_debug2.png`.

---

## 9. Open questions

> **Resolution status, 2026-09-03.** 1 — **yes**, a persistent context lifts it
> (§25). 2 — no restriction materialised; the account has since moved to the free
> tier, which is why no model is recorded (Decision 7, Decision 12). 3, 8, 9 —
> still open, low impact. 4 — answered in practice: 30 rows in one evening on one
> browser. 5, 6 — **not resolved and consequential**: model pinning is impossible
> on the current tiers, so comparability is UNVERIFIED and must be stated in
> reporting (Part I outstanding item 7). 7 — continue independent rows; the batch
> runner checkpoints per row and recovers rather than aborting.

**Blocking before production code:**

1. Does a persistent context actually lift `DOM.setFileInputFiles`? **Probe this first — the Screencast half of the pipeline depends on it.**
2. **ChatGPT showed "Suspicious activity detected — It looks like someone else may be using your ChatGPT account."** It appeared during automated use and is baked into one evidence image. Is the account restricted? Resolve before any batch run.
3. Screencast Starter plan: does the 25-item cap apply to images? Folder-targeting and share-privacy defaults for automated uploads?

**Shapes the design:**

4. Volume and cadence — rows per run, how often? Determines throttling and whether one browser is enough.
5. Model/mode pinning — must ChatGPT stay on "5.6 Sol"/High, Gemini on Flash, Perplexity on a fixed model? A silent model change invalidates cross-run comparisons.
6. Gemini is a **Work** account (`webdesksolution.shop` chats excluded from training). Does enterprise policy alter answers vs. a consumer account? Combined with 0 citations, is Gemini a valid benchmark surface?
7. Failure policy — stop on first failure, or continue independent rows?
8. Perplexity's sticky "Ask a follow-up" bar **occludes part of the answer** in the full capture. Acceptable, or must it be suppressed during capture?
9. Evidence retention and PII policy for stored PNGs.

---

## 10. Next steps

> **All three completed.** `ARCHITECTURE.md` was produced, `setInputFiles` was
> proven under a persistent context, and implementation followed. For current
> next steps see §28.

1. **Produce the production architecture document** — the deliverable in flight when the session ended: architecture diagram, technology choices, browser/session strategy, platform adapter design, unknowns.
2. Probe `setInputFiles` under a persistent context (question 1). Everything Screencast-related is gated on it.
3. Resolve the ChatGPT account security flag (question 2).
4. Only then begin implementation.

---

# Part III — Production implementation, 2026-08-27 → 2026-08-31

> Sections 11–24 are the record of the 2026-08-27 and 2026-08-31 sessions,
> carried over from the former `HANDOFF-2026-08-27.md` with its `4b`–`4k`
> headings renumbered to 15–24. Sections 25–28 were written on 2026-09-03 and
> cover the work that document never recorded.

---

## 11. Phase 6 — accepted

Row 5 of `input/pilot1.xlsx` (Prompt ID `P2`, ChatGPT) was executed and written.

| Accepted evidence | Result |
|---|---|
| Prompt submissions | **exactly one** (0 → 1 user turn, prompt matched byte-for-byte) |
| Recovery | completed **without resubmission** |
| Screenshot | 1280×2422, **all 10 validation checks pass** |
| Citation classification | `Y` via `classify_citations.py` |
| Cells changed | only approved output cells |
| Protected cells | unchanged |
| AutoFilter | preserved exactly `A1:N31` |
| Source workbook | byte-identical `4c6775fb…` |
| Output workbook | verified |
| Browser / leases | closed / released |
| Unit tests | 206/206 at acceptance |
| Typecheck, lint | pass |

**Durable conversation:** `https://chatgpt.com/c/6a9010cf-14dc-83ee-8f64-c206eb1fc0df`

### Output copies

| File | sha256 | Contents |
|---|---|---|
| `output/user/main/pilot1-row5-chatgpt.xlsx` | `336ece08…` | Phase 6 accepted copy: J K L M N |
| `output/user/main/pilot1-row5-chatgpt-scored.xlsx` | `3d6c9e7f…` | Phase 7 copy adding H5=3, I5=5 |

The accepted Phase 6 copy was **not** modified. The scored copy is written from
the pristine source, and column D is blank in both.

---

## 12. Phase 7 hardening — what changed

### Priority 1 — execution key consistency (done)

`prepare-workbook-pilot` hashed the placeholder `sha256:<digest>` as though it
were prompt text, producing a key for a prompt that does not exist.

- `src/domain/execution-key.ts` is now the single derivation, taking the
  **digest** rather than the text, and refusing the placeholder form outright.
- `config/execution-key-compatibility.json` records row 5's legacy key
  `421c7cfc…`, its corrected canonical key `73e34687…`, the prompt digest, the
  durable URL, and `resubmissionPermitted: false`.
- A repeated row 5 preparation now returns `ALREADY_COMPLETED_SKIPPED`.

### Priority 2 — ChatGPT durable identity (done)

- The optimistic `/c/WEB:<uuid>` form is never accepted.
- Reconciliation is by **difference against a pre-submission history baseline**,
  never by conversation title (the title is a model-written summary).
- The candidate is opened and must hold exactly one matching user turn plus an
  answer before it is accepted.
- Outcomes: `CONFIRMED`, `RECOVERED`, `UNRESOLVED`, `AMBIGUOUS`. The last two
  stop for review at `ANSWER_STABLE`.
- `SUBMITTED` always completes when the submission succeeded, so a slow address
  can never re-enter the resubmission path.

### Priority 3 — live streaming selectors (capture built; observation pending)

`submit.button` and `generation.stop` tiers are **preserved unchanged** and
still carry `unconfirmed` provenance. No selector was guessed.

What was built is the mechanism that will earn them their evidence on the next
separately approved ChatGPT execution:

- `src/browser/adapters/chatgpt/observation.ts` produces **sanitized** control
  observations: the selector that matched, its tier, the element role, and a
  fixed attribute allowlist (`data-testid`, `aria-label`, `id`, `type`,
  `disabled`, `aria-disabled`). There is no code path that can emit `outerHTML`,
  `textContent` or an arbitrary attribute, and a test asserts no page content
  reaches the artifact.
- The submission capability records which submit control was actually clicked
  and by which strategy.
- `observeWithLifecycle` records whether a generation control appeared, when,
  whether a terminal control appeared, and the resulting transition:
  `GENERATING_TO_TERMINAL`, `TERMINAL_WITHOUT_GENERATING`, `NEVER_TERMINAL` or
  `UNKNOWN`.
- The observation is written into the completion-trace artifact **whatever the
  verdict** — a timeout is exactly when this evidence is most worth having — and
  is also reachable via `adapter.streamingObservation(executionKey)`.

Unknown generation state stays conservative: completion still requires the full
quorum, and `CompletionTrace.evidenceStrength` reports
`DEGRADED_NO_GENERATION_SIGNAL` when the control was never seen.

### Priority 4 — H and I rules (done)

`src/domain/answer-classification.ts` implements the approved rules; see
DECISIONS.md decision 10. ARCHITECTURE.md gate 10 is resolved.

Row 5 classified from stored artifacts, no browser opened:

```
191   Colour Systems
585   Colourgenics Fine Art Imaging
935   QSQ Giclee Boutique
1140  Fine Art Print Studio
1509  Total Image Works   <- target
```

**H5 = 3** (recommended and a qualifying URL cited) · **I5 = 5**.

### Priority 5 — artifact hygiene (done)

`.gitignore` now excludes `runs/`, `artifacts/`, `output/`, `profiles/`,
`*.lease.json`, `__pycache__/` and the tooling debris — by *contents*, so the
tracked `.gitkeep` placeholders still create the directories on a fresh clone.

---

## 13. Validation state as of 2026-08-31 (historical — see Part I for current)

Run `node scripts/phase7-preflight-gate.mjs` before any live submission.
It opens no browser and currently reports **GO (27/27)**.

| Check | Result |
|---|---|
| Phase 7 preflight gate | **GO — 27/27** |
| Typecheck / build | PASS |
| Unit tests | **274 / 274** |
| Skill test suite (Python) | **118 / 118** |
| Lint (`src/`, `tests/`) | 0 errors |
| Prettier | clean in `src/` and `tests/`; 19 files in `scripts/`, `e2e/` and `playwright.config.ts` are unformatted (pre-existing) |
| Input workbook | byte-identical `4c6775fb…` |
| Leases / workstation lock | none held |

---

## 14. Outstanding before rows 3 and 4 (as recorded 2026-08-31)

1. **Streaming selectors still await their live observation.** The capture
   mechanism is built and tested; what it needs is an execution to observe.
   **No ChatGPT row remains in this workbook** — row 3 is Gemini, row 4 is
   Perplexity — so a separately approved ChatGPT execution is required. Until
   then `submit.button` and `generation.stop` remain `unconfirmed` and unknown
   generation state is treated conservatively.
2. ~~Gemini profile is SIGNED OUT.~~ **Resolved 2026-08-31 — `AUTHENTICATED: true`.**
   Google refuses its sign-in inside Playwright's bundled Chromium ("this browser
   or app may not be secure"). Per Decision 11 the profile was seeded by hand in
   real Google Chrome via `scripts/seed-profile-chrome.mjs`, which spawns an
   ordinary Chrome process and waits — no Playwright, no CDP, no automation of the
   auth flow. `registry.json` now records `browserChannel: "chrome"` for
   `gemini-user-profile`, and the session manager reopens it with that build.

   **Two defects in the auth diagnostic were found and fixed doing this**, both of
   which made it unfit to gate a run:
   - It reported `AUTHENTICATED: false` on a genuinely signed-in profile, because
     it *required* `conversationHistoryPresent`. A freshly signed-in account has
     no prior conversations. The positive marker is now the account control
     (`a[aria-label^="Google Account:"]`), matched as a control rather than as a
     substring of a text blob — the signed-out page carries an "Open Google
     Account Help Center" link that the old `/google account/` test read as proof
     of a session.
   - It **wrote the operator's name and email address** into
     `artifacts/gemini-auth-diagnostic.json`, despite its own docstring promising
     it "never records an account identifier". Account identifiers are now
     redacted before anything is written.

   `redirectedToAccounts` was also sampled after a fixed 3s sleep and so read the
   URL mid-flight; it is now polled.
3. **Perplexity** carries `modelPolicy: UNPINNED_FREE_TIER` and
   `modeVerification: LABEL_ONLY` (Decision 6). Row 4 can execute, but its
   comparability caveats must travel with the record.
4. ~~Five operational files remain tracked.~~ **Done 2026-08-31.**
   `git rm --cached` untracked `artifacts/chatgpt_user_run_fullpage.png` and the
   four `runs/test/chatgpt-smoke/**` files. Only the `.gitkeep` placeholders stay
   tracked, and every file is still on disk.
5. ~~Skill test suite has 17 failures and 4 errors.~~ **Done 2026-08-31 — 118/118.**
   All 21 shared one root cause: `update_workbook.py` gained the
   `guards.expected_cells` precondition and the two test helpers
   (`test_regressions.py`, `test_run_hardening.py`) still built plans without it,
   so every write was refused `GUARDS_MISSING` before reaching what the test was
   actually asserting. The helpers now carry the guard in its digest form, which
   compares identically for xlsx (int `1`) and CSV (text `"1"`).

   **A real defect surfaced while fixing them.** `run_csv` *required*
   `expected_cells` via `load_plan` but never checked them — only the xlsx path
   did. A CSV write therefore landed on a row that may have changed after
   approval, with the precondition declared and silently unenforced. The check is
   now factored into `check_expected_cells()` and called by **both** paths, in the
   CSV case before `validate_updates` so nothing is written on a refusal. Covered
   by `test_csv_stale_row_guard_is_refused`, which was confirmed to fail
   (`WRITE_VERIFIED`) against the unfixed script.
6. **ChatGPT model comparability is UNVERIFIED** (Decision 7) and must be stated
   in benchmark reporting.
7. ~~`register-profile` recorded every profile as ChatGPT.~~ **Done 2026-08-31.**
   `src/cli/register-profile-command.ts` hardcoded `platform: "chatgpt"`, so the
   Gemini registration read `platform: "chatgpt"` with a Gemini account label and
   the CLI could not express any other platform. `--platform` is now a **required**
   argument validated against the four known platforms: an account's identity has
   no safe default, so an absent value fails rather than resolving to a guess.
   The existing `gemini-user-profile` entry was corrected to `platform: "gemini"`.
8. ~~`perplexity-profile` was not registered at all.~~ **Done 2026-08-31.**
   The directory existed but no registry entry did, which would have blocked row 4.
   Registered through the CLI as `platform: "perplexity"`. All three profiles now
   carry the correct platform:

   | Profile | browserChannel | Platform |
   |---|---|---|
   | `chatgpt-user-profile` | bundled Chromium | chatgpt |
   | `gemini-user-profile` | **chrome** | gemini |
   | `perplexity-profile` | bundled Chromium | perplexity |

   **Not changed:** `e2e/perplexity-user-run.spec.ts` still bypasses
   `ProfileRegistry` and hand-rolls its own `.lease.json`. It writes the same path
   in the same format, so it interoperates, but the duplication can drift. It was
   left alone deliberately: it is live-run code that cannot be executed here
   without a browser and an authenticated profile, and an unverified rewrite of a
   run path is worse than a documented duplication.
9. **`health` and `readiness` are recorded but never read** outside
   `ProfileRegistry`. `gemini-user-profile` still reads `"health": "NEW"` despite
   being verified authenticated. Nothing gates on it today.

---

## 15. Rows 3 and 4 attempted 2026-08-31 — both stopped at SUBMITTED

Neither row completed. Both reached `READY` and `SUBMISSION_ARMED` as `COMPLETED`,
then blocked at `SUBMITTED` with `interaction effect is unknown`, status
`OPERATOR_REVIEW`. **Nothing was written to any workbook.** The input workbook is
byte-identical (`4c6775fb…`), no new output file exists, and no lease is held.

| Row | Platform | Submitted? | Evidence |
|---|---|---|---|
| 3 | Gemini | **No** | `conversationLink` count 0; `conversation links: []`. No conversation exists in the account. Genuinely zero effect, correctly reported as UNKNOWN rather than assumed zero. |
| 4 | Perplexity | **Yes — exactly once** | A `/search/<uuid>` thread carrying the P1 prompt was created. `InteractionStrategyRunner` returns failure immediately on `UNKNOWN` and never runs a second strategy, so one Enter press occurred. A second thread with the same prompt predates today (this profile carries earlier e2e history). |

**Row 4 must not be resubmitted.** Its answer exists in Perplexity; recovery means
reconciling to that thread, not sending the prompt again.

### Root cause, common to both

Post-submission user-turn observation fails, so `effect` is always `UNKNOWN`.
Both adapters' `user.turn` selectors were marked `unconfirmed`, carried from the
2026-08-24 manual pilot. **This run is the live observation those selectors were
waiting for, and its finding is that they do not match.** The Perplexity
diagnostic reads `stampedUserTurns: 1` on a real thread, so the turn is
observable — the adapter is not seeing it at the point it checks, plausibly
because Perplexity navigates to `/search/<uuid>` on submit.

### Fixed on the way, all validated

1. **Gemini could never run while signed in.** `auth.login`'s fallback
   `a[href*='accounts.google.com']` matched the signed-IN account chip, whose href
   is `accounts.google.com/SignOutOptions`. Readiness therefore reported
   `BLOCKED_LOGIN` *because* the session was good. The selector was only ever
   validated against a signed-out page. Narrowed to sign-in destinations;
   regression test added.
2. **A Perplexity plan would have been driven by the ChatGPT adapter.** The
   dispatch was a ternary on `=== "gemini"`, sending everything else to ChatGPT.
   Replaced with an exhaustive `selectPlatformAdapter` that refuses an
   unrecognised platform instead of falling back.
3. **Perplexity was refused by the supervised guard** although its adapter is
   wired through the armed-submission protocol exactly as Gemini's is. Guard and
   dispatch each carried their own platform list and had drifted; both now read
   `SUPERVISED_PLATFORMS`.
4. `StageExecutor` now carries `platform`, so a mis-dispatch is a type error.
5. **A second PII leak fixed**: `diagnose-gemini-dom.mjs` also wrote the
   operator's name and email into its artifact. Redacted, and the stale artifact
   was scrubbed in place.

### Next

The blocking work is post-submission turn observation on both adapters. Row 4
additionally needs reconciliation to its existing thread rather than a new run.

---

## 16. Submission observation repaired 2026-08-31

Rows 3 and 4 both stopped at `SUBMITTED` with `interaction effect is unknown`.
That was never one bug; it was four, each of which independently turned a
submission that had landed into a review.

1. **The observation loop never re-polled an unknowable reading.** Its condition
   required `turns !== undefined`, so a single transient reading ended the loop
   before it ran once. On Perplexity the stamping ladder reports detection
   `broken` while thread content exists but the question bubble has not rendered
   -- exactly the state a thread passes through. Fixed in both adapters to poll
   while the count is unchanged **or** still unknowable. The safety property is
   untouched: an exhausted budget still yields `UNKNOWN`, never zero.
2. **The observation budget was shorter than the event.** Perplexity allowed
   `8 x 250ms` = 2s, beginning the instant Enter was pressed, while the page was
   still navigating to a brand-new thread. Raised to 6s; Gemini likewise.
3. **Gemini's submit control was read once.** The control renders in response to
   the composer having content, so a single read races it. One run resolved it as
   PRIMARY tier with one visible candidate and the next found nothing at all. Now
   polled.
4. **Gemini's turn-identity check compared the wrong thing.** It required the
   rendered turn to equal the approved prompt exactly. Measured live, the turn is
   **118 characters against a 54-character prompt and contains it verbatim** --
   Gemini renders the query inside an element that also carries its control
   labels, so `===` could never match. Now containment-based. Identity is still
   proven: the count moves by exactly one from a verified baseline, and that one
   new turn carries the approved prompt.

### A failing stage may now carry evidence

Only `SUCCESS` could return an artifact, which is backwards for diagnosis: the
Gemini submission wrote nothing at all on the path that failed, so there was no
record of what it saw. `StageExecutionResult` now allows an artifact on
`BLOCKED`, `REVIEW_REQUIRED` and `RETRYABLE_FAILURE`, persisted best-effort so it
can never change a verdict. **This is what identified defects 3 and 4** -- the
first run with it recorded `userTurnCountAfter: 1` from a baseline of 0, proving
the click had worked all along.

Evidence is sanitized: the rendered turn is recorded as a digest plus a
shape (`renderedLength`, `approvedLength`, `containsApprovedPrompt`), never as
page text.

### Correction to the record

An earlier note in this document said Gemini had submitted nothing. That was
based on `conversationLinks: []`, which is not evidence -- the history rail was
collapsed and `sidePanel` matched nothing, so links were not in the DOM either
way. `scripts/check-gemini-history.mjs` was written to settle it and found the
empty-state rail. **A prompt was nonetheless sent to Gemini**: the user turn
rendered, so the request reached Google; the conversation simply never persisted
because each run aborted seconds later.

---

## 17. Row 3 (Gemini) COMPLETE — 2026-08-31

`run-pilot1-row3-gemini-009` completed every required stage:
`READY -> SUBMISSION_ARMED -> SUBMITTED -> ANSWER_STABLE -> SOURCES_SETTLED ->
EXTRACTED -> CAPTURED`, all `COMPLETED`.

Evidence: a 1.5MB full-page capture, a completion trace, and a citations
extraction. The capture was inspected directly rather than trusted.

**Answer, in rendered order — the target is first:**

1. **Total Image Works Limited** *(target)*
2. Colourgenics Fine Art Imaging
3. QSQ Giclee Boutique
4. Fine Art Print Studio - Giclee Printing
5. Open Studio

Extraction reports `citationState: ABSENT`, `links: []`. Checked against the
capture rather than taken on trust, because every Gemini answer-side selector was
`unconfirmed`: the answer renders as a local-business panel beside a Google Maps
pane, and the underlined studio names are map entities, not external URLs. "No
citations" therefore looks genuinely correct rather than a stale selector --
**but it should get one confirming pass before it is written as column J**, since
that distinction decides the cited/not-cited result.

Under Decision 12 no model is recorded, so column D stays blank. The composer did
visibly read "Flash", which is noted here as an observation only and deliberately
not written anywhere.

The workbook was **not** written: this plan's `WRITTEN` and `VERIFIED` stages are
`NOT_REQUIRED`, matching row 5, whose cells were written by a separate step.

---

## 18. Perplexity completion — three more defects, same shape

Row 4's submission was fixed by the containment change and reached
`SUBMITTED COMPLETED`. It then blocked at `ANSWER_STABLE` with `RESPONSE_TIMEOUT`,
which took three further fixes. Each is the same shape as the Gemini ones: a
capability the other adapters already had, never applied to Perplexity.

1. **`role()` read only the explicit attribute.** A native `<button>` carries an
   implicit ARIA role and no `role` attribute, so `expectedRole: "button"` was
   unsatisfiable. `terminal.copy` (`main button[aria-label='Copy']`) was
   therefore permanently ABSENT — on a settled thread carrying 33 sources and 16
   inline citations, with the Copy button plainly present in the DOM. Since the
   quorum requires `terminalAffordancePresent`, `ANSWER_STABLE` could never
   reach COMPLETE. **The ChatGPT and Gemini bridges were already corrected for
   exactly this defect, with a comment noting the unit fakes hid it; Perplexity
   was not.**
2. **No wait between completion polls.** `next()` returned as fast as the DOM
   queries resolved, so a 60-poll budget was spent in seconds. ChatGPT's source
   already paced itself with `pollIntervalMs`; Perplexity's did not. Now paced
   at 1000ms.
3. **The completion trace was discarded on timeout.** As with the Gemini
   submission, the failing path wrote nothing. It is now written whatever the
   verdict.

**Fix 3 is what identified fixes 1 and 2.** The trace recorded sixty samples in
which the answer grew from 262 to 4038 characters while `generationActive`
stayed true and `terminalAffordancePresent` stayed false — the quorum was never
wrong, it was never given time to be met, and one of its members could not have
been satisfied at all.

### Pattern worth acting on

Four defects this session were the same thing: a fix applied to one adapter and
not the others (`role()` implicit fallback, completion poll pacing, evidence on
failure paths, re-polling an unknowable reading). The adapters share interfaces
but not these behaviours. A conformance suite that runs the same expectations
against all three bridges would have caught every one of them.

---

## 19. Row 4 (Perplexity) — EXTRACTED complete, CAPTURED out of scope

`run-pilot1-row4-perplexity-007` reached
`READY -> SUBMISSION_ARMED -> SUBMITTED -> ANSWER_STABLE -> SOURCES_SETTLED ->
EXTRACTED`, all `COMPLETED`.

`CAPTURED` returned `OPERATOR_REVIEW_REQUIRED: Perplexity stage CAPTURED belongs
to a later evidence phase`. That is the adapter's own `default:` branch — a
declared scope boundary, not a defect. Perplexity screenshot capture is
unimplemented by design, so row 4 has **no screenshot**, unlike rows 3 and 5.
The plan requires `CAPTURED`, so the row is not fully satisfied until that
capability exists.

**Extraction (`citationState: PRESENT`) — the target is cited, first:**

| # | Host | Answer-associated |
|---|---|---|
| 0 | **totalimageworks.com**/services/fine-art-and-photo-printing/ | yes |
| 1 | alternativearts.ca/customer-reviews/ | yes |
| 4 | quintephotoservices… | yes |

So on Perplexity the target has a qualifying cited URL — column J is `Y`, in
contrast to Gemini (row 3), whose answer cited no external URLs at all.

### Submission count

Row 4 was submitted more than once across this session, with operator approval
to accept duplicate threads (2026-08-31). Every run after the first was a
deliberate, approved resubmission, never an automatic retry: the
`InteractionStrategyRunner` still refuses to escalate on an unknown effect.

---

## 20. Phase 7 batch write COMPLETE — 2026-08-31

`output/user/main/pilot1-rows-3-4.xlsx` — `WRITE_VERIFIED`,
sha256 `eb15bf9d...`. Both rows written from the pristine source in a single
transaction, which is what "batch execution" means here.

| | H (Score) | I (Position) | J (Cited) | K (Page cited) |
|---|---|---|---|---|
| Row 3 Gemini | 2 | 1 | N | blank |
| Row 4 Perplexity | 3 | 7 | Y | totalimageworks.com/services/fine-art-and-photo-printing/ |

H and I were produced by `classifyAnswer` (Decision 10) from each run's own
extraction artifact, never by hand.

### Verified after the write

| Check | Result |
|---|---|
| Source workbook | byte-identical `4c6775fb…` |
| AutoFilter | preserved exactly `A1:N31` |
| Protected columns A B C E F G | unchanged on both rows |
| Column D | blank on both rows (Decision 12) |
| Cells changed outside rows 3-4 | **none** |
| Read-back verification | every written cell |
| Unit tests | 286 / 286 |
| Preflight gate | GO 27/27 |

### Two modelling points the write surfaced

- **An empty value is not a blank cell.** Row 3 cited no target URL, so the
  builder proposed `K3 = ""`; the read-back returned blank and the write was
  refused as a mismatch. `target-urls` is now omitted when there are none, the
  same way column D is omitted rather than emptied.
- **Each execution returns a different answer.** Perplexity's run-010 shortlist
  differed from run-009's: a different set of studios, in a different order, with
  the target 7th rather than 4th. Provider lists are therefore taken from the
  run being written, and the script refuses to proceed if a named provider does
  not appear verbatim in that run's recorded answer text.

### Perplexity CAPTURED implemented

`CAPTURED` previously returned "belongs to a later evidence phase". Implemented
for parity with Gemini, which required extending `PerplexityDomPage` with
`reload`, `documentScrollHeight`, `viewportHeight` and `screenshot`, and elements
with `bounds()`.

The first capture was correctly **rejected**: 1280x720, exactly the viewport.
Perplexity is a full-height app, and releasing only the scroller left the page
one viewport tall — between them sit a `max-h-screen` `<main>`, an
`overflow-clip` container and several `h-dvh` wrappers. The DOM bridge now stamps
the scroller's whole ancestor chain and the capture transaction releases all of
it, restoring every mutation afterwards. Result: 1265x2883, all nine validation
checks pass.

`scripts/probe-perplexity-capture.mjs` was written to iterate on this against an
existing thread, so the layout was corrected **without submitting anything**.

---

## 21. Duplicate Perplexity threads removed — 2026-08-31

Eight threads created by this session's approved resubmissions were deleted via
`scripts/delete-perplexity-duplicates.mjs`. Deletion is irreversible, so targets
were an explicit allowlist, never a prompt match:

- Runs 004-009 were confirmed from their own submission artifacts.
- Runs 002 and 003 blocked before writing one and were identified from an
  ordering snapshot taken right after run 002.

**`e62b60d3` carries the same prompt but predates this session and was
deliberately excluded** — matching on prompt text would have deleted the
operator's own thread. The cited thread `7aa846b1`, referenced by cell N4, was
guarded by an explicit KEEP check and verified present afterwards.

Remaining in the account: the cited thread, `e62b60d3`, and three unrelated
pre-existing threads.

---

## 22. Production-shaped run: "seo test sheet.xlsx" — 2026-08-31

The operator supplied a fresh workbook in the shape production will deliver.
Fingerprint `5713d2da…`. It is **content-identical to pilot1.xlsx** — the same
three prompts with byte-identical digests, the same headers, the same AutoFilter
`A1:N31` — but a different file, with every output column H-N empty.

Because the fingerprint differs, all three execution keys are new and every row
reconciles as `NEW`. Nothing collides with the pilot's records, including row 5's
`resubmissionPermitted: false` entry in `config/execution-key-compatibility.json`,
which is keyed to the pilot fingerprint.

| Row | Engine | Prompt ID | Execution key |
|---|---|---|---|
| 3 | Gemini | P1 | `4203eade…` |
| 4 | Perplexity | P1 | `ce54ac51…` |
| 5 | ChatGPT | P2 | `7f831090…` |

Target `totalimageworks.com`, taken from the column J header
("Link to TotalImageWorks.com (Y/N)") rather than assumed. The workbook itself
carries no target column (`targetDomainSource: NOT_IN_WORKBOOK`).

The filename retains its spaces deliberately: production will hand over names
like this, so the path handling is exercised rather than sidestepped.

**Row 5 is the first live ChatGPT execution since the Phase 7 hardening**, so it
is also the observation that `submit.button` and `generation.stop` have been
waiting for since the original handoff.

---

### Completed and written — recorded 2026-09-03

*The previous handoff set this run up and then stopped; it never recorded the
outcome. All three rows finished.*

| Run | Required stages |
|---|---|
| `run-seo-test-row3-gemini-001` | READY → SUBMISSION_ARMED → SUBMITTED → ANSWER_STABLE → SOURCES_SETTLED → EXTRACTED → CAPTURED, all `COMPLETED` |
| `run-seo-test-row4-perplexity-001` | same, all `COMPLETED` |
| `run-seo-test-row5-chatgpt-001` | blocked at `ANSWER_STABLE` — the unsettled history baseline of §23 |
| `run-seo-test-row5-chatgpt-002` | same as rows 3 and 4, all `COMPLETED` after the fix |

Written to `output/user/main/seo test sheet - completed.xlsx` (`282073b1…`):
**20 cells** across H I J K L M N on rows 3, 4 and 5. Guards protected A B C E F G
with `expected_cells` on the date, platform, prompt-ID and prompt columns of every
written row. Column D was writable and deliberately left unwritten (Decision 12).

This is the first run in which a single workbook was taken from delivery shape to
a verified written copy across all three platforms — the rehearsal for §25.

---

## 23. ChatGPT history baseline was read before it settled

Row 5's first run submitted cleanly and then blocked:

```
durableConversationState: DURABLE_IDENTITY_AMBIGUOUS
durableIdentityReason: 10 new conversations appeared since submission
durableIdentityCandidates: 10
baselineUserTurnCount: 0 -> userTurnCountAfter: 1
```

Exactly one conversation had been created. The ChatGPT sidebar loads lazily, and
`historyBaseline` was a single read taken straight after navigation, so it
captured a partial list; every entry that arrived afterwards then looked "new"
in the post-submission difference. Reconciliation did the right thing with a bad
baseline and refused to attribute the answer.

`ChatGPTConversationCapability` now settles the history list before capturing it,
polling until the entry count stops changing. This cannot cause a wrong
attribution: settling only removes pre-existing conversations from the candidate
set, and an unsettled list still yields AMBIGUOUS, which stops the run rather
than guessing.

**This is the same defect class as the rest of the session** -- measuring a value
before the page finished producing it -- and the fifth adapter to need it. It
strengthens the case for the conformance suite.

### ChatGPT streaming selectors are now observed

The same run produced the evidence outstanding since the original handoff:

```
submitControl: #composer-submit-button   tier PRIMARY
attributes: data-testid=send-button, aria-label="Send prompt"
strategy: LOCATOR_CLICK   baseline 0 -> 1 user turn
```

`submit.button` is therefore confirmed live against the current ChatGPT DOM and
its `unconfirmed` provenance can be retired.

---

## 24. Sign-in detection: check by acting, not by reading a landing page

Screencast was reported SIGNED OUT three times against an account that was
signed in throughout. The session had been established through **Google SSO** on
the first seeding, so there was no password step to observe, and
`www.screencast.com` serves "Sign In" and "Create an Account" to signed-in
visitors as well. Reading that page produced a confident, wrong answer, and the
operator was asked to sign in twice for nothing.

`scripts/ensure-signed-in.mjs` implements the operator's rule:

1. Check a **verification page a signed-out visitor cannot reach**. If it
   resolves, the session exists and the browser closes immediately.
2. Otherwise click the sign-in control and check again -- an existing SSO
   session redirects straight through to the signed-in app.
3. Only if that still lands on a login form is the window **held open** for the
   operator, with no timeout.

Clicking a sign-in link is navigation. The script types no credential, submits
no login form, and touches no OTP, CAPTCHA or consent control.

Verified 2026-08-31: both `screencast-profile` and `gemini-user-profile` are
detected at step 1 and close without operator involvement.

### The recurring mistake, stated plainly

Three separate times in this task the same error was made: **matching text in
page chrome instead of testing the actual condition.**

| Check | Wrong signal | Real discriminator |
|---|---|---|
| Screencast readiness | "Sign In" on the marketing page | reaching `app.screencast.com/myprofile` |
| Per-item share URL | `page.url()` after a click that never navigated | the item's own `/{id}` link |
| Item public visibility | "Sign In" in the page header | the image being served from `cdn.screencast.com` |

It is the same defect class as Gemini's `auth.login` matching a sign-out link,
and as every settle-before-you-measure bug in section 16. A check must test the
condition it claims to test.

### Adding a platform

`PLATFORMS` in the script needs a `verifyUrl` that a signed-out visitor cannot
reach, plus a title pattern or a selector observed live. ChatGPT and Perplexity
are deliberately absent: their signed-in markers have not been confirmed, and
guessing one is what caused this section.

---

---

## 25. The 30-row LLM brand mention benchmark — COMPLETE, 2026-08-31

*This session's largest piece of work, and the one that closes the pilot's hard
blocker. It ran between 20:28 and 23:56, after the previous handoff was written,
so it was undocumented until 2026-09-03.*

Run directory: `runs/user/llm-brand-2026-08-31/`.

The operator supplied the real production workbook —
`input/Task #35.3 _ LLM brand mention test - ChatGPT _ Gemini _ Perplexity.xlsx`
(`15b56686…`), sheet `LLM brand mention test`. **10 prompts × 3 platforms = 30
rows**, rows 2–31, one platform per row.

### Coverage: complete

| Platform | Rows | Screenshots | Durable URLs |
|---|---|---|---|
| ChatGPT | 10 | 10 | 10 |
| Gemini | 10 | 10 | 10 |
| Perplexity | 10 | 10 | 10 |

Every one of the 30 row records in `rows/rowNN-<platform>-<PID>.json` carries
`answerText`, `screenshot`, `durableUrl`, `urls`, `citations_rendered` and the
observed model/mode. `classification.json` reports **30 / 30 `CLASSIFIED`**.

Recovery worked where it was needed: `checkpoint.jsonl` records row 25
(Perplexity, P8) as `COMPLETED` with the note *"recovered from existing
conversation; not resubmitted"* — the exactly-once contract held under recovery
at production scale, which is the property the whole design exists to protect.

### Screencast upload — blocker 4.1 is CLOSED

Section 4.1 called this a HARD BLOCKER: `elementHandle.setInputFiles` returned
`Protocol error (DOM.setFileInputFiles): "Not allowed"` under Playwright MCP's
browser-extension mode, and four approaches failed. The pilot's own diagnosis was
correct — **a persistent context lifts it.**

`scripts/upload-screencast-evidence.mjs` uploaded all 30 screenshots to the
`seo-test` folder and resolved a durable share URL for each.
`share-urls.json` holds **30 / 30**, keyed by row:

```
"2": "https://app.screencast.com/0W67NUMpdw1EY"
```

`artifacts/screencast-upload-results.json` holds 9 entries, all `SHARE_URL` —
those are the ChatGPT **v2 recaptures**, re-uploaded after the recapture pass, not
the whole batch. `upload-manifest.json` (30 entries) is the full manifest;
`upload-manifest-v2.json` (9) and `share-urls-original.json` are the recapture
pair. Do not read the 9 as the batch total.

### Competitor extraction — a step no earlier phase had

`competitors-proposed.json` and `competitors.json` add a stage the pilot and
Phases 6–7 never modelled: pulling the *competing* studios out of each answer for
column L. Proposed candidates carry `requires_judgment: true` and a domain plus
display name and URLs, e.g. `allbiz.ca`, `colourgenics.com` — the proposal is
mechanical, the promotion to `competitors.json` is reviewed. Thirty rows are
represented.

### The write

`output/user/LLM brand mention test - RESULTS 2026-08-31.xlsx`, sha256
`f42626cb…`. **128 cell updates** from `write-plan.json`, in one transaction.

| Column | Content |
|---|---|
| B | Run date, `2026-08-31` |
| J | Cited, `Y` / `N` |
| K | Target URL when cited |
| L | Competitor studios, newline-separated, in rendered order |
| M | Screencast share URL — the durable evidence link |

Guards on the plan:

```
protected_columns: A C E F G
allowed_columns:   B J K L M
header_row:        1
expected_cells:    C and G on every written row (platform + prompt)
```

`expected_cells` is the staleness precondition: every row's platform and prompt
cell had to still read what it read at approval time, or the write is refused
before anything is touched. Column D is absent from the updates despite being
writable — Decision 12, no model is recorded.

### What this run does not have

- **No `runs/user/main`-style per-stage RunPlan records.** The batch was driven by
  `scripts/run-benchmark-batch.mjs` with its own `plan.json` and `checkpoint.jsonl`
  rather than through the supervised `ExecutionOrchestrator` stage machine. It is
  the same safety properties reimplemented in a script, not the same code path.
  **Reconciling the batch runner with the orchestrator is unfinished
  architectural work** — see §27.
- **No `WRITTEN` / `VERIFIED` stage events** in the orchestrator sense; the write
  went through the workbook plan path directly.
- `gemini-reextraction.json` and `chatgpt-recapture.json` record two corrective
  passes over already-captured rows. Both are re-reads of stored state, not
  resubmissions.

---

## 26. The recurring defect pattern, and what to do about it

Stated in §18 and reinforced by every section after it. Six defects across two
sessions were **one** defect:

| Defect | Adapter that had the fix | Adapters that did not |
|---|---|---|
| `role()` ignoring implicit ARIA roles | ChatGPT, Gemini | Perplexity (§18) |
| Completion polls not paced | ChatGPT | Perplexity (§18) |
| Failing paths discarding evidence | none initially | all three (§16, §18) |
| Re-polling an unknowable reading | none | Gemini, Perplexity (§16) |
| Settle before you measure | none | Gemini submit control, ChatGPT history (§16, §23) |
| Selector matching page chrome instead of the condition | none | Gemini auth, Screencast (§14, §24) |

The adapters share interfaces but not these behaviours, and unit fakes hide the
difference — a fake that returns a clean `role` string cannot expose a bridge that
reads only the explicit attribute.

**The fix is a conformance suite**: one set of expectations executed against all
three DOM bridges, asserting the behaviours rather than the shapes — implicit
roles resolve, polls are paced, failure paths persist an artifact, an unknowable
reading is re-polled, a value is settled before it is measured. This is the single
highest-value piece of remaining work. It is outstanding item 2 in Part I.

---

## 27. Known drift in the repo and its tooling

Recorded 2026-09-03 while consolidating this document.

1. **`scripts/phase7-preflight-gate.mjs` gives stale advice.** Detailed as
   outstanding item 1 in Part I. The gate logic is sound; the prose it prints is
   two sessions out of date and its workbook check is pinned to `pilot1.xlsx`.

2. **Two run paths exist for the same job.** `ExecutionOrchestrator` with its
   stage machine, audit chain and RunPlan records (`runs/user/main/`), and
   `scripts/run-benchmark-batch.mjs` with `plan.json` + `checkpoint.jsonl`
   (`runs/user/llm-brand-2026-08-31/`). The batch runner is what actually produced
   the 30-row deliverable. Either it should be folded into the orchestrator or the
   orchestrator should be documented as the supervised single-row path and the
   batch runner as the production path — but the current silence about which is
   canonical is a trap for the next session.

3. **`scripts/observe-chatgpt-readiness.mjs` cited a section that never existed**
   ("HANDOFF-2026-08-27.md section 8"). The free-tier fact it relies on lives in
   `docs/DECISIONS.md` Decision 7. Reference repointed on 2026-09-03 as part of
   this consolidation.

4. **The pilot PNGs in section 8 no longer exist on disk.** `pilot_chatgpt_full.png`,
   `pilot_gemini_full.png` and `pilot_perplexity_full.png` were deleted along with
   the debris section 8 lists as safe to delete. The measurements quoted from them
   throughout Part II remain the record; the images are gone. Current evidence
   lives under `runs/`, `artifacts/` and the Screencast share URLs in column M.

5. **`~90 .mjs` operational scripts have accumulated in `scripts/`** — diagnostics,
   probes, one-shot writers, batch drivers. They are the working memory of five
   sessions and they are unlinted (outstanding item 3). Several are single-use and
   could be retired; `diagnose-*.mjs` in particular is a family whose findings are
   already captured in this document.

---

## 28. Next steps, in order

1. **Commit.** Nothing since 2026-08-26 is in git, including this handoff. Branch
   and commit before any further work.
2. **Repair the preflight gate's advisory** so it describes the current state, and
   make its workbook check take the fingerprint of the workbook actually being run
   rather than the pilot's.
3. **Build the adapter conformance suite** (§26). It is the difference between
   finding the seventh instance of this defect class in review and finding it in a
   live run.
4. **Decide and document the canonical run path** — orchestrator or batch runner
   (§27 item 2).
5. **Confirm Gemini's citation-absence selectors** with one read-only pass, so
   column J on Gemini rows rests on a confirmed reading rather than a checked-by-eye
   one.
6. **Observe `generation.stop`** on the next approved ChatGPT execution to retire
   the last `unconfirmed` streaming selector.
7. **Give `scripts/` an eslint env** and clear the 332 errors, or exclude it
   explicitly so `npm run lint` means something again.
8. Optional but valuable: make something read `health` / `readiness`, or delete the
   fields. A recorded signal nothing gates on is worse than no signal.

---

# Part IV — Remote MCP application, 2026-09-03 → 2026-09-04

> Four approved phases turned the local automation into a remotely callable
> application. Claude asks the application to run a benchmark; the application
> decides whether that is allowed and does the browser work itself. Claude never
> drives a browser, and generic Playwright MCP and Claude-in-Chrome are excluded
> by architecture rather than by policy.

## 29. Phase 1 — the unified application service

Everything a transport can do now goes through one place:
`SeoAutomationService`. Eleven operations — upload, inspect, plan, approve,
readiness, pilot, pilot approval, batch, resume, status, download.

**New:** `workspace-context.ts` resolves every repository **from a `Principal`**,
so a call physically cannot address another tenant; `workbook-repository.ts`
(format allowlist, size cap, opaque ID, fingerprint); `output-repository.ts`
(user → workspace → job → output); `pilot-approval-repository.ts` (the second
gate, which the single-approval RunPlan model could not express);
`platform-execution-policy.ts` (model, mode and profile are operator policy, not
caller input); `domain/principal.ts`, `domain/jobs.ts`.

**A remote caller cannot express a path at all.** An uploaded workbook is stored
as `workbook.xlsx` under a server-generated UUID; the client's filename survives
only as sanitized display metadata. That is stronger than validating a supplied
path.

**A latent trap found while wiring the planner.** `inspect_workbook.py` hashes
the *raw* prompt cell but reports the *stripped* text, so a whitespace-padded
cell yields two different digests — and the digest decides the execution key,
i.e. whether a row is "the same work" as a previous run. Rather than pick one,
the service excludes the row as `PROMPT_DIGEST_DISAGREEMENT`.

Two additive changes to existing code, both defaulting to prior behaviour:
`WorkbookRowPlanner` gained `requiredStages` and a per-platform `modelPolicy`
(it hardcoded ten stages and could not express the free-tier policy, so every
plan would have blocked on readiness); `RunPlanRepository` gained `loadDraft`.

## 30. Phase 2 — the post-capture pipeline

Before this, **every adapter stopped at CAPTURED**. Classification, Screencast
upload and the workbook write were done by scripts outside the orchestrator
(§25), so a plan built by the row planner would run to CAPTURED and then hit each
adapter's `default:` branch. That is now closed.

`CompositeStageExecutor` routes: READY→CAPTURED to the untouched platform
adapter, and CLASSIFIED, UPLOADED, SHARE_URL, WRITTEN, VERIFIED to new
application-layer executors. `StageExecutionContext` gained `priorArtifacts`, and
`findExecutionArtifact` enforces three things at once — same run, same execution
key, intact digest — because reading the wrong evidence produces a confident,
wrong, *written* result.

**Canonical stage order was preserved, against the phase brief.** The brief said
`CAPTURED → CLASSIFIED`; `EXECUTION_STAGES` has ordered them
`EXTRACTED → CLASSIFIED → CAPTURED` since the state machine was written, and
`planExecutionStages` refuses anything else. Reordering would have broken
checkpoint replay. Nothing is lost: classification depends on the extraction
artifact, not the capture.

The **Screencast adapter** was lifted out of `upload-screencast-evidence.mjs`
into `src/browser/adapters/screencast/`, keeping its hard-won rules: the item
address comes from the anchor's `href`, never `page.url()`; two matches are an
ambiguity, not a tie to break; authentication is proven by reaching the library,
never by reading a landing page. Upload identity is
`sha256(client, workspace, plan, executionKey, captureSha256)` and the file is
uploaded under that name, so a retry finds its own earlier upload.

**VERIFIED registers the output only after read-back passes.** An unverified copy
is never registered and therefore cannot be downloaded.

### 30a. Closure pass

**A production `ProviderJudgmentSource`.** `classify_citations.py` marks every
cited domain `requires_judgment` by design, so score, position and competitors
were unwritable. `DeterministicProviderJudgmentSource` resolves that by
*evidence*, not opinion: names come from the classifier's anchor text plus the
operator's approved target names, and **presence and order are measured** from
that execution's own answer text — the same rule the accepted
`classify-and-write-pilot-scores.mjs` used. A cited domain never named in the
answer is dropped (it was a source, not a provider); an incomplete candidate
list, colliding names, or a target cited but not named return review.

**Screencast became typed runtime configuration** — enabled, profile,
verification URL, folder URL and identity, allowed hosts, privacy policy,
timeout, size cap — validated for https, allowed host, hostname shape and unsafe
profile id. **Task scopes** (`FULL`, `SCREENSHOT_ONLY`, `CITATION_ONLY`,
`CITATION_AND_URLS`) now decide required stages and outputs, and readiness blocks
a scope whose dependencies are unconfigured **before a browser opens** — a run
that discovers at UPLOADED that Screencast was never configured has already spent
a prompt that must never be resubmitted.

`createExecutionRuntime(...)` is the composition boundary the worker calls. A
fake claimed job reaches VERIFIED through it, produces score 3 / position 2 from
the deterministic source, and a resume re-enters zero platform stages.

## 31. Live Screencast validation — and a blocking privacy finding

Run 2026-09-03 with explicit approval. **Blocker 4.1 is closed**: a persistent
context lifts `setInputFiles`, exactly as the pilot predicted.

Two defects only a real browser could expose, both fixed:

1. **`page.evaluate` was passed a source string.** Playwright evaluates a string
   as an *expression*, so a function-shaped string returned the function rather
   than calling it and the result came back `undefined`. The unit fake bypasses
   Playwright entirely, so nothing below the DOM bridge could have caught it —
   the §26 pattern again.
2. **The smoke command violated the adapter's own contract**, passing the source
   path while searching for the smoke name. Screencast names an item after its
   file, so the item landed as `chatgpt_user_run_fullpage.png` and was never
   found. It now stages a copy under the unique name, as production does.

### The gate

An anonymous check — fresh context, no cookies, no sign-in, content-based —
found the uploaded item **`PUBLICLY_ACCESSIBLE`**: HTTP 200, no auth redirect,
`cdn.screencast.com` serving the image, rendered at 1400×2630.

**`PRIVACY_POLICY_MISMATCH` against the configured `ACCOUNT_ONLY`. The deployment
gate is BLOCKED.** This is not a code defect — the adapter records the expected
policy and never sets sharing; the mismatch is with the `seo-test` folder's own
configuration.

**Consequence still open:** the nine batch evidence uploads in that same folder,
whose share URLs are written into column M of the delivered results workbook, are
almost certainly reachable the same way. Those are full-page ChatGPT captures.
Two items remain in the folder and were deliberately not deleted:
`/UfYswng9nQ6FS` (misnamed, from the first attempt) and `/yp4xMOh4s6n36`
(the correct smoke artifact).

## 32. Phase 3 — the local MCP transport

`src/transport/mcp/` exposes the eleven operations over Streamable HTTP on
**`http://127.0.0.1:3000/mcp`**, using `@modelcontextprotocol/sdk` 1.30 and zod.
It holds no selector, no navigation and no workbook rule: it validates, delegates
to one service method, sanitizes, and maps failures.

There is no `browser_click`, `browser_navigate`, `browser_evaluate`, `run_shell`,
`read_file`, `write_file`, `select_profile_path` or `execute_script` — never
defined, not filtered.

**Identity fails closed three times over.** `DevelopmentLocalPrincipalResolver`
takes no arguments, so nothing a caller sends can influence tenancy; config load
refuses a development identity with a non-loopback host; construction refuses it;
and `startMcpServer` refuses again at the moment a socket would open.

`response-sanitizer.ts` is an independent second barrier that **throws rather
than redacts** on a forbidden key or absolute path — a leak reaching it means the
producing layer has a defect worth seeing.

**Three defects the protocol tests caught that unit tests could not:**

1. A single stateless transport cannot serve more than one request — switched to
   the SDK's per-request server/transport pattern.
2. `http.close()` never completed with a client connected; shutdown now drops
   idle sockets and force-closes after a bounded grace period.
3. **Passing `.shape` instead of the schema made the SDK *strip* unknown fields**
   rather than reject them, so `.strict()` was not enforced end to end and
   `additionalProperties: false` was not advertised. The unit tests called
   `invokeTool` directly and passed throughout.

## 33. Phase 4 — durable queue and worker

The MCP process accepts work; a separate worker performs it. They share one
SQLite database and one storage root, and **no browser job runs inside an MCP
request**.

**`node:sqlite`**, not `better-sqlite3`: no native build toolchain on Windows, a
synchronous API matching the existing repositories, and no separate server.
Verified here — WAL on file databases, `busy_timeout`, and `BEGIN IMMEDIATE` plus
a conditional `UPDATE` giving an atomic claim across two independent connections.
Cost, documented: it was flag-gated before Node 23.4, so the loader fails closed
with an actionable message.

One execution runs globally, enforced in the database rather than an in-process
flag. **`WAITING_FOR_OPERATOR` releases the slot** by default — a job blocked on a
human can wait indefinitely and would otherwise stall the queue.

**Crash recovery never returns a job to QUEUED.** A worker may die in the moment
between the browser submitting a prompt and the checkpoint being written, and an
absent checkpoint never proves the browser did nothing. An abandoned claim
becomes `REVIEW_REQUIRED` with a recovery reason; a human or an explicit resume
decides. Tested at SUBMISSION_ARMED, SUBMITTED, CAPTURED, UPLOADED and WRITTEN.
Recovery is *metadata*, not a ninth state: the eight states are the caller-visible
contract, and "recovered" is why a job is in review, not a different thing to be.

One state-machine gap was closed: `STARTING → REVIEW_REQUIRED` was forbidden, but
validation happens while starting — a changed plan or a missing pilot approval is
found there, before anything executes.

**Canonical Python tooling moved to `tools/workbook/`.** The runtime no longer
depends on the skill packaging directory; the skill's script paths are thin
`runpy` wrappers delegating there. Compatibility proven both ways: 118/118
through the wrappers, and 118/118 against the canonical files directly.

## 34. What Phase 5 needs

1. **Real authentication** replacing `DevelopmentLocalPrincipalResolver`, with
   hashed token storage, and OAuth if claude.ai connectors are the target client.
2. **Public HTTPS or a tunnel**, and lifting the non-loopback binding refusal
   that currently and deliberately blocks it.
3. **Windows service installation** for both processes.
4. A `cancel_job` MCP tool, if cancellation should be reachable remotely.
5. **`resume_run` has no worker-side end-to-end test.** The run-identity reuse is
   unit-tested; a resume through a claimed job is not.
6. **The Screencast privacy gate (§31) must be resolved before any deployment.**

---

## 35. Phase 5A — production authentication and deployment readiness, 2026-09-04

> Items 1, 2 and 3 of §34 are now built but **not deployed**. No public endpoint,
> DNS record, tunnel, cloud resource or external account was created, no browser
> opened, no prompt submitted and no workbook mutated. Item 4 (`cancel_job`)
> and item 5 (`resume_run` worker test) remain open; item 6 remains the blocker.

**Read first:** `docs/AUTH_DECISION_RECORD.md`, then
`docs/PRODUCTION_DEPLOYMENT.md`, then `deploy/windows/README.md`.

### The decision, in one line

The application is an **OAuth 2.1 resource server and nothing else**. It
validates tokens somebody else issued; it does not become an authorization
server, hold a password, or mint a credential. An external OAuth/OIDC provider is
now a **required external dependency**, and naming it is the operator decision
Phase 5B is blocked on.

The decision record was written *before* any authentication code changed, from
the current MCP specification (`2026-07-28`), the installed SDK (1.30.0, read
directly) and Claude's own connector documentation — not from an older example.
Two revisions of drift were avoided that way: RFC 9728 Protected Resource
Metadata has been mandatory since `2025-06-18`, and `2026-07-28` deprecated
Dynamic Client Registration in favour of Client ID Metadata Documents.

### What is new

| Area | Where |
|---|---|
| Resource-server HTTP behaviour | `src/transport/mcp/oauth/` — token verifier, PRM, challenges, forwarded headers |
| Identity resolution | `ProductionOAuthPrincipalResolver` in `principal-resolver.ts` |
| Durable authorization mapping | `auth_principals`, queue schema **v2**; `src/persistence/auth-principal-store.ts` |
| Scope vocabulary | `seo:inspect|plan|approve|execute|status|download|admin`, replacing `workbook:*`/`plan:*`/`run:*`/`output:*` |
| Per-tool scopes | `src/transport/mcp/tool-scopes.ts`, enforced in two independent places |
| Rate and queue ceilings | `src/transport/mcp/rate-limiter.ts`, plus `assertQueueCapacity` in the service |
| Secrets | `src/config/secret-resolution.ts` — `${env:NAME}`, or a file outside the repo |
| Deployment gate | `src/application/deployment-preflight.ts`, `npm run deploy:preflight` |
| Provisioning CLI | `npm run auth:user:add|disable|enable|list` |
| Windows startup | `deploy/windows/` — dry-run scripts, nothing installed |

### Three things worth remembering

1. **The token stops at the verifier.** It is not stored, logged, audited, placed
   on a `Principal`, or passed to any adapter — no downstream parameter could
   carry one. That is the cheapest possible guarantee against the specification's
   token-passthrough prohibition.

2. **A valid token is authentication, not authorization.** An unmapped
   `(issuer, subject)` gets FORBIDDEN and **creates nothing** — no workspace, no
   directory, no row. Tenancy comes only from the mapping table, never from a
   claim; effective scopes are the intersection of what the token carries and
   what the mapping grants, so neither side can widen the other.

3. **The preflight creates nothing, and that is the point.** An earlier draft
   migrated the queue database and `mkdir`-ed the storage root, which meant it
   would have reported GO for a mistyped `workspaceDir` — it silently created
   `D:\Seo-playwright` beside the real `D:\WDS\Seo-playwright` on its first
   run. It now refuses a storage root that does not exist and never migrates
   anything. Same defect class as §26: a check that does not test the condition
   it claims to test.

### The worker cannot be a Windows service

Services run in Session 0, which has no interactive desktop, and the worker
drives **headed** Chrome against **manually authenticated** profiles. The MCP
process (no browser) is a service; the worker is a Task Scheduler task with
`LogonType = Interactive`, running as the account whose profiles were
authenticated by hand. **The machine therefore needs a logged-on session** — a
locked screen is fine, a signed-out machine is not. Documented in
`deploy/windows/README.md`.

### Validation, 2026-09-04

| Check | Result |
|---|---|
| Typecheck | PASS |
| Unit tests | **524 / 524** (445 → 524; 79 new) |
| MCP protocol integration | 12 / 12 |
| SQLite, worker, execution runtime | 37 / 37 |
| Python skill tests | 118 / 118 |
| Lint, `src/` and `tests/` | 0 errors |
| Prettier | clean across `src`, `tests`, `config`, `docs`, `deploy` |
| Preflight, incomplete configuration | **NO-GO**, sanitized, nothing created |

`npm run lint` over the whole repo is still **332 errors in `scripts/`** —
unchanged, Part I outstanding item 4.

### Blocked on the operator

`docs/AUTH_DECISION_RECORD.md` §12 lists eight decisions. Phase 5B cannot begin
without A–E: the authorization server, the canonical public resource URI, the
audience value, the list of authorized subjects, and the reverse proxy or tunnel.
---

# Part V — Deployment, 2026-09-05 → 

> Phase 5A was approved on 2026-09-05 and Phase 5B began as a staged, guided
> deployment. Two things then changed its shape: the project went under version
> control for the first time since 2026-08-26 (§36), and the operator chose to
> defer per-user OAuth in favour of a shared static token (§37). A third then
> changed it again: Claude Code access was disabled by the operator's Claude
> organization, so the loopback bring-up was rebuilt to need no Claude client at
> all (§39). The protocol surface is validated; model-driven invocation is not.

## 36. Source control — the project is committed and pushed

`feature/remote-mcp-deployment`, branched from `59dd79f`. **Pushed 2026-09-07**,
upstream set; `main` untouched at `59dd79f`.

| Commit | What |
|---|---|
| `805f3d5` | `chore:` stop tracking operator evidence, client workbooks and run artifacts |
| `7787122` | `feat:` remote MCP application with production OAuth resource server (Phases 1–5A, 237 changes) |
| `2fa044b` | `feat:` add a STATIC_BEARER authentication mode alongside OAuth |
| `b69d246` | `docs:` record Phase 5B in the handoff |

Before the push, the working tree was scanned for tracked `.env` files, key
material and high-entropy credential literals. None were found. The concern in
outstanding item 2 is unchanged: it is about what `59dd79f` **already**
contained, and pushing this branch adds nothing to it.

### What the pre-commit review found

The review was supposed to be a formality. It was not.

**Sensitive files were already tracked, and already pushed.** `input/pilot1.xlsx`
— a client workbook — and seven full-page PNGs of authenticated ChatGPT, Gemini
and Perplexity sessions were in `59dd79f`, which was already on
`github.com/MrJash/seo-automation`. Untracking them removes them from the working
tree, **not from history**.

**Operator decisions, 2026-09-05:** the repository is **private**; the history is
being left as it is; the operator's name and email were redacted from §2.

`.gitignore` gained `input/*` (with an `!input/.gitkeep` placeholder),
root-level `/*.xlsx|xlsm|csv`, `secrets*.json`, `*.pem|key|p12|pfx`,
`*.db|sqlite` and the WAL sidecars. It was generalised again later —
`config/runtime.*.json` ignored *except* the `.example` templates — because the
first version was a list and the list was already wrong: a
`runtime.static-bearer.json` written beside the example would have been
committed, and it names a live hostname.

**One finding was mine.** `tests/auth-provisioning.test.ts` used the operator's
real address as a fixture in the test asserting that emails are refused as
identifiers. Replaced with `operator@example.invalid`. A test that asserts real
addresses are rejected has no reason to contain one.

### Still open, low severity

- `scripts/upload-screencast-evidence.mjs:49` carries a machine-specific
  `C:/Users/<user>/AppData/Local/Temp/...` fallback path. Harmless in a private
  repo, but it is debris and it breaks on any other machine.
- `scripts/upload-screencast-evidence.mjs:61` and `scripts/write-seo-test-sheet.mjs:70`
  hardcode a real Screencast share URL. Relevant to §31; the policy has since
  moved to `PUBLIC_LINK`, which changes the calculus but not the tidiness.

---

## 37. Phase 5B amendment — a third authentication mode

The operator's initial Phase 5B architecture was Auth0 plus per-user OAuth.
Partway through the Auth0 setup guide they changed direction: **per-user
identities are not needed for the initial deployment.** Rather than remove the
completed OAuth work, a third mode was added beside it.

```text
DEVELOPMENT_LOCAL   loopback only, fixed unauthenticated identity
STATIC_BEARER       one shared token, one shared principal, no discovery
OAUTH               per-user identities against an external provider
```

**Exactly one is ever active.** The loader *counts* the selected modes rather
than testing pairs, so a fourth mode added later cannot leave a combination
unchecked. None, or more than one, is refused.

**Nothing in OAuth was removed or weakened.** JWT validation, Protected Resource
Metadata, `AuthPrincipalStore`, per-user workspaces, scope enforcement and all 37
OAuth tests are intact and green. Switching modes is a configuration change.

### What makes the static mode safe rather than merely simple

- **There is no configuration field a raw token could occupy.** Only
  `tokenDigest`, constrained to 64 lowercase hex characters. A configuration
  carrying a token fails to validate rather than quietly working — a stronger
  guarantee than a rule saying not to.
- `npm run token:generate` produces 256 bits from the OS random source, prints
  the token **once**, and stores only its SHA-256 digest. Nothing can print it
  again. The digest does not authenticate, and a test proves it.
- Verification hashes the presented value and compares digests with
  `timingSafeEqual`. **Both** the current and the previous digest are always
  evaluated, so timing does not reveal whether a rotation overlap is open.
- Rotation invalidates the retired token immediately unless `--overlap-minutes`
  asks for a bounded window, capped at seven days. Configuration *requires*
  `previousTokenExpiresAt` alongside `previousTokenDigest`: an overlap without an
  end is not an overlap, it is two live tokens.
- A retired token presented after its window is **not distinguished from a wrong
  one**. Saying "that has expired" confirms to an attacker that the value they
  hold was once real.
- **No OAuth discovery is advertised.** There is no authorization server to point
  a client at, so the well-known paths return 404 and the challenge is
  `WWW-Authenticate: Bearer realm="SEO Automation MCP"`.

### The cost, documented everywhere it can be

**Every holder of the token is the same Principal and they are indistinguishable
in audit records.** The startup banner says so on every start, the deployment
preflight says so, and `docs/AUTH_MODES.md` says so. Acceptable for a handful of
trusted operators; unacceptable the moment it stops being one.

### Client compatibility — a correction worth keeping

The amendment brief asserted that Claude.ai "does not have a documented arbitrary
static-header input". **It does**, and the detail matters:

- The Add-custom-connector dialog has a **Request headers** section; set
  Authentication to **None** and put the credential there.
- `authorization` is explicitly one of the standard header names every connector
  may use — no Anthropic approval needed for that name.
- The value is sent verbatim, so it must be `Bearer <token>`, space included.

**But** it is in **beta, gated per organization**, and the section is simply
absent for accounts without access. Authentication settings also cannot be edited
after a connector is added. So the brief's *conclusion* stands even though its
premise did not: **do not describe this deployment as Claude.ai-compatible until
the dialog has been seen in the actual account.** Claude Code supports the header
outright and is the first client to connect.

### One defect, found by a test

`StaticBearerPrincipalResolver.resolve` threw synchronously from a method
declared to return a `Promise`, so the rejection escaped any caller not inside an
`await` within a try block. Made `async` — which is why that method carries a
documented `require-await` disable: the keyword *is* the behaviour.

---

## 38. Local static-bearer bring-up — steps 1–7 done, see §39

> **Superseded in part.** This section was written on 2026-09-05 while step 3 was
> still the operator's to take. Steps 3 to 7 have since been completed and the
> plan changed shape: Claude Code is no longer available, so step 6 was replaced.
> Read §39 for the current state; the reasoning below still stands.

**Goal:** prove locally that Claude Code → loopback MCP with static bearer →
durable SQLite queue → application operations works, **without Auth0 and without
VS Code in the runtime**. No tunnel, no DNS, no public endpoint, no browser, no
prompt submission.

### Done

**Step 1 — baseline verified.** Branch correct, commit `2fa044b` at HEAD, working
tree clean, no sensitive types tracked, nothing pushed.

**Step 2 — local configuration created.** `config/runtime.static-bearer.json`,
**invisible to git** (matched by `config/runtime.*.json`). Binds `127.0.0.1:3000`
only; durable SQLite at `runs/queue.db`; shared Principal `shared-operator` in
**`user`/`main`** — the tenant that owns the four authenticated profiles; all six
scopes; no development identity; no `auth` section; Screencast `PUBLIC_LINK`.
`tokenDigest` is a `${env:...}` reference.

Two choices recorded so they are not re-litigated:

- **`resourceUri: https://seo-mcp.invalid/mcp`.** Configuration requires an HTTPS
  canonical URI and there is no hostname yet. `.invalid` is the RFC 2606 reserved
  TLD that can never resolve, so the placeholder cannot accidentally address
  anything real. Replace it when the hostname is chosen.
- **`allowedHosts` includes `127.0.0.1` and `localhost`** so the loopback
  bring-up passes the Host check. **Remove them before going public.**

Verified: the config **fails closed** without the secret, with an actionable
message rather than an empty-string default.

### The pause point

**Step 3 is the operator's.** The token must be generated by them, saved to a
password manager, and never pasted into a chat transcript.

```powershell
cd D:\WDS\Seo-playwright
New-Item -ItemType Directory -Force -Path "C:\ProgramData\SeoAutomation" | Out-Null
npm run token:generate -- --secrets-file "C:\ProgramData\SeoAutomation\secrets.json"
```

Fallback if that needs elevation: a directory under `$env:LOCALAPPDATA`.
**`ProgramData` is the better long-term choice** — a dedicated service account
can be granted read there, and cannot read a file under the interactive user's
`LocalAppData`. If the fallback was used, the file must move before the MCP
process runs as a service.

Argument passing through the npm script was verified with two deliberate
failures: a relative path, and a path inside the repository. Both refused,
nothing created.

### Remaining steps

| # | Step | Note |
|---|---|---|
| 4 | Start the MCP service on loopback | verify 401 / wrong-token 401 / query-string 400 / correct token 200; eleven tools; well-known paths 404; no CDP port |
| 5 | `worker:once` against the same database | claims zero jobs, exits clean, no browser, no lease left behind |
| 6 | Connect Claude Code | `claude mcp add --transport http --scope user --header "Authorization: Bearer <TOKEN>" seo-automation http://127.0.0.1:3000/mcp` — **never `--scope project`**, which writes the token into the repository |
| 7 | Read-only MCP validation | `check_readiness`, and `get_run_status` with a nonexistent job expecting a sanitized NOT_FOUND. Nothing that starts work |
| 8 | Claude.ai dialog inspection | UI only. Record `CLAUDE_AI_STATIC_HEADERS_AVAILABLE` or `..._UNAVAILABLE`. Do not add the connector |
| 9 | Evidence privacy inventory | local file inventory only, for manual visual review. No uploads, no deletions, no share URLs opened |
| 10 | Completion report | then stop |

The token must never be read into the chat transcript. Step 4's authentication
checks are to be run from a local shell that reads the protected secret file
directly.

### Blockers before public HTTPS deployment

1. **The evidence privacy review (§31) is still unattested**, and the policy has
   now moved to `PUBLIC_LINK`, which makes the manual visual review of the
   existing captures more important rather than less. The deployment preflight
   reports NO-GO until the operator attests it.
2. **No canonical public hostname has been chosen.** Under OAuth it is the token
   audience and the metadata `resource`; under static bearer it is still the
   `resourceUri` and the host allowlist. Changing it later changes identity.
3. **Claude.ai static-header availability is unverified** (step 8). If it is
   absent, OAuth/Auth0 is required for Claude.ai access and Stage 1 of the
   original Phase 5B plan resumes — the mode is complete and waiting.

---

## 39. Protocol validation without Claude Code — 2026-09-07

**Claude Code access is disabled by the operator's Claude organization.** The
MCP server is registered in `~/.claude.json` and the client resolves it, but no
model may call it. Step 6 of §38 — "connect Claude Code" — is therefore not a
step that can be taken, and the bring-up was rebuilt so that it does not need to
be.

### The distinction that governs this section

Two different things were being conflated under "does the MCP server work".

- **Protocol validation.** Does the endpoint speak Streamable HTTP correctly,
  advertise exactly the approved surface, refuse what it must refuse, and expose
  nothing dangerous? **This needs no model and no Claude client**, and it is now
  done.
- **Model-driven invocation.** Can a Claude client discover these tools, choose
  one, and drive a benchmark through them? **This remains untested**, and it is
  blocked by organization policy, not by anything in this repository.

Every claim below is of the first kind. Nothing here says a model has ever
called this server, because none has.

### What the operator verified first

TCP reachability on `127.0.0.1:3000`; the static bearer token digest matching;
an authenticated `tools/list` returning HTTP 200 with eleven tools; and Claude
Code recognising the `seo-automation` configuration while model access stayed
blocked by policy.

### The validator

`scripts/Validate-McpProtocol.ps1` — **97 checks**, run from PowerShell, exit 0
on a clean pass. Windows PowerShell 5.1 and PowerShell 7 both.

```powershell
cd D:\WDS\Seo-playwright
.\scripts\Validate-McpProtocol.ps1                      # defaults to 127.0.0.1:3000
.\scripts\Validate-McpProtocol.ps1 -ReportPath .\v.json  # optional sanitized report
```

| Group | Covers |
|---|---|
| A | Missing, malformed and wrong credentials; token in the query string; unrecognised Host; unsupported method; GET; both OAuth well-known paths |
| B | `initialize`, SSE framing, version negotiation, absence of a session id, the `initialized` notification, unsupported protocol version, bad `Accept`, malformed body |
| C | Exactly eleven tools; every name, title, description, annotation set and input schema compared field by field against the manifest |
| D | No browser, shell, filesystem or admin tool by name or by schema; the read-only set; four absent tools refused **at dispatch**, not merely absent from the listing |
| E | `check_readiness` and `get_run_status` only; unknown job is NOT_FOUND; an unknown argument is rejected rather than stripped; a path cannot stand in for an identifier |
| F | No response echoed the credential; no response carried a filesystem path |

**There is deliberately no `-Token` parameter.** A parameter would put the
credential in PowerShell history, in any session transcript and in the process
command line. The token is read with `Read-Host -AsSecureString`, converted
inside a `try`/`finally` that zeroes the unmanaged buffer, dropped when the run
ends, and never written anywhere. Every response body is checked for it, so a
server that reflected it back would fail rather than pass quietly.

**Nothing it does can change state.** Of the four read-only tools it calls only
two. `inspect_workbook` is read-only but runs the Python inspector;
`download_output` is read-only but returns workbook bytes. Neither belongs in a
check whose purpose is to prove that nothing happened. No browser is launched,
no worker runs, no SQLite row is written, and the only file it creates is the
report you ask for by name.

### The manifest, and why it is not just a hard-coded list

`scripts/mcp-surface-manifest.json` holds the expected surface. A list of
expectations maintained by hand drifts from the code, and a drifted list makes
the script report PASS against a surface nobody approved.

`tests/mcp-surface-manifest.test.ts` closes that: it starts a server, lists the
tools through a real MCP client, and asserts the manifest matches — names,
titles, descriptions, annotations and **deep equality on every advertised JSON
Schema**. It also asserts the recorded scopes match `TOOL_SCOPES`, that the
prohibited-field list is the one `PROHIBITED_INPUT_FIELDS` defends, that no
forbidden fragment matches an approved tool, and that no mutating tool has
leaked into the script's call list. Rename a tool or reword a description and
the unit suite fails, not the operator's run.

### One protocol gap was found, and it was real

**`GET /mcp` returned HTTP 200 and then held the connection open indefinitely.**

The transport is stateless by construction: `sessionIdGenerator` is undefined
and a fresh `McpServer` and transport are built per request. A GET therefore
opened a standalone SSE stream belonging to a transport no other request would
ever reach — **nothing could ever be written to it**. The SDK's session check is
disabled in stateless mode, so it did not catch this; `server.requestTimeout`
bounds request receipt, not an idle response, so nothing closed the stream. Held
open for more than 120 seconds under test.

Why every existing suite missed it: the protocol tests drive the SDK client, and
the SDK client only ever POSTs.

**Fixed** in `src/transport/mcp/server.ts`: a GET is answered `405` with
`Allow: POST`. The refusal is placed **after** authentication, so an anonymous
GET still receives `401` and learns nothing about which methods exist. The
specification permits 405 from a server that does not offer the stream, and for
a stateless endpoint it is the honest answer.

**Regression-tested** in `tests/mcp-transport-methods.test.ts` (16 new tests with
`tests/mcp-surface-manifest.test.ts`). Its request helper carries a deadline on
purpose: a test that merely awaited a request that never returns would hang,
which reads as a broken test run rather than a broken server.

**Negative-controlled.** The guard was removed from the built artifact and the
validator re-run: it failed on exactly the two GET checks with "connection held
open until timeout", then passed again once restored. A check that has never
been seen to fail has not been shown to work.

`DELETE /mcp` returns 200 in stateless mode. Harmless — there is no session to
delete — and left as it is.

### Two defects in the validator itself, both found by running it

- `notifications/initialized` was being sent **with** a JSON-RPC `id`, which
  makes it a request. The server answered it as one and the 202 that proves the
  notification path works never arrived.
- The filesystem-path sentinel matched the `p://` inside every `http://`, so the
  JSON Schema dialect URI that `tools/list` legitimately carries was reported as
  a disclosure. The drive-letter branch now requires a non-alphanumeric
  character before the letter.

The traversal probe deliberately **sends** a path and is answered with a message
quoting the value it refused, so that one request is exempt from the sentinel —
otherwise the script would report its own input as a server leak.

### Validation state

| Check | Result |
|---|---|
| `npm run test:unit` | **574 / 574** (558 → 574) |
| New suites | **16 / 16** |
| Live validator, disposable static-bearer server | **97 / 97**, exit 0 |
| **Live validator, operator's real `127.0.0.1:3000`** | **97 / 97**, exit 0 — operator-run, 2026-09-07 |
| Negative control, guard removed | fails exactly the 2 GET checks |
| Negative control, wrong token | 36 failures, exit 1, no crash |
| Lint `src/` and `tests/` · Prettier | 0 errors · clean |

### The real-server run — COMPLETE, 2026-09-07

**The operator ran `scripts/Validate-McpProtocol.ps1` against the real
`127.0.0.1:3000` static-bearer service and it passed 97 of 97 with exit code 0.
No token or digest was exposed.** The protocol surface of the deployed
configuration — not a stand-in — is validated, and it was validated with no
Claude client and no model anywhere in the path.

That closes the gap between the two runs. The earlier 97/97 was made against a
**disposable** static-bearer server on a spare port, with a throwaway token and a
temporary queue database, all deleted afterwards; it existed only because the
operator's token must never reach a chat transcript, so the real run was always
going to be theirs to make. Both runs now agree, which is the useful part: the
same checks pass against a synthetic instance and against the configuration that
would actually be deployed.

`runs/queue.db` was not opened, modified or timestamped by any of the
development work behind this section.

### What this does not close

- **Model-driven invocation is untested.** No Claude client has called this
  server. Organization policy blocks Claude Code; §37 records that the Claude.ai
  custom-connector header path is beta and org-gated, so it may be blocked too.
  If both are, the protocol surface is proven and unreachable, and that is a
  procurement question rather than an engineering one.
- **The three blockers in §38 stand unchanged.** The evidence privacy review is
  still unattested, no canonical public hostname has been chosen, and Claude.ai
  static-header availability is unverified. **Public HTTPS deployment has not
  begun and must not begin** until the first two are resolved and
  `allowedHosts` loses its loopback entries.

---

## 40. Functional MCP integration test — PREPARED, NOT RUN, and blocked

**Goal:** prove one request travels the whole path —
**MCP request → `SeoAutomationService` → durable SQLite queue → worker claim →
application dispatch** — with no browser, no prompt submission, no Screencast
upload, and no existing workbook, job, output, profile or checkpoint touched.

**Nothing below has been executed.** Two scripts were written and syntax-checked;
no workbook was generated, no tool was called, no job was queued.

### Reading the code first changed the plan

Two findings, both from the source rather than from a run.

#### Finding 1 — `start_pilot` cannot succeed at all on the current build

`SeoAutomationService.enqueue` calls `assertScopeDependenciesSatisfied()` before
anything reaches the queue. The task scope in both long-lived processes is
`FULL`, and `FULL` lists `TARGET_NAMES` among its dependencies — score and
position describe how an answer treated the target, so the target's approved
names are a hard dependency of that scope.

`targetDisplayNames` is empty, and cannot be anything else:
`src/transport/mcp/main.ts:219` and `src/worker/worker-lifecycle.ts:96` both call
`defaultPlatformExecutionPolicy(options.sheet)` with no options, and **neither
`taskScope` nor `targetDisplayNames` is reachable from `config/runtime.*.json`
at all.**

So `check_readiness` reports `TARGET_NAMES: TARGET_DISPLAY_NAMES_NOT_CONFIGURED`
and `ready: false` — observed live — and `start_pilot` throws
`SCOPE_DEPENDENCY_UNAVAILABLE` before writing a queue row.

This is the system failing closed exactly as designed, and it is the right
behaviour. It is recorded here because it means **the queue cannot be reached
through the MCP surface today**, so the test as specified cannot run.

#### Finding 2 — a queued job cannot be stood down

Suppose Finding 1 were cleared. `start_pilot` still would not execute anything
inline: it writes a `QUEUED` row and returns a job id, and only a worker claims
it. That separation is real and is worth keeping.

But it is the _only_ thing standing between a queued row and a browser.
`JobExecutionHandler.run` checks, in order: cancellation, plan load, workbook
fingerprint, plan hash, and for a batch the pilot approval — then calls
`runtime.execute`, which opens Chrome. **There is no readiness check at claim
time and no dry-run mode.** A `QUEUED` row is executable by the next worker that
claims it, for as long as it sits there.

The safe stop the handler already honours is cancellation:

> `Cancelled before execution began; no browser was opened.`

`SqliteJobQueue.requestCancellation` implements it, is transactional, refuses to
rewrite a terminal job, and records the request as an event. **It is reachable
from neither the MCP tool surface nor any CLI command.** It is, from the
operator's chair, unreachable code.

### Answer to the question that was asked

> _Can the current public MCP operation set prepare a pilot without starting
> browser execution, or does `start_pilot` combine queueing with execution
> eligibility in a way that requires a safer test-only method?_

**Preparing a pilot is safe and needs nothing new.** `upload_workbook`,
`inspect_workbook`, `create_run_plan`, `approve_run_plan` and `check_readiness`
open no browser, submit nothing and upload nothing. Two of them change stored
state — a workbook record and a plan record — but only in the workspace's own
stores. A pilot can be prepared right up to the point of queueing.

**`start_pilot` does combine queueing with execution eligibility**, in the sense
that matters: it does not execute, but it creates a row whose only remaining
precondition is that a worker runs. Nothing on the public surface can withdraw
that row.

**So yes, a safer test-only method is required** — for the second half of the
path, not the first.

### The recommendation

Expose cancellation as a **local CLI command**, not as an MCP tool.

```
npm run job:cancel -- --config <path> --job-id <id>
```

It mirrors what §37 and `tool-scopes.ts` already establish for provisioning:
administrative operations are local commands, so there is deliberately no token
that can perform them. It adds no remote capability, and it makes an existing,
already-transactional queue method reachable by the one person entitled to use
it. The alternative — a `--dispatch-only` worker mode — is worse: it invents a
code path that must never exist in production and that nothing else exercises.

**This has not been implemented.** It is a decision, and it is the operator's.

### The two-stage test

**Stage A — runnable today, proves the first half.**
MCP request → service → stored workbook → mapping report → draft plan →
approval → readiness. Ends at `check_readiness`, which is expected to report
`ready: false` for `TARGET_NAMES`; that is the correct answer and the stage's
last observation. Nothing is queued. **Proves nothing about the queue or the
worker.**

**Stage B — needs the cancel command, proves the second half.**
With the worker stopped: `start_pilot` → confirm one `QUEUED` row exists →
`job:cancel` → `npm run worker:once` → the worker claims the job, observes the
cancellation at the first boundary, transitions it to `CANCELLED` and exits.
`get_run_status` then reports `CANCELLED`. That is the whole chain, ending in a
designed terminal state, with no browser opened.

Stage B also needs Finding 1 cleared, which means deciding how a task scope and
its target names reach the two processes. Narrowing the scope to `CITATION_ONLY`
would drop both `TARGET_NAMES` and `SCREENCAST`, but scope is a benchmark
decision and not a test convenience, so it is recorded as a question rather than
taken.

### What was prepared

| File                          | Purpose                                                                                                                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `scripts/new_test_workbook.py` | Generates the minimal single-row workbook. Refuses to overwrite, refuses a path inside the repository, refuses a relative path. Target domain under `.invalid`; every record carries one run tag |
| `scripts/Invoke-McpTool.ps1`  | Calls one tool per invocation. Token read hidden, never a parameter. Three consent tiers: read-only needs no switch, prepare needs `-AllowPrepare`, the four execution-gate tools need `-AllowExecutionGate` |

Neither has been run. The consent tiers exist because the difference between
`inspect_workbook` and `start_pilot` should not be one arrow-up in a shell
history.

### Cleanup, identified but not performed

Everything the test would create carries the same run tag. Nothing pre-existing
appears below, and nothing is to be deleted until the operator says so.

| Record                       | Where                                          | Notes                                                                                                                    |
| ---------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Test workbook file           | the temp path given to `--out`                 | Outside the repository by construction                                                                                   |
| Stored workbook record       | `user/main` workbook store, tagged id          | Created by `upload_workbook`                                                                                             |
| Draft and approved plan      | `user/main` run-plan store, tagged id          | Created by `create_run_plan` / `approve_run_plan`                                                                        |
| Queue row (Stage B only)     | `runs/queue.db`, tagged idempotency key        | Terminal `CANCELLED`; a terminal job is immutable by design, so it is left as an audit record unless the operator decides otherwise |
| Audit entries                | `user/main` audit log                          | Append-only. **Not to be deleted** — removing the record of a test is worse than keeping it                               |

`runs/queue.db` is otherwise untouched, and no `input/`, `output/`, profile or
checkpoint record is read or written at any stage.

### Standing constraints, unchanged

Public HTTPS deployment has not begun and must not begin. The pilot execution
gate (`approve_pilot`) is not to be approved without explicit operator
instruction. No browser, no prompt submission, no Screencast upload.

---

## 41. Phase 5B closure — the scope travels on the plan, and a job can be stood down

Both findings in §40 are fixed. **Nothing was executed to verify them**: no
browser, no worker against the real queue, no prompt, no Screencast upload.
`runs/queue.db` was not opened; every test uses a temporary database under a
temporary workspace.

### Finding 1 — the defect, stated exactly

`SeoAutomationService.enqueue` calls `assertScopeDependenciesSatisfied()` before
a queue row is written. The `FULL` task scope depends on `TARGET_NAMES`, because
score and named position are derived by matching the target's names verbatim in
the answer. `targetDisplayNames` was always empty, and could not be anything
else: `src/transport/mcp/main.ts` and `src/worker/worker-lifecycle.ts` both
called `defaultPlatformExecutionPolicy(options.sheet)` with no options, and
neither `taskScope` nor `targetDisplayNames` was reachable from
`config/runtime.*.json`. Every `FULL` job was refused before it could be queued.

### The design decision

**The approved plan is the authority, not global configuration.** A single
global setting is the wrong shape for this: different workbooks benchmark
different brands, so the names a run scores against belong to that run.

`RunPlanScope` — `taskScope`, `targetHostname`, `targetDisplayNames`,
`requiredStages` — is now part of the plan, and therefore part of the hashed
projection. Four consequences follow, and each was the point:

1. **They are reviewed once.** `create_run_plan` accepts them, or derives one
   deterministically from the hostname, and returns them with the plan's scope
   dependencies so the reviewer sees what will be scored before approving.
2. **`approve_run_plan` freezes them.** They are inside the plan hash, so
   changing a name produces a different plan that the old approval does not
   cover. `verifyApprovedRunPlan` rejects a plan whose names were edited under a
   kept approval record.
3. **Nothing accepts them later.** `start_pilot`, `start_batch`, `resume_run`
   and the worker all read the plan. There is no field on any of them to supply
   a name, so a run cannot be rescored after a human approved it.
4. **The worker rebuilds its policy from the plan.** `planExecutionPolicy(plan)`
   derives scope, names, stages, sheet, profile, model and mode from the
   immutable plan and its executions. `defaultPlatformExecutionPolicy` is no
   longer on any execution path.

**Runtime configuration was not given defaults.** Permitted by the brief "only
if necessary", and it is not: the caller can supply the names and the plan
records them. Adding a global default would have re-created a second source of
truth for the value whose single source of truth is the point of this change.

### Deriving a name without guessing

Absent supplied names, exactly one is derived from the hostname — and only when
that is not a guess. A hyphenated label could be several words; more than two
labels cannot be split into name and suffix without a public suffix list. Both
are refused with `TARGET_NAMES_AMBIGUOUS`, which says to supply them explicitly.

The reason is worth keeping: a wrong name does not produce a missing score. It
produces a confident zero on every row, which reads as a measured result. For
the same reason a scope that depends on `TARGET_NAMES` cannot be drafted with an
empty list at all — the refusal is at validation, so such a plan can never be
approved rather than being approved and then refused at every queue attempt.

### The worker's last gate

`JobExecutionHandler` now checks scope dependencies **after** cancellation, plan
load, workbook fingerprint and plan hash, and **before** `runtime.execute`. It
reads the plan's own frozen scope, so it can actually answer the question; the
old process-wide policy could not.

The handler checks every dependency declared by that scope. `PLATFORM_PROFILE`
and `TARGET_NAMES` are established from the approved plan and workspace;
`SCREENCAST` and `WORKBOOK_WRITE` are supplied by the worker composition root
from the capabilities of the process about to execute the job. The switch is
exhaustive and fails closed, so a future dependency cannot be silently ignored.

A failure transitions to **`REVIEW_REQUIRED`**, which the state model already
has for "a human must look at this", and which is legal from `STARTING`. No
retry loop was invented: nothing a retry can change would fix a missing
dependency, so retrying would spin until the lease expired.

### Compatibility, and where it stops

`scope` is optional on `RunPlanDefinition` and is spread into the hashed
projection only when present. An older plan's projection is therefore
byte-identical to what it was, **its recorded hash still verifies, and it stays
readable**. It cannot execute: `requirePlanScope` raises
`RunPlanScopeMissingError`, surfaced to a caller as `PLAN_SCOPE_MISSING` with the
one safe recovery — re-plan and approve the new plan. The old approval is not
modified.

Defaulting instead would have meant choosing a task scope and a set of names on
the plan's behalf, and every one of those choices changes what the run measures.

### Finding 2 — cancellation is reachable

```
npm run job:cancel -- --job-id <JOB_ID> --config <CONFIG>
```

Local only. There is no MCP tool and no scope for it, for the reason
`tool-scopes.ts` already gives for provisioning: there should be no token that
can do this. It uses the existing transactional `requestCancellation`, refuses a
malformed identifier before opening the database, refuses a terminal job
(cancelling one would rewrite history rather than stop anything), refuses a job
in another workspace, and writes a `job / cancel-request` entry to the same audit
log every other decision goes to. Messages name no path and no tenant. Exit code
is 0 only when a cancellation was actually requested.

### Files changed

| File | Change |
|---|---|
| `src/domain/task-scope.ts` | **New.** Scope vocabulary, so the domain can name a scope without importing the application layer |
| `src/domain/run-plan.ts` | `RunPlanScope`, optional `scope`, `requirePlanScope`, `RunPlanScopeMissingError` |
| `src/application/run-plan-service.ts` | `scope` in the hashed projection; scope validation |
| `src/application/platform-execution-policy.ts` | `planExecutionPolicy(plan)` |
| `src/application/seo-automation-service.ts` | Name resolution and refusal; scope frozen into the draft; readiness, approval and enqueue judge the plan |
| `src/application/execution-runtime.ts` | Policy rebuilt per job from the plan |
| `src/application/task-scope.ts` | Re-exports the moved vocabulary; every existing importer unaffected |
| `src/worker/job-execution-handler.ts` | Pre-execution readiness gate → `REVIEW_REQUIRED` |
| `src/worker/worker-lifecycle.ts` | Supplies Screencast and workbook-write capability availability to the final worker gate |
| `src/cli/job-cancel-command.ts` | **New.** The local cancel command |
| `src/cli/main.ts`, `package.json` | `job-cancel` dispatch and `job:cancel` script |
| `src/transport/mcp/schemas.ts` | `targetDisplayNames` on `create_run_plan` |
| `src/transport/mcp/tool-registry.ts` | Field wired through; both descriptions updated |
| `src/transport/mcp/error-mapper.ts` | `PLAN_SCOPE_MISSING`, `TARGET_NAMES_AMBIGUOUS` |
| `scripts/mcp-surface-manifest.json` | Regenerated from the running code, never hand-edited |
| `tests/run-plan-scope.test.ts` | **New**, 10 tests |
| `tests/job-cancel.test.ts` | **New**, 9 tests |
| `tests/execution-fixture.ts`, `tests/execution-runtime.test.ts`, `tests/worker-execution.test.ts` | Fixtures record a scope — they failed closed without one, which is the fix working |

### Evidence

| Check | Result |
|---|---|
| Typecheck | **PASS** |
| Unit tests | **595 / 595** (574 → 593 for plan-scope and cancellation, → 595 for complete worker dependency gating) |
| Python skill tests | **118 / 118** |
| Lint `src/` and `tests/` | **0 errors** |
| Lint whole repo | **332**, unchanged, all pre-existing under `scripts/` — outstanding item 4 |
| Prettier | clean |
| PowerShell validator, throwaway static-bearer server | **97 / 97**, exit 0, after the schema change |

The 21 new tests cover the properties that make this trustworthy: the
scope survives drafting, approval, hashing, queueing and worker reconstruction;
any change to the names, scope, hostname or stage list invalidates the hash and
the approval; and a cancellation-requested job is **claimed** and reaches
`CANCELLED` with an execution runtime that throws if it is ever constructed —
which is how "no browser was opened" is asserted rather than assumed. They also
prove that a `FULL` job with either Screencast or workbook-write capability
unavailable reaches `REVIEW_REQUIRED` before any platform stage runs.

One incidental defect surfaced while writing those tests: a fixture drove
`QUEUED → COMPLETED`, which the queue correctly refuses. The refusal escaped a
`try` that had no `finally`, leaking a database handle, and the resulting Windows
`EPERM` on cleanup masked the real error. Both were fixed. A test harness that
leaks on the failure path reports the wrong failure.

### Still not done

`start_pilot` has **not** been run against the real queue, no worker has been
started, and §40's Stage A and Stage B remain unexecuted. Public HTTPS
deployment has not begun. The three blockers in §38 stand: the evidence privacy
review is unattested, no canonical public hostname is chosen, and Claude.ai
static-header availability is unverified.

---

## 42. Claude Desktop extension — a bridge, and deliberately nothing more

Claude Code is blocked by organization policy (§39), but Claude Desktop is not,
and it can install a local extension. This closes the gap the protocol
validation left open: the surface was proven and unreachable by any model.

**Nothing in the application changed.** No tool was added, no schema altered, no
browser logic written. The extension is a transport shim.

### The design decision, in one line

**The bridge adds nothing, and that is the whole of its value.**

A tool defined in a bridge is a capability the application's scope checks, its
audit log and its two approval gates never see. So the bridge defines none. It
moves JSON-RPC messages between Claude Desktop's stdio and the application's
loopback HTTP endpoint, attaches the Authorization header, and stops.

| It does | It never does |
|---|---|
| Forward stdio ↔ Streamable HTTP | Define a tool, prompt or schema |
| Attach `Authorization` to loopback | Open a browser or hold Playwright |
| Echo the negotiated protocol version | Touch a workbook, file or SQLite row |
| Redact before any diagnostic | Retry, cache, or reshape a result |

It holds no Playwright import, knows no platform and opens no page. The
application performs every browser action itself, in the worker process, and
that boundary is what the bridge exists to keep rather than to cross. Two
hundred lines of dependency-free JavaScript, shipped inside the bundle exactly
as written, so anyone who installs it can read the whole of what handles their
token.

### Loopback is enforced against an IP literal, not a name

`localhost` is refused. The rule is not "looks local", it is **"cannot be
redirected"**: a hostname has to be resolved, resolution is not this process's to
control, and a bearer token forwarded to whatever a `hosts` entry or a DNS
answer happens to name is a token sent somewhere nobody chose. Only
`127.0.0.0/8` and `[::1]` literals are accepted, and the check runs at
construction — before any request — so a misconfiguration cannot leak the
credential even once.

### The token

Configured as a `sensitive` string in `user_config`, so Claude Desktop keeps it
in the OS keychain. It reaches the bridge through the child process
**environment**, never as an argument: an argument is visible in the process
list to every user on the machine. It has no default, is `required`, and the
bridge exits 2 with an actionable message when it is absent.

Every diagnostic passes through `redact` first, in two layers that fail
differently: an exact-value pass that catches the token this process holds
wherever it appears, and a pattern pass that catches a credential this process
never saw — one echoed back by something in front. Neither alone is enough.

**One defect this found in itself.** The pattern pass matches the sequence
`bearer <word>`, so the loopback refusal — which used the phrase "bearer token"
in prose — came out as "forwards a Bearer [redacted] and may only…". Safe, but
unreadable, and that refusal is the one an operator most needs to act on. The
wording was changed to avoid the sequence; the pattern was **not** loosened, and
a test now asserts that message survives redaction unchanged.

### Files

| File | Purpose |
|---|---|
| `extension/manifest.json` | MCPB manifest v0.3. Node server, sensitive token, loopback default |
| `extension/server/bridge.mjs` | The entire bridge. Zero dependencies |
| `scripts/pack_extension.py` | Validates, scans for secrets, packs the `.mcpb` |
| `tests/extension-bridge.test.ts` | 21 tests, driven against a real MCP server |
| `eslint.config.mjs` | Lints `extension/**` — new code does not join the untyped-`scripts/` backlog |
| `.gitignore` | `dist/` — the bundle is a build output |

### Build

```bash
npm run extension:pack          # -> dist/seo-automation.mcpb
```

The packer refuses to build rather than ship something broken: a manifest
missing a required field, an entry point that does not exist, a non-loopback
default endpoint, a token field not marked `sensitive` or carrying a default, a
token passed as an argument, or **any file whose contents look like a
credential**. That last one matters most — a bundle is a file people move
around, and a token baked into one would travel with it.

### Install

1. Claude Desktop → **Settings → Extensions → Advanced settings → Install
   Extension**.
2. Choose `dist/seo-automation.mcpb`.
3. Set **MCP endpoint** to `http://127.0.0.1:3000/mcp` (the default).
4. Set **Bearer token** to the token from `npm run token:generate`. Paste it
   into the settings field only — never into a chat.
5. Enable the extension.

The application must already be running:

```bash
npm run mcp:start -- --config config/runtime.static-bearer.json
```

If it is not, every call answers `-32010` with "Cannot reach the SEO Automation
MCP server… Is it running?" rather than hanging.

### Validate, read-only first

Ask Claude Desktop, in this order, and stop at the first surprise:

1. *"List the tools you have from the SEO Automation extension."* — expect
   **exactly eleven**, the names in §39.
2. *"Call check_readiness."* — expect `ready`, `taskScope`, `platforms`,
   `dependencies`, `activeJobs`.
3. *"Call get_run_status for job id `desktop-check-no-such-job`."* — expect a
   sanitized `NOT_FOUND` / `UNKNOWN_JOB`.

Nothing above uploads, approves, starts, resumes, downloads, opens a browser or
changes application data. **Do not ask for `start_pilot`, `approve_pilot` or
`start_batch`.** They are reachable — they are part of the eleven — and the
protection is the application's approval gates, not their absence.

### Remove

Claude Desktop → Settings → Extensions → SEO Automation → Uninstall. That
deletes the bundle and the stored token. Nothing in the repository or the
application is affected; `npm run token:rotate` retires the token itself.

### Evidence

| Check | Result |
|---|---|
| Typecheck | **PASS** |
| Unit tests | **616 / 616** (595 → 616) |
| Extension bridge suite | **21 / 21** |
| Python skill tests | **118 / 118** |
| Lint `src/`, `tests/`, `extension/` | **0 errors** |
| Lint whole repo | **332**, unchanged, all pre-existing under `scripts/` |
| Prettier | clean |
| Real spawned bridge process | 11 tools forwarded, notification produced no line, exit 0, no token in stdout or stderr |
| Process-level fail-closed | non-loopback, `localhost` and missing token each exit 2 |

The 21 tests cover what was asked: exactly eleven forwarded tools; deep schema
parity against `scripts/mcp-surface-manifest.json`; loopback-only enforcement
including the `localhost` refusal; authentication failure carrying no credential;
redaction of the exact token, an `Authorization` header and a foreign bearer
value; connection failure answering rather than hanging; and clean shutdown that
drains in-flight work before settling.

The tests import **the same `.mjs` the bundle contains**, not a compiled copy,
so they exercise the shipped artifact. Separately, the bridge was driven as a
real spawned process against a throwaway static-bearer server on a spare port
with a disposable token and a temporary queue, all deleted afterwards.
`runs/queue.db` was not opened.

### Remaining remote-deployment work

This extension is **loopback only**. It does not make the application remotely
reachable and does not advance public deployment; it makes the local application
reachable by a model on the same machine.

Everything in §38 still stands, and public HTTPS deployment has not begun:

1. **The evidence privacy review (§31) is unattested.** The deployment preflight
   reports NO-GO until the operator attests it.
2. **No canonical public hostname is chosen.** `resourceUri` is still
   `https://seo-mcp.invalid/mcp`.
3. **`allowedHosts` still carries `127.0.0.1` and `localhost`.** Both must go
   before the endpoint is public.
4. **Claude.ai static-header availability is unverified** (§37). If a hosted
   client is ever needed, that answer decides whether OAuth mode is required —
   and OAuth mode is complete and waiting.

A remote deployment would also make this bridge unnecessary rather than
adaptable: it refuses non-loopback endpoints by design, so reaching a public
endpoint means a hosted connector, not a wider bridge.

## 43. The Claude skill, rebuilt as thin orchestration — 2026-09-07

With the extension installed and validated (§42), the skill was the last place
still describing the old architecture. It taught a model to drive a browser
itself, and it shipped five executable Python scripts that duplicated what the
application now owns.

**Nothing in the application changed.** No tool, no schema, no policy. The skill
is documentation; this section records what it now says and how that is kept
true.

### The design decision, in one line

**The skill coordinates and the application acts, so the skill ships no code.**

A bundled script is a second implementation of a rule the application already
enforces. Two implementations of a classification rule drift, and when they do
the model's copy wins in the conversation while the application's copy wins in
the workbook — and nobody can see the disagreement. So the skill now contains
markdown and one icon, and nothing that runs.

### What was removed

| Removed | Why |
|---|---|
| `scripts/inspect_workbook.py` (32 KB) | `inspect_workbook` does this, sanitized |
| `scripts/classify_citations.py` (18 KB) | The application classifies, inside the run |
| `scripts/update_workbook.py` (24 KB) | The application writes and verifies its own output |
| `scripts/checkpoint.py` (14 KB) | The durable queue is the checkpoint authority |
| `scripts/execution_key.py` (5 KB) | Execution keys are minted by the planner |
| `tests/test_regressions.py`, `tests/test_run_hardening.py` (55 KB) | They tested the removed scripts |
| `requirements.txt` | Nothing in the skill runs any more |
| `references/mcp-prerequisites.md` | It configured Playwright MCP and a browser profile |
| `references/execution-modes.md` | Mode B *is* this application; the choice is gone |
| `references/script-contracts.md` | Contracts for scripts that no longer exist |
| `references/platform-workflows.md`, `references/evidence-and-screencast.md` | Step-by-step browser operation |
| `agents/openai.yaml` | It declared the skill for OpenAI products, where this connector does not exist |

The typed `APPROVE MAPPING` / `APPROVE PILOT` protocol went with them. Approval
is now a tool call bound to a plan hash, which is a gate the application can
enforce rather than a phrase a transcript can contain.

### What the skill now says

`skill/SKILL.md` plus five references, all rewritten:

| File | Carries |
|---|---|
| `SKILL.md` | The eleven operations, the ordered run, Workflow A (one-row pilot), Workflow B (recovery), the two gates, status vocabulary, prohibited actions |
| `references/mcp-operations.md` | Every tool's exact parameters, returns, and the error codes worth recognising |
| `references/approval-gates.md` | What each gate asserts, and what makes an approval stale |
| `references/statuses-and-recovery.md` | Job states, the twelve stages, every blocker code in plain English, the resume protocol |
| `references/what-the-application-does.md` | How a citation is decided and how output is written — explanatory only, nothing to call |
| `references/example-conversations.md` | Five worked conversations, including a refusal and a recovery |

Two things it is careful about, because both were wrong in an earlier draft:

- **`COMPLETED` is a job; `VERIFIED` is a row.** There is no `BLOCKED` job state.
  Blocking is reported as `WAITING_FOR_OPERATOR`, `REVIEW_REQUIRED`, or a
  `blockerCode` on an execution, and the skill names all three rather than
  inventing a state the status never returns.
- **Task scope is server policy, not a parameter.** The skill tells the model to
  ask what the operator wants measured, then check `taskScope` on the returned
  plan and say plainly that a mismatch is a machine setting somebody must change.
  It never tries to send one.

### How it is kept true

`tests/skill-package.test.ts` — 10 tests, run by `npm run test:unit` — compares
the skill against `scripts/mcp-surface-manifest.json`, the same manifest
`tests/mcp-surface-manifest.test.ts` compares against the running server. The
chain is **server → manifest → skill**, so renaming a tool or changing a schema
now fails the build in the skill as well as in the protocol validator.

The tests assert: all eleven exact names present in `SKILL.md` itself; no
operation named that the application does not offer; every documented parameter
and required-flag equal to the tool schema's; obsolete names absent; no
browser-driving or bundled-script instruction; no executable file in the tree;
both gates present and separately asked; `start_batch` after `approve_pilot` in
the taught order; `VERIFIED` required before completion and download; and no
token, digest or machine path anywhere in the bundle.

Each negative assertion was mutation-checked — a violation was introduced, the
test failed, the file was restored — because a negative test that cannot fail is
not a test.

`scripts/pack_skill.py` (`npm run skill:pack`) repeats the same validation at
pack time and refuses to write a bundle that fails it, so a skill can never be
shipped from a working tree the suite would have rejected. It writes a
deterministic zip (fixed timestamps) to `dist/seo-automation.skill`.

### Evidence

| Check | Result |
|---|---|
| Typecheck | **PASS** |
| Unit tests | **626 / 626** (616 → 626) |
| New skill suite | **10 / 10**, every negative assertion mutation-checked |
| Lint `src/`, `tests/`, `extension/` | **0 errors** |
| Prettier | clean (`package.json` remains unformatted, as it was before) |
| Packed bundle | 7 files, 21,613 bytes, no executable content |
| Secret sweep of packed bytes | only the prohibition text itself matches "bearer token" |
| Live pilot | **not run** |
| `runs/queue.db` | **not opened**; unchanged since 2026-09-05 |

### To install

Upload `dist/seo-automation.skill`. The old
`seo-automation.skill` in the operator's Downloads folder is superseded and
should not be uploaded again — it still teaches browser driving.

The skill is useless without the connector: it names eleven operations and
forbids every alternative, so on a client where the SEO Automation extension
(§42) is not installed it will say so and stop, which is the intended behaviour.

## 44. First Claude Desktop workflow attempt: inspection response projection fixed (2026-09-07)

The first model-driven workflow through the installed Desktop Extension and
uploaded Skill successfully called `upload_workbook` and stored a one-row
synthetic workbook. `inspect_workbook` then failed closed with correlation ID
`b2709a0e-891b-49cc-85af-977c39dd18f5`; no plan or execution was started.

The server-side correlation record identified the precise cause: the canonical
Python inspector includes its absolute input `path` for local CLI diagnostics,
and `WorkbookGateway.inspect()` returned that field inside the otherwise
sanitized inspection. The MCP response sanitizer correctly withheld the entire
response rather than exposing a server path.

The application projection now removes `path` recursively together with
`prompt` and `prompt_preview`. The boundary sanitizer remains unchanged and
fail-closed. `FakeInspectorRunner` now emits a production-shaped absolute
Windows path, so both the service tests and real MCP protocol test exercise the
regression rather than relying on a fake that omitted the hazardous field.

Verification against an isolated build while the live server held `.build`:

| Check | Result |
|---|---|
| Typecheck | **PASS** |
| Focused service, MCP protocol and transport-tool tests | **39 / 39** |
| Browser or worker launched | **No** |
| Plan, approval or job created by the failed call | **No** |

The live server must be stopped, the normal `.build` regenerated, and the
server restarted before retrying the same `inspect_workbook` call. The already
stored opaque workbook ID can be reused; a second upload is neither needed nor
desired.

The first successful plan response then exposed a second projection defect:
`proposedPilot` appeared as `[CIRCULAR]`. The service intentionally reuses the
same summary object as both `plannedRows[0]` and `proposedPilot`; this is an
alias, not a cycle. `sanitizeResponse` used a global visited set and therefore
mistook the second occurrence for a circular reference. It now tracks only the
active recursion stack, removing an object after its subtree is scrubbed. A
real ancestor reference is still rendered as `[CIRCULAR]`, while repeated safe
objects are projected in full. The MCP workflow test now asserts that the
proposed pilot is an object deeply equal to the first planned row. Typecheck and
the 27 affected MCP tool/protocol tests pass from an isolated build.

The first worker attempt then stopped at `READY` with
`BROWSER_SESSION_UNAVAILABLE`; no submission occurred. This was not a login
blocker. Production composition created one `PlaywrightBrowserSessionManager`
to open the persistent context and a second manager for the platform page
resolver. Because live session IDs are manager-owned in-memory state, the
resolver could never find the session that had just been opened. A new
`RoutedBrowserSessionManager` now caches one manager per tenant workspace and
routes each session ID back to the exact manager that opened it. It retains
tenant isolation and removes the route when the session closes.

Two adjacent resume/status defects were closed before retrying live:

* an explicitly queued `RESUME` may re-attempt a prior `HUMAN_CLEARABLE` stage;
  replaying the original job still may not clear it, and all review/terminal
  blockers remain non-retryable;
* SQLite-backed status now reconstructs per-execution progress from the
  approved plan and durable checkpoint journal when the queue has aggregate
  counters only. Merely reading a queued job does not create a run directory.

Successive resumes now retain the original job ID as their checkpoint origin,
rather than creating a new run identity on the second resume. Typecheck and 48
focused router, orchestrator, runtime, worker and MCP tests pass from an
isolated build. The original pilot remains `WAITING_FOR_OPERATOR`; it must be
resumed after rebuilding both server and worker from this source. No prompt was
submitted by the failed attempt.

The corrected worker then submitted the synthetic prompt exactly once and
stopped at `ANSWER_STABLE` with `DURABLE_IDENTITY_AMBIGUOUS`. Durable evidence
shows one verified user turn, while history reconciliation saw 23 apparent new
conversations. The cause is a lazy/hidden sidebar baseline: an empty baseline
makes every subsequently loaded history entry appear new. The old algorithm
stopped on candidate count alone.

Future runs now reconcile multiple apparent candidates read-only. Each existing
conversation is checked for exactly one user turn equal to the approved prompt
and an existing answer; exactly one match recovers the durable identity, zero
remains unresolved, and two matches remain ambiguous. This path never types or
submits. A regression test covers many candidates with one exact match, while
the existing two-exact-match test continues to stop as ambiguous. Typecheck and
101 focused ChatGPT, router, orchestrator, runtime, worker and MCP tests pass.

The consumed job `job-226d9fd8-f7f1-42be-8478-98e16cb0c1ab` remains
`REVIEW_REQUIRED` after completing READY, SUBMISSION_ARMED and SUBMITTED. It
must not be resumed or resubmitted. A subsequent live proof must use a new
synthetic workbook/prompt so its execution identity is distinct.

## 44. Three-platform integration test prepared, and a batch that repeated the pilot — 2026-09-07

Preparation only. **No server, worker or browser was started, no job was queued
and no execution ran.** The workbook exists and the code path it will exercise
was corrected first.

### The defect: `start_batch` re-queued the completed pilot

`startBatch` enqueued `plan.executions` — every approved execution, including
the one the pilot had just completed. On a three-row plan the batch would have
carried all three rows, and row 1's prompt would have been submitted to ChatGPT
a second time.

**Nothing downstream would have caught it.** The obvious objection is that the
orchestrator replays checkpoints, so a completed execution would be skipped. It
would not, and the reason is `runIdFor`:

```ts
const origin = job.resumesJobId ?? job.jobId;
return `run-${origin}-${executionKey.slice(0, 16)}`;
```

Checkpoints are keyed by run identity, and a run identity is derived from the
job. A RESUME job inherits the original job's identity — which is precisely what
makes resume safe — but a BATCH job is a **new** job with **no** `resumesJobId`.
Its run identity differs from the pilot's, so the pilot's `SUBMITTED` checkpoint
is invisible to it, and the execution starts again from `READY`.

The result would be the contaminated duplicate the entire stage protocol exists
to prevent: a second answer to an already-answered prompt, overwriting a
`VERIFIED` row, with `CONTAMINATED_DUPLICATE_SUBMISSION` never raised because
nothing could see the first submission.

### The fix

`SeoAutomationService.productionExecutions` now subtracts the approved pilot
job's execution keys from the plan before the batch is enqueued.

It is done here, and not in the worker, because this is the only place that
holds both the plan and the pilot approval that names the job. The worker sees a
job, not an approval.

It fails closed in three ways, each costing a re-plan rather than a live
resubmission:

| Condition | Answer |
|---|---|
| Approval unreadable | `PILOT_NOT_APPROVED` |
| Pilot job missing, or belonging to another plan | `UNKNOWN_JOB` |
| Pilot job not `COMPLETED` | `PILOT_NOT_APPROVED` |
| Nothing left after subtraction | `NO_ELIGIBLE_ROWS` |

That last row is the single-row plan: the pilot was the whole of it, so a batch
would only repeat it. Refusing is the honest answer — queueing an empty job
would report success for work that does not exist.

A resumed pilot is handled by the same subtraction: `approve_pilot` accepts any
`COMPLETED` job on the plan, a RESUME job carries the same execution keys as the
pilot it continues, and those keys are what get subtracted.

### Tests

Three, in `tests/seo-automation-service.test.ts`:

- the existing pilot-approval test now expects `executionCount` **1**, not 2 —
  that assertion had codified the defect;
- a new test asserting the batch's execution keys equal the plan's *minus the
  pilot's*, by identity rather than by count, because a batch that dropped some
  other row would also have the right length;
- a new test asserting `NO_ELIGIBLE_ROWS` when the pilot ran the only row.

All three were mutation-checked: with `plan.executions` restored, all three
fail; with the fix in place, all three pass.

### The workbook

`scripts/new_test_workbook.py` gained `--platforms`, so one generator with one
set of safety checks now produces the single-row workbook (§40, unchanged
default) and this three-row one.

Two properties are deliberate:

- **One prompt per platform, all different.** Three rows sharing a question would
  make a duplicate submission indistinguishable from a correct second row —
  exactly what this test must be able to tell apart.
- **The prompt case token is generated independently of the run tag.** It was
  previously derived from it, which put a substring of the target hostname into
  the prompt text being scored against that hostname. Now no part of a prompt
  appears in the hostname or its display name.

The hostname's first label carries hyphens, so `create_run_plan` cannot derive a
display name from it without guessing and refuses — `TARGET_NAMES_AMBIGUOUS`.
The generator prints the display name to supply, which exercises the
`targetDisplayNames` path rather than the derived one.

Every output column is empty, so all three rows classify `ELIGIBLE`.

### Evidence

| Check | Result |
|---|---|
| Build | **PASS** |
| Typecheck | **PASS** |
| Unit tests | **632 / 632** |
| Batch-exclusion tests | **3 / 3**, each mutation-checked |
| Lint, changed files | **0 errors** |
| Lint, `src/` `tests/` `extension/` | **0 errors** (see below) |
| Prettier, changed files | clean |
| Prettier, whole repo | 414 files, pre-existing |
| Server / worker / browser | **not started** |
| Jobs queued | **none** |
| `runs/queue.db` | **not opened** |

### The two lint errors in the untracked test file

Several test files were modified in the working tree between sessions, and
`tests/routed-browser-session-manager.test.ts` was added by someone else. It
carried two lint errors, unrelated to the batch fix, and they were repaired on
request:

- **`_request` unused.** Dropped the parameter. A method with fewer parameters
  still satisfies the interface, and `tests/fake-workbook-tools.ts` already drops
  unused parameters the same way.
- **`this` aliased to `self`.** Replaced with arrow-function closures, which
  capture `this` lexically.

`state` was kept as a getter rather than flattened to a value, because
`RoutedBrowserSessionManager` forwards it through a getter of its own and a
snapshot would make the double disagree with the thing it doubles. **No test
covers that**, though: snapshotting it leaves both tests passing, because the
rejection they observe comes from the router deleting its session-owner entry on
close. Worth a test if that file's author wants one.

## 45. Cancellation could be requested but never finished — 2026-09-07

Two live jobs were stuck, both cancellation-requested and both non-terminal:

| Job | State | `cancellationRequested` |
|---|---|---|
| `job-55bcdf30…` | `WAITING_FOR_OPERATOR` | true |
| `job-226d9fd8…` | `REVIEW_REQUIRED` | true |

`worker:once` left both exactly as they were, so `check_readiness` kept
reporting `activeJobs: 2` and nothing could be started.

### Root cause: a request with no observer

`requestCancellation` deliberately records a **request** and never changes state.
Its comment says why, and the reasoning is sound:

> A request, not a state change. The worker observes it at the next safe stage
> boundary; interrupting mid-stage could leave a submitted prompt whose effect
> nobody recorded.

The worker is therefore the observer. But there is only one path by which a
worker ever looks at a job, and it is `claimNext`:

```sql
SELECT * FROM jobs WHERE state = 'QUEUED' ORDER BY created_at ASC LIMIT 1
```

**Only QUEUED rows are ever candidates.** A job resting in
`WAITING_FOR_OPERATOR` or `REVIEW_REQUIRED` is not QUEUED and never becomes
QUEUED — both states have exactly two successors, `CANCELLED` and `FAILED`, and
neither is reachable without a worker. So the request was recorded against a job
no worker would ever look at again.

Not a race and not corruption: the request protocol assumed an observer that
those two states do not have. `runs/queue.db` was consistent throughout.

Worth noting what was **not** wrong. `WAITING_FOR_OPERATOR → CANCELLED` and
`REVIEW_REQUIRED → CANCELLED` were already legal transitions; `listActive`
already excluded `CANCELLED`; and a terminal job already refused cancellation.
The domain was right. Only the observer was missing.

### The fix

`SqliteJobQueue.finalizeCancellations(now?)`, called by `WorkerLoop.runOnce`
**before** `claimNext`.

It moves cancellation-requested jobs straight to `CANCELLED` in one transaction
each — no claim, no lease, no plan load, no browser, no stage, no workbook, no
upload. Placing it ahead of the claim is what guarantees that: the handler is
the only thing that does any of those, and it is never reached.

Scope is deliberately two states, and the other three are each left alone for a
reason:

| State | Who cancels it | Why not the finalizer |
|---|---|---|
| `WAITING_FOR_OPERATOR` | **the finalizer** | had no observer |
| `REVIEW_REQUIRED` | **the finalizer** | had no observer |
| `QUEUED` | `JobExecutionHandler`, first thing it does | never stranded; it is a claim candidate, and the existing path cancels it before a plan is loaded or anything is opened |
| `STARTING` / `RUNNING` | `JobExecutionHandler`, at its boundary | something may be in flight; only the handler knows what has been submitted |

The first draft included `QUEUED`. It was removed: that path was not broken, and
`tests/job-cancel.test.ts` asserts the worker "reaches the job and decides,
rather than the job never being looked at" — a deliberate design choice, not an
accident, and not this defect's to overturn. The narrowed version leaves every
existing test passing untouched.

Two further guards, both tested: the finalizer skips any row with a
`claim_owner`, and each update carries a conditional `WHERE state = ?` so a
worker claiming between the read and the write makes it a clean no-op — the same
idiom `claimNext` uses to lose a race.

History is appended, never rewritten. The operator's `cancellation requested`
event stays; `cancellation finalized` becomes the next one.

### Tests

`tests/cancellation-finalization.test.ts`, 10 tests: finalization from
`WAITING_FOR_OPERATOR` and from `REVIEW_REQUIRED`; `QUEUED` left to the claim
path and still claimable; a claimed job untouched; terminal jobs unchanged with
no event added and their `finishedAt` intact; history appended byte for byte;
`listActive` and `countActiveGlobally` both dropping to zero without either job
being deleted; the worker finalizing both jobs in **one** pass with a handler
that throws if invoked; and a pass that finalizes one job while still claiming a
genuinely runnable one.

`JOB_STATES` is asserted against the expected non-terminal set, so a ninth state
added later fails here rather than stranding another job. There is no
`RETRYABLE_FAILURE` state in this domain; the eight states are unchanged.

**Mutation-checked, twice:**

| Mutation | Result |
|---|---|
| `FINALIZABLE_STATES` reduced to `["QUEUED"]` — the original defect exactly | **6 of 10 fail**, including both stranded-state tests and the readiness test |
| Fix present but `WorkerLoop` never calls it | **2 of 10 fail** — both worker tests |

### Evidence

| Check | Result |
|---|---|
| Build / typecheck | **PASS** |
| Unit tests | **642 / 642** (632 → 642) |
| Lint `src/` `tests/` `extension/` | **0 errors** |
| Prettier, changed files | clean¹ |
| Browser started | **no** |
| Pilot executed | **no** |
| Plan `plan-afe8f985…` rev 1 | **untouched**; gate 1 approval intact |

¹ `src/persistence/sqlite-job-queue.ts` fails `prettier --check` because the file
has CRLF line endings, which predates this change (verified by stashing it). Its
content is byte-identical to Prettier's output otherwise. Converting it would
rewrite all 727 lines for nothing.

### Finalizing the two live jobs

Both already carry `cancellationRequested: true`, so nothing needs re-requesting:

```
npm run worker:once
```

**One invocation clears both.** Every pending cancellation is finalized in the
same pass — they are independent single-row transactions with nothing to
execute. Only the *claim* is limited to one job per pass.

Then confirm `check_readiness` reports `activeJobs: 0`. If a cancellation ever
needs requesting again:

```
npm run job:cancel -- --job-id <ID> --config config/runtime.local.json
```

## 46. A pilot refused at WRITTEN — the write path assumed one workbook's columns, 2026-09-08

### The live failure

`job-32a12b42`, the pilot for `plan-afe8f985` revision 1, scope FULL, ChatGPT
row 2. Ten stages complete — `READY` through `SHARE_URL` — then:

```
next incomplete stage : WRITTEN
blocker               : WRITE_PLAN_REJECTED
message               : The workbook write was refused; nothing was written
```

The prompt was submitted exactly once, the answer classified, the screenshot
captured and uploaded, and the share URL held. Only the write was refused, and
no output was registered.

The sanitized blocker is deliberately generic, so the cause was read out of the
code rather than the message: that exact wording is the `writeCopy` catch branch
in `workbook-stage.ts`, reached when the Python writer exits 3 with
`PLAN_REJECTED`.

### Root cause: one workbook's column letters, hard-coded

The write path assumed the **standard workbook** — `STANDARD_WORKBOOK_HEADERS`,
which keeps the prompt at G and outputs at H/I/J/K/L/N — and hard-coded those
letters in four places: the output map and model column in
`workbook-write-plan-builder.ts`, `PROTECTED_WORKBOOK_COLUMNS`, the guard
reader's refusal of column G, and `toPythonPlan`'s `column === "G"` test.

The benchmark workbook is laid out differently:

| Field | Standard | Benchmark |
|---|---|---|
| Prompt | **G** | **B** |
| Citation | J | F |
| Cited URL | K | G |
| Competitors | L | H |
| Evidence | N | I |
| Score | H | J |
| Named position | I | K |

So the builder injected the approved prompt as the guard for column **G**, the
projection hashed it, and the writer compared that digest against what G
actually holds in this workbook — "Citation URL", empty on an unrun row.
`sha256("") != sha256(prompt)`, `PRECONDITION_MISMATCH`, `PLAN_REJECTED`, exit 3,
nothing written.

**The refusal was the system working.** Had the guard passed, every value would
have been written into the wrong column — score into "Competitors", citation into
"Score" — and the row would have been reported verified. The guard is the only
thing that stood between a layout assumption and a silently corrupted workbook.

Two further consequences of the same assumption:

- **A prompt could have been copied into a plan file in the clear.** Only column
  G was hashed, so a prompt living anywhere else was emitted verbatim into the
  temporary plan JSON — against DECISIONS.md decision 2.
- **The read-back could not run at all.** `readColumns` refused column G
  unconditionally, and G is a legitimate output column here.

`assertStandardWorkbookHeaders` exists and would have caught the mismatch at
upload. **It is exported and never called anywhere in `src/`** — a declared
precondition that nothing enforced, discovered at the last stage after every
irreversible step had already happened.

### The fix: resolve the layout from the sheet's own headers

`resolveWorkbookColumnLayout(mapping)` derives the prompt column, the output
columns, the writable set and the protected set from the mapping
`inspect_workbook.py` already reports. Writable is what the run fills; protected
is every other column up to the last one the sheet uses.

For the standard workbook it reproduces `PROTECTED_WORKBOOK_COLUMNS`,
`WRITABLE_WORKBOOK_COLUMNS` and the old output letters **exactly** — asserted in
`tests/workbook-layout-regression.test.ts`, so the constants and the resolver
cannot drift. They remain as the documented reference layout; they are no longer
an input to the write path.

Threaded through: the stage resolves the layout before it guards or builds; the
builder places outputs and the prompt guard by it; `toPythonPlan` hashes the
plan's own `promptColumn`; the guard reader is told which column to refuse
(`read_row_guards.py` gained `--prompt-column`, defaulting to G so existing
invocations keep their meaning); and read-back reads the same resolved columns.
The operator preflight resolves it the same way from the same mapping, so
preflight and the run cannot disagree.

The mapping is read through a new `WorkbookGateway.readColumnMapping`, which
returns column letters only. `sanitizeInspection` strips every key named
`prompt` — correct for prompt text, and it would have silently removed the
prompt *column* from a mapping. That backstop was left exactly as it was.

### A resume of this job would not have retried the write

Found while proving the recovery: `WRITE_PLAN_REJECTED` carries disposition
`REVIEW`, `deriveExecutionState` replays that disposition **from the checkpoint**,
and the orchestrator's resume gate only re-attempted `HUMAN_CLEARABLE` blockers.
`resume_run` would therefore have finalized the job as `OPERATOR_REVIEW` without
touching WRITTEN — including after this fix was deployed.

`RESUMABLE_REVIEW_BLOCKERS` now names the REVIEW blockers an explicit resume may
re-attempt, and holds one code. `WRITE_PLAN_REJECTED` qualifies because its
contract is not uncertain: the writer validates the entire plan before opening
anything and exits 3 having written nothing, and no output is allocated. Nothing
was submitted, written or uploaded, so re-attempting repeats none of them. The
human decision is still required — it is the operator calling resume, which is
the only thing that sets `resumeHumanClearable`.

### Checkpoint-safe recovery procedure

The job, its plan, its checkpoints and its Screencast artifact are untouched.
Nothing here creates a pilot, submits a prompt or uploads evidence.

```
npm.cmd run build
npm.cmd run worker:once -- --config config/runtime.static-bearer.json
```

Then, from the connector, `resume_run` with `jobId: job-32a12b42-...` and a
**new** idempotency key, and `get_run_status` on the job the resume returns.

What the resume does, and does not do:

| Stage | On resume |
|---|---|
| `READY` … `SHARE_URL` | Replayed from checkpoints. Not re-executed. |
| `SUBMITTED` | Already COMPLETED — the prompt is never sent again. |
| `UPLOADED` / `SHARE_URL` | Already COMPLETED — no second Screencast artifact. |
| `WRITTEN` | Re-attempted, using the existing classification and share URL. |
| `VERIFIED` | Read-back of the new copy, cell by cell. |

The source workbook is never opened for writing. The write goes to a staged
temporary file, is hashed, and is renamed into a **new output copy**; the output
is registered only after read-back verifies every intended cell, confirms the
source fingerprint is unchanged, and confirms no protected column moved.

After the pilot reaches VERIFIED: approve the pilot, then `start_batch`. The
batch carries **Gemini and Perplexity only** — §44's fix subtracts the completed
pilot execution, and `tests/seo-automation-service.test.ts` now pins that for
this exact three-platform shape.

### Tests

`tests/workbook-layout-regression.test.ts` — 6 tests. The standard workbook
resolving to exactly its constants; the benchmark workbook resolving to its own
columns; a sheet with no prompt column refused rather than guessed at; the
benchmark row writing to F/G/H/I/J/K and verifying, with the source
byte-identical afterwards and exactly one registered output; the prompt hashed
against the column that holds it and never requested from the sheet; and a moved
prompt still refusing the write.

`tests/post-capture-orchestration.test.ts` gained a run refused at WRITTEN that
resumes at WRITTEN, finishes at VERIFIED, re-enters no platform stage and
uploads no second artifact.

The fake writer was the reason this shipped: it **skipped** the prompt-digest
comparison, which is the one check that failed in production. It now hashes the
live cell and compares, exactly as `update_workbook.py` does.

**Mutation-checked, three ways:**

| Mutation | Result |
|---|---|
| `toPythonPlan` hashes `"G"` again | 2 fail — including the prompt-in-the-clear check |
| The builder injects the prompt guard at `G` again — the live defect | 2 fail, the write one reporting **the exact live message** |
| Resume may not re-attempt a rejected write plan | the resume test fails |

### Evidence

| Check | Result |
|---|---|
| Build / typecheck | **PASS** |
| Unit tests | **650 / 650** (642 → 650) |
| Lint `src/` `tests/` `extension/` | **0 errors** |
| Prettier | new file clean; every edited file byte-identical to Prettier output apart from its pre-existing CRLF endings |
| Worker / browser / resume / batch run | **no** |
| Plan `plan-afe8f985...` rev 1 | **untouched**, still APPROVED, three executions |
| Source workbook | still matches the approved fingerprint |
| Checkpoints | 11 records, unchanged, last is `WRITTEN BLOCKED` |

### Still assumed, and deliberately left

`toPythonPlan` still sends `header_row: 1`. Every workbook in play has its header
on row 1, and the inspector reports the real header row, so this is the same
class of assumption and should be threaded through the layout next. It is not
what refused this write, and widening the change to chase it would have meant
altering the guard that protects the header row without a workbook to validate it
against.

## 47. The layout fix was right and still failed — an empty string is not a blank cell, 2026-09-08

### The first fix passed its tests and was refused by the real workbook

§46's layout fix was correct and is still in place. The resume it enabled,
`job-bbc3f880` resuming `job-32a12b42`, reached the write and was refused again:

```
job     : job-bbc3f880 (resume of job-32a12b42)
final   : REVIEW_REQUIRED
message : The workbook write was refused; nothing was written
```

The message is the same as §46's, which is misleading and worth stating plainly:
`workbook-stage.ts` emits **that one sentence for two different codes**. Only the
checkpoint distinguishes them, and it did:

| Attempt | Checkpoint | Blocker code |
|---|---|---|
| 2026-09-07 18:33 | seq 11 `WRITTEN BLOCKED` | `WRITE_PLAN_REJECTED` |
| 2026-09-07 19:17 | seq 12 `WRITTEN BLOCKED` | **`WRITE_VALIDATION_FAILED`** |

So the layout fix worked. The plan was accepted, the guard matched, the write was
staged — and the writer's *own* read-back then failed.

`.build` was verified to contain the layout fix before anything else was
considered; the worker was not running stale output.

### Second root cause: `""` is written as a blank cell and reads back as `null`

Reproduced against the real `update_workbook.py` on a copy of the real workbook.
Exit code 4, `WRITE_VALIDATION_FAILED`, `errors: []`, `protected_columns_verified:
true`, and exactly one entry in `mismatches`:

```
cell H2 (Competitors)   intended: ''  (str)      observed: None  (NoneType)
```

Every other cell verified. The plan was never in question.

`serializeWorkbookValues([])` returns `""`, and the builder wrote that for a
multi-value field with no values. openpyxl stores an empty string as a **blank
cell**, so the writer's read-back observes `None`, compares `"" != None`, and
reports `WRITE_VALIDATION_FAILED` for a cell it wrote exactly as instructed. The
staged file is discarded; nothing reaches the destination and the source is never
opened for writing.

The live row had **two** such fields — the classification recorded 0 target URLs
and 0 competitors — so both G2 and H2 were unverifiable.

This is a self-inflicted contradiction, not a workbook problem: the write plan
asked for something the storage format cannot represent, and the verification
correctly refused to confirm it.

### Why the first round of tests missed it

`FakeWorkbookTools.update` stored each update in a map and read it straight back,
so `""` round-tripped as `""` and verified. **Every §46 test drove that fake.**
The one behaviour that mattered — how a value survives an openpyxl round trip —
existed only in the real writer, and no test ran it.

§46 already recorded the same lesson about a different check: the fake skipped
the prompt-digest comparison, which was the check that failed in production. The
fake was fixed for that and still could not have found this. A double is only as
good as the behaviours it reproduces, and value round-tripping was never one of
them.

### The fix

One line, at the single point where every output value is emitted:

```ts
value: value === "" ? null : value,
```

A field with nothing to say means a blank cell, and `null` is what a blank cell
is. `update_workbook.py` already accepts `None` (`ALLOWED_VALUE_TYPES`) and
compares it equal on read-back. The workbook contract already said this in
words — "Leave the cell blank when the answer names no other provider" — and the
builder was writing an empty string instead.

Verified against the real writer with the live row's values: exit 0,
`WRITE_VERIFIED`, 0 mismatches, `protected_columns_verified: true`.

### The regression now runs the real tools

`tests/workbook-real-writer.test.ts` builds a production-shaped workbook with
openpyxl (prompt at B, outputs at F-K), then drives `PythonToolRunner`,
`WorkbookGateway` and `WorkbookRowGuardReader` — the real classes, the real
`tools/workbook/*.py`, no substitute anywhere in the path under test — through
`WorkbookStageExecutor.write` and `.verify` with the live row's shape: cited,
scored, **no** target URLs, **no** competitors, no named position.

It asserts the write succeeds, that the empty fields are planned as `null`, that
read-back verifies with no mismatches, that the source is byte-identical
afterwards, and that exactly one output copy is registered. A second test reads
the produced copy back with openpyxl and states the fact the failure turned on: a
blank cell is `null`, never `""`.

Python and openpyxl are required, not optional — the application cannot inspect
or write a workbook without them, so an environment that cannot start them is
broken rather than a reason to skip.

**Mutation-checked:** restoring the empty string fails both tests, and the write
one reports `WRITE_VALIDATION_FAILED: The workbook write was refused; nothing was
written` — the live code and the live message.

### Checkpoint replay begins at WRITTEN — proven live

The resume appended **one** checkpoint record, at WRITTEN. Records 1-10 were
untouched:

```
records before the resume : 11
records the resume added  :  1  -> WRITTEN BLOCKED
stages re-executed other than WRITTEN : none
```

No browser opened, no prompt was submitted and no Screencast artifact was
uploaded: no artifact was written during the resume window, no output workbook
was produced, and the whole resume took two seconds. The source workbook still
matches the approved fingerprint.

`tests/post-capture-orchestration.test.ts` pins the same property automatically —
a run refused at WRITTEN resumes at WRITTEN, reaches VERIFIED, re-enters no
platform stage and uploads no second artifact.

### Recovery: `job-bbc3f880` cannot be resumed as it stands

`WRITE_VALIDATION_FAILED` carries disposition `REVIEW`, and it is **not** in
`RESUMABLE_REVIEW_BLOCKERS` — that list holds `WRITE_PLAN_REJECTED` alone, whose
contract proves nothing was written. `WRITE_VALIDATION_FAILED` does not carry
that proof in general: it is also what a genuine read-back mismatch raises, where
a copy may exist in an unknown state. Resuming past it automatically would be
guessing.

Here the facts are known and good — `errors: []`, `mismatches` naming only cells
the run itself intended, `protected_columns_verified: true`, no output
registered, source fingerprint unchanged — but they are known because a human
read them, which is exactly what a REVIEW blocker asks for.

The operator sequence, once this build is deployed:

```
npm.cmd run build
npm.cmd run worker:once -- --config config/runtime.static-bearer.json
```

Then `resume_run` on the **original** job `job-32a12b42-...` with a new
idempotency key — not on `job-bbc3f880`. The original's last blocker is
`WRITE_PLAN_REJECTED`, which an explicit resume may re-attempt; both jobs share
one run identity and one checkpoint history, so resuming the original replays the
same checkpoints and continues at WRITTEN.

`READY` through `SHARE_URL` replay from checkpoints. The prompt is not
resubmitted and no second Screencast artifact is uploaded.

### Evidence

| Check | Result |
|---|---|
| Build / typecheck | **PASS** |
| Unit tests | **652 / 652** (650 → 652) |
| Real-writer regression | 2 / 2, mutation-checked to the exact live code and message |
| Lint `src/` `tests/` `extension/` | **0 errors** |
| Prettier | new file clean; changed files match Prettier apart from pre-existing CRLF |
| Worker / browser / resume / batch run | **no** |
| Source workbook | unchanged; still matches the approved fingerprint |
| Artifacts or outputs created by the resume | **none** |
| Plan `plan-afe8f985...` rev 1 | untouched |

### What this pair of failures says about the test suite

Two live refusals in a row were both invisible to a green suite, and both for the
same structural reason: the workbook path was tested entirely through a double
that reproduced the *shape* of the real tools and not their *behaviour*. The
real-writer test is narrow on purpose — one row, one workbook — but it is the
first test in this area that could have caught either failure, and any future
change to what a cell may hold belongs in it.

## 48. The recovery instructions in §46 and §47 were wrong — a stage-scoped resume gate, 2026-09-08

### What the operator was told, and what it did

§46 and §47 both ended with a recovery step of the form "call `resume_run` with a
new idempotency key". Both were wrong, in different ways, and the operator
carried out both.

**§47's error is the substantive one.** It said to resume the *original* job
`job-32a12b42` rather than `job-bbc3f880`, on the reasoning that the original's
last blocker was `WRITE_PLAN_REJECTED`, which an explicit resume may re-attempt.
That reasoning is wrong: the resume gate does not read the job record's blocker.
It reads the state `deriveExecutionState` derives by **replaying the checkpoint
file**, and both jobs share one run identity and one checkpoint history. That
history's last blocking event was seq 12, `WRITE_VALIDATION_FAILED` — so resuming
either job was refused identically.

`job-274a4787` was queued on that instruction and did exactly that:

```
05:31:34  ->  QUEUED        by shared-operator
05:33:26  ->  STARTING      claimed
05:33:26  ->  RUNNING
05:33:26  ->  REVIEW_REQUIRED   "The workbook write was refused; nothing was written"
```

Thirty-nine milliseconds, and **no checkpoint record added** — the file still
ends at seq 12. It never reached the write. The gate finalized on the replayed
state and echoed the stored message, which is why a refusal to even try looked
identical to a fresh failure.

**§46's error was smaller but the same shape:** it gave "mint a new idempotency
key" as a bare step, with no instruction to check whether a recovery was already
in flight. A fresh key is precisely what defeats deduplication. The operator
caught this and held rather than queue a fourth.

A related consequence, recorded because it will confuse the next reader:
`worker:once` reporting `claimed 0 job(s)` was correct and meant nothing was
wrong. `claimNext` only ever selects `state = 'QUEUED'`, and by then no job was
queued — `274a4787` had already run and finished.

### The fix: the allow-list is keyed on code *and* stage

`RESUMABLE_REVIEW_BLOCKERS` was a list of codes. It is now a map from code to the
one stage that code may be retried from:

```ts
WRITE_PLAN_REJECTED:     "WRITTEN"
WRITE_VALIDATION_FAILED: "WRITTEN"
```

The stage is the whole point. `WRITE_VALIDATION_FAILED` raised at **WRITTEN**
means the staged copy could not be confirmed: the staging file is deleted, the
rename never happens, and no output is registered, so the destination and the
source are both as they were. The same code raised at **VERIFIED** means a copy
*was* produced and renamed into place and then failed its read-back — a copy in
an unknown state, which is exactly what a human must look at. Keying on the code
alone would have let that through.

`ExecutionState` now carries `lastBlockedStage`, populated from the blocking
checkpoint event, because a blocker code alone cannot answer whether retrying is
safe.

Three conditions gate the retry, and a fourth is deliberately not one:

| Condition | Where it is enforced |
|---|---|
| Explicit authorization | `resumeHumanClearable`, set only for a RESUME job — an ordinary replay never takes this path |
| Blocked stage is WRITTEN | `isResumableReviewBlocker(code, lastBlockedStage)` |
| No output registered | `noOutputWasRegistered(state)` — VERIFIED not COMPLETED, and registration is what verification earns |
| Source workbook unchanged | **Not** re-hashed at the gate. The retry itself binds to the approved fingerprint: the guard read and `writeCopy` both re-inspect and refuse `WORKBOOK_FINGERPRINT_CHANGED`. A gate check would be a check whose answer could change before the write used it. |

The output condition is defence in depth rather than a reachable branch: a
WRITTEN-blocked state cannot have a completed VERIFIED, because VERIFIED requires
WRITTEN to have completed, which would have cleared the block. It is there so a
future path that registers an output differently fails closed instead of
silently.

### Tests

`tests/post-capture-orchestration.test.ts` gained three:

- a validation failure at WRITTEN is resumable, and the recovery executes
  **exactly** `WRITTEN` and `VERIFIED` — no platform stage runs, so no prompt is
  resubmitted and nothing is re-extracted or re-captured; the Screencast upload
  count is unchanged; and one verified output copy exists afterwards where none
  did before;
- the same code at VERIFIED is never resumable, and an explicit resume executes
  no stage at all;
- an ordinary replay, with the blocking condition removed, recovers nothing —
  recovery requires `resume_run`, not merely running the job again.

`tests/workbook-real-writer.test.ts` continues to prove the empty-value
round-trip against the real Python writer.

**Mutation-checked, three ways, each failing only its own test:**

| Mutation | Fails |
|---|---|
| Remove `WRITE_VALIDATION_FAILED` from the allow-list | the WRITTEN-resumable test |
| Ignore the stage, key on the code alone | the VERIFIED-blocked test |
| Drop the `resumeHumanClearable` requirement | the implicit-replay test |

One assertion was found to have been vacuous while writing these: the existing
`outputs.listForJob("job-one")` checks named a job id this fixture never uses, so
they passed against an empty result whatever happened. Corrected to
`job-integration`, which is what the stage is configured with, and the new tests
assert 0 before and 1 after.

### Deployment and recovery

Nothing here queues a resume, runs a worker, opens a browser or starts a batch.
Every existing job, checkpoint, plan and artifact is preserved.

```
npm.cmd run build
```

Then, from the connector, one `resume_run` against **either** job of this run —
they share a checkpoint history, so it makes no difference which — with a new
idempotency key, and a worker to pick it up:

```
npm.cmd run worker:once -- --config config/runtime.static-bearer.json
```

Check `get_run_status` **before** queueing anything, and again after. A job in
`QUEUED` is waiting for a worker and needs no second resume; a job in
`REVIEW_REQUIRED` has already run and finished.

What the recovery does: `READY` through `SHARE_URL` replay from checkpoints,
`WRITTEN` is retried with the existing classification and share URL, and
`VERIFIED` reads the new copy back cell by cell. The prompt is not resubmitted
and no second Screencast artifact is uploaded.

If the retry finds the source workbook edited since approval it stops with
`WORKBOOK_FINGERPRINT_CHANGED` rather than writing — that is the fingerprint
binding doing its job, and the answer then is a new plan, not another resume.

### Evidence

| Check | Result |
|---|---|
| Build / typecheck | **PASS** |
| Unit tests | **655 / 655** (652 → 655) |
| Resume-gate tests | 3 / 3, each mutation-checked |
| Lint `src/` `tests/` `extension/` | **0 errors** |
| Prettier | changed files match Prettier apart from pre-existing CRLF |
| Worker / resume / browser / batch | **not run** |
| Jobs, checkpoints, plans, artifacts | unchanged |

### The pattern in these three sections

§46 assumed one workbook's columns. §47 assumed an empty string survives a round
trip. §48 assumed a job's blocker is what the resume gate reads. Each was
plausible, each passed a green suite, and each was refuted by the live system in
one attempt. The common thread is that the test double answered the question
instead of the real component — and in §48's case, that the recovery instruction
was written from the code's intent rather than from what the code reads.

## 49. Gemini identity resolved from a collapsed sidebar — 2026-09-10

### The measurement that settled it

Operator DOM measurements on the live `gemini-user-profile`:

```
collapsed : document.querySelectorAll("a[href^='/app/']").length  -> 0
expanded  : { links: 14, controls: ["Open sidebar",
                                     "Open menu for conversation actions.",
                                     "Close sidebar"] }
```

The batch execution `job-836b9a3f` (Gemini, row 3) submitted its prompt and then
blocked at `ANSWER_STABLE` with `OPERATOR_REVIEW_REQUIRED`:
*"Gemini conversation identity is DURABLE_IDENTITY_UNRESOLVED."*

The adapter resolves identity two ways and both returned nothing: the address bar
never became `/app/<id>` within 30 polls (~15s, confirmed by the 15.3s gap
between `SUBMISSION_ARMED` and `SUBMITTED`), and the history diff found zero new
conversations.

**The history diff could not have found anything.** It reads
`a[href^='/app/']`, and nothing in the adapter ever expanded the navigation rail
— the `capture.navigation` selector and the collapse control exist, but are used
for screenshots only. Gemini's rail is collapsed by default, so the pre-submission
baseline was zero links and the post-submission read was zero links, on every run.

Two earlier hypotheses were wrong and are recorded as such: Gemini Apps Activity
being disabled (offered with no evidence, and the operator was right to reject
it), and the manual login window being left open (the checkpoints show `READY`
completing cleanly).

### What the old artifact could not tell us

`candidatesConsidered: 0` is produced identically by "the rail was collapsed so
nothing was visible" and "links were visible but no conversation was created".
The artifact recorded neither the baseline size nor the links seen, so the two
were indistinguishable after the fact — on an execution that had already spent
its one submission.

### The fixes

**1. Expand before reading history, idempotently.** New `history.expand`
selector, `button[aria-label='Open sidebar' i]`, `EXACTLY_ONE`. The registry
filters to *visible* candidates before checking cardinality, which is what makes
this idempotent: "Open sidebar" and "Close sidebar" both exist in the DOM at
once, and when the rail is already expanded the open control is hidden, resolves
to nothing, and is never clicked. A blind toggle would have closed the very list
it exists to read — the operator flagged this before any code was written.

**2. Let the list settle before trusting it.** `#settledConversationLinks`
expands, then reads until two consecutive reads agree. A baseline captured while
the list is still filling records fewer conversations than exist, and every entry
arriving afterwards then looks new. That is not a missed match but a **wrong**
one: it would attribute this execution to someone else's conversation.

**3. Poll the history diff.** Previously the address bar got 30 chances across
15s and history got exactly one look, at the instant the budget expired. Gemini
commonly writes the history entry as the answer streams. The same test is now
applied repeatedly — never relaxed: exactly one new conversation, exactly one
user turn, and that turn equal to the approved prompt are all still required.

**4. An unresolved identity records what it observed** — links seen, baseline
size, address bar — so this can never again be ambiguous after the fact.

**5. The attribution guard applied only within one process.** `#durable` is an
in-memory `Map` written solely by `SUBMITTED` and read at `ANSWER_STABLE`, and
the guard read `durable !== undefined && (AMBIGUOUS || UNRESOLVED)`. On a resume
in a fresh worker, `SUBMITTED` is replayed from its checkpoint rather than
executed, so the map is empty, `durable` is `undefined`, and the guard **fell
through** — reading whatever answer the page happened to show, with no
attribution at all.

Today the orchestrator masks it, because `OPERATOR_REVIEW_REQUIRED` is not in
`RESUMABLE_REVIEW_BLOCKERS`. But it means the obvious recovery — adding that code
to the allow-list — would not have re-established attribution, it would have
**silently skipped** it. An absent check is not a passed one, so it now stops.

### The test double was hiding a wrong answer

While mutation-testing, `FakeGeminiPage.goto` was found to leave the previous
user turns on screen when navigating to a conversation it did not know. So a
recovery that landed on the **wrong** conversation still saw one user turn
matching the approved prompt and verified cleanly. A double that cannot show a
wrong answer cannot catch one being accepted. Navigation now replaces what is on
screen, including with nothing.

That change surfaced a test asserting staleness by mutating turns a real
navigation would have replaced; it now models both failure modes — new-chat
leaving a turn, and the fresh-chat address still showing one.

This is the third time in this sequence that a fake answered the question instead
of the real component (§46 selectors, §47 the empty-string round trip, §49 the
navigation). The pattern is worth naming: **when a double is the only witness, it
decides the verdict.**

### Tests

Four in `tests/gemini-adapter.test.ts`, each mutation-checked against the fix it
pins:

| Mutation | Fails |
|---|---|
| Never expand the rail | the baseline-expansion test |
| Click without visibility filtering | expansion + already-expanded tests |
| Trust the first history read | the settling test |
| Absent identity falls through again | the fresh-process attribution test |

Mutation C initially reported a false pass twice: once because the mutation did
not apply (no assertion on the replacement) and once because the test asserted
only *that* a conversation was recovered, not **which**. Both are fixed — the
mutation now asserts its target, and the test asserts the recovered URL.

### `job-1b7d8682` — the specific remaining blocker

Recovery of the already-submitted Gemini conversation is **not available**, and
the chain is:

1. The orchestrator refuses the resume: `OPERATOR_REVIEW_REQUIRED` is not
   resumable, so no stage runs. Making it resumable is exactly the bypass fix 5
   closes.
2. Even if reachable, identity is derived inside `SUBMITTED`, which is
   checkpointed `COMPLETED` and never re-executes. The improved resolver cannot
   run for this execution.
3. Re-establishment at `ANSWER_STABLE` would be needed. The differential test
   cannot be rebuilt — `historyBaseline` is not persisted; the artifact carries
   `armedAtConversationUrl`, `baselineUserTurnCount`, `userTurnCountAfter`,
   `promptSha256` and the control observation, and no link list. An **absolute**
   test would work instead and is stronger: the conversation whose single user
   turn equals the approved prompt exactly, requiring exactly one match.
4. **Whether that conversation exists is still unconfirmed.** Building a recovery
   for a conversation that may not exist is premature.

Perplexity (row 4) has never started: `failurePolicy` is `STOP` and
`execution-runtime.ts:112` breaks the loop on any non-completed execution, so it
is unreachable until Gemini's execution completes.

The outstanding measurement is whether a conversation containing the approved
row-3 prompt exists in the expanded sidebar, with exactly one user turn and a
generated answer.

### Evidence

| Check | Result |
|---|---|
| Build / typecheck | **PASS** |
| Unit tests | **661 / 661** (657 → 661) |
| Gemini adapter suite | 33 / 33, four mutations each failing only their own test |
| Lint `src/` `tests/` `extension/` | **0 errors** |
| Prettier | clean on changed files |
| Worker / resume / browser / batch | **not run** |
| ChatGPT row 2 | VERIFIED, untouched |
| Jobs, checkpoints, plans | unchanged |

## 50. Gemini row 3 re-planned under recorded uncertainty — 2026-09-10

### The uncertainty, recorded deliberately

`job-836b9a3f` (batch) and its resume `job-1b7d8682` submitted the approved row-3
prompt to Gemini at **2026-09-10T10:54:11.858Z**. The submission observation
records `strategy: JAVASCRIPT_CLICK` and `baselineUserTurnCount: 0 →
userTurnCountAfter: 1`.

No conversation was ever created for it. Confirmed three ways:

- the address bar never became `/app/<id>` across 30 polls (~15s);
- the profile's Chrome history holds **23** Gemini conversations, all about
  Toronto fine-art printing from 26 and 31 August, plus the operator's manual
  visit to a non-existent URL — **none** visited between 10:50 and 11:05 UTC;
- the operator inspected the expanded sidebar directly: no entry relating to
  freight, logistics, rail or road.

**It is not known whether that prompt reached Gemini's servers.** The adapter's
evidence of submission is a local DOM observation — a rendered user turn after a
synthetic click. `FAILED_SUBMISSION_ZERO_TURNS` catches "no turn appeared"; there
is no check for "a turn rendered locally and was never committed". So the two
possibilities remain open:

1. the click painted a turn and the SPA never submitted — nothing reached Google;
2. the request was delivered and only the conversation record failed.

The operator authorised **one** fresh Gemini execution accepting possibility 2,
i.e. accepting that this row may carry two submissions of the same prompt. That
acceptance is recorded here because it bears on the benchmark's integrity and
cannot be inferred from the run records alone.

**The original attempt's evidence is preserved and must not be deleted**:
`runs/user/main/run-job-836b9a3f-…-09c181296ae812d5/` (checkpoints + submission
observations) and the queue rows for `job-836b9a3f` and `job-1b7d8682`. A
replacement plan mints new run identities and does not touch them.

### What the replacement plan covers

A new plan over the same workbook (`68bb6e05-…`), same scope `FULL`, same target
`mcpint3-20260907t172941.invalid`, restricted to `["gemini", "perplexity"]` —
rows 3 and 4. ChatGPT row 2 is excluded by that platform filter, so its VERIFIED
result under `plan-afe8f985` revision 1 is untouched and is not re-run.

The new plan carries its own two gates. Gate 2 cannot be given in advance: the
application refuses `approve_pilot` unless the named pilot job has reached
`COMPLETED`, and its purpose is a human looking at evidence that does not exist
until the pilot runs. The operator's blanket authorisation covers *initiating*
the rerun; the pilot approval still has to follow the Gemini result.

### Fixes this run depends on (§49)

- the navigation rail is expanded before the history baseline and before every
  post-submission read;
- the conversation list must agree with itself twice before it is trusted;
- the history diff is polled rather than sampled once;
- an unresolved identity records links seen, baseline size and address bar;
- an **absent** in-memory identity now blocks `ANSWER_STABLE` instead of falling
  through, so a resume in a fresh worker can never read an unattributed answer.

`worker:once` loads `.build` afresh on each invocation, so a rebuild before the
run is sufficient; no worker restart is required.

### The standing gap, not fixed

Submission is still evidenced by DOM state alone. If the fresh attempt fails the
same way, the fix is to require a server-side signal — a durable conversation id
or an observed response — before `SUBMITTED` is checkpointed, rather than a
rendered turn. That is a change to the submission protocol and was not made
speculatively.

If the fresh Gemini attempt becomes `AMBIGUOUS` or `UNRESOLVED`, it stops for
review and **must not be resubmitted automatically**. It has already been
submitted at least once, and possibly twice.

## 51. Perplexity classified nothing because two adapters disagreed on the artifact — 2026-09-10

### The live failure

Gemini row 3 reached **VERIFIED** on the replacement plan
`plan-365c5b48` — the §49 sidebar fixes worked. The batch then stopped:

```
job-6ca7dcd9  BATCH  REVIEW_REQUIRED
  row 4 perplexity: READY..EXTRACTED all COMPLETED
                    CLASSIFIED BLOCKED  EXTRACTION_REVIEW
                    "The deterministic citation classifier did not return a usable result"
```

The message reads as a judgement about the content. It was not. **The classifier
never ran.**

The extraction was complete and correct: 19 deduplicated links, every one
`answerAssociated`, across 12 research hosts (`pmc.ncbi.nlm.nih.gov`,
`essd.copernicus.org`, `ntrs.nasa.gov`, `drought.gov`, `nature.com`,
`sciencedirect.com`…), with 2,534 characters of answer text. Exactly what row
4's soil-moisture-sensor prompt should produce.

### Root cause: producer and consumer disagreed, and nothing checked

`ClassificationStageExecutor` reads three fields from every adapter alike:

```ts
interface ExtractionArtifact {
  readonly citationState: "PRESENT" | "ABSENT" | "UNKNOWN";
  readonly links: readonly string[];
  readonly answerText: string;
}
```

| Adapter | Artifact keys |
|---|---|
| ChatGPT (VERIFIED) | `schemaVersion, adapterVersion, answerText, answerLength, citationState, links` |
| Gemini (VERIFIED) | same |
| **Perplexity** | `answerText, answerLength, state, raw, deduplicated` |

Perplexity persisted its own internal observation verbatim. So
`extraction.links` was `undefined`, `JSON.stringify(undefined)` returned
`undefined`, `writeFileSync` threw a TypeError, and the method's bare
`catch { return undefined }` swallowed it. `citationState` was `undefined` too,
so even a successful write would have passed `--citations-rendered unknown` --
an automatic review.

TypeScript could not catch it: the artifact is read through
`readJsonArtifact<ExtractionArtifact>`, a **cast over parsed JSON**. The
interface is a claim about the file, not a check of it.

This is the fourth failure in this sequence with the same shape -- something
asserted rather than verified (§46 hard-coded columns, §47 an empty string that
does not round-trip, §49 a test double that could not show a wrong answer, and
now an interface that describes a file nobody validated).

### The three fixes

**1. Perplexity emits the shared contract.** `toExtractionArtifact()` projects
the observation into `schemaVersion`, `adapterVersion`, `citationState`, `links`
(the `href`s of answer-associated entries), `answerText` and `answerLength`. The
richer `raw` and `deduplicated` are carried alongside: they record each link's
control type and answer association, which a flat list cannot express. Extracted
as a named exported function so a test can hold it against the consumer's own
check rather than against a restatement of it.

**2. The consumer validates instead of casting.** `describeExtractionGaps()`
names every field that fails the contract, and the blocker now says *which*:
"the extraction artifact does not satisfy the classification contract:
citationState is absent…, links is absent…". The bare `catch` also records the
tool's own failure message rather than discarding it. Naming the field is the
difference between a five-minute diagnosis and a long one.

**3. `EXTRACTION_REVIEW` is resumable at `CLASSIFIED`, and only there.**
Classification is a pure function of an artifact already on disk: at
`CLASSIFIED` the prompt is checkpointed `SUBMITTED` and never sent again,
nothing is written to a workbook and no evidence is uploaded, so re-running it
re-reads stored content and computes again. Stage-scoped like the other two
entries -- the same code raised by an adapter at `SOURCES_SETTLED`, where what
the page showed is genuinely uncertain, still stops for a human.

The allow-list now reads:

```ts
WRITE_PLAN_REJECTED:     "WRITTEN"
WRITE_VALIDATION_FAILED: "WRITTEN"
EXTRACTION_REVIEW:       "CLASSIFIED"
```

### Tests

Five, each mutation-checked against the fix it pins:

| Mutation | Fails |
|---|---|
| The projection drops `citationState` | both adapter-contract tests |
| The consumer casts instead of validating | the missing-field test |
| `EXTRACTION_REVIEW` resumable at another stage | the stage-scoping test |

The stage-scoping test also asserts the codes that must never become resumable
anywhere: `CONTAMINATED_DUPLICATE_SUBMISSION`, `SUBMISSION_REVIEW` and
`OPERATOR_REVIEW_REQUIRED`.

`writeExtraction` in the fixture gained a `body` option so a test can write a
non-conforming artifact. A fixture that can only produce valid artifacts cannot
reproduce a producer/consumer divergence.

### Recovery

No resubmission and no human citation call are needed. The extraction is durable
and complete; only classification failed, and it is a pure recomputation. With
the fixes deployed, an explicit `resume_run` on `job-6ca7dcd9` re-runs
`CLASSIFIED` from the stored artifact and continues through `CAPTURED`,
`UPLOADED`, `SHARE_URL`, `WRITTEN` and `VERIFIED`.

The classifier will run on this content for the first time. Against a target of
`mcpint3-20260907t172941.invalid`, with none of the 19 links on that host, `N` is
the expected verdict -- but that is the classifier's call, and a genuine review
verdict on its own merits would be a real one worth reading.

### Evidence

| Check | Result |
|---|---|
| Build / typecheck | **PASS** |
| Unit tests | **666 / 666** (661 → 666) |
| Lint `src/` `tests/` `extension/` | **0 errors** |
| Prettier | clean on changed files |
| Worker / resume / browser | **not run** |
| ChatGPT row 2, Gemini row 3 | VERIFIED, untouched |
| Perplexity extraction artifact | preserved, 19 links intact |

### Correction: fixing the producer did not recover the stored row

The first attempt at this recovery failed, and the reason is worth recording.

Correcting the Perplexity adapter makes *future* extractions conform. It does
nothing for work already captured: a run blocked at `CLASSIFIED` replays
`EXTRACTED` from its checkpoint rather than re-executing it, so the stored bytes
are never rewritten. The resume (`job-94e1f800`) duly re-ran classification,
read the same pre-contract artifact, and refused it again — this time with the
precise message the new validation produces:

```
The extraction artifact does not satisfy the classification contract:
citationState is absent or not one of PRESENT/ABSENT/UNKNOWN, links is absent or not an array
```

Better diagnosis, same outcome. The recovery claim made before that run was
wrong.

**`migrateLegacyExtraction()`** closes it at the read boundary. Extraction
artifacts are durable and outlive the adapter version that wrote them, so the
reader has to understand the shapes it may meet. An artifact carrying no
`schemaVersion` predates the shared contract, and the same facts are recoverable
from it under different names: `state` is the citation state, and the
answer-associated entries of `deduplicated` are the links. Nothing is inferred
or defaulted — an unrecognised state is not laundered into the contract field,
and an artifact carrying neither shape still fails the check that follows.

Two further tests, both mutation-checked: a pre-contract artifact is classified
rather than refused, and migration recovers exactly the answer-associated links
while inventing nothing. The earlier "names the missing field" test was
retargeted at an artifact carrying neither shape, since the shape it used is now
legitimately recoverable.

Unit tests **668 / 668**.

## 52. Capture returns to the conversation it recorded — 2026-09-10

### The failure

`job-7ece564f`, a resume of batch `job-6ca7dcd9`, cleared `CLASSIFIED` (the §51
migration worked — `citation: N`, `score: 0`, no review reasons) and stopped five
seconds later:

```
CAPTURED  BLOCKED  CAPTURE_LAYOUT_NOT_READY:
          confirmed Perplexity conversation, Sources, or sticky-composer container is unavailable
```

`captureEvidence` called `page.reload()` on whatever page was open. On a resume,
`READY` through `EXTRACTED` are replayed from checkpoints rather than executed,
so nothing had ever navigated to the conversation and the reload refreshed a page
that was not it.

This is the third instance of one pattern: **behaviour that only works when the
earlier stages ran in the same process.** §49 was the in-memory Gemini identity;
§51 was an artifact written by an older adapter; this is a browser left wherever
a fresh session opens it.

### The fix, in the layer that owns artifacts

The conversation address was already durable — the `SUBMITTED` observation
records `conversationUrl`. Nothing read it.

`recoveredConversationUrlFrom()` in `execution-orchestrator.ts` reads it from the
`SUBMITTED` checkpoint's own artifact and passes it on
`StageExecutionContext.recoveredConversationUrl`. Artifact reading stays in the
application layer; the browser layer holds no repository and receives the address
already read.

Selected by **stage**, not by position: the `SUBMISSION_ARMED` observation
records where the prompt was typed -- the platform's home page -- and would be a
silent downgrade. Validated only as far as this layer can honestly judge:
present, a string, HTTPS. Whether it is a conversation of a given platform is the
adapter's question.

`planCaptureNavigation()` decides what capture does, extracted from the adapter so
the whole recovery behaviour is testable without a browser:

| Page is | Recorded address | Action |
|---|---|---|
| a conversation | anything | `RELOAD` — unchanged in-session behaviour |
| not a conversation | present | `NAVIGATE` to it |
| not a conversation | absent | `REFUSE` |

After navigating, the adapter re-checks that it landed on a durable conversation
URL. A removed conversation redirects to the home page, and capturing that would
file an unrelated screenshot as this execution's evidence.

The `CAPTURE_LAYOUT_NOT_READY` message now names which containers were missing
and the address they were looked for at, instead of listing all three whatever
the cause.

### Tests

Nine, each mutation-checked:

| Mutation | Fails |
|---|---|
| Capture always reloads, never navigates | the navigate and refuse tests |
| Recovery accepts the armed observation too | the stage-selection test |
| The blocker reverts to the undifferentiated message | both diagnostic tests |

The stage-selection test initially passed under its own mutation, because array
order happened to favour `SUBMITTED`. It now asserts an arming recorded *after*
the submission -- a re-arm on retry -- does not displace it, which pins the stage
filter rather than the ordering.

### Evidence

| Check | Result |
|---|---|
| Build / typecheck | **PASS** |
| Unit tests | **676 / 676** (670 → 676) |
| Lint `src/` `tests/` `extension/` | **0 errors** |
| Prettier | clean on changed files |
| Worker / resume / browser | **not run** |
| ChatGPT row 2, Gemini row 3 | VERIFIED, untouched |
| Perplexity stages through CLASSIFIED | preserved, 10 checkpoints |
