#!/usr/bin/env python3
"""Generates a minimal synthetic benchmark workbook for the MCP integration test.

Written for one purpose: to give the MCP integration test (HANDOFF.md 40) a
workbook that is unmistakably synthetic, so that no step of the test can touch a
client workbook or a production input.

Three properties make it safe to use:

* **It is created, never opened.** The script refuses to overwrite an existing
  file. Nothing in `input/` and nothing under `output/` is read or written.
* **It is unmistakably a test artifact.** The row id, the sheet, the target
  domain and the filename all carry the same run tag, so every record the run
  leaves behind can be found by that one string.
* **The target domain is under `.invalid`.** RFC 2606 reserves that TLD and it
  can never resolve, so the workbook cannot name a real site even by accident.

Every prompt is deliberately generic and names no brand. `inspect_workbook`
reports `BRAND_IN_PROMPT` when a prompt names its own target, because a prompt
that does biases the benchmark it belongs to.

Usage:
    python scripts/new_test_workbook.py --out <PATH.xlsx> [--tag <TAG>]
        [--platforms ChatGPT,Gemini,Perplexity]

One eligible row per named platform, each with its own prompt. The default is
a single ChatGPT row.

The output path must be outside the repository. There is no default: a default
would eventually be accepted without being read.
"""

from __future__ import annotations

import argparse
import datetime as _datetime
import secrets as _secrets
import sys
from pathlib import Path

try:
    from openpyxl import Workbook
except ImportError:  # pragma: no cover - environment problem, not a code path
    sys.stderr.write("openpyxl is required. It ships with the workbook tooling.\n")
    raise SystemExit(2)

# Header text chosen to match the canonical aliases in
# tools/workbook/inspect_workbook.py exactly. A header the inspector cannot map
# becomes an ambiguity the operator has to resolve by hand, which is noise in a
# test whose subject is the transport, not the mapping.
HEADERS = (
    "ID",
    "Prompt",
    "Platform",
    "Model",
    "Target Domain",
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

# One prompt per platform, each on a different subject.
#
# Generic, brand-free, and about subjects no configured target competes on: a
# prompt that names its own target biases the benchmark it belongs to, and
# `inspect_workbook` reports BRAND_IN_PROMPT when one does.
#
# They differ from each other on purpose. Three rows carrying the same question
# would make a duplicate submission indistinguishable from a correct second row,
# which is the one thing a three-platform test exists to tell apart.
PROMPTS: dict[str, str] = {
    "ChatGPT": "How do facilities teams decide between refurbishing and replacing "
    "office air filtration units?",
    "Gemini": "What do logistics planners weigh when choosing between rail and road "
    "freight for regional distribution?",
    "Perplexity": "Which field measurements do agronomists use to compare soil "
    "moisture sensors?",
}

PLATFORMS = tuple(PROMPTS)


def build(path: Path, tag: str, platforms: tuple[str, ...], case: str) -> None:
    if path.exists():
        raise SystemExit(f"refusing to overwrite an existing file: {path.name}")
    if not path.suffix.lower() == ".xlsx":
        raise SystemExit("the output must be an .xlsx file")

    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "Sheet1"
    sheet.append(list(HEADERS))

    for index, platform in enumerate(platforms, start=1):
        row = [""] * len(HEADERS)
        row[0] = f"{tag}-row{index}"
        # The case token is generated independently of the tag, so no part of a
        # prompt is a substring of the target hostname or its display name.
        # Deriving one from the other would put the thing being scored into the
        # question being scored.
        row[1] = f"Test reference {case}-r{index}. {PROMPTS[platform]}"
        row[2] = platform
        row[4] = f"{tag}.invalid"
        # Every output column is left empty on purpose. A row carrying a status
        # or a citation is classified COMPLETED and would not be eligible, so
        # the plan would have nothing to run and the test would prove nothing.
        sheet.append(row)

    path.parent.mkdir(parents=True, exist_ok=True)
    workbook.save(path)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, help="absolute path, outside the repository")
    parser.add_argument(
        "--tag",
        default=None,
        help="run tag; defaults to mcpint-<UTC timestamp>. Every record the test "
        "creates carries it, so cleanup can find them all by one string.",
    )
    parser.add_argument(
        "--platforms",
        default="ChatGPT",
        help="comma-separated platforms, one eligible row each. Default: ChatGPT. "
        f"Choose from {', '.join(PLATFORMS)}.",
    )
    args = parser.parse_args()

    tag = args.tag or "mcpint-" + _datetime.datetime.now(_datetime.timezone.utc).strftime(
        "%Y%m%dt%H%M%S"
    )
    # The tag becomes a hostname label, so it must be a legal one.
    if not tag.replace("-", "").isalnum() or not tag.islower():
        raise SystemExit("the tag must be lowercase alphanumeric with hyphens only")

    lookup = {name.lower(): name for name in PLATFORMS}
    requested = [item.strip() for item in args.platforms.split(",") if item.strip()]
    if not requested:
        raise SystemExit("--platforms named nothing")
    unknown = [item for item in requested if item.lower() not in lookup]
    if unknown:
        raise SystemExit(f"unknown platform(s): {', '.join(unknown)}")
    platforms = tuple(lookup[item.lower()] for item in requested)
    if len(set(platforms)) != len(platforms):
        # One row per platform. A repeated platform would mean two rows sharing
        # a prompt, and a duplicate submission would then look like a second row.
        raise SystemExit("each platform may appear at most once")

    # Independent of the tag on purpose: see build().
    case = "case-" + _secrets.token_hex(4)

    path = Path(args.out)
    if not path.is_absolute():
        raise SystemExit("--out must be an absolute path")

    repository = Path(__file__).resolve().parent.parent
    try:
        path.resolve().relative_to(repository)
    except ValueError:
        pass
    else:
        raise SystemExit(
            "--out must be outside the repository: a test workbook written inside it "
            "can be picked up by tooling that scans the workspace"
        )

    build(path, tag, platforms, case)
    # The tag is printed because every later step needs it. The path is printed
    # because the operator has to base64 the file; it is their own path, on their
    # own machine, in their own shell. The display name is printed because the
    # hostname's first label carries hyphens, so create_run_plan cannot derive a
    # name from it without guessing and refuses rather than guess.
    print(f"tag:      {tag}")
    print(f"case:     {case}")
    print(f"file:     {path}")
    print(f"hostname: {tag}.invalid")
    print(f"display:  {tag}")
    print(f"rows:     {len(platforms)} eligible")
    for index, platform in enumerate(platforms, start=1):
        print(f"  row {index}: {platform}")


if __name__ == "__main__":
    main()
