# SEO Citation Automation — Session Handoff

**Session date:** 2026-08-24 · **Written:** 2026-08-25
**Status:** Manual pilot complete. Architecture decisions locked. **No production code written yet.**
**Next action:** produce the production architecture document (was in progress when the session ended).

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

- **ChatGPT** — `webdesk`, Plus, consumer Chat mode, model shown as "5.6 Sol", reasoning "High"
- **Gemini** — Arushi S `arushi@webdeskinc.com`, **Work** account, mode **Flash**
- **Perplexity** — signed in
- **Screencast** — `arushi`, **Starter** plan, video usage 0/25, folders `seo test` and `totalimagework`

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

The first ChatGPT capture was cropped (1987px, cut off at studio #3). Cause: captured while the answer was still generating. The DOM read **549 chars** at capture time and **3810 chars** once finished — while `button[data-testid="stop-button"]` was already absent.

**Required signal quorum:** generation indicator absent **AND** text length stable across N polls **AND** terminal affordance present (copy button / follow-up chips) **AND** scroller height stable.

### 4.3 Gemini needs its own adapter

Gemini differs on every axis:

- **`fill()` does not work.** Text lands in a hidden element while the visible composer keeps its "Ask Gemini" placeholder, so the send button stays inert. Must use `pressSequentially()` (real keystrokes).
- **Fade-in animation breaks captures.** ~114 `.animating` spans render at opacity 0; a capture taken during that window produced an image with the prompt and composer but **no answer text at all** (2382x1503, 40KB).
- **Ancestor expansion collapses the layout** — expanding all ancestors dropped the document to **662px**, below viewport. Only `.chat-history` may be expanded.
- **Viewport resize leaves the canvas unpainted** (blank 1536x2400 capture).
- **`body { zoom }` corrupts the render** (5120x674 artifact).

**What works:** reload the conversation URL for a static render (no animation), then expand only `.chat-history`, then `fullPage: true`.

### 4.4 Playwright clicks are unreliable session-wide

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

```
d:\Seo-playwright\
  HANDOFF.md                       <- this file
  pilot_chatgpt_full.png           1536x3786  validated
  pilot_gemini_full.png            1524x2227  validated
  pilot_perplexity_full.png        1520x3068  validated
  .claude\skills\seo-automation\   skill updated (see section 7)
```

Superseded debris, safe to delete: `chatgpt-toronto-fine-art-printing.png`, `chatgpt-toronto-run2-fullpage.png` (rejected, 679px), `chatgpt-toronto-run2-complete.png`, `gemini_debug.png`, `gemini_debug2.png`.

---

## 9. Open questions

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

1. **Produce the production architecture document** — the deliverable in flight when the session ended: architecture diagram, technology choices, browser/session strategy, platform adapter design, unknowns.
2. Probe `setInputFiles` under a persistent context (question 1). Everything Screencast-related is gated on it.
3. Resolve the ChatGPT account security flag (question 2).
4. Only then begin implementation.
