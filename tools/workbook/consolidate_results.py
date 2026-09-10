#!/usr/bin/env python3
"""Merges per-execution result workbooks into one, carrying provenance.

Every completed execution writes its own copy of the source workbook with only
its own row filled in, so three platforms leave three workbooks and no
deliverable. This tool merges them.

It reruns nothing and contacts nothing. It reads workbooks that already exist
on disk and copies cells between them.

Two refusals make the merge trustworthy rather than merely convenient:

  * every source file's SHA-256 must equal the digest recorded when the output
    was registered, so a file swapped after the run is caught rather than
    merged;
  * the identity columns of a row (ID, Prompt, Platform, Target Domain) must
    already agree between the base workbook and the source it is copied from.
    They derive from the same approved input, so disagreement means the sources
    are not versions of one benchmark and merging them would fabricate a sheet
    that never existed.

The result columns are copied verbatim -- no value is recomputed, rescored or
reclassified here.

A Provenance sheet records, per row, the job, plan, execution key and file
digest it came from, so any row in the merged sheet can be traced to the run
that produced it.

Output envelope is stable:

    {"schema_version": "1.0.0", "workbook": "...", "sha256": "...",
     "rows": [{"row": 2, "platform": "...", "job_id": "..."}]}

Exit codes: 0 ok, 2 bad request, 3 integrity or identity refusal.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import sys
from pathlib import Path

try:
    import openpyxl
except ImportError:  # pragma: no cover - environment problem, not a bad request
    sys.stderr.write("openpyxl is required\n")
    raise SystemExit(2)

# Columns that identify which benchmark row this is. They come from the
# approved input workbook and must be identical across every execution's copy.
IDENTITY_COLUMNS = ("ID", "Prompt", "Platform", "Target Domain")

# Columns an execution fills in. Copied verbatim from the owning source.
RESULT_COLUMNS = (
    "Model",
    "Cited",
    "Citation URL",
    "Competitors",
    "Screencast URL",
    "Score",
    "Named Position",
    "Status",
    "Notes",
    "Run At",
    "Prompt Hash",
)


class Refusal(Exception):
    """An integrity or identity check failed; nothing is written."""


def digest(path: Path) -> str:
    hasher = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def header_map(sheet) -> dict[str, int]:
    mapping: dict[str, int] = {}
    for index, cell in enumerate(sheet[1], start=1):
        if cell.value is not None:
            mapping[str(cell.value)] = index
    return mapping


def validate(sources: list) -> None:
    """Every refusal, raised before a single byte is written.

    Checking as we merged meant a refusal could leave a half-built workbook on
    disk under the deliverable's own name -- a file that looks like the answer
    and is not. Validation is therefore its own pass over the untouched
    sources, and the build below cannot fail on anything checked here.
    """
    if not sources:
        raise Refusal("The manifest names no sources")

    for source in sources:
        path = Path(source["sourceWorkbook"])
        if not path.is_file():
            raise Refusal(f"Source workbook is missing: {path}")
        observed = digest(path)
        if observed != source["registeredSha256"]:
            raise Refusal(
                f"{path} has digest {observed}, but the registered output records "
                f"{source['registeredSha256']}. The file changed after it was registered."
            )

    rows_claimed = [int(source["row"]) for source in sources]
    if len(set(rows_claimed)) != len(rows_claimed):
        raise Refusal(f"Two sources claim the same row: {sorted(rows_claimed)}")

    base_book = openpyxl.load_workbook(Path(sources[0]["sourceWorkbook"]))
    try:
        base_sheet = base_book[base_book.sheetnames[0]]
        base_headers = header_map(base_sheet)
        missing = [name for name in IDENTITY_COLUMNS if name not in base_headers]
        if missing:
            raise Refusal(f"The base workbook has no {', '.join(missing)} column")

        for source in sources:
            row = int(source["row"])
            if row > base_sheet.max_row:
                raise Refusal(
                    f"Row {row} is beyond the base workbook, which ends at row {base_sheet.max_row}"
                )
            source_book = openpyxl.load_workbook(Path(source["sourceWorkbook"]))
            try:
                source_sheet = source_book[source_book.sheetnames[0]]
                source_headers = header_map(source_sheet)
                for name in IDENTITY_COLUMNS:
                    if name not in source_headers:
                        raise Refusal(f"{source['sourceWorkbook']} has no {name} column")
                    expected = base_sheet.cell(row=row, column=base_headers[name]).value
                    actual = source_sheet.cell(row=row, column=source_headers[name]).value
                    if expected != actual:
                        raise Refusal(
                            f"Row {row} column {name} is {actual!r} in "
                            f"{source['sourceWorkbook']} but {expected!r} in the base workbook. "
                            "These are not copies of one benchmark."
                        )
            finally:
                source_book.close()
    finally:
        base_book.close()


def consolidate(manifest: dict, destination: Path) -> dict:
    sources = manifest["sources"]
    validate(sources)

    # The base is the first source's workbook. Every source is a copy of the same
    # approved input, so the base already carries the identity columns for every
    # row; only the result columns differ between them.
    #
    # Built beside the destination and renamed onto it, so an interrupted run
    # leaves the previous consolidation intact rather than a truncated file.
    base_path = Path(sources[0]["sourceWorkbook"])
    destination.parent.mkdir(parents=True, exist_ok=True)
    # Keeps the .xlsx suffix: openpyxl refuses to open a path it does not
    # recognise as a workbook, and the staging file is reopened below.
    staging = destination.with_name(f"{destination.stem}.staging{destination.suffix}")
    shutil.copyfile(base_path, staging)

    workbook = openpyxl.load_workbook(staging)
    sheet = workbook[workbook.sheetnames[0]]
    base_headers = header_map(sheet)

    merged = []
    for source in sources:
        row = int(source["row"])
        source_book = openpyxl.load_workbook(Path(source["sourceWorkbook"]))
        source_sheet = source_book[source_book.sheetnames[0]]
        source_headers = header_map(source_sheet)

        for name in RESULT_COLUMNS:
            if name not in source_headers or name not in base_headers:
                continue
            sheet.cell(row=row, column=base_headers[name]).value = source_sheet.cell(
                row=row, column=source_headers[name]
            ).value

        merged.append(
            {
                "row": row,
                "platform": source.get("platform"),
                "job_id": source["jobId"],
                "plan_id": source["planId"],
                "output_id": source["outputId"],
            }
        )
        source_book.close()

    provenance = workbook.create_sheet("Provenance")
    provenance.append(
        [
            "Row",
            "Platform",
            "Job ID",
            "Job State",
            "Plan ID",
            "Plan Hash",
            "Execution Key",
            "Output ID",
            "Workbook ID",
            "Source SHA-256",
            "Completed At (UTC)",
            "Output Registered At (UTC)",
            "Source File",
        ]
    )
    for source in sources:
        provenance.append(
            [
                int(source["row"]),
                source.get("platform"),
                source["jobId"],
                source["jobState"],
                source["planId"],
                source.get("planHash"),
                ", ".join(source.get("executionKeys", [])),
                source["outputId"],
                source.get("workbookId"),
                source["registeredSha256"],
                source["completedAt"],
                source.get("registeredAt"),
                source["sourceWorkbook"],
            ]
        )
    provenance.append([])
    provenance.append(["Consolidated at (UTC)", manifest["generatedAt"]])
    provenance.append(
        ["Method", "Cells copied from registered outputs. No prompt was resubmitted."]
    )

    workbook.save(staging)
    workbook.close()
    staging.replace(destination)

    return {
        "schema_version": "1.0.0",
        "workbook": str(destination).replace("\\", "/"),
        "sha256": digest(destination),
        "rows": merged,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True, help="Provenance manifest JSON")
    arguments = parser.parse_args()

    try:
        manifest = json.loads(Path(arguments.manifest).read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        sys.stderr.write(f"Cannot read the manifest: {error}\n")
        return 2

    destination = Path(manifest["workbook"])
    try:
        report = consolidate(manifest, destination)
    except Refusal as refusal:
        sys.stderr.write(f"REFUSED: {refusal}\n")
        return 3

    sys.stdout.write(json.dumps(report, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
