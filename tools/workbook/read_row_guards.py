#!/usr/bin/env python3
"""Read-only extraction of protected row-identity values for write-plan guards.

A write plan must revalidate the identity of every row it touches immediately
before mutation (ARCHITECTURE.md section 12). That requires the current values
of the protected columns. This tool reads them and nothing else.

It never writes to the input, and it refuses to emit the prompt column: exact
prompts are local-only RunPlan records (DECISIONS.md decision 2) and travel to
the Python write tool as a SHA-256 digest instead.

Output envelope is stable and machine-checked by the Node gateway:

    {"schema_version": "1.0.0", "sha256": "<file digest>", "sheet": "...",
     "row_guards": [{"row": 3, "values": {"A": ..., "B": ...}}]}

Exit codes: 0 ok, 2 bad request, 3 row or column not found.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path
from typing import Any

SCHEMA_VERSION = "1.0.0"

# The prompt column is never emitted. Callers already hold the approved prompt
# in the RunPlan and hash it themselves.
#
# Which column that is belongs to the workbook, not to this tool: G is the
# standard workbook's prompt column, and assuming it for every layout is what
# let a run read prompt text out of a sheet that keeps it elsewhere. The caller
# names it with --prompt-column and G remains the default only so an existing
# invocation keeps its current meaning.
DEFAULT_PROMPT_COLUMN = "G"
COLUMN_RE = re.compile(r"^[A-Z]{1,3}$")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def fail(code: int, message: str) -> None:
    print(json.dumps({"schema_version": SCHEMA_VERSION, "status": "ERROR", "detail": message}))
    raise SystemExit(code)


def parse_list(raw: str, label: str) -> list[str]:
    values = [item.strip() for item in raw.split(",") if item.strip()]
    if not values:
        fail(2, f"{label} must not be empty")
    return values


def main() -> None:
    parser = argparse.ArgumentParser(description="Read protected row values for write-plan guards.")
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--sheet", required=True)
    parser.add_argument("--rows", required=True, help="Comma-separated 1-based row numbers.")
    parser.add_argument("--columns", required=True, help="Comma-separated column letters.")
    parser.add_argument(
        "--prompt-column",
        default=DEFAULT_PROMPT_COLUMN,
        help="Column holding prompt text. Never emitted, whatever --columns asks for.",
    )
    args = parser.parse_args()

    path = args.input.resolve()
    if not path.is_file():
        fail(2, f"Input file not found: {path}")
    if path.suffix.lower() not in {".xlsx", ".xlsm"}:
        fail(2, "Supported inputs: .xlsx, .xlsm")

    prompt_column = str(args.prompt_column).strip().upper()
    if not COLUMN_RE.fullmatch(prompt_column):
        fail(2, f"Invalid --prompt-column: {args.prompt_column}")
    columns = [column.upper() for column in parse_list(args.columns, "--columns")]
    for column in columns:
        if not COLUMN_RE.fullmatch(column):
            fail(2, f"Invalid column letter: {column}")
        if column == prompt_column:
            fail(2, f"Column {column} holds prompt text and is never emitted")

    rows: list[int] = []
    for raw in parse_list(args.rows, "--rows"):
        if not raw.isdigit() or int(raw) < 1:
            fail(2, f"Invalid row number: {raw}")
        rows.append(int(raw))

    try:
        from openpyxl import load_workbook
    except ImportError:
        fail(2, "openpyxl is required; install requirements.txt")

    workbook = load_workbook(path, read_only=True, data_only=True)
    try:
        if args.sheet not in workbook.sheetnames:
            fail(3, f"Sheet not found: {args.sheet}")
        sheet = workbook[args.sheet]
        guards: list[dict[str, Any]] = []
        for row in rows:
            if row > sheet.max_row:
                fail(3, f"Row {row} is beyond the sheet extent ({sheet.max_row})")
            values: dict[str, Any] = {}
            for column in columns:
                cell = sheet[f"{column}{row}"]
                value = cell.value
                # Normalise to JSON-safe primitives; dates become ISO strings so
                # the guard compares identically on both sides of the boundary.
                if hasattr(value, "isoformat"):
                    value = value.isoformat()
                elif value is not None and not isinstance(value, (str, int, float, bool)):
                    value = str(value)
                values[column] = value
            guards.append({"row": row, "values": values})
    finally:
        workbook.close()

    print(
        json.dumps(
            {
                "schema_version": SCHEMA_VERSION,
                "status": "OK",
                "sha256": sha256_file(path),
                "sheet": args.sheet,
                "row_guards": guards,
            },
            ensure_ascii=False,
            default=str,
        )
    )


if __name__ == "__main__":
    main()
