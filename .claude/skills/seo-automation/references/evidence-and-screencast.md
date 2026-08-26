# Evidence and Screencast

When screenshot evidence is included in the approved task scope, capture one full-page screenshot per prompt-platform execution from a fresh conversation. If screenshot evidence is not in scope, do not create it merely because the workbook contains an evidence column. Because every captured execution runs in its own new chat, the whole page is the evidence — prompt, answer and citations in a single legible image when citations are relevant to the requested scope.

## Capture rules

1. **One fresh chat per execution.** Never capture a thread that contains an
   earlier prompt; the image must show this execution only.
2. **Close the Claude side panel before capturing.** Always, on every platform.
   An open panel narrows the page and overlays the answer.
3. **Expand everything that must appear in the image first** — see the
   per-platform note below. Perplexity in particular hides most sources behind a
   collapsed Links tab, and a capture taken before expanding is incomplete evidence.
4. Capture the **entire conversation**, not the viewport.
5. **Validate the saved image before it counts as evidence** — see
   [Validate every capture](#validate-every-capture). A capture that fails
   validation is recaptured, never uploaded.
6. **Rename the file before upload** to the deterministic name below.
7. Only then upload.

### Capture method

Resolve the method **once, on pilot row 1**, and record the choice in the frozen
run plan so the whole batch is captured the same way:

- **Preferred:** the browser tool's own full-page capture, if it produces a
  complete top-to-bottom image of a long chat. Fewer steps, no download to rename.
- **Approved alternative/fallback:** the **Awesome Screenshot** extension installed and configured in the exact Chrome session/profile controlled by Playwright MCP → **Capture entire page** → save the image. This is especially suitable when MCP is connected to the operator's existing Chrome via Playwright MCP browser-extension mode, which preserves installed extensions. Verify the capture action can actually be invoked by automation during readiness/pilot; do not assume Playwright can click Chrome-toolbar UI simply because the extension icon is visible. If automated invocation is unavailable, use the browser tool's full-page capture or mark manual evidence capture as required.

Verify on row 1 that the browser tool can still act with its side panel closed. If
it cannot, the sequence becomes: extract data → close panel → capture → reopen
panel. Record which sequence applies; do not rediscover it every row.

### Per-platform capture notes

- **Perplexity** — open and fully expand the **Links / Sources** tab before
  capturing, so citations are inside the image.
- **Gemini** — expand any collapsed sources panel. When no citation area exists at
  all, the screenshot must still show the full answer, which is what evidences a
  genuine `N`.
- **ChatGPT** — confirm the visible mode is consumer **Chat** before the prompt was
  submitted; the mode indicator should be inside the captured page. ChatGPT scrolls
  an inner container while `<body>` stays at viewport height, so `fullPage: true`
  routinely returns a viewport-sized image that passes silently. Always run the
  dimension check below on ChatGPT captures.

## Validate every capture

`fullPage: true` is a request, not a guarantee. On ChatGPT, Gemini and Perplexity
the conversation lives inside an inner scroll container while `<body>` itself never
scrolls, so the full-page flag captures a single screenful and still reports
success. Never assume `fullPage: true` produced a complete image.

Validate every capture before treating it as evidence.

### Required dimension check

1. Read the saved image's real pixel dimensions **from the file**, not from the
   capture call's return value.
2. Read the live viewport height (`window.innerHeight`) and the conversation
   scroller's `scrollHeight`.
3. Classify:
   - image height **<=** viewport height -> **viewport capture. Rejected.**
   - image height materially below the scroller's `scrollHeight` -> **cropped.
     Rejected.**
   - otherwise -> candidate, continue to the content check.

An image whose height equals the viewport exactly is the signature failure. Treat
an exact match as proof of a viewport capture, never as a coincidence.

### Required content validation

An accepted image must contain, uncropped:

- the submitted user prompt;
- the complete AI answer, through its final line;
- the citations/sources area when citations are relevant to the requested scope,
  or visible evidence that the answer rendered none, which is what evidences a
  genuine `N`;
- no truncated response content at any edge.

Confirm these against the page rather than assuming the tool worked. If any
element is missing, the capture is not evidence. Recapture it.

### Conversation-container capture strategy

For ChatGPT, Gemini and Perplexity, when a full-page capture fails the checks
above, capture the scrolling conversation container instead of the page:

1. Locate the element that actually scrolls — the ancestor whose `scrollHeight`
   exceeds its `clientHeight`, not `<body>`.
2. Capture that element directly as an element screenshot, which renders its full
   scroll height; or
3. Temporarily expand the scroller to its content height, capture, then restore
   the original styles; or
4. Fall back to the recorded Awesome Screenshot method.

Re-run the dimension and content checks on the result. Record the strategy the
batch settles on in the frozen run plan, exactly as the capture method itself is
recorded, so every row is captured and validated identically.

### File naming

```text
{RUNID}_{ROWID}_{PLATFORM}_full.png
```

Awesome Screenshot names downloads on its own, so **rename before upload**. An
unnamed or default-named file is how evidence ends up attached to the wrong row.
Verify the renamed file belongs to the current execution key before uploading.

## Screencast ownership

Claude is the orchestrator; Playwright is the browser actor. When Screencast is in the approved task scope, Claude instructs the connected Playwright MCP tools to open/navigate the Screencast web application, select the approved folder, upload the current screenshot, read the completed share URL, and return it for validation/writeback. Claude does not separately operate a second browser.

## Screencast configuration

Frozen project defaults. Confirm them once at preflight; do not re-ask per row.

| Setting | Value |
|---|---|
| Destination folder | `seo test` |
| Share privacy | Only people with the link |
| Title pattern | `{RUNID}_{ROWID}_{PLATFORM}` |
| Expected share URL | `https://` on the Screencast share domain |

The Starter plan offers no public or indexed sharing tier, so "Only people with
the link" is the maximum available visibility. State this once in the run plan
rather than raising it as a new finding on every run.

To override for a different client or library, the operator must say so at
preflight, and the override goes into the frozen run plan.

### Before the first upload

Verify that the active destination folder is `seo test` before uploading anything.
Open the library, confirm the folder exists and is selected, and confirm the
signed-in account. A first upload that silently lands in the root library — and is
then moved by hand — is a preventable failure, not an acceptable one.

## Upload workflow

1. Confirm the renamed image belongs to the current execution key.
2. Upload into the confirmed `seo test` folder.
3. Wait for processing and **confirm the item reaches a completed state**.
4. Open share controls.
5. Read the share URL from the visible page.
6. Validate HTTPS, the expected domain, and the intended access level.
7. Record `UPLOADED`, then `SHARE_URL`, in the run checkpoint **before** any
   workbook or Sheet write.

If upload status is uncertain, search the library by the deterministic title
before uploading again, so an interrupted upload does not become a duplicate.

If automatic upload is impossible, prepare the evidence and mark
`MANUAL_SCREENCAST_REQUIRED`. Ask the operator to upload it and supply the URL. Do
not mark the execution complete until a valid URL exists when evidence upload is
mandatory.

## Retained artifacts

Keep the renamed full-page PNG in the run artifacts even after upload. If a
Screencast link is later lost or the folder is reorganized, the local evidence is
what allows a row to be re-verified without re-running the prompt.
