# SEO Citation Automation — Project Handoff

**The single authoritative handoff for this project.** It absorbs and replaces
`HANDOFF-2026-08-27.md`, which was deleted on 2026-09-03; that document's content
is Part III below, unchanged in substance.

**Last work session:** 2026-09-05 · **Document verified:** 2026-09-05

---

## How to read this document

| Part | Covers | Numbering |
|---|---|---|
| **I** | Current state — what works, what is verified, what is outstanding | unnumbered |
| **II** | The manual pilot of 2026-08-24 — platform recipes and the original blockers | **sections 1–10** |
| **III** | Local production implementation, 2026-08-27 → 2026-08-31 | sections 11–28 |
| **IV** | Remote MCP application, 2026-09-03 → 2026-09-04 | sections 29–35 |
| **V** | Deployment, 2026-09-05 → — source control, static bearer, local bring-up | sections 36–38 |

> **Part II's numbering is load-bearing and must not be renumbered.** Source and
> test comments in `src/`, `tests/` and `e2e/` cite it by number:
> **4.2** completion detection · **4.3** Gemini · **4.4** Playwright click
> unreliability · **6** platform recipes · **7** screenshot validation.
> `ARCHITECTURE.md` also cites the locked decisions in section 5.
>
> Parts II and III carry their own status lines, which are historical. Part I is
> the only place to read current state.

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

**Phase 5B is in progress and deliberately paused (§38).** The operator chose to
defer per-user OAuth and deploy first with a shared static token, so a third
authentication mode was added (§37). The work is now a **local loopback bring-up**
that proves the whole path with no public exposure. It is paused at the one step
only the operator can take: generating the token.

**Still true: nothing is deployed.** No public endpoint, tunnel, DNS record,
cloud resource or external account exists. No live browser job has run since
2026-09-03.

**The project is now under version control** (§36). Three commits on
`feature/remote-mcp-deployment`; nothing pushed.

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

No input workbook was ever modified. `pilot1.xlsx` remains `4c6775fb…`.

---

## Validation state — re-run and verified 2026-09-04

| Check | Result | Note |
|---|---|---|
| Typecheck (`tsc --noEmit`) | **PASS** | |
| Unit tests (`npm run test:unit`) | **558 / 558** | 291 → 445 across the four MCP phases, → 526 in Phase 5A, → 558 with static bearer |
| MCP protocol integration | **12 / 12** | Real loopback server, real SDK client |
| SQLite, worker, execution runtime | **37 / 37** | |
| Skill Python tests | **118 / 118** | And 118/118 against the canonical tools directly |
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
> defer per-user OAuth in favour of a shared static token (§37). The current
> state is a local loopback bring-up, paused (§38).

## 36. Source control — the project is committed

`feature/remote-mcp-deployment`, branched from `59dd79f`. **Nothing pushed.**

| Commit | What |
|---|---|
| `805f3d5` | `chore:` stop tracking operator evidence, client workbooks and run artifacts |
| `7787122` | `feat:` remote MCP application with production OAuth resource server (Phases 1–5A, 237 changes) |
| `2fa044b` | `feat:` add a STATIC_BEARER authentication mode alongside OAuth |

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

## 38. Local static-bearer bring-up — PAUSED at token generation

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
