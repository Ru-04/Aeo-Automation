# Architecture Decision Records

These decisions are binding constraints for the SEO Citation Automation project. They refine `ARCHITECTURE.md` and must be reflected in implementation plans, tests, and release gates. Changing one requires an explicit replacement decision; it must not be changed implicitly during implementation.

## Decision 1: Stale lock recovery requires operator authorization

### Decision

A workstation or profile lock identified as a `STALE_CANDIDATE` must not be deleted, replaced, or bypassed automatically. Recovery requires explicit operator authorization after the lock metadata, active run ID, owner, process information, and affected client/workspace have been reviewed.

Unreadable or unknown lock files receive the same protection. Age alone is not sufficient proof that a lock is abandoned.

### Reason

Automatically removing a lock could allow two processes to control the same browser profile, checkpoint stream, or workbook output. This risks profile corruption, duplicate prompt submission, checkpoint divergence, and cross-run contamination.

### Impact

- Lock inspection may classify a lock as `ACTIVE`, `STALE_CANDIDATE`, `UNKNOWN`, or `ABSENT`.
- Production services must not expose an automatic stale-lock deletion path.
- An operator-facing recovery workflow must show safe lock metadata without exposing credentials or profile contents.
- Authorized recovery must be recorded as a structured audit event.
- Execution remains blocked until the operator authorizes recovery and the lock is safely reconciled.
- Tests must prove that stale and unknown locks remain untouched without authorization.

### Affected phase

- Phase 1: workstation lock and profile lease foundations
- Phase 2: execution ownership and recovery orchestration
- Phase 6: operator runbooks and production recovery procedures

## Decision 2: Local prompts and account labels remain local and are excluded from logs and artifacts

### Decision

Exact prompts and approved account labels are local-only operational records. They may be stored only in their designated local records:

- exact prompts in approved local RunPlan records;
- account labels in the local ProfileRegistry.

They must not be copied into audit logs, diagnostic logs, checkpoint notes, artifact metadata, evidence manifests, remote messages, or generic artifacts. Logs and artifacts may use opaque identifiers and prompt hashes instead.

### Reason

Prompts and account labels can contain client-confidential information or personally identifiable information. Duplicating them across logs and artifacts expands retention, disclosure, and cleanup risk without being necessary for execution identity or recovery.

### Impact

- Audit and diagnostic event schemas use `planId`, `executionKey`, `profileId`, and `promptSha256` rather than exact prompts or account labels.
- Artifact metadata and checkpoint events must reject or redact these fields.
- ProfileRegistry and RunPlan storage remain inside the client-controlled local execution plane.
- Remote transports must not receive these values unless a later explicit data-transfer decision replaces this constraint.
- Redaction tests must cover prompt and account-label field names in addition to credentials, cookies, tokens, and browser storage.
- Retention and deletion policies must address the designated RunPlan and ProfileRegistry records directly.

### Affected phase

- Phase 1: RunPlan, ProfileRegistry, artifact, and audit boundaries
- Phase 2: execution events and checkpoint payloads
- Phase 3 and Phase 4: adapter observations and diagnostics
- Phase 5: evidence manifests and workbook integration
- Any future Remote MCP or control-plane phase

## Decision 3: RunPlan lifecycle state is persisted independently from checkpoints

### Decision

The RunPlan repository is the authoritative store for RunPlan lifecycle state:

```text
DRAFT -> APPROVED -> SUPERSEDED
                  -> COMPLETED
```

Checkpoint events record execution-stage progress only. RunPlan status must not be inferred solely by replaying checkpoints.

Approved plans remain immutable and content-hashed. Lifecycle transitions create durable repository records linked to the approved plan hash; they do not mutate approved plan content. `COMPLETED` may be recorded only after reconciliation verifies every required execution stage and artifact. `SUPERSEDED` must identify the replacement approved plan hash.

### Reason

Plan authorization and execution progress have different responsibilities. Checkpoints may be incomplete, truncated, or scoped to individual executions, while the RunPlan lifecycle represents operator approval and the authoritative status of the entire plan.

### Impact

- The RunPlanRepository must persist lifecycle transitions independently of the checkpoint JSONL stream.
- Checkpoint replay cannot approve, supersede, or complete a plan.
- The orchestrator must read an independently persisted `APPROVED` state before execution.
- Reconciliation writes `COMPLETED` only after validating checkpoints and referenced artifacts.
- Amendments create a new approved plan and a `SUPERSEDED` record for the prior plan.
- Tests must cover lifecycle persistence when checkpoint files are missing, truncated, or otherwise incomplete.

### Affected phase

- Phase 1: RunPlan repository and approval lifecycle foundation
- Phase 2: orchestrator preconditions and reconciliation
- Phase 6: recovery audits and production reporting

## Decision 4: Checkpoint writers require workstation lock ownership

### Decision

A mutating CheckpointStore writer may be opened or used only while the caller holds the valid workstation execution lease for the same `clientId`, `workspaceId`, and active `runId`.

Read-only checkpoint replay does not require the workstation execution lock. A profile lease does not replace the workstation lock for checkpoint writes.

### Reason

Append-only files still require a single authoritative writer. Sequence numbers and hash chaining detect corruption after it occurs, but they cannot prevent two processes from racing to append the same next sequence or controlling the same run concurrently.

### Impact

- The execution orchestrator must acquire the workstation lock before creating a mutating checkpoint writer.
- Checkpoint append operations must validate lease identity and active run ownership.
- The writer must stop if the lease is released, replaced, or no longer matches the run.
- Replay and status inspection remain available without a mutating lock.
- Tests must prove that missing, mismatched, stale, or foreign leases prevent append operations.
- This constraint applies in addition to profile leasing and client/workspace storage isolation.

### Affected phase

- Phase 1: checkpoint and workstation-lock contracts
- Phase 2: execution state machine and orchestrator ownership
- Phase 6: crash recovery and concurrent-process resilience

## Decision 5: ArtifactRepository accepts only approved artifact types

### Decision

ArtifactRepository accepts only artifact types declared in the architecture-approved `ArtifactKind` allowlist. Unknown, arbitrary, or dynamically supplied artifact types must be rejected.

Approved artifact types must have a defined schema or content contract, retention classification, and redaction expectations before they can be added to the allowlist. Browser profiles, cookies, credentials, tokens, storage state, raw account labels, and exact prompts are never valid artifacts.

### Reason

A generic file repository could become an uncontrolled path for browser storage, credentials, confidential prompts, or unrelated data. An allowlist keeps the artifact boundary auditable and ensures checkpoint references point only to understood, recoverable stage outputs.

### Impact

- Artifact type validation occurs before filesystem writes.
- Artifact metadata records the approved type, schema/content version where applicable, checksum, ownership, and run scope.
- Adding a new artifact type requires an explicit architecture update plus validation and redaction tests.
- File extensions and logical names do not determine approval; the declared artifact type and its content contract do.
- Checkpoint events may reference only immutable artifacts returned by ArtifactRepository.
- Tests must cover every approved type and reject unknown or prohibited types.

### Affected phase

- Phase 1: ArtifactRepository and artifact domain model
- Phase 2: durable execution-stage outputs
- Phase 3 and Phase 4: adapter observations and diagnostics
- Phase 5: evidence, classification, upload receipts, and workbook records
- Phase 6: retention, diagnostics, and production audits

## Decision 6: Perplexity executes under an approved unpinned free-tier model policy

### Decision

Perplexity executions on the approved free-tier profile run under
`modelPolicy: "UNPINNED_FREE_TIER"`. Search mode remains strictly required and
verified. The model is recorded as `MODEL_STATE_UNKNOWN` and comparability as
`UNVERIFIED`. Normal execution must not open the Perplexity model menu.

`MODEL_STATE_UNKNOWN` is acceptable only when the RunPlan explicitly approves
`UNPINNED_FREE_TIER`, Search mode is positively verified, the approved profile
is used, and no security or account blocker exists. Under any policy requiring a
pinned model it remains blocking, and an absent policy resolves to `PINNED`.

### Reason

Live diagnostics established that this Perplexity plan exposes no selected-model
state: no option carries a selection marker, the control label reads `Model`
rather than a model name, and clicking a model opens a Pro/Max upgrade dialog.
The approved model cannot be verified, and no adapter change can alter that.
Asserting an approved model against a state the platform never declares would
produce a passing check that proves nothing.

Recording the limitation explicitly is preferable to either fabricating a model
name or blocking Perplexity entirely, provided the resulting loss of cross-run
comparability travels with every record.

### Impact

- Perplexity evidence and RunPlan records carry `modelPolicy`, `observedModel`,
  `mode`, `modeVerification` and `modelComparability`.
- Benchmark reporting must state that Perplexity model comparability across runs
  is not guaranteed.
- A pinned-model plan is never silently downgraded to unpinned execution.
- Mode and model label comparisons are exact after normalisation, never
  substring matching.
- Tests must cover unpinned-ready, unpinned with unknown or wrong mode, pinned
  with unknown model, control-label rejection, and absence of model-menu
  interaction during unpinned readiness.
- Revisiting this decision requires a plan upgrade on the Perplexity account and
  a fresh selected-state diagnostic.

### Affected phase

- Phase 5.5: adapter hardening release gate
- Phase 6 and later: RunPlan approval, evidence manifests, benchmark reporting

---

## Decision 7: ChatGPT executes under an approved unpinned free-tier model policy and column D is not written

### Decision

ChatGPT executions on the pilot account run under `modelPolicy: "UNPINNED_FREE_TIER"`. Readiness verifies authentication and availability but does not consult, select, or record any model control. Column D (`Model Version Seen`) is left blank rather than filled with a placeholder.

The RunPlan's `model` and `mode` fields carry the policy marker `NOT_PINNED`. These are not model names and must never be reported as the model that answered.

### Reason

Read-only live diagnostics on 2026-08-27 established that this Free-tier account displays no model version anywhere: not on the composer, and not on an answered conversation. The only affordance is a control labelled `Switch model` whose text is empty.

The approved configuration required the exact model version to be *positively observed*. It cannot be. Writing anything into column D would therefore be an invented value, and opening the model menu to discover one is a UI mutation with upgrade-dialog risk that Decision 6 already refuses for Perplexity.

### Impact

- ChatGPT readiness skips model verification under an unpinned policy and records no `visibleMode`.
- A pinned ChatGPT plan still fails when the model control is missing; the skip is never the default.
- Column D is absent from the write plan, so it is untouched rather than blanked.
- Cross-run model comparability for ChatGPT is **UNVERIFIED** and benchmark reporting must say so.
- Revisiting this decision requires an account tier that displays a model version.

### Affected phase

- Phase 6: pilot execution and workbook write
- Phase 7 and later: batch execution, benchmark reporting

---

## Decision 8: Execution identity is derived from the real prompt digest, and corrected keys never reassign completed work

### Decision

The execution key is derived by a single function from `{workbookFingerprint, sheet, row, platform, promptSha256}`, where `promptSha256` is the digest of the real prompt text. Hashing a `sha256:<digest>` placeholder as though it were prompt text is refused outright.

Executions completed under a pre-correction key keep that key. The mapping from the legacy key to the corrected canonical key is recorded in `config/execution-key-compatibility.json`, and a preparation matching such a record reconciles to the completed execution and skips it.

### Reason

Preparation legitimately never sees prompt text (Decision 2), so it substituted a placeholder prompt and hashed that. The prepared key identified a prompt that does not exist, and no later stage that held the real prompt could reproduce it. Making the digest the input removes the temptation to invent a stand-in.

Correcting the derivation changes the key of already-completed work. Row 5 was submitted, answered, captured and written under its legacy key. Re-deriving it silently would present completed work as new, and the only way to "complete" it again would be to submit the prompt a second time.

### Impact

- Preparation, execution, checkpointing, recovery and workbook writing resolve one key.
- A compatibility record whose stored canonical key disagrees with the derivation is a hard error, not a value to reconcile around.
- `resubmissionPermitted` on a compatibility record is always `false`.
- The prompt still reaches Python only as a digest; the boundary is test-enforced.

### Affected phase

- Phase 7: controlled workbook batch execution

---

## Decision 9: A ChatGPT conversation identity is confirmed, recovered, unresolved, or ambiguous — never assumed

### Decision

The durable conversation address is established by polling for a server-assigned `https://chatgpt.com/c/<id>`. The optimistic client-side `/c/WEB:<uuid>` form is never accepted. If the address bar does not settle, the identity is reconciled from conversation history by difference against a baseline captured before submission, and the candidate must be opened and verified to hold exactly one user turn matching the approved prompt plus an answer.

Outcomes are `DURABLE_IDENTITY_CONFIRMED`, `DURABLE_IDENTITY_RECOVERED`, `DURABLE_IDENTITY_UNRESOLVED`, or `DURABLE_IDENTITY_AMBIGUOUS`. The last two stop for review at `ANSWER_STABLE`.

### Reason

During the accepted pilot the address bar held `/c/WEB:3a7b4e87-…`, which opens an *empty* conversation. Recording it would have pointed evidence, recovery and the workbook at nothing.

Matching a history entry by its title cannot work: ChatGPT generates the title as a summary, not from the prompt. Difference against a pre-submission baseline is an identity relationship rather than a resemblance.

### Impact

- `SUBMITTED` always completes when the submission itself succeeded, so the orchestrator can never re-enter the resubmission path because an address was slow.
- Recovery reads existing conversations only; it never types and never submits.
- An unresolved or ambiguous identity records no conversation URL at all.
- Multiple new conversations stop for review rather than attributing evidence by guess.

### Affected phase

- Phase 7: controlled workbook batch execution

---

## Decision 10: Columns H and I have deterministic rules

### Decision

Column H (`Score (0–3)`):

- `0` — the target is absent from the answer.
- `1` — the target is mentioned but not meaningfully recommended.
- `2` — the target is meaningfully named or recommended, but no qualifying target URL is cited.
- `3` — the target is meaningfully named or recommended and at least one qualifying target URL is cited.

Column I (`Named Position in Answer`): the first 1-based position of the target among meaningfully named providers, in **rendered answer order**, deduplicated, blank when the target is absent or merely incidental.

Answer association must be established first. Navigation, sidebar, history and unrelated source links are not the answer and do not count. An uncertain recommendation, an unresolvable ordering, or conflicting target mentions require human review rather than a score.

This resolves ARCHITECTURE.md section 17 decision gate 10.

### Reason

The rules were previously undefined and the builder refused both columns rather than inventing values. With rules approved, refusing them would discard real benchmark signal; without them, any number written would have been a guess.

Rendered order rather than citation order matters because citations are emitted in the order the model resolved sources, which routinely differs from the order a reader meets the providers.

### Impact

- `score` and `named-position` are writable output fields; only `screencast-url` remains undefined.
- A review outcome is never written as a number; a blank position is legitimate, an out-of-range one is refused.
- Classification is pure and testable, and can be re-run from stored answer artifacts without reopening a browser.

### Affected phase

- Phase 6: reclassified from recorded artifacts into a separate output copy
- Phase 7 and later: batch execution and benchmark reporting

---

## Decision 11: A profile is authenticated in real Chrome, and the build that seeded it is recorded and reused

### Decision

Google refuses its sign-in flow inside Playwright's bundled Chromium with "Couldn't sign you in — this browser or app may not be secure" (observed 2026-08-31 on `gemini-user-profile`, `accounts.google.com/v3/signin/rejected`).

Authentication is therefore performed in an ordinary, locally installed Google Chrome, spawned by `scripts/seed-profile-chrome.mjs` against the managed profile directory. That script starts a normal Chrome process and waits for it to exit. It uses no Playwright, no CDP and no automation, and the operator performs the entire sign-in by hand.

The browser build that seeded a profile is then recorded on the profile itself as `browserChannel` in `registry.json`, and `PlaywrightBrowserSessionManager` reopens the profile with that build. Absent means bundled Chromium, which is what every pre-existing profile used.

Scope as approved: **`gemini-user-profile` moves to `"chrome"`; ChatGPT and Perplexity stay on bundled Chromium.** The three dedicated per-platform profiles are retained rather than collapsed into one shared Google-seeded profile.

### Reason

The block is provider-specific, not a defect in this project. The same launcher, flags and binary signed in successfully to ChatGPT; OpenAI and Perplexity do not run a browser-integrity check on their sign-in, and Google does. Nothing changed on our side between the working ChatGPT sign-in and the refused Gemini one.

The standard workarounds — stealth plugins, patching `navigator.webdriver`, user-agent spoofing, `--disable-blink-features=AutomationControlled` — are detection evasion and are excluded by the standing safety rules. Avoiding the interactive sign-in altogether, by reusing a session a human established in a real browser, needs none of them.

`browserChannel` belongs on the profile rather than in global config because a profile directory is written by one build and must be read back by the same one: a directory seeded by Chrome and later opened by bundled Chromium can have its session reset by a profile-schema upgrade. Here Chrome is `151.0.7922.175` and bundled Chromium `151.0.7922.34` — same major, different builds.

The operator's personal Chrome profile was considered and rejected. Chrome's process singleton is keyed on `--user-data-dir`, so a dedicated directory starts its own instance and the everyday browser can stay open; but pointing automation at the personal profile would place every account the operator is signed into within reach of a run, which is irreconcilable with "credentials, cookies, tokens and browser storage are never read or logged".

### Impact

- Nothing is extracted or stored: the session persists only because Chrome writes it into the profile directory, which is what the run reopens.
- `registry.json` refuses an unrecognised `browserChannel`, so an unknown build is never silently launched.
- "Continue with Google" on ChatGPT or Perplexity is an authentication control and is clicked by the operator during seeding, never by a run.
- A lapsed session is re-seeded, never re-authenticated in-run. Readiness continues to fail closed and names the profile to re-seed.
- Residual limit: if a cookie expires and a platform bounces to `accounts.google.com` inside Playwright, the same refusal applies regardless of channel. Re-seeding is the only recovery.

### Affected phase

- Phase 7: row 3 (Gemini) execution, blocked on a signed-in profile
- Any later phase adding a Google-authenticated platform

---

## Decision 12: A run uses whichever model the account already has selected

### Decision

Gemini executions run under `modelPolicy: "UNPINNED_FREE_TIER"`, joining Perplexity
(Decision 6) and ChatGPT (Decision 7). Operator decision of 2026-08-31.

The run uses whatever model the signed-in account already has active. It never
opens the model menu, never selects or changes a model, and never verifies one.
`model` and `mode` in the RunPlan carry the marker `NOT_PINNED` rather than a
model name, and column D is left blank by omitting `model` from `outputFields`.

Mode handling is unchanged and platform-specific: Perplexity still verifies
`Search` strictly under every policy, because mode changes what the platform
does. Gemini skips mode verification along with model verification, since its
mode control names the model.

### Reason

Operator rationale, recorded verbatim in intent: different accounts are on
different tiers, some have a particular model already selected, and which model
answers is not the priority for this benchmark.

That is what this policy already does mechanically, so the alternative was worse
in both directions. `PINNED` requires an approved model string that no Gemini
decision has ever established, and readiness would block every run against a
control this project has not observed. Inventing an approval to get past that is
precisely what the standing rules exist to prevent.

The policy name is misleading and worth noting: `UNPINNED_FREE_TIER` asserts no
tier and checks none. It means "do not pin, do not verify, do not touch the
menu". It is retained because it is persisted in stored plans and in Decision 6.

### Impact

- Cross-run and cross-account model comparability is **UNVERIFIED** and must
  travel with every benchmark record. Two rows may be answered by different
  models with nothing in the record to say so.
- An absent policy still resolves to `PINNED`. This is an explicit approval per
  plan, never a default.
- Column D (`Model Version Seen`) stays blank rather than carrying a guess.

### Affected phase

- Phase 7: rows 3 and 4
- Any later phase benchmarking across accounts or tiers

