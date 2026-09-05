# SEO Citation Automation — Production Architecture

**Status:** Proposed architecture based on the validated pilot and locked decisions in `HANDOFF.md` (Part II, section 5).

This document does not resolve open product or operating-policy questions. Items that require an operator decision are listed as decision gates and must not be inferred by the implementation.

## 1. Verified current state

- No production ChatGPT, Gemini, or Perplexity adapters exist yet.
- No production Node.js/TypeScript runner exists yet.
- The browser workflow has been manually piloted on all three platforms through Playwright MCP in Chrome extension mode.
- Deterministic Python utilities already exist under `.claude/skills/seo-automation/scripts` for workbook inspection, citation classification, execution keys, checkpointing, and safe workbook updates.
- The pilot workbook is `input/pilot1.xlsx`.
- Validated pilot screenshots exist for all three platforms.
- Screencast upload is blocked in extension mode and has not been proven in a persistent browser context.

## 2. Goals and boundaries

The production application will execute approved workbook prompt/platform rows, collect citation evidence, and write approved output fields to a new local workbook copy.

Required properties:

- headed local Windows execution;
- persistent authenticated browser sessions;
- no scripted credentials, OTP, CAPTCHA, account creation, or security-check bypass;
- effectively-once prompt submission with recovery for the post-submit/pre-checkpoint uncertainty window;
- one fresh conversation for every prompt/platform execution;
- separate adapters for ChatGPT, Gemini, and Perplexity;
- validated full-conversation screenshots;
- stage checkpoints and safe resume;
- sequential platform execution;
- transport-independent application services so a future CLI, local UI, or Remote MCP transport can invoke the same use cases.

Out of scope until separately approved:

- unattended login or challenge handling;
- parallel prompting;
- stealth, proxy, fingerprint-evasion, or CAPTCHA-solving features;
- overwriting an input workbook;
- changing prompts, models, or platform modes without an approved run plan;
- automatic resolution of ambiguous workbook mappings or competitor judgments.

## 3. System context

```text
Operator
   |
   | approves mapping, pilot, modes, policies
   v
CLI / future transport adapter
   |
   v
Application orchestrator ---- Approved run plan + checkpoint store
   |          |                       |
   |          |                       +---- append-only run state + artifact references
   |          +---- Workbook gateway ------ input XLSX / output XLSX copy
   |
   +---- Workstation execution lock
   +---- Browser session manager
              |
              +---- Profile registry + exclusive profile lease
              +---- Browser recovery service
              +---- headed persistent Chromium context
              |
              +---- ChatGPT adapter
              +---- Gemini adapter
              +---- Perplexity adapter
              +---- Screencast adapter [gated by upload probe]
              |
              +---- Evidence capture + validator ---- Artifact repository
```

## 4. Architectural layers

### 4.1 Transport layer

The initial transport should be a local CLI. It parses commands and renders progress but contains no browser selectors or business rules. A future Remote MCP server can call the same application services without changing adapter logic.

Suggested commands are a design proposal, not a finalized interface:

- `inspect`: read-only workbook inspection;
- `probe`: browser/session and Screencast capability checks;
- `plan`: create a reviewable run plan;
- `pilot`: execute only approved pilot rows;
- `run`: execute an approved production plan;
- `resume`: continue from the next incomplete stage;
- `status`: reconcile checkpoint state and artifacts.

### 4.1.1 User-facing workflow boundary

Current CLI commands that accept `planId`, revision, execution key, profile ID, client/workspace ID, or similar internal identifiers are supervised-development interfaces only. They expose application state deliberately for controlled validation and operator troubleshooting; they are not the final product workflow.

The final user-facing workflow is:

```text
Excel input -> automatic RunPlan generation -> execution
```

End users must not be required to provide a plan ID, revision, execution ID, profile ID, workspace ID, or other application-generated identifier. The application generates and resolves those values internally from the approved Excel-driven workflow and local ownership records. Any future user-facing transport must preserve this boundary while retaining the existing internal identifiers for audit, recovery, and support tooling.

### 4.2 Application layer

The orchestrator owns the workflow and policies, not DOM details. Its responsibilities are:

1. Validate an approved, immutable run plan and input fingerprint.
2. Select the requested platform adapter.
3. Execute stages in order.
4. Persist a checkpoint after every completed stage.
5. Stop on blockers or ambiguity according to the human-approved failure policy.
6. Reuse existing answer, extraction, screenshot, or upload artifacts during stage-aware retries.
7. Write only approved workbook fields and verify the resulting copy.

The orchestrator must remain a coordinator. Profile ownership, browser recovery, artifact persistence, workbook operations, and adapter capabilities are delegated to their respective services.

### 4.2.1 Application data contract

Multi-value domain data remains represented as typed arrays throughout adapters, extraction, classification, orchestration, checkpoints, and artifacts. Adapters and application services must not pre-format multiple values into delimiter-separated strings.

Only the Workbook Gateway converts a multi-value array into a spreadsheet cell representation. This preserves value boundaries and prevents platform adapters or business services from choosing inconsistent delimiters.

### 4.3 Domain layer

Domain objects should be independent of Playwright and file formats:

```ts
type Platform = "chatgpt" | "gemini" | "perplexity";

type RunPlanStatus = "DRAFT" | "APPROVED" | "SUPERSEDED" | "COMPLETED";

interface RunPlanApproval {
  planHash: string;
  status: RunPlanStatus;
  approvedAt?: string;
  approvedBy?: string;
  supersedesPlanHash?: string;
}

interface ExecutionSpec {
  executionKey: string;
  workbookFingerprint: string;
  sheet: string;
  row: number;
  rowId?: string;
  platform: Platform;
  exactPrompt: string;
  promptSha256: string;
  targetHostname: string;
  scope: TaskScope;
}

interface PlatformObservation {
  accountLabel?: string;
  visibleMode?: string;
  conversationUrl: string;
  answerText: string;
  citationsRendered: "yes" | "no" | "unknown";
  links: ObservedLink[];
  notes: string[];
}

interface CompletionTraceSample {
  observedAt: string;
  answerHash: string;
  answerLength: number;
  scrollerHeight: number;
  generationActive: boolean;
  terminalAffordancePresent: boolean;
  citationsState: "settling" | "present" | "absent" | "unknown";
  errorState?: string;
}

interface CompletionTrace {
  policyVersion: string;
  samples: CompletionTraceSample[];
  verdict: "COMPLETE" | "TIMEOUT" | "BLOCKED" | "REVIEW";
  reasons: string[];
}

interface EvidenceArtifact {
  path: string;
  width: number;
  height: number;
  contentValidated: boolean;
  validationNotes: string[];
}

interface EvidenceManifest {
  schemaVersion: string;
  executionKey: string;
  platform: Platform;
  conversationUrl: string;
  capturedAt: string;
  viewport: { width: number; height: number; deviceScaleFactor: number };
  image: { path: string; sha256: string; width: number; height: number };
  measuredConversationHeight: number;
  answerHash: string;
  answerLength: number;
  citationsRendered: "yes" | "no" | "unknown";
  validationChecks: Array<{ name: string; passed: boolean; note?: string }>;
  adapterVersion: string;
}
```

The exact workbook output schema remains derived from the human-approved mapping. Domain code must not assume fixed output columns merely because the pilot workbook contains them.

Every run also carries an opaque `clientId` and `profileId`. These identifiers enforce local storage and profile isolation; they do not imply that SaaS or multi-user execution is implemented.

### 4.4 Infrastructure layer

Infrastructure implementations provide:

- persistent Playwright context management;
- profile registration, health tracking, and exclusive leases;
- a workstation-wide execution lease so conflicting runs cannot start concurrently;
- browser crash recovery from durable conversation and stage observations;
- site-specific browser adapters;
- versioned selector manifests;
- screenshot capture and image validation;
- immutable local artifact storage with checksums and run-scoped manifests;
- checkpoint persistence;
- workbook inspection and update integration;
- structured logs with secrets and browser storage excluded.

## 5. Browser/session architecture

### 5.1 Persistent context

Use `chromium.launchPersistentContext(userDataDir, options)` in headed mode. The profile directory must be dedicated to this application and must not be committed or copied into run artifacts.

`ProfileRegistry` owns the mapping from an opaque `profileId` to its local directory, client ownership, expected platform accounts, health state, and last readiness result. `ProfileLeaseManager` grants an exclusive lease before Chromium starts and releases it only after the context is closed. The same profile must never be opened concurrently, and profiles must never be shared across clients.

A workstation execution lock permits only one active mutating automation run on the workstation. Read-only inspection may run concurrently only when it does not open or modify a leased browser profile or output workbook. A conflicting process must report the active run identifier and stop.

The operator signs in manually. Automation stops if login, OTP, CAPTCHA, consent, usage-limit, or security-challenge UI is present.

The production runner must not use the current extension-mode MCP configuration as its execution engine. Extension mode may remain available for manual inspection, but the persistent-context upload probe is a release gate.

Profile corruption or expired authentication is not repaired automatically. The profile is marked unhealthy, and the operator creates or reauthenticates a profile manually before readiness is run again. Browser profile contents, cookies, and storage state are never placed in run artifacts or remote messages.

### 5.2 Stability controls

At context creation:

- request reduced motion;
- inject CSS that disables animations and transitions where safe;
- set and record an explicit viewport;
- retain screenshots, DOM observations, and selectors needed for diagnosis without retaining cookies or tokens.

Normal Playwright actionability-based clicks cannot be the only interaction path. Each adapter owns a ranked, verified strategy ladder. A fallback is attempted only after proving the previous strategy produced zero user turns.

### 5.3 Effectively-once submission protocol

Third-party browser UIs cannot provide transactional exactly-once delivery. The production guarantee is therefore **effectively once**: the runner prevents blind retries and reconciles the uncertainty window after a crash.

For every execution:

1. Start a fresh conversation and record its initial URL and user-turn count.
2. Enter the exact prompt.
3. Read the composer back and byte-for-byte compare the meaningful prompt value before submission.
4. Persist `SUBMISSION_ARMED` with the conversation identity, baseline user-turn count, prompt hash, and intended strategy.
5. Invoke that submission strategy once.
6. Observe the resulting conversation without blindly resubmitting.
7. Assert that the user-turn count increased by exactly one and that the rendered user turn equals the approved prompt.
8. If the increase is zero, record the attempt outcome before the adapter may arm the next approved strategy.
9. If the increase is greater than one, mark the execution contaminated and stop it.
10. Checkpoint `SUBMITTED` immediately after verification.

If the browser or process fails after `SUBMISSION_ARMED` but before `SUBMITTED`, `BrowserRecoveryService` reopens the recorded conversation when possible and inspects it before any retry. One matching new user turn advances to `SUBMITTED`; zero matching turns permits a newly armed strategy; multiple matching turns or inaccessible/ambiguous state becomes `SUBMISSION_REVIEW`. Recovery must never guess that submission failed.

## 6. Platform adapter contract

Each platform retains a separate adapter, but the adapter is a composition root rather than one large implementation. It assembles capability services that can be tested independently:

```ts
interface PlatformReadinessProbe {
  assertReady(page: Page, expectedMode: ExpectedMode): Promise<ReadinessResult>;
}

interface ConversationDriver {
  startFreshConversation(page: Page): Promise<ConversationIdentity>;
}

interface PromptComposer {
  enterAndVerifyPrompt(page: Page, exactPrompt: string): Promise<void>;
}

interface SubmissionVerifier {
  submitExactlyOnce(page: Page, baseline: SubmissionBaseline): Promise<SubmissionResult>;
}

interface CompletionObserver {
  waitForCompletion(page: Page, policy: CompletionPolicy): Promise<CompletionResult>;
}

interface CitationExtractor {
  extract(page: Page, scope: TaskScope): Promise<PlatformObservation>;
}

interface CaptureLayoutStrategy {
  prepareForCapture(page: Page): Promise<RestoreHandle>;
}

interface PlatformAdapter {
  readonly platform: Platform;
  readonly version: string;
  readonly readiness: PlatformReadinessProbe;
  readonly conversation: ConversationDriver;
  readonly composer: PromptComposer;
  readonly submission: SubmissionVerifier;
  readonly completion: CompletionObserver;
  readonly extraction: CitationExtractor;
  readonly captureLayout: CaptureLayoutStrategy;
}
```

`CaptureLayoutStrategy` supplies platform-specific capture mechanics. It may provide:

- unrelated side-navigation and panel discovery;
- drawer and expanded-section discovery;
- obstruction detection;
- approved, reversible UI mutations;
- platform-specific conversation-region expansion and layout preparation;
- ordered cleanup actions;
- restoration verification observations.

`CaptureLayoutStrategy.prepareForCapture` must participate in a reversible capture mutation transaction and return a restore handle even when preparation is only partially successful. Cleanup must cover styles and UI state, and must run when capture or validation fails.

Adapters must not decide screenshot acceptance criteria or evidence-validation rules. Those decisions belong exclusively to the Evidence Capture Layer. An adapter reports observations and performs platform-specific reversible mechanics; it does not declare its own screenshot valid.

Only known, approved safe obstructions may be dismissed. Login, OTP, CAPTCHA, consent, security, usage-limit, or other protected controls remain blockers under the existing browser/session policy and must never be dismissed as capture obstructions.

The public platform adapter keeps platform-specific coordination together without mixing all behaviors into a single class.

### 6.1 Versioned selector registry

Selectors must not be scattered through orchestration or capability code. A versioned `SelectorRegistry` provides semantic selector entries per platform and adapter version. Each entry contains:

- a semantic name such as `composer.visible` or `answer.citationPill`;
- a primary selector and explicitly ordered fallbacks;
- uniqueness and element-role validation rules;
- the adapter version and last validated platform observation;
- whether failure means `UI_CONTRACT_CHANGED`, a valid absence, or an optional feature.

A fallback may be used only when its semantic validation passes. Missing citation selectors must never be interpreted as “no citations” until the adapter has positively established that no citation area rendered.

### 6.2 ChatGPT adapter

Pilot-proven behavior to encode:

- enter with `fill()`;
- submit through a JavaScript click on `#composer-submit-button` when the verified button is present;
- do not treat Enter as the primary method;
- extract citation pills from `[data-testid="webpage-citation-pill"]`;
- do not click the trailing external `+N` link;
- expand the conversation scroller and required ancestors for capture, preserving and restoring original inline styles;
- verify consumer Chat mode and record the visible model/reasoning mode;
- stop on the observed suspicious-activity/security warning.

### 6.3 Gemini adapter

Pilot-proven behavior to encode:

- target the visible `.ql-editor`;
- use `pressSequentially()` rather than `fill()`;
- read the visible composer back before submitting;
- completion/capture must tolerate fade-in spans;
- reload the saved conversation URL before static capture;
- expand only `.chat-history` for capture;
- do not resize the viewport or apply `body { zoom }` as a capture workaround;
- report zero sources as a genuine `N` only after confirming that no citation controls rendered; otherwise return review.

Whether Gemini remains in production scope is a human decision gate.

### 6.4 Perplexity adapter

Pilot-proven behavior to encode:

- enter into `#ask-input` with `pressSequentially()`;
- submit with Enter after exact composer verification;
- expand the `Sources{n}` control before extraction and capture;
- exclude the “More Results” module;
- expand the conversation scroller and required ancestors for capture, preserving and restoring styles.

Handling of the sticky follow-up bar during evidence capture is a human decision gate.

## 7. Completion detection

No single DOM signal is sufficient. Completion succeeds only when the configured quorum holds across consecutive polls:

- an answer container exists;
- the generation/stop indicator is absent or inactive;
- answer text length and content are stable;
- the conversation scroller height is stable;
- a terminal affordance such as copy or follow-up controls is present;
- citations/source controls have settled, or their absence has been established;
- no retry, continuation, refusal, or platform-error control is active.

Poll interval, stability-poll count, and total timeout are configuration values that require measured defaults during implementation. A timeout returns a review/blocker result; it must not trigger a follow-up prompt.

Every poll is appended to a `CompletionTrace`. The trace records timestamps, answer hash and length, scroller height, generation state, terminal-affordance state, citation/source state, and any error state. The final completion result contains a verdict and reasons derived from the configured policy version. This provides reproducible evidence for completion decisions without storing browser credentials.

Answer stability and source stability are distinct observations. Extraction begins only after the answer is stable and sources have settled, or after the absence of a citation area has been positively established.

## 8. Extraction and classification

Adapters return observed answer text, citation-area state, and answer-associated links. They do not decide target-domain citation rules themselves.

Classification should initially reuse the existing deterministic `classify_citations.py` behavior through a subprocess boundary. Reimplementation in TypeScript is optional future work and requires parity tests before replacement.

Rules that remain mandatory:

- a citation `N` is valid only when absence of a citation area was positively established;
- rendered citation controls with zero captured links require extraction review;
- target matching is hostname/site-wide after approved normalization;
- competitor candidates must also be named as providers in the visible answer;
- provider/competitor semantic judgment remains supervised;
- unresolved redirects never become confident negative evidence.

## 9. Evidence capture and validation

Capture occurs only after completion and extraction have been checkpointed. The Evidence Capture Layer owns the capture lifecycle and all screenshot acceptance decisions.

### 9.1 Formal capture preparation lifecycle

1. Require the completion verdict to be `COMPLETE`. A timeout, blocker, or review result cannot proceed to capture.
2. Require citation/source settlement to be confirmed. If the platform rendered no citation/source area, record that positive absence before capture.
3. Establish capture-resource readiness:
   - wait for `document.fonts.ready`;
   - verify relevant images are loaded and have valid rendered content;
   - verify media readiness where media is part of the captured conversation;
   - verify rendered-content stability across the configured observation window.
4. Start a reversible capture mutation transaction. Through the platform's `CaptureLayoutStrategy`, the transaction may:
   - close unrelated side navigation;
   - close panels and drawers that are not required evidence;
   - dismiss only approved safe obstructions;
   - expand required conversation and citation/source regions;
   - prepare the platform-specific full-conversation layout.
5. Capture the full-page PNG.
6. Validate the screenshot under the Evidence Capture Layer's common rules:
   - the exact prompt is visible;
   - the answer start is visible;
   - the answer end or terminal marker is visible;
   - the citation/source region is visible, or its confirmed absence is represented in the evidence record;
   - image dimensions and conversation geometry are valid.
7. Restore every UI mutation in a `finally` block, including:
   - original inline and injected styles;
   - expanded or collapsed sections;
   - closed side navigation, panels, and drawers;
   - dismissed overlays when their approved reversible strategy supports restoration;
   - temporarily hidden elements.
8. Verify restoration against the transaction's original-state observations.

If restoration fails, mark the page and browser state unsafe for reuse. The runner must close the affected page or context at the next safe boundary and must not use it for another execution. Restoration failure does not invalidate an otherwise valid immutable screenshot, but it is a blocker for reusing that browser state.

`networkidle` alone is not a sufficient resource-readiness signal because AI applications may retain background connections. Resource readiness is based on relevant DOM resources and rendered-content stability.

After restoration, the Evidence Capture Layer reads the saved file's actual dimensions, compares image height with viewport and measured conversation content height, and runs the required geometry and content checks. Ink/content coverage may be used as a secondary blank-render heuristic. Reject and recapture when geometry or content validation fails. Checkpoint `CAPTURED` only after validation passes and restoration outcome has been recorded.

The image-analysis library and numerical coverage thresholds are not yet selected; these are implementation measurements, not facts established by the pilot.

Each validated PNG is stored through `ArtifactRepository` with an immutable checksum and an `EvidenceManifest`. The manifest records the execution key, platform, conversation URL, capture time, viewport and device scale factor, image dimensions and checksum, measured conversation height, answer hash and length, citation state, validation results, and adapter version. It must not contain cookies, tokens, authorization data, or browser storage.

Ink coverage is only a blank-render heuristic. It does not prove semantic completeness. Primary validation must also confirm that the prompt, answer start, answer-terminal marker, and required citation/source region fall within the captured layout bounds.

## 10. Screencast integration

Screencast is a browser UI adapter, not an API integration, under the locked design.

Before implementation depends on it, run a standalone persistent-context probe that:

1. launches the intended persistent profile;
2. allows the operator to establish the signed-in state manually if needed;
3. opens the approved Screencast service and destination;
4. triggers the UI that creates `#local-importer-file-selector`;
5. attaches a disposable test PNG using `setInputFiles`;
6. verifies that exactly one file is attached or uploaded;
7. retrieves and validates the HTTPS share URL if the test is permitted to finish;
8. records cleanup/manual cleanup requirements.

No production upload work starts until this probe passes. Folder targeting, privacy, item limits, and whether a test upload may be created require human confirmation.

## 11. Checkpoint and execution state

Retain the existing ordered stage model:

```text
SUBMISSION_ARMED -> SUBMITTED -> EXTRACTED -> CLASSIFIED -> CAPTURED
          -> UPLOADED -> SHARE_URL -> WRITTEN -> VERIFIED
```

Stages omitted by the approved task scope are recorded as not required in the run plan rather than simulated as completed work.

The checkpoint store must be append-only. Resume starts at the first required incomplete stage. In particular:

- reconcile `SUBMISSION_ARMED` through `BrowserRecoveryService` before any retry;
- never resubmit after `SUBMITTED`;
- re-extract from the existing conversation when possible;
- recapture from the existing conversation when valid;
- retry upload from the saved PNG;
- retry workbook write from saved classified values and share URL.

The existing Python `checkpoint.py` can be used initially. Any TypeScript replacement must replay existing logs or introduce an explicitly versioned migration.

A completed stage is durable only when its checkpoint references the immutable artifact needed to resume it. `ArtifactRepository` stores run-scoped artifacts atomically and returns a path/reference plus checksum. At minimum these include conversation/submission observations, extracted answer and links, classifier input/output, completion trace, evidence manifest and PNG, upload receipt, validated share URL, workbook write plan, and read-back report.

Checkpoint records require a schema version, monotonically increasing sequence, unique event ID, and exclusive writer. A truncated final record must be detectable and ignored safely. These integrity measures must be added either compatibly to the Python checkpoint utility or through an explicitly versioned replacement.

### 11.1 Browser recovery

`BrowserRecoveryService` handles browser or process loss without making platform policy decisions. It uses the last checkpoint and artifact references to:

1. acquire the same approved profile lease;
2. launch a replacement headed persistent context;
3. reopen the recorded conversation URL when available;
4. revalidate client/profile ownership, platform account/mode, prompt hash, user-turn count, and answer identity;
5. reconcile an armed submission or restore the first safe incomplete stage;
6. return review instead of retrying when identity or state is ambiguous.

Recovery never copies profiles, scripts authentication, or automatically creates a replacement conversation after a possibly successful submission.

## 12. Workbook boundary

The workbook workflow remains approval-driven:

1. Inspect the input read-only.
2. Present the proposed sheet, header row, row model, eligible rows, target-domain source, preservation risks, and logical-to-physical mapping.
3. Require explicit mapping approval.
4. Freeze the input fingerprint, scope, rows, platforms, modes, and write targets.
5. Run and approve a pilot.
6. Write only approved cells to a new output file.
7. Read back and compare every written value.

### 12.1 Canonical multi-value output contract

Application and domain services pass multi-value fields to the Workbook Gateway as typed arrays, never as preformatted delimiter strings.

Internal representation:

```text
["Value A", "Value B", "Value C"]
```

Workbook cell representation:

```text
Value A
Value B
Value C
```

The Workbook Gateway is the only component allowed to serialize this array for Excel. Its mandatory rules are:

- newline (`\n`) is the only separator between distinct values;
- never use a semicolon as a multi-value separator;
- never use a hyphen as a multi-value separator;
- preserve input array ordering;
- preserve legitimate punctuation, including semicolons and hyphens, inside individual values;
- enable `wrapText` for every cell containing a multiline value;
- preserve readable multiline formatting without adding bullets or prefixes;
- during read-back validation, verify both the stored newline-delimited value and the cell's wrapping configuration.

A hyphen or semicolon occurring inside a provider name, URL, or other individual value remains data and must not be removed. The prohibition applies only to their use as separators between values.

Initially integrate the existing Python scripts rather than duplicating their safety behavior. The Python executable path must be configurable because `python.exe` was not executable in the current environment inspection.

Immediately before writeback, the workbook gateway must recompute the input fingerprint and compare it with the approved run plan. It must also revalidate each target row using the row number, row ID when present, platform, prompt hash, and protected input values. Any mismatch requires a new inspection and approval rather than positional writeback.

The Node-to-Python boundary must use an explicitly configured interpreter, argument arrays rather than shell-built commands, separate stdout/stderr capture, timeouts, exit-code handling, and versioned JSON-schema validation. The application must run a Python/tool compatibility probe before accepting a production plan.

For large workloads, a `BatchPlanner` creates bounded sequential batches using the approved volume/cadence, estimated platform actions, elapsed time, quota exposure, and artifact disk usage. It does not introduce parallel prompting.

## 13. Proposed repository structure

This is a proposed implementation layout; none of these production source files exist yet.

```text
src/
  cli/
    main.ts
    commands/
  application/
    inspect-run.ts
    probe-environment.ts
    approve-run-plan.ts
    execute-pilot.ts
    execute-batch.ts
    resume-run.ts
    recover-browser.ts
    reconcile-run.ts
  domain/
    execution.ts
    run-plan.ts
    results.ts
    errors.ts
  browser/
    session-manager.ts
    profile-registry.ts
    profile-lease.ts
    workstation-execution-lock.ts
    browser-recovery.ts
    completion-detector.ts
    interaction-strategy.ts
    selector-registry.ts
    adapters/
      platform-adapter.ts
      capabilities/
      chatgpt-adapter.ts
      gemini-adapter.ts
      perplexity-adapter.ts
      screencast-adapter.ts
  evidence/
    capture.ts
    validate.ts
  persistence/
    artifact-store.ts
    checkpoint-store.ts
    run-plan-store.ts
    workbook-gateway.ts
  integration/
    python-tools.ts
tests/
  unit/
  contract/
  fixtures/
  smoke/
input/
output/
profiles/       # ignored; contains authenticated browser state
runs/           # ignored or retention-controlled; checkpoints and evidence
```

This structure is illustrative. The named boundaries are required; individual source files should be combined where separation would add ceremony without enforcing a boundary.

## 14. Configuration and secrets

Configuration must distinguish operator-approved run facts from technical defaults.

Run-plan facts include:

- opaque client/workspace and profile identifiers;
- input fingerprint and workbook mapping;
- target hostname;
- exact rows and platforms;
- task scope and output fields;
- expected account/model/mode per platform;
- failure policy;
- evidence and Screencast requirements;
- Screencast destination and privacy when applicable.

Technical configuration includes:

- browser executable/channel and profile directory;
- viewport;
- completion polling and timeout values;
- artifact directories;
- Python executable path.

Cookies, tokens, passwords, and full browser storage must never be serialized into the run plan or logs.

### 14.1 Run-plan approval lifecycle

A run plan moves through an explicit lifecycle:

```text
DRAFT -> APPROVED -> COMPLETED
   \         \
    \         -> SUPERSEDED (when an amended plan is approved)
     -> discarded without execution
```

- `DRAFT` may be inspected and corrected but cannot execute.
- `APPROVED` is immutable and identified by a canonical content hash, approval timestamp, and operator identity.
- Any change to mapping, target, rows, prompts, platforms, modes, scope, policies, or write targets creates a new draft and approval; it does not mutate the approved plan.
- `SUPERSEDED` plans cannot start new work. An in-progress run may continue only when the approved amendment explicitly states how existing checkpoints map to the replacement plan; otherwise it stops for review.
- `COMPLETED` is assigned only after reconciliation verifies all required stages and artifacts.

The initial local implementation may record operator identity as a configured local label. Authentication and electronic-signature systems are not required for the local version.

## 15. Error taxonomy

Use explicit typed outcomes rather than generic retry loops:

- `BLOCKED_LOGIN`
- `BLOCKED_OTP_OR_CAPTCHA`
- `BLOCKED_SECURITY_CHALLENGE`
- `BLOCKED_USAGE_LIMIT`
- `BLOCKED_UPLOAD_CAPABILITY`
- `FAILED_SUBMISSION_ZERO_TURNS`
- `CONTAMINATED_DUPLICATE_SUBMISSION`
- `RESPONSE_TIMEOUT`
- `EXTRACTION_REVIEW`
- `COMPETITOR_REVIEW`
- `CAPTURE_VALIDATION_FAILED`
- `UPLOAD_FAILED`
- `WRITE_PLAN_REJECTED`
- `WRITE_VALIDATION_FAILED`
- `UI_CONTRACT_CHANGED`

Only errors with a stage-safe retry path are retryable. The runner must never turn a retry into a second prompt submission.

## 16. Verification strategy

### Unit tests

- run-plan validation and scope-dependent required stages;
- completion quorum over recorded observation sequences;
- exactly-once state transitions;
- URL/citation classification parity with the Python utility;
- checkpoint replay and resume selection;
- `SUBMISSION_ARMED` crash reconciliation;
- profile and workstation lease exclusivity;
- evidence geometry and ink-coverage decisions;
- log redaction.

### Adapter contract tests

- saved DOM fixtures for selector/extraction behavior;
- prompt read-back and user-turn counting;
- citation-area yes/no/unknown detection;
- capture prepare/restore symmetry.

### Headed smoke tests

Run only with explicit operator supervision against the live sites. Tests must stop before submission unless the run plan approves a real pilot execution.

### Release gates

1. Persistent context launches and retains manually established sessions under exclusive profile and workstation leases.
2. Screencast `setInputFiles` probe passes, or Screencast is explicitly removed from scope by the operator.
3. ChatGPT security warning is manually resolved.
4. One exactly-once pilot execution passes per approved platform.
5. Each screenshot passes geometry and content validation.
6. Checkpoint resume is proven from every stage boundary without duplicate submission.
7. Workbook copy write and read-back validation pass.

## 16.1 Future Remote MCP boundary

Future multi-user support separates orchestration metadata from sensitive local execution. This is an architectural boundary only; SaaS and multi-user behavior are not part of the current implementation.

### Control plane

The optional future control plane may own:

- tenant/workspace identities and authorization;
- draft run-plan requests and immutable approved plan hashes;
- scheduling requests and idempotency keys;
- sanitized progress, blockers, and reconciliation summaries;
- retention and data-transfer policy metadata.

It must not own or receive browser profile directories, cookies, storage state, credentials, or raw artifacts by default.

### Local execution plane

The client-controlled Windows workstation continues to own:

- headed persistent Chromium and profile leases;
- manual authentication and intervention;
- local workbooks and workbook writes;
- raw prompts, answers, DOM observations, checkpoints, and evidence;
- Screencast UI automation;
- enforcement of the approved plan before any mutating action.

### API boundary

A future Remote MCP/API transport calls the same application services as the CLI through narrow operations: inspect, validate a draft, request/record local approval, probe readiness, start an approved pilot or batch, resume a specific run, and read sanitized status. Mutating calls require an idempotency key bound to the approved plan hash. Arbitrary browser evaluation, profile access, and unapproved artifact transfer are not exposed.

### Client isolation

Every run, profile, checkpoint namespace, artifact directory, and workbook output belongs to one opaque `clientId`/`workspaceId`. Profiles are never shared between clients. Local storage paths are resolved from trusted registry records rather than remote-supplied paths. Raw artifacts remain local unless a human-approved data-transfer and retention policy explicitly allows otherwise.

## 17. Human decision gates

The following questions remain unresolved and must be answered before the affected production behavior is frozen:

1. Should Gemini remain an approved benchmark platform despite the Work account and zero-citation pilot result?
2. What exact model/mode must be required for ChatGPT, Gemini, and Perplexity?
3. What are the expected rows per run and run cadence?
4. On an independent row failure, should the runner stop the batch or continue?
5. Is the Perplexity sticky follow-up bar acceptable in evidence, or may capture temporarily suppress it?
6. What is the screenshot/evidence retention period, and what PII handling policy applies?
7. What exact Screencast URL, folder, privacy setting, and item-limit policy apply?
8. May the persistent-context probe create and then manually remove one test Screencast upload?
9. Which Python interpreter should the Node runner invoke in this workstation environment?
10. ~~Which workbook score and named-position rules apply to columns H and I of the pilot workbook?~~ **RESOLVED** by DECISIONS.md decision 10: deterministic 0-3 scoring and rendered-answer-order positioning, with review required where the answer does not settle the question.
11. For future multi-client operation, which client owns each local browser profile and may multiple clients use the same workstation at different times?
12. May raw prompts, answers, screenshots, or workbooks ever leave the local execution plane?

## 18. Recommended implementation order

This order follows the verified dependency chain:

1. Resolve the ChatGPT account security flag manually.
2. Decide whether a disposable Screencast probe upload is permitted, then run the persistent-context upload probe.
3. Freeze the human decisions that affect run-plan validation.
4. Pin and probe the Node, Playwright, Chromium, and Python toolchain versions.
5. Define the run-plan lifecycle, client/profile ownership, profile leases, workstation lock, checkpoint schema, and artifact contracts.
6. Scaffold TypeScript domain types, run-plan validation, checkpoint/artifact integration, and browser session/recovery services.
7. Implement effectively-once submission with `SUBMISSION_ARMED`, then completion tracing as shared services.
8. Implement the versioned selector registry and adapter capabilities, beginning with one approved platform.
9. Implement evidence capture, manifests, and validation.
10. Integrate deterministic Python workbook/classification utilities through the validated gateway.
11. Prove browser-crash and process-crash resume at every applicable stage.
12. Execute and approve one pilot per approved platform.
13. Enable bounded sequential production batches only after all relevant release gates pass.

## 19. Final component list

The production architecture consists of the following components. These are logical boundaries; they do not require one class or file per bullet.

### Transport and application

- local CLI, with a future narrow Remote MCP/API transport;
- `RunPlanService` and approval lifecycle;
- `BatchPlanner`;
- `ExecutionOrchestrator` and execution state machine;
- `BrowserRecoveryService`;
- reconciliation and operator-intervention services.

### Browser and platform automation

- `BrowserSessionManager`;
- `ProfileRegistry`;
- `ProfileLeaseManager`;
- workstation execution lock;
- versioned `SelectorRegistry`;
- interaction-strategy runner;
- completion observer producing `CompletionTrace`;
- separate ChatGPT, Gemini, Perplexity, and gated Screencast adapters;
- per-platform readiness, conversation, composer, submission, completion, extraction, and capture-layout capabilities.

### Persistence and evidence

- append-only checkpoint store;
- `ArtifactRepository` with atomic writes and checksums;
- run-plan repository;
- evidence capture and validation services;
- `EvidenceManifest` and upload receipt artifacts;
- structured, redacted audit logging.

### Workbook and deterministic tooling

- workbook gateway with fingerprint and row-identity revalidation;
- validated Python tool gateway;
- existing workbook inspection, execution-key, citation-classification, checkpoint, and safe-update utilities;
- output reconciliation and read-back verification.

### Future boundary

- optional control plane for authorization, approved-plan metadata, idempotent commands, and sanitized status;
- client-controlled local execution plane containing profiles, browser execution, workbooks, and raw evidence;
- opaque client/workspace isolation across profiles, runs, artifacts, and outputs.
