# Statuses and Recovery

## Statuses

```text
PENDING
PREFLIGHT_READY
RUNNING
COMPLETED
SKIPPED_ALREADY_COMPLETED
INVALID_ROW
NEEDS_MAPPING
NEEDS_REVIEW
BLOCKED_LOGIN
BLOCKED_CAPTCHA
BLOCKED_USAGE_LIMIT
CONSENT_REQUIRED
NAVIGATION_FAILED
RESPONSE_TIMEOUT
PLATFORM_RESPONSE_ERROR
PLATFORM_UI_CHANGED
EXTRACTION_REVIEW
COMPETITOR_REVIEW
SCREENSHOT_FAILED
SCREENCAST_LOGIN_REQUIRED
MANUAL_SCREENCAST_REQUIRED
SCREENCAST_UPLOAD_FAILED
SCREENCAST_UI_CHANGED
WORKBOOK_WRITE_FAILED
SHEET_WRITE_FAILED
WRITE_VALIDATION_FAILED
LIMIT_REACHED_RESUMABLE
```

`scripts/update_workbook.py` exit codes map to these statuses: `0` = write verified, `3` = plan rejected before any write (record as `WORKBOOK_WRITE_FAILED` with the returned error code, fix the plan, re-run), `4` = `WRITE_VALIDATION_FAILED`. `scripts/classify_citations.py` returns `status: EXTRACTION_REVIEW` with `citation: null` for `EXTRACTION_REVIEW` rows.

Mark `COMPLETED` only when every field required by the approved run contract exists and the destination write is verified.

## Checkpoint contents

Store:

- run ID and execution key (build both with `scripts/execution_key.py`);
- input fingerprint, tab, and row identifier;
- platform and exact prompt hash;
- stage completed;
- answer evidence reference;
- raw and normalized links;
- target decision and reason;
- target URLs and other providers;
- screenshot references/hashes;
- Screencast URL;
- intended and observed writes;
- status, error, and retry count.

Avoid placing the full prompt in general logs when a hash and secure row reference are sufficient.

## Resuming after a tool-use limit

Long batches are interrupted by the browser tool's use limit, usually mid-row.
That is expected and is not a failure; the row is marked `LIMIT_REACHED_RESUMABLE`.

`scripts/checkpoint.py` is the source of truth for what is done. Record every
stage as it completes, so an interruption can never leave an unrecorded write.

On `continue`:

1. `python scripts/checkpoint.py next --file <run.jsonl>`
2. Restate the returned execution: row, platform, completed stages, next stage.
3. Resume at `next_stage`. Never re-run a completed stage — in particular, never
   resubmit a prompt whose `SUBMITTED` stage is already recorded, because that
   changes the benchmark and consumes platform quota.
4. At the end of the batch, `checkpoint.py status` produces the reconciliation
   summary, including the per-platform citation breakdown.

Stop at a stage boundary whenever possible rather than mid-upload, and always
record `SHARE_URL` before starting a write.

## Stage-aware retry

- Platform failure: retry the platform only after blocker clearance.
- Extraction review: reuse saved answer/link evidence; do not rerun without approval.
- Screenshot failure: recapture from the existing conversation when still valid.
- Screencast failure: retry upload from saved evidence.
- Workbook/Sheet write failure: retry writeback from the checkpoint.
- Validation mismatch: stop and show intended versus observed cells.

Never restart the complete row when an already completed later-stage artifact can be reused safely.

