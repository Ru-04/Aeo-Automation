# The Eleven Operations

Every parameter below is copied from the application's own tool schemas. Send
only these fields. The application rejects anything else, and it rejects a file
path, a browser profile, a model name, a mode, a command and a configuration
value on purpose — those are its decisions, not yours.

Fields marked **required** must be present. Fields marked *optional* may be
omitted entirely; do not send an empty string or an empty list in place of
omitting one.

---

## 1. `upload_workbook`

Stores the spreadsheet for this workspace. Bytes only — never a path.

| Field | Required | Notes |
|---|---|---|
| `filename` | **yes** | 1–200 characters. The display name only. |
| `contentBase64` | **yes** | The file's bytes, base64 encoded. |
| `mimeType` | *optional* | Up to 255 characters. |

Returns `status`, `workbookId`, `displayName`, `fingerprint`, `bytes`,
`uploadedAt`. Keep the `workbookId`. The `fingerprint` is internal: use it to
notice a workbook has changed, never to show anyone.

---

## 2. `inspect_workbook`

Read-only. Opens no browser and writes nothing. **Question text is never
returned**, by design.

| Field | Required | Notes |
|---|---|---|
| `workbookId` | **yes** | From `upload_workbook`. |
| `targetDomain` | *optional* | A bare lowercase hostname, e.g. `example.com`. No scheme, no path, no port. |

Returns `workbookId`, `displayName`, `fingerprint` and an `inspection` report
covering the sheet and header row it chose, the column mapping it proposes, how
many rows are eligible, which are ambiguous or invalid, warnings, and the pilot
row it proposes. Summarise that report; do not re-derive any of it.

---

## 3. `create_run_plan`

Builds a **draft** plan and returns its immutable hash. Nothing runs.

| Field | Required | Notes |
|---|---|---|
| `workbookId` | **yes** | From `upload_workbook`. |
| `targetHostname` | **yes** | Bare lowercase hostname with at least one dot, 4–253 characters. `example.com`, never `https://example.com/x`. |
| `platforms` | *optional* | 1–3 of `chatgpt`, `gemini`, `perplexity`. Omit to plan every platform the workbook calls for. |
| `targetDisplayNames` | *optional* | 1–20 names, each 2–120 characters, exactly as the business is written. |

Returns `planId`, `revision`, `planHash`, `workbookId`, `workbookFingerprint`,
`sheet`, `targetHostname`, `taskScope`, `targetDisplayNames`,
`targetDisplayNameSource`, `dependencies`, `plannedRows`, `excludedRows`,
`proposedPilot`, `warnings` and `requiresApproval`.

Present `plannedRows` by row number and platform. Each planned row also carries
`executionKey`, `promptSha256` and `profileId` — **never show those**; they are
internal and two of them are digests.

If the application answers `TARGET_NAMES_AMBIGUOUS`, it is telling you it cannot
work out from the hostname what the business is called without guessing. Ask the
person for the names and call `create_run_plan` again with
`targetDisplayNames`. Do not guess on their behalf.

Calling this again produces a **new draft with a new hash**. Any approval of the
previous hash is dead.

---

## 4. `approve_run_plan` — gate 1 of 2

Records that a human accepted this exact plan. It starts nothing.

| Field | Required | Notes |
|---|---|---|
| `planId` | **yes** | Exactly as returned. |
| `revision` | **yes** | Whole number, as returned. |
| `planHash` | **yes** | The exact 64-character hash `create_run_plan` returned. Copy it through; never retype or shorten it. |

Returns `planId`, `revision`, `planHash`, `approvedAt`, `status: "APPROVED"`,
`taskScope`, `targetHostname`, `targetDisplayNames` and
`pilotApprovalRequired: true`. That last field is the application saying, in its
own words, that a second gate is still ahead.

Call this only after the person has said yes to the plan.

---

## 5. `check_readiness`

Reports whether the machine can run this plan's work. Read-only.

| Field | Required | Notes |
|---|---|---|
| `planId` | *optional* | Name the approved plan so the answer is about that plan's scope. |
| `revision` | *optional* | Send with `planId`. |

Returns `ready`, `taskScope`, `platforms`, `dependencies`, `activeJobs` and
`notes`. `ready` is only true when every platform entry is ready, every scope
dependency is satisfied, and no other job is active.

Readiness never claims an account is signed in — that is proven only by a run.
Do not tell the person that they are logged in because readiness passed.

---

## 6. `start_pilot`

Queues the **first approved execution only**, and returns a job ID. Queuing is
not running: a worker still has to claim it.

| Field | Required | Notes |
|---|---|---|
| `planId` | **yes** | |
| `revision` | **yes** | |
| `planHash` | **yes** | The approved hash. |
| `idempotencyKey` | **yes** | 8–128 characters: letters, digits, `_`, `.`, `:`, `-`, starting with a letter or digit. |

Returns `jobId`, `state`, `kind`, `executionCount` and `deduplicated`.

**About the idempotency key.** It is the application's protection against the
same request being sent twice. Make a fresh, descriptive key for each distinct
intention — one for the pilot, a different one for the batch, a different one
again for each resume. If a call fails in a way that leaves you unsure whether it
arrived, send it again with **the same** key: you will get the original job back
with `deduplicated: true` rather than a second run. Reusing a key across
different intentions on the same plan silently returns the earlier job; reusing
it across different plans is refused as a conflict.

---

## 7. `get_run_status`

Sanitized progress for one job. Carries no question text, no page content and no
file path.

| Field | Required | Notes |
|---|---|---|
| `jobId` | **yes** | |

Returns `jobId`, `kind`, `state`, `stateDescription`, `stateReason` when
present, `planId`, `workbookId`, timestamps, the counts
(`totalExecutions`, `completedExecutions`, `reviewRequiredExecutions`,
`failedExecutions`) when present, `current`, `cancellationRequested` and
`recoveryReason` when present, `executions`, and `outputs`.

Each entry in `executions` carries `executionKey`, `row`, `rowId`, `platform`,
`state`, `completedStages`, `nextStage`, and `blockerCode` / `blockerMessage`
when something stopped it.

Each entry in `outputs` carries `outputId`, `displayName`, `bytes`, `sha256` and
`createdAt`. An output appears here only once it is verified and registered.

---

## 8. `approve_pilot` — gate 2 of 2

Records that a human accepted a **completed** pilot job's evidence. Only a
completed pilot can be approved.

| Field | Required | Notes |
|---|---|---|
| `planId` | **yes** | |
| `revision` | **yes** | |
| `planHash` | **yes** | Must match the approved plan hash. |
| `pilotJobId` | **yes** | The `jobId` `start_pilot` returned. |

Returns `planId`, `revision`, `planHash`, `pilotJobId`, `approvedAt` and
`productionExecutionUnlocked: true`.

Call this only after the person has separately said yes to the pilot result.

---

## 9. `start_batch`

Queues every approved execution. **Refused unless a pilot approval exists for
this exact plan hash and workbook fingerprint.**

| Field | Required | Notes |
|---|---|---|
| `planId` | **yes** | |
| `revision` | **yes** | |
| `planHash` | **yes** | |
| `idempotencyKey` | **yes** | A different key from the pilot's. |

Returns the same shape as `start_pilot`.

If this comes back `PILOT_NOT_APPROVED`, you called it too early. Go back to the
pilot, present it, and ask for the second approval.

---

## 10. `resume_run`

Queues a resume of an earlier job. The application replays its checkpoints and
continues from the first unfinished step. A question already submitted to an AI
site is never submitted again.

| Field | Required | Notes |
|---|---|---|
| `jobId` | **yes** | The job that stopped. |
| `idempotencyKey` | **yes** | A new one, not the stopped job's. |

Returns the same shape as `start_pilot`, with a new `jobId`. Monitor the new
job, not the old one.

---

## 11. `download_output`

Returns a verified output workbook as base64, after checking the whole
ownership chain. An unverified output is never registered, so it cannot be
downloaded.

| Field | Required | Notes |
|---|---|---|
| `jobId` | **yes** | |
| `outputId` | **yes** | From the `outputs` list in `get_run_status`. |

Returns `outputId`, `filename`, `mimeType`, `bytes`, `sha256` and
`contentBase64`. Give the person the file. Do not read the `sha256` out to them
and do not paste base64 into the conversation.

---

## Errors, and what to do about them

The application answers with a category and often a code. These are the ones
worth recognising:

| Code | Meaning | What to do |
|---|---|---|
| `UNKNOWN_WORKBOOK` / `UNKNOWN_PLAN` / `UNKNOWN_JOB` / `UNKNOWN_OUTPUT` | The ID does not exist for this workspace | Do not retry with a guessed ID. Go back to the step that issues it. |
| `PLAN_NOT_APPROVED` | Gate 1 is missing | Present the plan and ask for approval. |
| `PILOT_NOT_APPROVED` | Gate 2 is missing | Present the pilot and ask for the second approval. |
| `APPROVAL_STALE` | The hash no longer matches what was approved | Re-plan and take both approvals again. |
| `WORKBOOK_CHANGED` | The stored workbook moved under the plan | Upload the workbook again and start from planning. |
| `PLAN_SCOPE_MISSING` | The plan predates the recorded scope | Create a new plan with `create_run_plan` and approve that. |
| `TARGET_NAMES_AMBIGUOUS` | Names cannot be derived from the hostname | Ask the person for the display names. |
| `NO_ELIGIBLE_ROWS` | Nothing in the workbook can run as asked | Explain what the inspection said and ask what they want changed. |
| `SCOPE_DEPENDENCY_UNAVAILABLE` / `PROFILE_NOT_REGISTERED` | Configuration is missing on the machine | Explain plainly and ask the operator to fix it. Nothing you can send helps. |
| `QUEUE_LIMIT_REACHED` / `PROFILE_BUSY` / `CONCURRENCY_LIMIT` | Busy, not broken | Wait and try the same request again, with the same idempotency key. |
| `IDEMPOTENCY_KEY_CONFLICT` | That key was already used for different work | Use a new key for this new intention. |
| `INTERNAL_ERROR` | Something unexpected | Give the person the correlation ID to quote. Do not retry blindly. |

Never repeat a refused call unchanged in the hope of a different answer, and
never route around a refusal with another tool.
