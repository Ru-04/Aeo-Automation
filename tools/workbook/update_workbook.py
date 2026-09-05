#!/usr/bin/env python3
"""Apply an explicitly approved cell-update plan to a new XLSX/XLSM/CSV copy.

The original input is never modified. The whole plan is validated before any
cell is touched, so a rejected plan produces no partial write.

Contract: references/script-contracts.md
Run with --print-schema to emit the input/output JSON schema.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import re
import sys
from pathlib import Path
from typing import Any

SCHEMA_VERSION = "1.2.0"

CELL_RE = re.compile(r"^([A-Z]{1,3})([1-9][0-9]{0,6})$")
NUMERIC_RE = re.compile(r"^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$")
FORMULA_LEAD = ("=", "+", "-", "@", "\t", "\r", "\n")
ALLOWED_VALUE_TYPES = (str, int, float, bool, type(None))


class PlanRejected(Exception):
    """The update plan failed validation. Nothing was written."""

    def __init__(self, errors: list[dict[str, Any]]) -> None:
        super().__init__("Update plan rejected")
        self.errors = errors


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def column_index(letters: str) -> int:
    index = 0
    for char in letters:
        index = index * 26 + (ord(char) - 64)
    return index


def split_cell(ref: str) -> tuple[str, int]:
    match = CELL_RE.match(ref)
    if not match:
        raise ValueError(f"Not a single-cell A1 reference: {ref}")
    return match.group(1), int(match.group(2))


def is_multiline(value: Any) -> bool:
    """Competitor cells hold one entry per line (Ctrl+Enter in Sheets, Alt+Enter in Excel)."""
    return isinstance(value, str) and "\n" in value


def is_risky_text(value: Any) -> bool:
    """True when a string would be interpreted as a formula by a spreadsheet app."""
    if not isinstance(value, str) or not value:
        return False
    if NUMERIC_RE.match(value.strip()):
        return False
    return value[0] in FORMULA_LEAD


def load_plan(path: Path) -> dict[str, Any]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise PlanRejected([{"code": "PLAN_UNREADABLE", "detail": f"{path}: {exc}"}]) from exc
    if not isinstance(data, dict):
        raise PlanRejected(
            [{"code": "PLAN_SHAPE", "detail": "Plan must be an object with 'guards' and 'updates'"}]
        )
    errors: list[dict[str, Any]] = []
    updates = data.get("updates")
    if not isinstance(updates, list) or not updates:
        errors.append({"code": "PLAN_EMPTY", "detail": "Plan must contain a non-empty 'updates' list"})
    guards = data.get("guards")
    if not isinstance(guards, dict):
        errors.append(
            {
                "code": "GUARDS_MISSING",
                "detail": "Plan must declare 'guards' with 'protected_columns' "
                "(use an empty list only after explicit operator approval)",
            }
        )
    elif not isinstance(guards.get("protected_columns"), list):
        errors.append(
            {"code": "GUARDS_MISSING", "detail": "guards.protected_columns must be a list of column letters"}
        )
    elif not isinstance(guards.get("expected_cells"), dict) or not guards.get("expected_cells"):
        errors.append(
            {"code": "GUARDS_MISSING", "detail": "guards.expected_cells must record the approved source row"}
        )
    if errors:
        raise PlanRejected(errors)
    return data


def normalize_guards(guards: dict[str, Any]) -> tuple[set[str], int | None, set[str] | None, list[str]]:
    warnings: list[str] = []
    protected = {str(item).strip().upper() for item in guards.get("protected_columns", []) if str(item).strip()}
    if not protected:
        warnings.append(
            "guards.protected_columns is empty: prompt and platform columns are NOT protected by this run."
        )
    header_row = guards.get("header_row")
    header_row = int(header_row) if isinstance(header_row, (int, float, str)) and str(header_row).strip() else None
    allowed_raw = guards.get("allowed_columns")
    allowed = {str(item).strip().upper() for item in allowed_raw} if isinstance(allowed_raw, list) else None
    if allowed is not None and not allowed:
        allowed = None
        warnings.append("guards.allowed_columns was empty and is ignored.")
    return protected, header_row, allowed, warnings


def validate_updates(
    updates: list[Any],
    sheet_names: list[str],
    merged_lookup: dict[str, list[Any]],
    protected: set[str],
    header_row: int | None,
    allowed: set[str] | None,
    formula_policy: str,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    errors: list[dict[str, Any]] = []
    normalized: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for position, update in enumerate(updates):
        where = {"index": position}
        if not isinstance(update, dict) or not {"sheet", "cell", "value"}.issubset(update):
            errors.append({**where, "code": "UPDATE_SHAPE", "detail": "Every update requires sheet, cell, value"})
            continue
        sheet_name = str(update["sheet"])
        cell_ref = str(update["cell"]).strip().upper()
        value = update["value"]
        where.update({"sheet": sheet_name, "cell": cell_ref})
        if sheet_name not in sheet_names:
            errors.append({**where, "code": "UNKNOWN_SHEET", "detail": f"Unknown sheet: {sheet_name}"})
            continue
        try:
            letters, row = split_cell(cell_ref)
        except ValueError as exc:
            errors.append({**where, "code": "BAD_CELL_REF", "detail": str(exc)})
            continue
        if (sheet_name, cell_ref) in seen:
            errors.append({**where, "code": "DUPLICATE_TARGET", "detail": "Cell listed more than once"})
            continue
        seen.add((sheet_name, cell_ref))
        if letters in protected:
            errors.append(
                {**where, "code": "PROTECTED_COLUMN", "detail": f"Column {letters} is declared protected"}
            )
            continue
        if header_row is not None and row == header_row:
            errors.append({**where, "code": "HEADER_ROW_WRITE", "detail": f"Row {row} is the header row"})
            continue
        if allowed is not None and letters not in allowed:
            errors.append(
                {**where, "code": "COLUMN_NOT_ALLOWED", "detail": f"Column {letters} is not in guards.allowed_columns"}
            )
            continue
        merged_hit = next((str(rng) for rng in merged_lookup.get(sheet_name, []) if cell_ref in rng), None)
        if merged_hit:
            errors.append(
                {
                    **where,
                    "code": "MERGED_OUTPUT_CELL",
                    "detail": f"{cell_ref} belongs to merged range {merged_hit}; resolve the merge manually",
                }
            )
            continue
        if not isinstance(value, ALLOWED_VALUE_TYPES):
            errors.append(
                {**where, "code": "UNSUPPORTED_VALUE_TYPE", "detail": f"Unsupported value type: {type(value).__name__}"}
            )
            continue
        risky = is_risky_text(value)
        if risky and formula_policy == "reject":
            errors.append(
                {
                    **where,
                    "code": "UNSAFE_VALUE",
                    "detail": f"Value starts with {value[0]!r} and would become a formula. "
                    "Use --formula-policy escape or allow after review.",
                }
            )
            continue
        normalized.append(
            {
                "sheet": sheet_name,
                "cell": cell_ref,
                "column": letters,
                "row": row,
                "intended": value,
                "risky_text": risky,
            }
        )
    return normalized, errors


def require_openpyxl():
    try:
        from openpyxl import load_workbook
    except ImportError as exc:  # pragma: no cover - environment dependent
        raise PlanRejected(
            [
                {
                    "code": "DEPENDENCY_MISSING",
                    "detail": "openpyxl is required for XLSX/XLSM. Install with: pip install -r requirements.txt",
                }
            ]
        ) from exc
    return load_workbook


def normalise_guard_value(value: Any) -> Any:
    """Normalise a cell value the way the guard reader does before comparing.

    `read_row_guards.py` converts dates to ISO strings so a guard "compares
    identically on both sides of the boundary". Only the reading side ever
    implemented that: this side compared a raw `datetime` against the ISO string
    the plan carries, so any row guarded on a date column failed its own
    precondition and the write was rejected.
    """
    if hasattr(value, "isoformat"):
        return value.isoformat()
    if value is not None and not isinstance(value, (str, int, float, bool)):
        return str(value)
    return value


def check_expected_cells(expected_cells: dict[str, Any], sheet_names, read_value) -> list[dict[str, Any]]:
    """Verify the approved source row still holds what the plan was approved against.

    Every write path must run this. `load_plan` refuses a plan that carries no
    `guards.expected_cells`, so a path that accepts the guard but never checks it
    writes against a row that may have changed since approval -- the precondition
    is declared and silently unenforced, which is worse than not requiring it.
    """
    errors: list[dict[str, Any]] = []
    for qualified, expected in expected_cells.items():
        if "!" not in qualified:
            errors.append({"code": "BAD_CELL_REF", "detail": qualified})
            continue
        sheet_name, cell_ref = qualified.rsplit("!", 1)
        if sheet_name not in sheet_names or not CELL_RE.fullmatch(cell_ref.upper()):
            errors.append({"code": "BAD_CELL_REF", "detail": qualified})
            continue
        observed = read_value(sheet_name, cell_ref.upper())
        if isinstance(expected, dict) and set(expected) == {"sha256"}:
            matched = sha256_text(str(observed if observed is not None else "")) == expected["sha256"]
        else:
            matched = normalise_guard_value(observed) == expected
        if not matched:
            errors.append({"code": "PRECONDITION_MISMATCH", "cell": qualified})
    return errors


def snapshot_columns_xlsx(sheet, columns: set[str]) -> dict[str, Any]:
    snapshot: dict[str, Any] = {}
    for letters in columns:
        index = column_index(letters)
        if index > sheet.max_column:
            continue
        for row in range(1, sheet.max_row + 1):
            snapshot[f"{sheet.title}!{letters}{row}"] = sheet.cell(row, index).value
    return snapshot


def run_xlsx(args, plan: dict[str, Any], protected, header_row, allowed, warnings) -> dict[str, Any]:
    load_workbook = require_openpyxl()
    keep_vba = args.input.suffix.lower() == ".xlsm"
    workbook = load_workbook(args.input, read_only=False, data_only=False, keep_vba=keep_vba, keep_links=True)
    try:
        precondition_errors = check_expected_cells(
            plan["guards"]["expected_cells"],
            workbook.sheetnames,
            lambda name, ref: workbook[name][ref].value,
        )
        if precondition_errors:
            raise PlanRejected(precondition_errors)
        merged_lookup = {sheet.title: list(sheet.merged_cells.ranges) for sheet in workbook.worksheets}
        normalized, errors = validate_updates(
            plan["updates"], workbook.sheetnames, merged_lookup, protected, header_row, allowed, args.formula_policy
        )
        if errors:
            raise PlanRejected(errors)

        touched_sheets = {item["sheet"] for item in normalized}
        before_snapshot: dict[str, Any] = {}
        for name in touched_sheets:
            before_snapshot.update(snapshot_columns_xlsx(workbook[name], protected))

        applied: list[dict[str, Any]] = []
        for item in normalized:
            sheet = workbook[item["sheet"]]
            cell = sheet[item["cell"]]
            before = cell.value
            cell.value = item["intended"]
            stored_as = "NATIVE"
            if item["risky_text"] and args.formula_policy == "escape":
                cell.data_type = "s"
                stored_as = "INLINE_TEXT"
            elif item["risky_text"] and args.formula_policy == "allow":
                stored_as = "FORMULA_ALLOWED"
            wrapped = is_multiline(item["intended"])
            if wrapped:
                # Without wrapText the newlines are stored but render as a single line.
                from openpyxl.styles import Alignment

                current = cell.alignment
                cell.alignment = Alignment(
                    horizontal=current.horizontal,
                    vertical=current.vertical or "top",
                    text_rotation=current.text_rotation,
                    wrap_text=True,
                    shrink_to_fit=current.shrink_to_fit,
                    indent=current.indent,
                )
            applied.append(
                {
                    "sheet": item["sheet"],
                    "cell": item["cell"],
                    "before": before,
                    "intended": item["intended"],
                    "stored_as": stored_as,
                    "wrap_text_applied": wrapped,
                    "lines": str(item["intended"]).count("\n") + 1 if wrapped else 1,
                }
            )
        args.output.parent.mkdir(parents=True, exist_ok=True)
        workbook.save(args.output)
    finally:
        workbook.close()

    verify = load_workbook(args.output, read_only=False, data_only=False, keep_vba=keep_vba, keep_links=True)
    try:
        mismatches = []
        for item in applied:
            observed = verify[item["sheet"]][item["cell"]].value
            item["observed"] = observed
            if observed != item["intended"]:
                mismatches.append(item)
        after_snapshot: dict[str, Any] = {}
        for name in touched_sheets:
            after_snapshot.update(snapshot_columns_xlsx(verify[name], protected))
    finally:
        verify.close()

    changes = [
        {"cell": key, "before": before_snapshot.get(key), "observed": after_snapshot.get(key)}
        for key in sorted(set(before_snapshot) | set(after_snapshot))
        if before_snapshot.get(key) != after_snapshot.get(key)
    ]
    return {"applied": applied, "mismatches": mismatches, "protected_column_changes": changes, "warnings": warnings}


def run_csv(args, plan: dict[str, Any], protected, header_row, allowed, warnings) -> dict[str, Any]:
    sheet_name = args.input.stem
    raw = args.input.read_bytes().decode("utf-8-sig")
    line_terminator = "\r\n" if "\r\n" in raw else "\n"
    # csv.reader over a stream, never splitlines(): a quoted cell may contain newlines.
    rows = list(csv.reader(io.StringIO(raw, newline="")))

    def read_cell(row_index: int, col_index: int) -> Any:
        if row_index - 1 >= len(rows):
            return None
        row = rows[row_index - 1]
        return row[col_index - 1] if col_index - 1 < len(row) else None

    def read_guard_cell(_sheet: str, ref: str) -> Any:
        letters, row_number = split_cell(ref)
        return read_cell(row_number, column_index(letters))

    # Checked before validate_updates, exactly as the xlsx path does: a row that
    # changed since approval is refused before any cell is touched.
    precondition_errors = check_expected_cells(
        plan["guards"]["expected_cells"], [sheet_name], read_guard_cell
    )
    if precondition_errors:
        raise PlanRejected(precondition_errors)
    normalized, errors = validate_updates(
        plan["updates"], [sheet_name], {}, protected, header_row, allowed, args.formula_policy
    )
    if errors:
        raise PlanRejected(errors)
    warnings.append(
        "CSV output is regenerated: quoting may be normalized and CSV carries no formatting, formulas, or merges."
    )

    before_snapshot = {
        f"{sheet_name}!{letters}{row_number}": read_cell(row_number, column_index(letters))
        for letters in protected
        for row_number in range(1, len(rows) + 1)
    }

    applied = []
    for item in normalized:
        col = column_index(item["column"])
        while len(rows) < item["row"]:
            rows.append([])
        row = rows[item["row"] - 1]
        while len(row) < col:
            row.append("")
        before = row[col - 1]
        value = item["intended"]
        stored_as = "NATIVE"
        if item["risky_text"] and args.formula_policy == "escape":
            value = "'" + str(value)
            stored_as = "TEXT_PREFIXED"
        elif item["risky_text"] and args.formula_policy == "allow":
            stored_as = "FORMULA_ALLOWED"
        row[col - 1] = "" if value is None else str(value)
        applied.append(
            {
                "sheet": sheet_name,
                "cell": item["cell"],
                "before": before,
                "intended": row[col - 1],
                "stored_as": stored_as,
                "wrap_text_applied": False,
                "lines": row[col - 1].count("\n") + 1,
            }
        )

    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("w", encoding="utf-8", newline="") as handle:
        csv.writer(handle, lineterminator=line_terminator).writerows(rows)

    verify_rows = list(csv.reader(io.StringIO(args.output.read_text(encoding="utf-8-sig"), newline="")))

    def verify_cell(row_index: int, col_index: int) -> Any:
        if row_index - 1 >= len(verify_rows):
            return None
        row = verify_rows[row_index - 1]
        return row[col_index - 1] if col_index - 1 < len(row) else None

    mismatches = []
    for item in applied:
        letters, row_number = split_cell(item["cell"])
        observed = verify_cell(row_number, column_index(letters))
        item["observed"] = observed
        if observed != item["intended"]:
            mismatches.append(item)
    after_snapshot = {
        f"{sheet_name}!{letters}{row_number}": verify_cell(row_number, column_index(letters))
        for letters in protected
        for row_number in range(1, len(verify_rows) + 1)
    }
    changes = [
        {"cell": key, "before": before_snapshot.get(key), "observed": after_snapshot.get(key)}
        for key in sorted(set(before_snapshot) | set(after_snapshot))
        if before_snapshot.get(key) != after_snapshot.get(key)
    ]
    return {"applied": applied, "mismatches": mismatches, "protected_column_changes": changes, "warnings": warnings}


SCHEMA = {
    "script": "update_workbook.py",
    "schema_version": SCHEMA_VERSION,
    "input_plan": {
        "type": "object",
        "required": ["guards", "updates"],
        "properties": {
            "guards": {
                "type": "object",
                "required": ["protected_columns"],
                "properties": {
                    "protected_columns": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Column letters that must not be written and must not change, "
                        "typically the Prompt and Platform columns. May be [] only with operator approval.",
                    },
                    "header_row": {"type": ["integer", "null"], "description": "1-based header row; never written."},
                    "allowed_columns": {
                        "type": ["array", "null"],
                        "items": {"type": "string"},
                        "description": "Optional whitelist of writable output columns.",
                    },
                    "expected_cells": {
                        "type": "object",
                        "description": "Approved source-row cell values keyed as Sheet!A1; all are revalidated before mutation.",
                    },
                },
            },
            "updates": {
                "type": "array",
                "minItems": 1,
                "items": {
                    "type": "object",
                    "required": ["sheet", "cell", "value"],
                    "properties": {
                        "sheet": {"type": "string", "description": "Worksheet title, or CSV file stem for .csv"},
                        "cell": {"type": "string", "pattern": "^[A-Za-z]{1,3}[1-9][0-9]{0,6}$"},
                        "value": {"type": ["string", "number", "boolean", "null"]},
                    },
                },
            },
        },
    },
    "output": {
        "type": "object",
        "required": ["schema_version", "status", "applied", "mismatches"],
        "properties": {
            "schema_version": {"type": "string"},
            "status": {"enum": ["WRITE_VERIFIED", "WRITE_VALIDATION_FAILED", "PLAN_REJECTED"]},
            "input": {"type": "string"},
            "input_sha256": {"type": "string"},
            "output": {"type": ["string", "null"]},
            "output_sha256": {"type": ["string", "null"]},
            "formula_policy": {"enum": ["reject", "escape", "allow"]},
            "applied": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "sheet": {"type": "string"},
                        "cell": {"type": "string"},
                        "before": {},
                        "intended": {},
                        "observed": {},
                        "stored_as": {"enum": ["NATIVE", "INLINE_TEXT", "TEXT_PREFIXED", "FORMULA_ALLOWED"]},
                        "wrap_text_applied": {
                            "type": "boolean",
                            "description": "True for multi-line values; wrap text is enabled so the lines display.",
                        },
                        "lines": {"type": "integer"},
                    },
                },
            },
            "mismatches": {"type": "array"},
            "protected_columns_verified": {"type": "boolean"},
            "protected_column_changes": {"type": "array"},
            "errors": {"type": "array", "items": {"type": "object", "properties": {"code": {"type": "string"}}}},
            "warnings": {"type": "array", "items": {"type": "string"}},
        },
    },
    "exit_codes": {"0": "WRITE_VERIFIED", "3": "PLAN_REJECTED (nothing written)", "4": "WRITE_VALIDATION_FAILED"},
}


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--input", type=Path, help="Source .xlsx/.xlsm/.csv. Never modified.")
    parser.add_argument("--output", type=Path, help="New file to create.")
    parser.add_argument("--plan", type=Path, help="Approved update plan JSON.")
    parser.add_argument("--formula-policy", choices=("reject", "escape", "allow"), default="reject")
    parser.add_argument("--allow-macros", action="store_true", help="Required to write a macro-enabled .xlsm.")
    parser.add_argument("--print-schema", action="store_true")
    return parser


def emit(payload: dict[str, Any], exit_code: int) -> None:
    print(json.dumps(payload, indent=2, ensure_ascii=False, default=str))
    raise SystemExit(exit_code)


def main() -> None:
    parser = build_parser()
    args = parser.parse_args()
    if args.print_schema:
        print(json.dumps(SCHEMA, indent=2))
        return
    for required in ("input", "output", "plan"):
        if not getattr(args, required):
            parser.error(f"--{required} is required")
    args.input = args.input.resolve()
    args.output = args.output.resolve()

    base = {
        "schema_version": SCHEMA_VERSION,
        "input": str(args.input),
        "output": None,
        "output_sha256": None,
        "formula_policy": args.formula_policy,
        "applied": [],
        "mismatches": [],
        "protected_columns_verified": False,
        "protected_column_changes": [],
        "errors": [],
        "warnings": [],
    }
    try:
        if not args.input.is_file():
            raise PlanRejected([{"code": "INPUT_MISSING", "detail": f"Input file not found: {args.input}"}])
        base["input_sha256"] = sha256_file(args.input)
        if args.input == args.output:
            raise PlanRejected(
                [{"code": "OUTPUT_SAME_AS_INPUT", "detail": "Output must differ from input; never overwrite the original"}]
            )
        suffix = args.input.suffix.lower()
        if suffix not in {".xlsx", ".xlsm", ".csv"}:
            raise PlanRejected([{"code": "UNSUPPORTED_INPUT", "detail": "Supported inputs: .xlsx, .xlsm, .csv"}])
        if suffix != args.output.suffix.lower():
            raise PlanRejected(
                [{"code": "SUFFIX_MISMATCH", "detail": f"Output suffix must match input suffix ({suffix})"}]
            )
        if suffix == ".xlsm" and not args.allow_macros:
            raise PlanRejected(
                [
                    {
                        "code": "MACROS_PRESENT",
                        "detail": "Macro-enabled workbook. Re-run with --allow-macros only after the "
                        "operator accepts the macro-preservation risk.",
                    }
                ]
            )
        plan = load_plan(args.plan)
        protected, header_row, allowed, warnings = normalize_guards(plan["guards"])
        runner = run_csv if suffix == ".csv" else run_xlsx
        result = runner(args, plan, protected, header_row, allowed, warnings)
    except PlanRejected as exc:
        base["status"] = "PLAN_REJECTED"
        base["errors"] = exc.errors
        emit(base, 3)
        return

    base.update(
        {
            "output": str(args.output),
            "output_sha256": sha256_file(args.output),
            "applied": result["applied"],
            "mismatches": result["mismatches"],
            "protected_column_changes": result["protected_column_changes"],
            "protected_columns_verified": not result["protected_column_changes"],
            "warnings": result["warnings"],
        }
    )
    failed = bool(result["mismatches"]) or bool(result["protected_column_changes"])
    base["status"] = "WRITE_VALIDATION_FAILED" if failed else "WRITE_VERIFIED"
    emit(base, 4 if failed else 0)


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:  # pragma: no cover - defensive
        print(json.dumps({"schema_version": SCHEMA_VERSION, "status": "PLAN_REJECTED",
                          "errors": [{"code": "UNEXPECTED_ERROR", "detail": f"{type(exc).__name__}: {exc}"}]}, indent=2))
        sys.exit(3)
