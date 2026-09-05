# Phase 5.5 — Adapter Hardening: Release Gate Record

**Status:** COMPLETE — accepted with documented non-impacting E2E deviation
**Closed:** 2026-08-27
**Accepted by:** operator

---

## 1. Accepted Perplexity execution configuration

| Field | Value |
|---|---|
| Model policy | `UNPINNED_FREE_TIER` |
| Observed model | `MODEL_STATE_UNKNOWN` |
| Model comparability | `UNVERIFIED` |
| Mode | `Search` |
| Mode verification strength | `LABEL_ONLY` |

### Why the model is unpinned

Three read-only live diagnostics established, in order, that the approved model
cannot be verified on this account:

1. The model menu exposes **no** selected-state marker. All 11 options are plain
   `role="menuitem"` with no `aria-checked`, `aria-selected` or `aria-current`.
   `data-state="closed"` is Radix disclosure state, not selection, and a
   trailing icon appears on every row so it discriminates nothing.
2. The Model control's own label reads `Model` regardless of selection, so it is
   not a model name and is never recorded as one.
3. Clicking the exact `Sonar 2` row opens a Pro/Max upgrade dialog
   (`aria-label: "Upgrade to access the latest AI models in one subscription"`,
   actions `Personal / Education / Business / Get Pro / Get Max`). `Sonar 2` is
   unavailable under the current account plan; its presence in the menu is
   advertising, not availability.

No option was ever selected, no configuration changed, and no upgrade,
subscription, trial or payment control was interacted with.

### Consequence to carry forward

**Cross-run model comparability is NOT guaranteed for Perplexity.** The platform
does not state which model served any given answer under this plan. Every
Perplexity evidence record carries `modelComparability: "UNVERIFIED"` and an
explicit note to that effect. Benchmark results that compare Perplexity answers
across runs must be read with that caveat.

`modeVerification: "LABEL_ONLY"` records a related, weaker limitation: Perplexity
renders both `Search` and `Computer` controls and marks neither active, so mode
is verified by label presence rather than by a positive active-state marker.

---

## 2. Documented deviation

**Deviation.** The accepted E2E run opened and read the Model menu before the
no-menu policy fix was applied.

**Impact.** None. The interaction was read-only and did not affect the model,
mode, prompt, answer, citations, conversation, or evidence. Specifically: no
model option was selected, no configuration changed, no subscription dialog was
reached, no duplicate prompt was submitted, the execution completed correctly,
the evidence screenshot passed validation, and the browser closed and lease
released cleanly.

**Correction.** The E2E now bypasses the Model control entirely under
`UNPINNED_FREE_TIER` and asserts `modelMenuOpened === false`, so a regression
fails the run rather than passing quietly.

---

## 3. Accepted gate evidence

| Gate | Result |
|---|---|
| ChatGPT live screenshot validation | PASS — 1400x2527, equals measured conversation `scrollHeight`; all 10 checks |
| Perplexity selector diagnostic | PASS — manifest promoted to `perplexity-phase5-v3`, confirmed across 3 conversations |
| Perplexity live E2E | PASS — durable `/search/<uuid>`, evidence 1385x4516, all validation checks |
| Typecheck / Build | PASS |
| Unit tests | 171 / 171 |
| Targeted lint | 0 errors |
| E2E compilation | 5 / 5 |

---

## 4. Binding constraints established

- `MODEL_STATE_UNKNOWN` is permitted **only** when the RunPlan explicitly
  approves `UNPINNED_FREE_TIER`, Search mode is verified, the approved profile
  is in use, and no security or account blocker exists.
- For any policy requiring a pinned model, `MODEL_STATE_UNKNOWN` remains
  blocking.
- `resolveModelPolicy()` resolves an absent policy to `PINNED`. A plan is never
  silently downgraded to unpinned execution by omission.
- The control label `Model` is never accepted or recorded as a model name.
- Mode and model comparisons are exact after normalisation, never substring:
  `"Research"` contains `"search"` and previously satisfied a `Search` approval.
- Under `UNPINNED_FREE_TIER`, normal execution never opens the Perplexity model
  menu.
