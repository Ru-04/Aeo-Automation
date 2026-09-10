# Statuses, Blockers and Recovery

Everything here is read from `get_run_status`. You never set a status, clear a
blocker or decide that a step is finished — the application does that from its
own checkpoints.

## Job states

A job is one queued piece of work: a pilot, a batch or a resume.

| State | What it means | What to do |
|---|---|---|
| `QUEUED` | Accepted, waiting for a worker | Wait. Check again in a minute or two. |
| `STARTING` | A worker has claimed it and is validating | Wait. |
| `RUNNING` | Working through the rows | Report progress from the counts. |
| `WAITING_FOR_OPERATOR` | It cannot go on until someone acts at the computer | Explain what is needed. Wait for them. |
| `REVIEW_REQUIRED` | It stopped because the evidence was not clear enough to record | Explain. A human decides what happened. |
| `COMPLETED` | Finished | Check the rows reached `VERIFIED` and an output is listed. |
| `FAILED` | Stopped and could not continue | Explain. Do not retry silently. |
| `CANCELLED` | Someone stood it down | Explain. Do not restart it on your own initiative. |

`COMPLETED`, `FAILED` and `CANCELLED` are final. A job in one of those states is
never revived; a resume creates a **new** job that replays the existing
checkpoints.

`WAITING_FOR_OPERATOR` and `REVIEW_REQUIRED` are deliberately different states.
The first means nobody remote can help — a sign-in, a code, a consent screen, an
unavailable browser. The second means a person has to decide what actually
happened before anything else may run.

## The steps a row goes through

Each execution in the status carries `completedStages` and `nextStage`, drawn
from this sequence:

```text
READY -> SUBMISSION_ARMED -> SUBMITTED -> ANSWER_STABLE -> SOURCES_SETTLED ->
EXTRACTED -> CLASSIFIED -> CAPTURED -> UPLOADED -> SHARE_URL -> WRITTEN -> VERIFIED
```

Not every run needs every step; what a run needs depends on what is being
measured, and that was frozen at gate 1.

In plain language:

- **SUBMITTED** — the question was asked, once.
- **ANSWER_STABLE** / **SOURCES_SETTLED** — the answer and its sources finished
  appearing.
- **EXTRACTED** / **CLASSIFIED** — the links were read and judged.
- **CAPTURED** / **UPLOADED** / **SHARE_URL** — the proof was taken, stored and
  given a link.
- **WRITTEN** — the result went into the output workbook.
- **VERIFIED** — the written result was read back and confirmed.

**`VERIFIED` is the only step that means a row is finished.** A row that reached
`WRITTEN` but not `VERIFIED` has not been confirmed, and must not be reported as
done.

## Blockers

When a row stops, its execution carries a `blockerCode` and a safe
`blockerMessage`. Use the message; these are the codes and how to explain them:

### Someone has to do something at the computer

| Code | Say |
|---|---|
| `BLOCKED_LOGIN` | "One of the AI sites has signed out. Someone needs to sign back in on that computer." |
| `BLOCKED_OTP_OR_CAPTCHA` | "A site is asking for a code or a 'prove you're human' check. Someone needs to answer it in person." |
| `BLOCKED_SECURITY_CHALLENGE` | "A site raised a security check that a person has to clear." |
| `BLOCKED_USAGE_LIMIT` | "That site's daily limit has been reached. It can continue later." |
| `BLOCKED_UPLOAD_CAPABILITY` | "The evidence could not be uploaded because the upload destination is not available." |
| `BROWSER_SESSION_UNAVAILABLE` | "The browser it uses is not available on that computer right now." |

### Someone has to decide what happened

| Code | Say |
|---|---|
| `FAILED_SUBMISSION_ZERO_TURNS` | "The question does not appear to have gone through. Nobody should re-ask it until someone has looked." |
| `CONTAMINATED_DUPLICATE_SUBMISSION` | "The same question looks to have been asked twice, so the result cannot be trusted." |
| `SUBMISSION_REVIEW` | "It cannot be established that the question was asked cleanly." |
| `EXTRACTION_REVIEW` | "The answer's links could not be read confidently, so nothing was recorded as a yes or a no." |
| `COMPETITOR_REVIEW` | "It is not clear whether a named company counts as a competitor here." |
| `OPERATOR_REVIEW_REQUIRED` | "The application is asking a person to look before it goes on." |

### Something went wrong in the machinery

| Code | Say |
|---|---|
| `RESPONSE_TIMEOUT` | "The site did not finish answering in time." |
| `CAPTURE_VALIDATION_FAILED` | "The screenshot did not pass its own check." |
| `UPLOAD_FAILED` | "The evidence upload did not succeed." |
| `WRITE_PLAN_REJECTED` | "The write into the spreadsheet was refused before anything was written — nothing was changed." |
| `WRITE_VALIDATION_FAILED` | "What was written did not read back the same. It has been stopped rather than left wrong." |
| `UI_CONTRACT_CHANGED` | "One of the AI sites has changed its layout and the application will not guess." |
| `MODEL_STATE_UNKNOWN` | "The site does not show which mode it is in, so the setting could not be confirmed." |
| `MISSING_DURABLE_ARTIFACT` | "A piece of saved evidence is missing, so the row cannot be confirmed." |

Whatever the code, the shape of your answer is the same: say what happened in
ordinary words, say who has to do what, and wait. Never work around it, never
retry it in a loop, and never describe a blocked row as finished.

## Resuming

1. `get_run_status` on the stopped job. Read the state, the reason, and every
   execution's blocker.
2. Explain it, and ask the person to fix what needs fixing.
3. Wait for them to confirm.
4. `resume_run` with the stopped job's `jobId` and a **new** `idempotencyKey`.
5. `get_run_status` on the new job the resume returned.

The application replays its own checkpoints and continues from the first
unfinished step. A question already submitted is never submitted again — which
is why a resume is always safer than starting a new run, and why you must never
"start again from scratch" to get past a stop.

Resume is only for a job that genuinely stopped part-way. Not for a job that
`COMPLETED`. Not for one that was `CANCELLED`. Not as a way of retrying
something nobody has looked at. If the workbook or the plan changed, the answer
is a new plan and both approvals again, not a resume.

## Reporting at the end

When a job reports `COMPLETED`, report from the status and nothing else:

- how many executions there were in total, and how many completed;
- how many need review, and how many failed;
- which rows, by number, reached `VERIFIED`;
- which rows did not, and what their blocker said;
- whether an output is listed;
- what is left for a person to do.

Only then, and only if an output is listed, call `download_output`.
