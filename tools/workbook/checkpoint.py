#!/usr/bin/env python3
"""Append-only run checkpoint so an interrupted batch resumes in one read.

The session's browser-automation tool-call budget interrupts long batches, usually mid-row.
This file is the single source of truth for what is done: on `continue`, run
`next` and resume exactly there. State is derived by replaying the log, so a
crash mid-write can never corrupt it.

Stages, in order:
    SUBMITTED -> EXTRACTED -> CLASSIFIED -> CAPTURED -> UPLOADED
             -> SHARE_URL -> WRITTEN -> VERIFIED

Contract: references/script-contracts.md
Run with --print-schema to emit the input/output JSON schema.
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SCHEMA_VERSION = "1.2.0"

STAGES = (
    "SUBMITTED",
    "EXTRACTED",
    "CLASSIFIED",
    "CAPTURED",
    "UPLOADED",
    "SHARE_URL",
    "WRITTEN",
    "VERIFIED",
)

# Only these fields are stored per execution. The exact prompt is deliberately
# excluded: a hash plus a row reference is sufficient, per statuses-and-recovery.
EXECUTION_FIELDS = ("execution_key", "row", "row_id", "platform", "tab", "prompt_sha256")

CITATIONS = ("Y", "N", "REVIEW")


class CheckpointError(Exception):
    """Operator-actionable checkpoint error."""


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def read_log(path: Path) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    if not path.is_file():
        raise CheckpointError(f"Checkpoint file not found: {path}. Run `checkpoint.py init` first.")
    header: dict[str, Any] | None = None
    events: list[dict[str, Any]] = []
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        line = line.strip()
        if not line:
            continue
        try:
            record = json.loads(line)
        except ValueError as exc:
            raise CheckpointError(f"Corrupt checkpoint line {number}: {exc}") from exc
        if record.get("type") == "run":
            header = record
        elif record.get("type") == "event":
            events.append(record)
    if header is None:
        raise CheckpointError(f"Checkpoint file {path} has no run header.")
    return header, events


def replay(header: dict[str, Any], events: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    state: dict[str, dict[str, Any]] = {}
    for execution in header["executions"]:
        state[execution["execution_key"]] = {
            **execution,
            "stages": set(),
            "status": "PENDING",
            "citation": None,
            "note": None,
        }
    for event in events:
        entry = state.get(event["execution_key"])
        if entry is None:
            continue
        entry["stages"].add(event["stage"])
        if event.get("status"):
            entry["status"] = event["status"]
        if event.get("citation"):
            entry["citation"] = event["citation"]
        if event.get("note"):
            entry["note"] = event["note"]
    return state


def is_blocked(entry: dict[str, Any]) -> bool:
    status = str(entry.get("status") or "")
    return status not in {"", "PENDING", "RUNNING", "COMPLETED"} and status != "VERIFIED"


def is_verified(entry: dict[str, Any]) -> bool:
    return "VERIFIED" in entry["stages"]


def completed_stages(entry: dict[str, Any]) -> list[str]:
    return [stage for stage in STAGES if stage in entry["stages"]]


def next_stage(entry: dict[str, Any]) -> str | None:
    for stage in STAGES:
        if stage not in entry["stages"]:
            return stage
    return None


def cmd_init(args) -> dict[str, Any]:
    path = Path(args.file)
    if path.exists() and not args.force:
        raise CheckpointError(f"{path} already exists. Use --force only to start a genuinely new run.")
    try:
        data = json.loads(Path(args.executions).read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise CheckpointError(f"Cannot read executions file: {exc}") from exc
    raw = data.get("executions") if isinstance(data, dict) else data
    if not isinstance(raw, list) or not raw:
        raise CheckpointError("Executions input must contain a non-empty 'executions' list")
    executions = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, dict) or not item.get("execution_key"):
            raise CheckpointError("Every execution requires an 'execution_key'")
        key = str(item["execution_key"])
        if key in seen:
            raise CheckpointError(f"Duplicate execution_key in plan: {key}")
        seen.add(key)
        executions.append({field: item.get(field) for field in EXECUTION_FIELDS})
    header = {
        "type": "run",
        "schema_version": SCHEMA_VERSION,
        "run_id": args.run_id,
        "created": now(),
        "stages": list(STAGES),
        "executions": executions,
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(header) + "\n", encoding="utf-8")
    return {
        "schema_version": SCHEMA_VERSION,
        "file": str(path),
        "run_id": args.run_id,
        "pending": len(executions),
        "stages": list(STAGES),
    }


def cmd_record(args) -> dict[str, Any]:
    path = Path(args.file)
    header, events = read_log(path)
    state = replay(header, events)
    if args.execution_key not in state:
        raise CheckpointError(
            f"Unknown execution_key {args.execution_key}. It is not in this run's approved plan."
        )
    if args.stage not in STAGES:
        raise CheckpointError(f"Unknown stage {args.stage}. Expected one of: {', '.join(STAGES)}")
    if args.citation and args.citation not in CITATIONS:
        raise CheckpointError(f"citation must be one of {CITATIONS}")
    event = {
        "type": "event",
        "ts": now(),
        "execution_key": args.execution_key,
        "stage": args.stage,
        "status": args.status,
        "citation": args.citation,
        "note": args.note,
    }
    with path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(event) + "\n")
    entry = state[args.execution_key]
    entry["stages"].add(args.stage)
    return {
        "schema_version": SCHEMA_VERSION,
        "recorded": {key: value for key, value in event.items() if key != "type"},
        "completed_stages": completed_stages(entry),
        "next_stage": next_stage(entry),
    }


def cmd_next(args) -> dict[str, Any]:
    header, events = read_log(Path(args.file))
    state = replay(header, events)
    for execution in header["executions"]:
        entry = state[execution["execution_key"]]
        if is_verified(entry) or is_blocked(entry):
            continue
        return {
            "schema_version": SCHEMA_VERSION,
            "complete": False,
            "run_id": header.get("run_id"),
            **{field: entry.get(field) for field in EXECUTION_FIELDS},
            "completed_stages": completed_stages(entry),
            "next_stage": next_stage(entry),
            "status": entry["status"],
        }
    return {
        "schema_version": SCHEMA_VERSION,
        "complete": True,
        "run_id": header.get("run_id"),
        "detail": "No pending executions. Run `checkpoint.py status` for the reconciliation summary.",
    }


def cmd_status(args) -> dict[str, Any]:
    header, events = read_log(Path(args.file))
    state = replay(header, events)
    counts = {"total": 0, "verified": 0, "pending": 0, "blocked": 0, "in_progress": 0}
    by_platform: dict[str, dict[str, int]] = {}
    blocked: list[dict[str, Any]] = []
    remaining: list[dict[str, Any]] = []
    for execution in header["executions"]:
        entry = state[execution["execution_key"]]
        platform = entry.get("platform") or "UNKNOWN"
        by_platform.setdefault(platform, {"Y": 0, "N": 0, "REVIEW": 0})
        counts["total"] += 1
        if is_verified(entry):
            counts["verified"] += 1
            if entry["citation"] in CITATIONS:
                by_platform[platform][entry["citation"]] += 1
        elif is_blocked(entry):
            counts["blocked"] += 1
            blocked.append(
                {
                    "execution_key": entry["execution_key"],
                    "row": entry.get("row"),
                    "platform": platform,
                    "status": entry["status"],
                    "note": entry.get("note"),
                }
            )
        else:
            counts["pending"] += 1
            if entry["stages"]:
                counts["in_progress"] += 1
            remaining.append(
                {
                    "execution_key": entry["execution_key"],
                    "row": entry.get("row"),
                    "platform": platform,
                    "completed_stages": completed_stages(entry),
                    "next_stage": next_stage(entry),
                }
            )
    totals = {key: sum(value[key] for value in by_platform.values()) for key in ("Y", "N", "REVIEW")}
    return {
        "schema_version": SCHEMA_VERSION,
        "run_id": header.get("run_id"),
        "counts": counts,
        "citation_totals": totals,
        "by_platform": by_platform,
        "blocked": blocked,
        "remaining": remaining,
    }


SCHEMA = {
    "script": "checkpoint.py",
    "schema_version": SCHEMA_VERSION,
    "stages": list(STAGES),
    "input_executions": {
        "type": "object",
        "required": ["executions"],
        "properties": {
            "run_id": {"type": "string"},
            "executions": {
                "type": "array",
                "minItems": 1,
                "items": {
                    "type": "object",
                    "required": ["execution_key"],
                    "properties": {
                        "execution_key": {"type": "string", "description": "From scripts/execution_key.py"},
                        "row": {"type": ["integer", "string"]},
                        "row_id": {},
                        "platform": {"type": "string"},
                        "tab": {"type": "string"},
                        "prompt_sha256": {"type": "string"},
                    },
                },
            },
        },
        "description": "Only the fields above are stored. Exact prompt text is never written to the log.",
    },
    "commands": {
        "init": "Seed the log from the approved run plan. Refuses to overwrite without --force.",
        "record": "Append one stage event. --stage, plus optional --status, --citation, --note.",
        "next": "Print the next execution to work on, with its completed stages and next stage.",
        "status": "Reconciliation summary: counts, citation totals, per-platform breakdown, blocked, remaining.",
    },
    "output_next": {
        "type": "object",
        "properties": {
            "complete": {"type": "boolean"},
            "execution_key": {"type": "string"},
            "row": {"type": ["integer", "string", "null"]},
            "platform": {"type": ["string", "null"]},
            "completed_stages": {"type": "array", "items": {"enum": list(STAGES)}},
            "next_stage": {"type": ["string", "null"], "enum": list(STAGES) + [None]},
            "status": {"type": "string"},
        },
    },
    "output_status": {
        "type": "object",
        "properties": {
            "counts": {
                "type": "object",
                "properties": {
                    "total": {"type": "integer"},
                    "verified": {"type": "integer"},
                    "pending": {"type": "integer"},
                    "blocked": {"type": "integer"},
                    "in_progress": {"type": "integer"},
                },
            },
            "citation_totals": {"type": "object"},
            "by_platform": {
                "type": "object",
                "description": "platform -> {Y, N, REVIEW}; the per-platform gap report.",
            },
            "blocked": {"type": "array"},
            "remaining": {"type": "array"},
        },
    },
    "exit_codes": {"0": "ok", "2": "operator-actionable error"},
}


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--print-schema", action="store_true")
    sub = parser.add_subparsers(dest="command")

    init = sub.add_parser("init", help="Seed the checkpoint from an approved run plan.")
    init.add_argument("--file", required=True)
    init.add_argument("--run-id", required=True)
    init.add_argument("--executions", required=True)
    init.add_argument("--force", action="store_true")

    record = sub.add_parser("record", help="Append a completed stage.")
    record.add_argument("--file", required=True)
    record.add_argument("--execution-key", required=True)
    record.add_argument("--stage", required=True, choices=STAGES)
    record.add_argument("--status")
    record.add_argument("--citation", choices=CITATIONS)
    record.add_argument("--note")

    for name, help_text in (("next", "Print the next pending execution."), ("status", "Reconciliation summary.")):
        item = sub.add_parser(name, help=help_text)
        item.add_argument("--file", required=True)
    return parser


def main() -> None:
    parser = build_parser()
    args = parser.parse_args()
    if args.print_schema:
        print(json.dumps(SCHEMA, indent=2))
        return
    if not args.command:
        parser.error("a command is required: init, record, next or status")
    handlers = {"init": cmd_init, "record": cmd_record, "next": cmd_next, "status": cmd_status}
    print(json.dumps(handlers[args.command](args), indent=2, ensure_ascii=False, default=str))


if __name__ == "__main__":
    try:
        main()
    except CheckpointError as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(2)
