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
