#!/usr/bin/env python3
"""Build the approved update plan for the LLM brand-mention workbook.

Writes ONLY the columns the operator approved for this run:

    B  Date Tested
    J  Link to TotalImageWorks.com (Y/N)
    K  Which Page Was Cited          (one URL per line)
    L  Competitors Named             (one name per line)
    M  Screenshot File               (Screencast share URL)

Every other column is left untouched, and the Prompt (G) and Platform (C)
columns are declared protected so the writer refuses a plan that would disturb
them. Column B is writable only because the operator asked for the test date;
it is deliberately absent from `protected_columns` for that reason.

A row is written only when its classification status is CLASSIFIED. A row under
review contributes no Y/N, because a review outcome must never be recorded as a
confident verdict.

Usage:
    python scripts/build_workbook_plan.py --run-dir runs/user/<run> \\
        --workbook "input/<file>.xlsx" --sheet "LLM brand mention test" \\
        --date 2026-08-31 --out <plan.json>
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

import openpyxl

PROTECTED = ["A", "C", "E", "F", "G"]
ALLOWED = ["B", "J", "K", "L", "M"]
HEADER_ROW = 1


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-dir", required=True)
    parser.add_argument("--workbook", required=True)
    parser.add_argument("--sheet", required=True)
    parser.add_argument("--date", required=True, help="Value for column B, Date Tested")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    run_dir = Path(args.run_dir)
    classification = json.loads((run_dir / "classification.json").read_text(encoding="utf-8"))

    competitors_path = run_dir / "competitors.json"
    competitors = (
        json.loads(competitors_path.read_text(encoding="utf-8"))
        if competitors_path.exists()
        else {}
    )

    shares_path = run_dir / "share-urls.json"
    shares = (
        json.loads(shares_path.read_text(encoding="utf-8")) if shares_path.exists() else {}
    )

    # Re-read the live workbook so each row's guard carries that row's own
    # prompt and platform, rather than trusting a positional assumption.
    workbook = openpyxl.load_workbook(args.workbook)
    sheet = workbook[args.sheet]

    updates = []
    expected_cells = {}
    skipped = []

    for item in classification:
        row = item.get("row")
        if row is None:
            continue
        if item.get("status") != "CLASSIFIED":
            skipped.append({"row": row, "reason": item.get("status")})
            continue

        # Guard on this row's own identity before it may be written.
        expected_cells[f"{args.sheet}!C{row}"] = sheet.cell(row, 3).value
        expected_cells[f"{args.sheet}!G{row}"] = sheet.cell(row, 7).value

        def add(column: str, value) -> None:
            if value is None or value == "":
                return
            updates.append(
                {
                    "sheet": args.sheet,
                    "cell": f"{column}{row}",
                    "value": value,
                    "replace_non_empty": False,
                }
            )

        add("B", args.date)
        add("J", item.get("citation"))
        # Multi-value cells are newline separated, one value per line, and carry
        # every cited target URL rather than only the first.
        add("K", "\n".join(item.get("target_urls") or []))
        add("L", "\n".join(competitors.get(str(row), [])))
        add("M", shares.get(str(row), ""))

    plan = {
        "guards": {
            "protected_columns": PROTECTED,
            "header_row": HEADER_ROW,
            "allowed_columns": ALLOWED,
            "expected_cells": expected_cells,
        },
        "updates": updates,
    }
    Path(args.out).write_text(
        json.dumps(plan, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )

    by_column: dict[str, int] = {}
    for update in updates:
        by_column[update["cell"][0]] = by_column.get(update["cell"][0], 0) + 1
    print(f"plan -> {args.out}")
    print(f"  rows written : {len({u['cell'][1:] for u in updates})}")
    print(f"  cells        : {len(updates)}")
    for column in ALLOWED:
        print(f"    {column}: {by_column.get(column, 0)}")
    if skipped:
        print(f"  skipped (not CLASSIFIED): {skipped}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
