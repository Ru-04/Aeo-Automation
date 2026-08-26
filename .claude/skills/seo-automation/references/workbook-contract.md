# Workbook Contract

## Contents

1. Input modes
2. Header discovery
3. Row models
4. Safe writes
5. Validation

## 1. Input modes

Treat `.xlsx`, `.csv`, and a live Google Sheet URL differently.

- `.xlsx`: inspect and update a new copy.
- `.csv`: inspect and update a new CSV; formatting does not exist and quoting may be normalized on rewrite.
- live Google Sheet: read the tab in the browser, dump exactly what was read to a JSON snapshot, and run `scripts/inspect_workbook.py --snapshot` so mapping, ambiguity, counts and prompt hygiene stay deterministic. Writes still go through approved browser control and are verified in the visible sheet.

A snapshot fingerprints the snapshot file, not the live Sheet. Rows hidden, filtered or not yet rendered when the snapshot was taken will be missing, so re-read the Sheet immediately before each write.

Do not state that an uploaded file changed its original online source.

## 2. Header discovery

Search likely header rows rather than assuming row 1. Normalize candidate header text by trimming surrounding whitespace, lowercasing, and collapsing internal spaces for matching only. Preserve original cell values.

Expected logical fields and common aliases:

| Logical field | Common aliases |
|---|---|
| Row ID | ID, Row ID, Record ID |
| Prompt | Prompt, Query, Question |
| Platform | Platform, Engine, AI Platform |
| Target Domain | Target Domain, Domain, Site |
| Citation | Cited, Citation Y/N, Site Appeared |
| Target URL | Cited Site, Citation URL, Target URL |
| Other Providers | Competitors, Other Sites, Other Providers |
| Screenshot | SS Link, Screenshot, Screencast URL |
| Status | Status, Run Status |
| Notes | Notes, Error, Comments |
| Timestamp | Run At, Timestamp |
| Prompt Hash | Prompt Hash |

Propose the mapping and wait for `APPROVE MAPPING`. Do not automatically add missing fields.

## 3. Row models

Support two models:

### Row-per-platform

Each row contains one prompt and one platform. Only that platform runs for the row unless the user explicitly requests duplication.

### Prompt with platform groups

One row contains one prompt and separate ChatGPT/Gemini/Perplexity output columns. Run the approved platform groups.

If neither model is unambiguous, ask. Do not restructure the workbook automatically.

## 4. Safe writes

- Update only approved output cells.
- Never rewrite an entire row when cell-level writes are sufficient.
- Never clear a successful prior value because a later stage failed.
- Never overwrite the original uploaded file.
- Preserve formulas, formatting, comments, filters, hidden cells, and unrelated content where supported.
- Stop if macros, protected ranges, merged output cells, external links, or unsupported workbook features create loss risk.
- `scripts/update_workbook.py` enforces this: it refuses merged target cells (anchor and non-anchor), refuses `.xlsm` without `--allow-macros`, refuses writes to `guards.protected_columns` and `guards.header_row`, and rejects values that would become formulas. A rejected plan writes nothing at all.
- `scripts/inspect_workbook.py` reports the matching `preservation_risks` before approval.

Build an execution key from input fingerprint, tab, row identifier/number, normalized platform, and SHA-256 of the exact prompt.

## 5. Validation

After every write:

1. Reopen or reread the destination.
2. Compare every intended cell with the observed value.
3. Confirm the prompt and platform cells did not change. Declare them in `guards.protected_columns`; the writer compares those columns in full before and after the write and reports `protected_columns_verified`.
4. Record exact cells written.
5. Mark `WRITE_VALIDATION_FAILED` on any mismatch.

