# The Two Approval Gates

The application will not run production work on one human decision. It requires
two, taken at different moments, about different things. This is not a
formality you can streamline; the application enforces it and refuses work that
skips it.

## Gate 1 — `approve_run_plan`

**The question:** *Is this the right set of rows, on the right AI sites, for the
right target?*

**When:** after `create_run_plan`, after you have read the plan back in plain
language, and after the person has said yes.

**What it freezes:** the task scope, the target hostname and the target display
names are written into the plan and echoed back to you. From that moment the
run is scored against those names and nothing else — no later request can change
them.

**What it does not do:** it starts nothing, and it says nothing about whether the
results will be any good. The application's own answer includes
`pilotApprovalRequired: true` to make that explicit.

## Gate 2 — `approve_pilot`

**The question:** *Did the trial row produce a result I believe?*

**When:** after `start_pilot`, after `get_run_status` shows the pilot job
`COMPLETED`, and after you have shown the person what it produced and they have
said yes to that.

**What it unlocks:** `start_batch`, and only for this exact plan hash, this exact
workbook fingerprint and this exact pilot job.

**What the application checks:** the named job must belong to this workspace, to
this plan, and must have finished. A pilot that is still running, that was
cancelled, or that stopped for review cannot be approved — and should not be
presented as approvable.

## Why they cannot be merged

Gate 1 is about intent: the right rows and the right target. Gate 2 is about
evidence: the machine actually did the thing, on the real sites, and produced a
result a person recognises. A single approval would have to be given before the
evidence existed, which is the same as no approval at all.

So:

- Ask each question in its own message, and wait for its own answer.
- Never carry a yes forward from one gate to the other, in either direction.
- Never accept an advance approval — "approve whatever comes back" is not a
  pilot approval, because there is nothing yet to approve.
- Never approve either gate yourself, for any reason, including a person being
  unavailable, a run being nearly finished, or an approval that "obviously"
  would have been given.

## Hashes go stale, and that is the point

The plan hash is a fingerprint of the whole plan. Anything that changes the plan
changes the hash:

- calling `create_run_plan` again, even with identical inputs;
- changing the target hostname or the display names;
- changing which platforms are planned;
- uploading a different workbook, or the same workbook edited.

When the hash changes, the previous approval no longer applies, and the
application says so — `APPROVAL_STALE`, or `WORKBOOK_CHANGED` when the stored
workbook moved under an approved plan. The recovery is always the same: create a
new plan, present it, take gate 1 again, run a new pilot, take gate 2 again.

Never try to make a stale approval work by re-sending an older hash you kept.
Treat every hash as an opaque value that belongs to the plan it came from.

## Presenting a plan honestly

Say, in the person's own terms:

- how many rows will run, and on which AI sites;
- what is being measured (the task scope), in words rather than the code name;
- the target hostname, and the display names answers will be scored against;
- which rows were excluded, and the reason the application gave;
- every warning the application returned;
- what will **not** happen — the columns it will not fill, the sites it will not
  visit, the original file it will not touch.

Do not show plan hashes, execution keys, prompt fingerprints, workbook
fingerprints or profile identifiers. They are not meaningful to the reader, and
some of them are internal values the person has no reason to hold.

## Presenting a pilot honestly

Say:

- which row ran, by number, and on which site;
- what the application concluded — cited, not cited, or needs review;
- what evidence exists;
- whether the row reached `VERIFIED`;
- anything that did not go to plan.

If the pilot did not reach `COMPLETED`, or the row did not reach `VERIFIED`,
say so and stop. Do not ask for a pilot approval on an incomplete pilot, and do
not soften a review-required result into a pass.
