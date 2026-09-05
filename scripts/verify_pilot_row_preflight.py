#!/usr/bin/env python3
"""Read-only preflight gate for one supervised pilot row.

The operator approved writing row 5 while an AutoFilter remains defined over
``A1:N31``. A defined filter *range* is approved; an *active filter criterion*
is not, because openpyxl addresses cells by physical coordinate while a filtered
view renumbers what a human sees. Writing row 5 under an active criterion, a
sort, or a hidden-row ambiguity risks putting a value on the wrong prompt.

This tool positively establishes, before any browser opens:

* the source fingerprint still matches the approved one;
* the AutoFilter reference is exactly the approved range;
* no filter criteria are applied to any column;
* no sort state is recorded, so rows were not reordered;
* the target row is not hidden and the sheet is visible;
* the target row's protected values still match the approved guard;
* the target row's prompt still hashes to the approved digest.

It never writes, never opens the workbook for mutation, and never emits prompt
text -- the prompt is compared as a SHA-256 digest only (DECISIONS.md decision 2).

Exit codes: 0 GO, 2 bad request, 3 STOP (a gate failed).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
from pathlib import Path
from typing import Any

SCHEMA_VERSION = "1.0.0"

# The prompt column is never emitted, only hashed.
PROMPT_COLUMN = "G"
COLUMN_RE = re.compile(r"^[A-Z]{1,3}$")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def normalise(value: Any) -> Any:
    """Match the guard reader's JSON-safe normalisation exactly."""
    if hasattr(value, "isoformat"):
        return value.isoformat()
    if value is not None and not isinstance(value, (str, int, float, bool)):
        return str(value)
    return value


def emit(payload: dict[str, Any], code: int) -> None:
    print(json.dumps(payload, indent=2, ensure_ascii=False, default=str))
    raise SystemExit(code)


def main() -> None:
    parser = argparse.ArgumentParser(description="Read-only pilot-row preflight gate.")
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--sheet", required=True)
    parser.add_argument("--row", required=True, type=int)
    parser.add_argument("--expect-fingerprint", required=True)
    parser.add_argument("--expect-autofilter", required=True, help="Approved AutoFilter ref, e.g. A1:N31.")
    parser.add_argument("--expect-prompt-sha256", required=True)
    parser.add_argument(
        "--expect-guard",
        required=True,
        help='JSON object of approved protected values, e.g. {"C": "ChatGPT"}.',
    )
    parser.add_argument("--header-row", type=int, default=1)
    args = parser.parse_args()

    path = args.input.resolve()
    if not path.is_file():
        emit({"schema_version": SCHEMA_VERSION, "status": "ERROR", "detail": f"Not found: {path}"}, 2)
    if path.suffix.lower() not in {".xlsx", ".xlsm"}:
        emit({"schema_version": SCHEMA_VERSION, "status": "ERROR", "detail": "Supported: .xlsx, .xlsm"}, 2)
    try:
        expected_guard: dict[str, Any] = json.loads(args.expect_guard)
        if not isinstance(expected_guard, dict):
            raise ValueError
    except ValueError:
        emit({"schema_version": SCHEMA_VERSION, "status": "ERROR", "detail": "--expect-guard must be a JSON object"}, 2)
    for column in expected_guard:
        if not COLUMN_RE.fullmatch(column):
            emit({"schema_version": SCHEMA_VERSION, "status": "ERROR", "detail": f"Bad column: {column}"}, 2)
        if column == PROMPT_COLUMN:
            emit(
                {
                    "schema_version": SCHEMA_VERSION,
                    "status": "ERROR",
                    "detail": "Column G holds prompt text; it is verified by digest, never by value",
                },
                2,
            )

    try:
        from openpyxl import load_workbook
    except ImportError:
        emit({"schema_version": SCHEMA_VERSION, "status": "ERROR", "detail": "openpyxl is required"}, 2)

    gates: list[dict[str, Any]] = []

    def gate(name: str, passed: bool, detail: str) -> None:
        gates.append({"gate": name, "passed": bool(passed), "detail": detail})

    # Gate 1: the file itself is unchanged since approval. A byte-identical file
    # cannot have been reordered, refiltered or re-hidden, so this gate underwrites
    # every structural gate below.
    actual_fingerprint = sha256_file(path)
    gate(
        "source-fingerprint-matches",
        actual_fingerprint == args.expect_fingerprint,
        f"observed {actual_fingerprint}; approved {args.expect_fingerprint}",
    )

    # read_only=False is required: the read-only worksheet proxy does not expose
    # auto_filter criteria or row dimensions. Nothing is saved, so the file on
    # disk is untouched; the fingerprint is re-read after close to prove it.
    workbook = load_workbook(path, read_only=False, data_only=True, keep_vba=path.suffix.lower() == ".xlsm")
    try:
        if args.sheet not in workbook.sheetnames:
            emit(
                {
                    "schema_version": SCHEMA_VERSION,
                    "status": "STOP",
                    "detail": f"Sheet not found: {args.sheet}",
                    "sheets": workbook.sheetnames,
                },
                3,
            )
        sheet = workbook[args.sheet]

        gate("sheet-visible", sheet.sheet_state == "visible", f"sheet_state={sheet.sheet_state}")

        auto_filter = sheet.auto_filter
        observed_ref = auto_filter.ref
        gate(
            "autofilter-range-preserved",
            str(observed_ref) == args.expect_autofilter,
            f"observed {observed_ref!r}; approved {args.expect_autofilter!r}",
        )

        # An AutoFilter *range* is approved. Any applied criterion is not: it
        # makes the visible row order diverge from physical coordinates.
        criteria = list(auto_filter.filterColumn or [])
        criteria_detail = [
            {
                "colId": getattr(item, "colId", None),
                "filters": str(getattr(item, "filters", None)),
                "customFilters": str(getattr(item, "customFilters", None)),
            }
            for item in criteria
        ]
        gate(
            "no-active-filter-criteria",
            len(criteria) == 0,
            "no filterColumn criteria applied" if not criteria else f"{len(criteria)} criterion/criteria: {criteria_detail}",
        )

        sort_state = auto_filter.sortState
        sort_applied = sort_state is not None and bool(getattr(sort_state, "sortCondition", None))
        gate(
            "no-sort-state",
            not sort_applied,
            "no sortState recorded" if not sort_applied else f"sortState present: {sort_state}",
        )

        # Hidden rows are an ambiguity even when no criterion is applied, because
        # a hidden row is what an applied-then-cleared filter leaves behind.
        hidden_rows = sorted(number for number, dim in sheet.row_dimensions.items() if dim.hidden)
        gate("no-hidden-rows", len(hidden_rows) == 0, f"hidden rows: {hidden_rows}")

        target_dimension = sheet.row_dimensions.get(args.row)
        target_hidden = bool(target_dimension.hidden) if target_dimension is not None else False
        gate("target-row-not-hidden", not target_hidden, f"row {args.row} hidden={target_hidden}")
        gate(
            "target-row-within-extent",
            args.row <= sheet.max_row,
            f"row {args.row}; sheet extent {sheet.max_row}",
        )

        # Gate: the physical row still carries the approved identity.
        observed_guard: dict[str, Any] = {}
        guard_mismatches: list[str] = []
        for column, expected_value in expected_guard.items():
            observed = normalise(sheet[f"{column}{args.row}"].value)
            observed_guard[column] = observed
            if observed != expected_value:
                guard_mismatches.append(f"{column}{args.row}: observed {observed!r}, approved {expected_value!r}")
        gate(
            "protected-row-values-match",
            not guard_mismatches,
            "all approved protected values match" if not guard_mismatches else "; ".join(guard_mismatches),
        )

        raw_prompt = sheet[f"{PROMPT_COLUMN}{args.row}"].value
        prompt_text = str(raw_prompt if raw_prompt is not None else "").strip()
        observed_prompt_sha = sha256_text(prompt_text)
        gate(
            "prompt-digest-matches",
            observed_prompt_sha == args.expect_prompt_sha256,
            f"observed {observed_prompt_sha}; approved {args.expect_prompt_sha256}",
        )

        # A stable digest over every data row's identity columns. Recomputing this
        # against the written output copy proves no other row moved or changed.
        identity_columns = ["A", "B", "C", "E", "F"]
        row_identities = []
        for number in range(args.header_row + 1, sheet.max_row + 1):
            values = [normalise(sheet[f"{column}{number}"].value) for column in identity_columns]
            prompt_cell = sheet[f"{PROMPT_COLUMN}{number}"].value
            values.append(sha256_text(str(prompt_cell if prompt_cell is not None else "").strip()))
            row_identities.append({"row": number, "identity": values})
        order_digest = sha256_text(json.dumps(row_identities, sort_keys=True, default=str))

        headers = [
            normalise(sheet.cell(row=args.header_row, column=index).value)
            for index in range(1, sheet.max_column + 1)
        ]
    finally:
        workbook.close()

    # Prove the read did not mutate the file.
    post_read_fingerprint = sha256_file(path)
    gate(
        "source-unchanged-by-preflight",
        post_read_fingerprint == actual_fingerprint,
        f"fingerprint after read {post_read_fingerprint}",
    )

    passed = all(item["passed"] for item in gates)
    emit(
        {
            "schema_version": SCHEMA_VERSION,
            "status": "GO" if passed else "STOP",
            "input": str(path),
            "sheet": args.sheet,
            "row": args.row,
            "fingerprint": actual_fingerprint,
            "autofilter_ref": str(observed_ref),
            "headers": headers,
            "observed_guard": observed_guard,
            "row_order_digest": order_digest,
            "row_identities": row_identities,
            "gates": gates,
            "failed_gates": [item["gate"] for item in gates if not item["passed"]],
        },
        0 if passed else 3,
    )


if __name__ == "__main__":
    main()
