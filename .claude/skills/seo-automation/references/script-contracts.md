# Script Contracts

Every script is deterministic, offline, and read-only unless it is explicitly
writing an approved copy. Each one prints its own machine-readable schema:

```bash
python scripts/<script>.py --print-schema
```

Install dependencies first: `pip install -r requirements.txt`.
`classify_citations.py` and `execution_key.py` are stdlib-only. `inspect_workbook.py`
and `update_workbook.py` need `openpyxl` for `.xlsx`/`.xlsm` but not for `.csv`.

---

## 1. `scripts/inspect_workbook.py`

Read-only inspection. Produces every field the SKILL.md mapping report requires.

```bash
python scripts/inspect_workbook.py INPUT [--max-rows 5000] [--header-scan-rows 20] \
    [--max-merged-ranges 200] [--include-prompts]
```

**Input:** positional path to `.xlsx`, `.xlsm` or `.csv`. Never modified.

**Output (stdout, JSON):**

| Field | Meaning |
|---|---|
| `sha256` | Input fingerprint. Use as the execution-key fingerprint. |
| `kind` | `xlsx` \| `xlsm` \| `csv` |
| `sheets[]` | title, rows, columns, hidden, `merged_ranges`, `merged_ranges_total`, `merged_ranges_truncated`, `auto_filter`, `protected`, `hidden_rows`, `hidden_columns`, `data_validations`, `conditional_formatting` |
| `header_candidates` | per sheet, per scanned row: `{row, score, mapping}` |
| `proposed` | `{sheet, row, score, mapping}` — the proposed target tab and header row |
| `proposed.mapping` | logical field → `{column_index, column, header}` |
| `ambiguity` | `{sheet_tie, header_row_tie, requires_user_decision, runner_up}` |
| `row_model` | `ROW_PER_PLATFORM` \| `PROMPT_WITH_PLATFORM_GROUPS` \| `AMBIGUOUS` |
| `row_model_evidence` | why that model was chosen |
| `platform_groups` | platform → per-platform output columns detected in the header |
| `target_domain` | `{source, column, distinct_values, distinct_count, consistent}`; `source` is `COLUMN` or `NOT_IN_WORKBOOK` |
| `missing_output_fields` | output logical fields with no mapped column |
| `preservation_risks[]` | `{code, detail}` — see codes below |
| `rows.counts` | `{total, eligible, completed, invalid, ambiguous}` |
| `rows.detail[]` | `{row, row_id, classification, reasons, platform_raw, platform, prompt_sha256, prompt_preview}` |
| `rows.truncated` | true when the row scan hit `--max-rows` |
| `proposed_pilot_rows[]` | one eligible row per platform, or one row plus its platform groups |
| `caps` | every applied limit, always reported |
| `warnings[]` | human-readable statements the operator must read before approving |

**Preservation-risk codes:** `MACROS_PRESENT`, `EXTERNAL_LINKS`, `DEFINED_NAMES`,
`WORKBOOK_PROTECTED`, `SHEET_PROTECTED`, `HIDDEN_SHEET`, `HIDDEN_ROWS`,
`HIDDEN_COLUMNS`, `AUTO_FILTER`, `MERGED_RANGE_IN_OUTPUT_COLUMN`, `CSV_NO_FORMATTING`.

**Row classification:** `INVALID_ROW` (no prompt) → `COMPLETED` (completed status or
citation already present) → `AMBIGUOUS` (platform empty, unrecognized, multiple, or
row model unresolved) → `ELIGIBLE`.

Full prompt text is withheld unless `--include-prompts` is passed; `prompt_sha256`
and a 60-character preview are always present.

---

## 2. `scripts/classify_citations.py`

Deterministic target-domain classification. Performs no network I/O.

```bash
python scripts/classify_citations.py --target DOMAIN --urls-json PATH \
    --citations-rendered {yes|no|unknown} [--extraction-uncertain] \
    [--allow-redirect-host HOST=PARAM]... [--max-redirect-hops 3]
```

`--citations-rendered` is **required**: only the operator can say whether the answer
rendered a citation/source area at all. It is what separates "the answer cited nobody"
from "extraction failed".

**Input JSON** — either a bare array, or an object:

```json
{
  "urls": [
    "https://example.com/page",
    {"url": "https://rival.com/", "anchor_text": "Rival Agency"}
  ],
  "citations_rendered": "yes"
}
```

Supply the href exactly as rendered. `anchor_text` is optional and only used to
propose a display name for an other-provider candidate.

**Output JSON:**

| Field | Meaning |
|---|---|
| `status` | `CLASSIFIED` \| `EXTRACTION_REVIEW` |
| `target_input` / `target_domain` | raw operator input and the host it normalized to |
| `citation` | `Y` / `N`, or `null` when `status` is `EXTRACTION_REVIEW` |
| `provisional_citation` | what the classification would have been; for human review only |
| `target_urls[]` | unique target URLs in answer order |
| `other_provider_candidates[]` | `{domain, display_name, urls, requires_judgment: true}` |
| `other_providers_complete` | false when any link could not be resolved |
| `competitor_review_required` | true when candidates exist — use `COMPETITOR_REVIEW` |
| `excluded[]` | `{domain, reason}` with reason `TARGET`\|`PLATFORM`\|`SEARCH_NAV`\|`SOCIAL`\|`MAPS`\|`GOVERNMENT` |
| `unresolved[]` | `{raw, reason}` with reason `OPAQUE_REDIRECT`\|`NON_HTTP` |
| `review_reasons[]` | see below |
| `warnings[]` | normalization and completeness notes |
| `evidence[]` | per link: `raw`, `anchor_text`, `redirect_chain`, `resolved`, `cleaned`, `hostname`, `is_target`, `excluded_reason` |

**Review reasons:** `EXTRACTION_DECLARED_UNCERTAIN`, `CITATION_AREA_STATE_UNKNOWN`,
`CITATIONS_RENDERED_BUT_NONE_CAPTURED`, `CONTRADICTORY_CITATION_STATE`,
`UNRESOLVED_LINKS_WITH_NO_TARGET_MATCH`.

`--target` accepts `example.com`, `example.com/`, `example.com/path`,
`www.example.com` or `https://example.com/path`; all reduce to the registrable host,
and a warning records the interpretation. An input that cannot yield a hostname exits
non-zero rather than silently classifying everything as `N`.

**Redirects** are decoded only for hosts with a deterministic destination parameter
(Google `/url?url=|q=`, DuckDuckGo `uddg`, Facebook/Instagram `u`, Reddit `url`,
VK `to`), up to `--max-redirect-hops`. A `?url=` parameter on any other host is
**not** treated as a redirect. Known-opaque redirectors and link shorteners
(`vertexaisearch.cloud.google.com`, `news.google.com`, `bing.com`, `bit.ly`, `t.co`, …)
are recorded as `unresolved` and never classified by the redirector's own hostname.
Use `--allow-redirect-host host=param` to approve an additional redirector explicitly.

The other-provider list is **deterministic only in its exclusions**. Every surviving
domain is returned with `requires_judgment: true`; deciding whether it is a provider
for the same requested service stays a supervised human decision, per
[citation-rules.md](citation-rules.md).

---

## 3. `scripts/update_workbook.py`

Applies an approved cell-update plan to a **new** file. The input is never modified,
and the entire plan is validated before any cell is touched, so a rejected plan
produces no partial write and no output file.

```bash
python scripts/update_workbook.py --input SRC --output DST --plan PLAN.json \
    [--formula-policy {reject|escape|allow}] [--allow-macros]
```

**Plan JSON:**

```json
{
  "guards": {
    "protected_columns": ["B", "C"],
    "header_row": 1,
    "allowed_columns": ["E", "F", "G", "H"]
  },
  "updates": [
    {"sheet": "Prompts", "cell": "E2", "value": "Y"},
    {"sheet": "Prompts", "cell": "F2", "value": "https://example.com/page"}
  ]
}
```

`guards.protected_columns` is **required** — normally the Prompt and Platform
columns. Those columns are refused as write targets and their full contents are
compared before and after the write. `[]` is accepted only as an explicit operator
decision and raises a warning. `header_row` blocks writes to the header.
`allowed_columns` is an optional whitelist of output columns.

For `.csv`, `sheet` must be the file stem (the same title `inspect_workbook.py` reports).

**Output JSON:** `status` (`WRITE_VERIFIED` \| `WRITE_VALIDATION_FAILED` \| `PLAN_REJECTED`),
`input`, `input_sha256`, `output`, `output_sha256`, `formula_policy`,
`applied[]` (`sheet`, `cell`, `before`, `intended`, `observed`, `stored_as`),
`mismatches[]`, `protected_columns_verified`, `protected_column_changes[]`,
`errors[]`, `warnings[]`.

**Exit codes:** `0` = `WRITE_VERIFIED`; `3` = `PLAN_REJECTED`, nothing written;
`4` = `WRITE_VALIDATION_FAILED`, output exists but does not match intent — treat as
`WRITE_VALIDATION_FAILED` in the run log and stop.

**Rejection codes:** `PLAN_UNREADABLE`, `PLAN_SHAPE`, `PLAN_EMPTY`, `GUARDS_MISSING`,
`INPUT_MISSING`, `OUTPUT_SAME_AS_INPUT`, `UNSUPPORTED_INPUT`, `SUFFIX_MISMATCH`,
`MACROS_PRESENT`, `UNKNOWN_SHEET`, `BAD_CELL_REF`, `DUPLICATE_TARGET`,
`PROTECTED_COLUMN`, `HEADER_ROW_WRITE`, `COLUMN_NOT_ALLOWED`, `MERGED_OUTPUT_CELL`,
`UNSUPPORTED_VALUE_TYPE`, `UNSAFE_VALUE`, `DEPENDENCY_MISSING`.

**Formula policy.** A string value that a spreadsheet would execute — one starting
with `=`, `+`, `-`, `@`, tab or carriage return, and not a plain number — is rejected
by default. `escape` stores it as literal text (`stored_as: INLINE_TEXT` for XLSX,
`TEXT_PREFIXED` for CSV). `allow` writes it as a live formula and must only be used
on an explicit operator decision. AI answer text and provider names routinely start
with `-`, so keep the default unless the operator says otherwise.

Merged cells are refused entirely — anchor and non-anchor alike — matching
[workbook-contract.md](workbook-contract.md) §4. Resolve the merge manually, re-inspect,
then re-plan. `.xlsm` requires `--allow-macros`.

---

## 4. `scripts/checkpoint.py`

Append-only run log so an interrupted batch resumes in one read. State is derived
by replaying the log, so an interruption cannot corrupt it.

```bash
python scripts/checkpoint.py init   --file run.jsonl --run-id R1 --executions plan.json [--force]
python scripts/checkpoint.py record --file run.jsonl --execution-key KEY --stage STAGE     [--status STATUS] [--citation Y|N|REVIEW] [--note TEXT]
python scripts/checkpoint.py next   --file run.jsonl
python scripts/checkpoint.py status --file run.jsonl
```

**Stages, in order:** `SUBMITTED` → `EXTRACTED` → `CLASSIFIED` → `CAPTURED` →
`UPLOADED` → `SHARE_URL` → `WRITTEN` → `VERIFIED`.

**init input:** `{"run_id": ..., "executions": [{"execution_key", "row", "row_id",
"platform", "tab", "prompt_sha256"}]}`. Only those fields are stored — exact prompt
text is never written to the log. Duplicate or missing execution keys are refused,
and `init` will not overwrite an existing log without `--force`.

**next output:** `complete`, plus `execution_key`, `row`, `row_id`, `platform`,
`tab`, `prompt_sha256`, `completed_stages[]`, `next_stage`, `status`. An execution
that is neither verified nor blocked is returned again with its completed stages,
so an interrupted row is resumed rather than skipped or re-run from the start.

**status output:** `counts` (`total`, `verified`, `pending`, `blocked`,
`in_progress`), `citation_totals`, `by_platform` (platform → `{Y, N, REVIEW}` — the
per-platform gap report), `blocked[]`, `remaining[]`.

Recording a `--status` other than `PENDING`/`RUNNING`/`COMPLETED` (for example
`BLOCKED_USAGE_LIMIT`) removes the execution from `next` while keeping it visible
in `status`.

---

## 5. `scripts/execution_key.py`

Builds the execution key from [workbook-contract.md](workbook-contract.md) §4 for
both uploaded workbooks and live Google Sheets.

```bash
python scripts/execution_key.py \
    (--input-file BOOK.xlsx | --sheet-id SHEET_ID) \
    --tab TAB --row ROW --platform PLATFORM --prompt-file PROMPT.txt
```

The prompt is read from a file so exact text never enters shell history. The platform
is normalized to exactly one of ChatGPT / Gemini / Perplexity; an ambiguous or
unrecognized value exits non-zero rather than guessing.

**Output JSON:** `fingerprint`, `fingerprint_source` (`FILE_SHA256` \| `SHEET_ID`),
`tab`, `row`, `platform`, `prompt_sha256`, `prompt_bytes`, `execution_key`,
`components[]`. `execution_key` is the SHA-256 of the components joined by `\x1f`.

---

## Appendix: fields added in 1.2.0

`inspect_workbook.py`

- `--snapshot PATH` — inspect a browser-read live Google Sheet.
  Input: `{"title": ..., "tab": ..., "url": ..., "rows": [[...], [...]]}`.
  Sets `kind: "sheet_snapshot"`, adds a `source` block and
  `BROWSER_DERIVED_SNAPSHOT` to `preservation_risks`, and warns that counts are
  browser-derived and the hash fingerprints the snapshot, not the Sheet.
- `--target-domain DOMAIN` and repeatable `--brand-term TEXT` — brand wording to
  detect inside prompts. A domain label shorter than six characters is not derived
  as a brand term, to avoid matching ordinary prompts.
- `rows.detail[].hygiene[]` and the `prompt_hygiene` summary, with codes
  `BRAND_IN_PROMPT`, `DUPLICATE_PROMPT`, `SMART_QUOTES`, `NON_BREAKING_SPACE`,
  `EDGE_WHITESPACE`, `CONTROL_CHARS`. Hygiene is evaluated against the exact cell
  value, and `prompt_sha256` hashes that exact value.

`update_workbook.py`

- Multi-line values (competitor cells) enable wrap text on the target cell.
  `applied[]` gains `wrap_text_applied` and `lines`. CSV reading and read-back use
  a stream reader so a quoted cell containing newlines cannot split into extra rows.
- A value whose **first** character is a newline is still refused as `UNSAFE_VALUE`;
  embedded newlines are permitted.

## Tests

```bash
pip install -r requirements.txt
python -m unittest discover -s tests -v
```

`tests/test_regressions.py` carries one test class per audit finding. Point it at any
copy of the skill with `SEO_SKILL_DIR=/path/to/skill` to confirm the regressions
reproduce there.
