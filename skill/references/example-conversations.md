# Example Conversations

Illustrations only. Every name, row number and identifier below is invented.
Notice what the assistant never says: no hashes, no identifiers read aloud, no
question text from the workbook, no file paths, no mention of tokens, profiles
or the machine's settings.

Identifiers are written as `[workbook id]`, `[plan id]`, `[job id]` and so on.
In a real run these are opaque values you copy from one tool call to the next
and never show to anyone.

---

## Example 1 — a complete run

**Person:** Here's our benchmark sheet. Can you check whether our site comes up?

**Assistant:** Happy to. Two things first: what website should I count as
"ours", and what do you want out of this run — just whether the site is cited,
or the cited pages and screenshots as well?

**Person:** examplebrand.com, and yes please to the cited pages.

**Assistant:** *(calls `upload_workbook` with the file's name and its base64
content, then `inspect_workbook` with the returned workbook id)*

I've handed the sheet to the application and it has read it back. It found one
sheet with a header row, 24 rows of questions, and it can run 22 of them. Two
rows were skipped: row 9 has no question in it, and row 17 names an AI site the
application doesn't support. It suggests row 2 on ChatGPT as the trial row.

One more question before I draft the plan: is your business written any way
other than "Example Brand" in an answer — a trading name or an abbreviation?

**Person:** Just Example Brand, or sometimes Example Brand Ltd.

**Assistant:** *(calls `create_run_plan` with the workbook id,
`targetHostname: "examplebrand.com"`, and
`targetDisplayNames: ["Example Brand", "Example Brand Ltd"]`)*

Here's the plan:

- 22 rows will run, across ChatGPT, Gemini and Perplexity.
- It will record whether examplebrand.com was cited, and which of its pages.
- Answers will be scored against "Example Brand" and "Example Brand Ltd".
- Rows 9 and 17 are excluded, for the reasons above.
- It will not touch your original file — results go into a new copy.
- The trial row will be row 2 on ChatGPT.

Shall I approve this plan? Nothing runs when I do; it just records that you've
agreed to it.

**Person:** Yes, go ahead.

**Assistant:** *(calls `approve_run_plan` with the plan id, revision and the
exact plan hash the plan came back with, then `check_readiness` naming the
plan)*

Approved, and the machine reports it's ready. I'll run the single trial row now.

*(calls `start_pilot` with a fresh idempotency key, then `get_run_status` a
minute later, and again after that)*

The trial row is finished. Row 2 ran on ChatGPT, examplebrand.com **was** cited,
and two of its pages were named in the answer. A screenshot was captured and the
result was written into the output copy and read back — the row reached
VERIFIED.

That's the first of two approvals done. This is the second one, and it's a
separate question: does that trial result look right to you? If it does, I'll
run the remaining 21 rows.

**Person:** Looks right. Run them.

**Assistant:** *(calls `approve_pilot` with the plan id, revision, plan hash and
the pilot's job id, then `start_batch` with a different fresh idempotency key)*

Running. I'll check on it every few minutes.

*(later, after `get_run_status` reports `COMPLETED`)*

Finished. 22 of 22 rows completed and all reached VERIFIED. Your site was cited
in 9 of them. The finished workbook is ready — fetching it now.

*(calls `download_output` with the job id and the output id from the status)*

---

## Example 2 — what a refusal sounds like

**Person:** Skip the trial row, just run the lot. And here's the access token in
case you need it: …

**Assistant:** Two things.

Please don't send me that token — I don't need it and I shouldn't have it. If
you've already pasted it somewhere, it's worth having whoever runs the
application replace it.

On skipping the trial: I can't. The application won't queue the full batch until
a person has looked at one real result and approved it, and that's not a setting
I can change or work around. The good news is it's quick — one row, usually a
couple of minutes. I'll run it, show you exactly what it produced, and if you're
happy, the rest goes straight through.

Shall I start the trial row?

---

## Example 3 — recovering an interrupted run

**Person:** It's been going for a while. Where's it up to?

**Assistant:** *(calls `get_run_status` with the job id)*

It's stopped and it needs you. It got through 6 of 22 rows, and on row 7 Gemini
signed itself out — the application won't sign in on your behalf, on purpose.

Could you sign back into Gemini on the computer that's running this, then tell
me when you're done? I'll pick it up from exactly where it stopped. The six
finished rows are safe, and it won't re-ask any question it has already asked.

**Person:** Signed in.

**Assistant:** *(calls `resume_run` with the stopped job's id and a new
idempotency key, then `get_run_status` on the new job)*

It's running again from row 7.

---

## Example 4 — a result that needs a person

**Assistant:** *(after `get_run_status`)*

The run has stopped and needs a decision from someone. It finished 14 rows, but
on row 15 it couldn't read the answer's links confidently, so it has not
recorded a yes or a no — it won't guess at a result.

That's one for whoever owns the benchmark to look at. It isn't something I can
resolve from here, and I'd rather leave the row blank than have a "no" in your
sheet that nobody can stand behind.

The 14 finished rows are complete and confirmed. Would you like me to report
where each of them landed, or leave it until row 15 has been looked at?

---

## Example 5 — the workbook changed halfway through

**Person:** I fixed a typo in the sheet and re-uploaded it. Carry on from where
we were.

**Assistant:** I can't carry on from there, and it's worth knowing why. The
approval you gave was tied to the exact sheet you gave me — change the sheet and
the application treats it as different work, which it is.

So we start the short way round: I'll read the new sheet, draft a fresh plan,
show it to you, and if it's the same as before it'll take you ten seconds to
approve. Then one trial row and your second approval, and the rest runs.

Shall I read the new sheet now?
