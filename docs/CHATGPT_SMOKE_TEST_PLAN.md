# Supervised ChatGPT Smoke Test Checklist

## Current readiness

The ChatGPT adapter, persistent-context browser session manager, Playwright page resolver, supervised local command, and mock-backed execution-engine integration tests are complete. This document prepares the supervised validation only; it does not authorize a live run.

**Live execution remains human-gated:** the `run-chatgpt` command composes the approved-plan workflow with `ExecutionOrchestrator`, the production browser session manager, ChatGPT page resolver, checkpoint/artifact services, locks, and a review-only recovery service. It does not authorize a live run by itself. The operator must still approve the exact model/mode, completion policy, account/session, and one real submission.

Do not substitute a direct script, DevTools action, or manual browser click for the missing execution path. That would bypass the approved-plan, lock, lease, checkpoint, and effectively-once controls.

## Required implementation gate before a live smoke test

All items must be true before scheduling a supervised run:

- [x] A production headed persistent-context `BrowserSessionManager` exists and validates the active `ProfileLeaseManager` lease before launching the `ProfileRegistry` profile path. It is fake-tested only; no live browser was launched for this work.
- [x] A production `ChatGPTPageResolver` maps only an active browser-session page to `PlaywrightChatGPTPage`, rejects unknown UI as `UI_CONTRACT_CHANGED`, and propagates security blockers. It is fake-tested only.
- [x] The supervised `run-chatgpt` local command composes `ExecutionOrchestrator`, the ChatGPT adapter, the production session manager, review-only recovery service, artifact repository, checkpoint store, and locks. It was mock-tested only.
- [x] The command accepts a scoped immutable approved RunPlan revision and one named ChatGPT execution; it exposes no arbitrary browser evaluation.
- [ ] The planned recovery path delegates an armed-submission inspection to the ChatGPT conversation capability after a browser restart.
- [x] The immutable ChatGPT execution configuration contains an explicit model and mode. The command rejects either missing value and passes both only to readiness validation; it does not select a default.

The command requires explicit `--confirm` operator attestation and an explicit completion-policy version and poll bounds. It generates a safe run ID unless `--run` is supplied. It does not open a browser when any preflight gate fails. Its plan, revision, execution, profile, and client/workspace flags are supervised-development inputs only, not final user-facing requirements.

## RunPlan and approval checklist

- [ ] The plan is in independently persisted `APPROVED` state, with a verified canonical hash.
- [ ] The plan has one execution only, with `platform: "chatgpt"`, an approved local `profileId`, exact prompt, prompt SHA-256, and approved row scope.
- [ ] The execution stages are ordered and limited to the implemented smoke scope:

  ```text
  READY -> SUBMISSION_ARMED -> SUBMITTED -> ANSWER_STABLE
        -> SOURCES_SETTLED -> EXTRACTED
  ```

- [ ] Later evidence, upload, and workbook stages (`CAPTURED`, `UPLOADED`, `SHARE_URL`, `WRITTEN`, `VERIFIED`) are recorded as `NOT_REQUIRED` for this smoke test.
- [ ] Output scope excludes screenshot, Screencast, and workbook writeback. Structured citation output may be in scope.
- [ ] The operator has separately approved and recorded the exact ChatGPT model/mode in the immutable RunPlan execution. Verify those values before providing `--confirm`; do not infer a default.
- [ ] The operator has reviewed the exact prompt immediately before the run. Exact prompts remain only in the local RunPlan and must not be copied into the checklist, logs, or artifacts.

## Profile and session checklist

- [ ] The selected profile belongs to the plan's client/workspace and is registered for the ChatGPT account.
- [ ] The account is already manually authenticated in the dedicated persistent profile.
- [ ] The operator confirms this is the approved account. The adapter intentionally does not persist or log account labels.
- [ ] No login, consent, OTP, CAPTCHA, usage-limit, suspicious-activity, or security warning is visible.
- [ ] The workstation execution lock is absent or has been reconciled through operator authorization; no stale or unknown lock is removed automatically.
- [ ] The profile lease and workstation execution lock can both be acquired for the intended run ID.

## Supervised procedure

Perform these steps only after the implementation gate is complete and an operator has authorized one real submission.

1. Start the headed persistent context using the approved local profile. Confirm only one workstation execution lock and profile lease are active.
2. Run readiness. Verify the expected visible model/mode and authenticated account controls. Stop on login, unavailable, suspicious-activity, security, or UI-contract blockers.
3. Start one fresh ChatGPT conversation. Record only the conversation URL, baseline user-turn count, prompt hash, and intended strategy in the run's durable observation artifact.
4. Enter the approved prompt. The operator visually confirms the composer read-back; the adapter must also compare it exactly before arming.
5. Confirm a durable `SUBMISSION_ARMED` checkpoint and `submission-observation` artifact exist before any submit action.
6. While the operator watches, invoke the guarded submission capability. The primary strategy is the verified JavaScript click; a locator-click fallback is permitted only after the primary action has evidenced zero new user turns.
7. Confirm exactly one new user turn and byte-for-byte rendered prompt equality. Then confirm a durable `SUBMITTED` checkpoint and `submission-observation` artifact.
8. Wait for the shared completion quorum. Require `COMPLETE`; a timeout, error, unsettled citation state, or review outcome stops the smoke test. Do not send a follow-up prompt.
9. Review structured citation extraction. Confirm either visible citation links are preserved as structured links, or citation absence is positively established. Rendered citation controls with no captured links require review.
10. Verify expected local artifacts only: diagnostic conversation observation, submission observations, completion trace, and extraction data. Verify artifact metadata and audit logs contain no exact prompt, account label, cookie, token, credential, or browser storage.
11. Close the browser context. Verify release of the profile lease and workstation lock.

## Recovery exercise

This is a separate supervised exercise, not a reason to resubmit.

- [ ] Simulate or observe a browser/process interruption after `SUBMISSION_ARMED` and before `SUBMITTED` only when the production recovery wiring is available.
- [ ] Reopen the recorded conversation URL with the same approved profile.
- [ ] Revalidate the approved mode, prompt hash, baseline user-turn count, and visible user turn.
- [ ] One matching new user turn may advance recovery to `SUBMITTED`.
- [ ] Zero, duplicate, inaccessible, or mismatched results stop for review. No operator or automation may submit the prompt again as part of recovery without a newly approved plan/action.

## PASS criteria

- Readiness is `READY` for the approved session and exact approved model/mode.
- A fresh conversation identity is captured before the prompt is armed.
- The composer read-back equals the approved prompt.
- `SUBMISSION_ARMED` precedes the one guarded submission action.
- The user-turn count increases by exactly one and the rendered user turn equals the approved prompt.
- `SUBMITTED` is checkpointed with a durable immutable submission-observation artifact.
- Completion produces a `COMPLETE` trace.
- Citation presence/absence is settled, and any links remain structured data.
- Required artifacts pass integrity checks, sensitive local-only values do not appear outside their designated records, and both leases release cleanly.

## Failure and stop conditions

Stop without sending another prompt when any condition occurs:

- Login, OTP, CAPTCHA, consent, suspicious-activity, security, or usage-limit UI appears.
- The profile, account, client/workspace, lock, or lease cannot be validated.
- The visible model/mode is missing, differs from the separately approved value, or was not approved.
- The composer is unavailable, prompt read-back differs, submit control is disabled, or a selector contract changes.
- Submission produces zero verified turns after the evidenced strategy ladder, multiple turns, or a mismatched/ambiguous rendered turn.
- Completion times out, errors, remains unsettled, or needs review.
- Citation controls are rendered but links cannot be extracted.
- A required checkpoint or immutable artifact is missing, corrupted, or sensitive local-only data is detected in artifacts/logs.
- Browser recovery cannot prove one matching submitted turn.
