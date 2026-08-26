# Platform Workflows

## Common contract

Apply the same contract to ChatGPT, Gemini, and Perplexity:

1. Open the official consumer site.
2. Verify platform identity and visible login/model/search mode.
3. Start a fresh conversation.
4. Submit the exact workbook prompt once.
5. Wait for a rendered answer using generation state and text stability.
6. Extract visible answer text and answer-associated citation/source links.
7. Determine whether a citation area rendered at all (see below) and capture evidence.
8. Record blockers without bypassing them.

Do not add a follow-up prompt, switch a search/research mode, choose a different model, or enable personalization unless the approved run plan requires it.

## Deciding `--citations-rendered`

`scripts/classify_citations.py` requires this declaration, and it is the only
thing separating a genuine `N` from a broken extraction. Decide it from the page,
not from the link list:

- Inspect the **accessibility tree** for citation/source controls in the answer area.
- Citation controls present → `yes`. If `yes` and zero links were captured, that is
  an extraction failure and the script correctly returns `EXTRACTION_REVIEW`.
- No citation controls anywhere in the answer → `no`. A confident `N`.
- Cannot establish it → `unknown`, which forces review.

Record the accessibility-tree observation in the row notes. Two rows of the first
production run were genuine `N` results on Gemini precisely because the answer
rendered no citation area at all; that is a finding, not a failure.

## Answer versus sources cross-check

Before classifying other providers, cross-check the source list against the
**visible answer text**. A domain that appears only in a sources panel, and is
never named in the answer as a provider, is background material and must not be
counted. Cross-check every row; do not infer from an earlier row.

## ChatGPT

- Open a new chat before each execution.
- **Verify the mode is consumer Chat.** ChatGPT may default to **Work mode**,
  which changes retrieval behaviour and invalidates comparison with other rows.
  Switch to Chat before submitting, and record the visible mode.
- Verify the message composer is ready.
- Submit the exact prompt.
- Wait until generation controls indicate completion and the answer is stable.
- Extract links from the answer and its source/citation UI, excluding navigation/account/help links.

## Gemini

- Open a new Gemini chat before each execution.
- Verify the expected account and model/mode when visible.
- **Known issue — input focus.** The composer intermittently loses focus, so the
  prompt is not entered or is entered partially. Recipe: click the composer
  directly, confirm the caret is present, type the prompt, then **read the
  composer back and compare it to the exact prompt before submitting**. Never
  submit unverified text.
- **Report the focus workaround** in the row notes each time it is used. It is a
  platform quirk the operator needs visibility into, not something to fix silently.
- Submit the exact prompt.
- Wait until the response and any source panels finish rendering.
- Expand any collapsed sources panel before extraction and capture.
- Extract only links structurally associated with the answer or sources.

## Perplexity

- Start a new thread before each execution.
- Verify the approved focus/model/research mode when visible.
- Submit the exact prompt.
- Wait until answer generation and source rendering finish.
- **Expand the Links / Sources tab fully before extracting.** A collapsed list
  shows only the first few sources; the first production run missed roughly 60% of
  one row's sources this way and had to be re-extracted.
- **Exclude the "More Results" module.** Those are discovery suggestions, not
  answer citations. In practice this is where unrelated blogs, out-of-region
  studios and forum threads come from.
- Extract citations from the answer/source area only.

## Completion detection

Combine:

- answer container exists;
- stop/generating control is absent or inactive;
- answer text remains unchanged for a stability window;
- citations/source controls have rendered, or their absence has been confirmed;
- no error, continuation, or retry control remains.

If the answer is truncated or requests continuation, mark `NEEDS_REVIEW`. Do not send "continue," because that changes the benchmark.

## Blockers

Stop and classify:

- login required;
- OTP or CAPTCHA;
- consent/security challenge;
- usage limit;
- network error;
- response timeout;
- refusal/platform error;
- changed UI or missing expected controls.

Capture safe evidence if permitted and request manual action. Never bypass the blocker.
