#!/usr/bin/env python3
"""Read-only XLSX/XLSM/CSV inspection for seo-automation.

Produces every field the SKILL.md mapping report requires: header mapping,
ambiguity flags, row model, row counts, target-domain source, missing output
fields, preservation risks and proposed pilot rows. Never writes to the input.

Contract: references/script-contracts.md
Run with --print-schema to emit the output JSON schema.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import re
import sys
from pathlib import Path
from typing import Any

SCHEMA_VERSION = "1.2.0"

ALIASES = {
    "row_id": {"id", "row id", "record id", "prompt id"},
    "prompt": {"prompt", "prompt text", "query", "question"},
    "platform": {"platform", "engine", "ai platform"},
    "target_domain": {"target domain", "domain", "site"},
    "model": {"model", "model version", "model version seen"},
    "citation": {"cited", "citation y/n", "site appeared", "link to totalimageworks.com (y/n)"},
    "target_url": {"cited site", "citation url", "target url", "which page was cited"},
    "other_providers": {"competitors", "other sites", "other providers", "competitors named"},
    "screenshot": {"ss link", "screenshot", "screencast url", "screenshot file"},
    "status": {"status", "run status"},
    "notes": {"notes", "error", "comments"},
    "timestamp": {"run at", "timestamp", "date tested"},
    "score": {"score", "score (0–3)", "score (0-3)"},
    "named_position": {"named position", "named position in answer"},
    "prompt_hash": {"prompt hash"},
}

OUTPUT_FIELDS = (
    "model",
    "citation",
    "target_url",
    "other_providers",
    "screenshot",
    "status",
    "notes",
    "timestamp",
    "prompt_hash",
    "score",
    "named_position",
)

PLATFORM_PATTERNS = {
    "ChatGPT": re.compile(r"\b(chat\s?gpt|gpt|openai)\b", re.I),
    "Gemini": re.compile(r"\b(gemini|bard)\b", re.I),
    "Perplexity": re.compile(r"\b(perplexity|pplx)\b", re.I),
}

COMPLETED_STATUSES = {"completed", "complete", "done", "skipped_already_completed"}

# Prompt hygiene: problems that silently invalidate a benchmark before any browser work.
SMART_QUOTE_CHARS = "‘’“”–—"
NBSP = " "
HYGIENE_CODES = (
    "BRAND_IN_PROMPT",
    "DUPLICATE_PROMPT",
    "SMART_QUOTES",
    "NON_BREAKING_SPACE",
    "EDGE_WHITESPACE",
    "CONTROL_CHARS",
)


def derive_brand_terms(target_domain: str | None, extra: list[str] | None) -> tuple[str, ...]:
    """Brand tokens to look for inside prompts. A prompt naming the target biases the benchmark."""
    terms: list[str] = [term.strip() for term in (extra or []) if term and term.strip()]
    if target_domain:
        cleaned = target_domain.strip().lower()
        for prefix in ("https://", "http://", "www."):
            if cleaned.startswith(prefix):
                cleaned = cleaned[len(prefix):]
        cleaned = cleaned.split("/")[0]
        if cleaned:
            terms.append(cleaned)
            label = cleaned.split(".")[0]
            # Only long labels: a short one such as "site" would match ordinary prompts.
            if len(label) >= 6:
                terms.append(label)
    return tuple(dict.fromkeys(terms))


def prompt_hygiene(prompt: str, brand_terms: tuple[str, ...], duplicate: bool) -> list[str]:
    codes: list[str] = []
    lowered = prompt.lower()
    if any(term.lower() in lowered for term in brand_terms):
        codes.append("BRAND_IN_PROMPT")
    if duplicate:
        codes.append("DUPLICATE_PROMPT")
    if any(char in prompt for char in SMART_QUOTE_CHARS):
        codes.append("SMART_QUOTES")
    if NBSP in prompt:
        codes.append("NON_BREAKING_SPACE")
    if prompt != prompt.strip():
        codes.append("EDGE_WHITESPACE")
    if any(ord(char) < 32 and char not in "\n\t" for char in prompt):
        codes.append("CONTROL_CHARS")
    return codes


def normalize(value: Any) -> str:
    return " ".join(str(value if value is not None else "").strip().lower().split())


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def sha256_text(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def column_letter(index: int) -> str:
    letters = ""
    while index > 0:
        index, remainder = divmod(index - 1, 26)
        letters = chr(65 + remainder) + letters
    return letters


def map_headers(values: list[Any]) -> dict[str, dict[str, Any]]:
    found: dict[str, dict[str, Any]] = {}
    for index, value in enumerate(values, 1):
        normalized = normalize(value)
        if not normalized:
            continue
        for logical, aliases in ALIASES.items():
            if normalized in aliases and logical not in found:
                found[logical] = {"column_index": index, "column": column_letter(index), "header": str(value)}
    return found


def detect_platform_groups(values: list[Any]) -> dict[str, list[dict[str, Any]]]:
    """Headers such as 'ChatGPT Cited' / 'Gemini URL' indicate platform-group columns."""
    groups: dict[str, list[dict[str, Any]]] = {}
    for index, value in enumerate(values, 1):
        text = str(value if value is not None else "").strip()
        if not text:
            continue
        for platform, pattern in PLATFORM_PATTERNS.items():
            if pattern.search(text):
                groups.setdefault(platform, []).append(
                    {"column_index": index, "column": column_letter(index), "header": text}
                )
    return groups


def score_headers(values: list[Any]) -> int:
    mapping = map_headers(values)
    score = len(mapping)
    if "prompt" in mapping:
        score += 5
    if "platform" in mapping:
        score += 2
    return score


def recognize_platform(value: Any) -> tuple[str | None, list[str]]:
    text = str(value if value is not None else "").strip()
    if not text:
        return None, []
    hits = [name for name, pattern in PLATFORM_PATTERNS.items() if pattern.search(text)]
    if len(hits) == 1:
        return hits[0], hits
    return None, hits


def classify_rows(
    data_rows: list[tuple[int, list[Any]]],
    mapping: dict[str, dict[str, Any]],
    row_model: str,
    include_prompts: bool,
    brand_terms: tuple[str, ...] = (),
    duplicate_identities: frozenset[tuple[str, str | None]] = frozenset(),
) -> dict[str, Any]:
    def cell(values: list[Any], logical: str) -> Any:
        info = mapping.get(logical)
        if not info:
            return None
        index = info["column_index"] - 1
        return values[index] if index < len(values) else None

    detail: list[dict[str, Any]] = []
    counts = {"total": 0, "eligible": 0, "completed": 0, "invalid": 0, "ambiguous": 0}
    for row_number, values in data_rows:
        if all(normalize(value) == "" for value in values):
            continue
        counts["total"] += 1
        raw_prompt = str(cell(values, "prompt") if cell(values, "prompt") is not None else "")
        prompt = raw_prompt.strip()
        status_value = normalize(cell(values, "status"))
        citation_value = normalize(cell(values, "citation"))
        platform_raw = cell(values, "platform")
        platform, hits = recognize_platform(platform_raw)
        reasons: list[str] = []

        if not prompt:
            classification = "INVALID_ROW"
            reasons.append("PROMPT_EMPTY")
        elif status_value in COMPLETED_STATUSES or (citation_value and not status_value):
            classification = "COMPLETED"
            reasons.append("STATUS_COMPLETED" if status_value in COMPLETED_STATUSES else "CITATION_ALREADY_PRESENT")
        elif row_model == "ROW_PER_PLATFORM" and not str(platform_raw or "").strip():
            classification = "AMBIGUOUS"
            reasons.append("PLATFORM_EMPTY")
        elif row_model == "ROW_PER_PLATFORM" and platform is None:
            classification = "AMBIGUOUS"
            reasons.append("PLATFORM_MULTIPLE" if len(hits) > 1 else "PLATFORM_UNRECOGNIZED")
        elif row_model == "AMBIGUOUS":
            classification = "AMBIGUOUS"
            reasons.append("ROW_MODEL_UNRESOLVED")
        else:
            classification = "ELIGIBLE"

        bucket = {
            "ELIGIBLE": "eligible",
            "COMPLETED": "completed",
            "INVALID_ROW": "invalid",
            "AMBIGUOUS": "ambiguous",
        }[classification]
        counts[bucket] += 1

        # Hash the exact cell value, not a trimmed copy: the hash must fingerprint what is stored.
        prompt_sha = sha256_text(raw_prompt) if prompt else None
        entry: dict[str, Any] = {
            "row": row_number,
            "row_id": cell(values, "row_id"),
            "classification": classification,
            "reasons": reasons,
            "platform_raw": platform_raw,
            "platform": platform,
            "prompt_sha256": prompt_sha,
            "prompt_preview": (prompt[:60] + "…") if len(prompt) > 60 else prompt,
            "hygiene": prompt_hygiene(
                raw_prompt,
                brand_terms,
                (prompt_sha, platform if row_model == "ROW_PER_PLATFORM" else None) in duplicate_identities,
            ) if prompt else [],
        }
        if include_prompts:
            entry["prompt"] = prompt
        detail.append(entry)
    return {"counts": counts, "detail": detail}


def propose_pilot(rows: dict[str, Any], row_model: str, platform_groups: dict[str, Any]) -> list[dict[str, Any]]:
    eligible = [row for row in rows["detail"] if row["classification"] == "ELIGIBLE"]
    if not eligible:
        return []
    if row_model == "ROW_PER_PLATFORM":
        picked: dict[str, dict[str, Any]] = {}
        for row in eligible:
            if row["platform"] and row["platform"] not in picked:
                picked[row["platform"]] = {"row": row["row"], "platform": row["platform"], "row_id": row["row_id"]}
        return [picked[key] for key in sorted(picked)]
    first = eligible[0]
    platforms = sorted(platform_groups) or ["ChatGPT", "Gemini", "Perplexity"]
    return [{"row": first["row"], "row_id": first["row_id"], "platforms": platforms}]


def target_domain_report(rows: dict[str, Any], mapping: dict[str, dict[str, Any]], data_rows) -> dict[str, Any]:
    info = mapping.get("target_domain")
    if not info:
        return {
            "source": "NOT_IN_WORKBOOK",
            "column": None,
            "distinct_values": [],
            "consistent": False,
            "detail": "No target-domain column mapped; the operator must confirm the target explicitly.",
        }
    index = info["column_index"] - 1
    values = []
    for _, row in data_rows:
        value = str(row[index]).strip() if index < len(row) and row[index] is not None else ""
        if value:
            values.append(value)
    distinct = sorted(set(values))
    return {
        "source": "COLUMN",
        "column": info["column"],
        "header": info["header"],
        "distinct_values": distinct[:25],
        "distinct_count": len(distinct),
        "consistent": len(distinct) == 1,
        "detail": "Single target domain across rows." if len(distinct) == 1 else "Multiple or missing target domains.",
    }


def detect_row_model(mapping: dict[str, dict[str, Any]], platform_groups: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    has_platform_column = "platform" in mapping
    grouped = {name: cols for name, cols in platform_groups.items() if cols}
    if has_platform_column and len(grouped) >= 2:
        return "AMBIGUOUS", {"reason": "Both a Platform column and per-platform output columns are present."}
    if has_platform_column:
        return "ROW_PER_PLATFORM", {"reason": "A Platform column is mapped."}
    if len(grouped) >= 2:
        return "PROMPT_WITH_PLATFORM_GROUPS", {"reason": "Per-platform output columns detected.", "groups": grouped}
    return "AMBIGUOUS", {"reason": "Neither a Platform column nor per-platform output columns were found."}


def build_candidates(rows: list[list[Any]], scan_limit: int) -> list[dict[str, Any]]:
    return [
        {"row": number, "score": score_headers(values), "mapping": map_headers(values)}
        for number, values in enumerate(rows[:scan_limit], 1)
    ]


def pick_best(candidates: list[dict[str, Any]]) -> tuple[dict[str, Any], dict[str, Any] | None]:
    ordered = sorted(candidates, key=lambda item: (-item["score"], item["row"]))
    if not ordered:
        return {"row": None, "score": 0, "mapping": {}}, None
    return ordered[0], (ordered[1] if len(ordered) > 1 else None)


def inspect_csv(path: Path, args) -> dict[str, Any]:
    raw = path.read_text(encoding="utf-8-sig")
    all_rows = list(csv.reader(raw.splitlines()))
    truncated = len(all_rows) > args.max_rows
    rows = all_rows[: args.max_rows]
    candidates = build_candidates(rows, args.header_scan_rows)
    best, runner_up = pick_best(candidates)
    return {
        "kind": "csv",
        "sheets": [
            {
                "title": path.stem,
                "rows": len(all_rows),
                "columns": max((len(row) for row in all_rows), default=0),
                "hidden": False,
                "merged_ranges": [],
                "merged_ranges_total": 0,
                "merged_ranges_truncated": False,
                "auto_filter": None,
                "protected": False,
                "hidden_rows": [],
                "hidden_columns": [],
            }
        ],
        "header_candidates": {path.stem: candidates},
        "_best": {"sheet": path.stem, **best},
        "_runner_up": ({"sheet": path.stem, **runner_up} if runner_up else None),
        "_rows": rows,
        "_truncated": truncated,
        "workbook_risks": [{"code": "CSV_NO_FORMATTING", "detail": "CSV carries no formulas, formatting or merges."}],
    }


def inspect_snapshot(path: Path, args) -> dict[str, Any]:
    """Inspect a live Google Sheet that was read in the browser and dumped to JSON.

    Same mapping, ambiguity, counting and hygiene logic as a file input. The
    difference is provenance: the operator's browser read produced these rows, so
    the report says so rather than implying a verified file fingerprint.
    """
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise SystemExit(f"Cannot read snapshot {path}: {exc}") from exc
    if not isinstance(data, dict):
        raise SystemExit("Snapshot must be a JSON object with 'rows'")
    all_rows = data.get("rows")
    if not isinstance(all_rows, list) or not all_rows:
        raise SystemExit(
            "Snapshot requires a non-empty 'rows' list: "
            '{"title": ..., "tab": ..., "rows": [[header...], [row...]]}'
        )
    normalized_rows = [list(row) if isinstance(row, list) else [row] for row in all_rows]
    truncated = len(normalized_rows) > args.max_rows
    rows = normalized_rows[: args.max_rows]
    title = str(data.get("tab") or data.get("title") or "Sheet1")
    candidates = build_candidates(rows, args.header_scan_rows)
    best, runner_up = pick_best(candidates)
    return {
        "kind": "sheet_snapshot",
        "source": {
            "type": "BROWSER_SNAPSHOT",
            "sheet_title": data.get("title"),
            "tab": data.get("tab"),
            "url": data.get("url"),
        },
        "sheets": [
            {
                "title": title,
                "rows": len(normalized_rows),
                "columns": max((len(row) for row in normalized_rows), default=0),
                "hidden": False,
                "merged_ranges": [],
                "merged_ranges_total": 0,
                "merged_ranges_truncated": False,
                "auto_filter": None,
                "protected": False,
                "hidden_rows": [],
                "hidden_columns": [],
            }
        ],
        "header_candidates": {title: candidates},
        "_best": {"sheet": title, **best},
        "_runner_up": ({"sheet": title, **runner_up} if runner_up else None),
        "_rows": rows,
        "_truncated": truncated,
        "_warnings": [
            "Rows were read from the browser, not from a file. Counts and mapping reflect what was "
            "visible at read time; filtered, hidden or lazily-rendered rows may be missing.",
            "The sha256 below fingerprints the snapshot file, not the live Google Sheet. Re-read the "
            "Sheet immediately before writing.",
        ],
        "workbook_risks": [
            {
                "code": "BROWSER_DERIVED_SNAPSHOT",
                "detail": "Live Sheet contents were captured by browser reading; verify before any write.",
            }
        ],
    }


def inspect_xlsx(path: Path, args) -> dict[str, Any]:
    try:
        from openpyxl import load_workbook
    except ImportError as exc:
        raise SystemExit(
            "openpyxl is required to inspect XLSX/XLSM files. Install with: pip install -r requirements.txt"
        ) from exc

    workbook = load_workbook(path, read_only=False, data_only=False, keep_links=True)
    risks: list[dict[str, Any]] = []
    if getattr(workbook, "vba_archive", None) is not None:
        risks.append({"code": "MACROS_PRESENT", "detail": "Workbook contains a VBA project."})
    if getattr(workbook, "_external_links", None):
        risks.append({"code": "EXTERNAL_LINKS", "detail": f"{len(workbook._external_links)} external link book(s)."})
    try:
        defined = list(workbook.defined_names)
    except TypeError:  # pragma: no cover - openpyxl version differences
        defined = []
    if defined:
        risks.append({"code": "DEFINED_NAMES", "detail": f"{len(defined)} defined name(s) present."})
    if getattr(getattr(workbook, "security", None), "lockStructure", False):
        risks.append({"code": "WORKBOOK_PROTECTED", "detail": "Workbook structure is locked."})

    sheets: list[dict[str, Any]] = []
    all_candidates: dict[str, list[dict[str, Any]]] = {}
    proposals: list[dict[str, Any]] = []
    sheet_rows: dict[str, list[list[Any]]] = {}
    truncated = False

    for sheet in workbook.worksheets:
        merged = [str(item) for item in sheet.merged_cells.ranges]
        hidden_rows = [number for number, dim in sheet.row_dimensions.items() if dim.hidden]
        hidden_cols = [letter for letter, dim in sheet.column_dimensions.items() if dim.hidden]
        sheets.append(
            {
                "title": sheet.title,
                "rows": sheet.max_row,
                "columns": sheet.max_column,
                "hidden": sheet.sheet_state != "visible",
                "merged_ranges": merged[: args.max_merged_ranges],
                "merged_ranges_total": len(merged),
                "merged_ranges_truncated": len(merged) > args.max_merged_ranges,
                "auto_filter": sheet.auto_filter.ref,
                "protected": bool(sheet.protection.sheet),
                "hidden_rows": hidden_rows[:50],
                "hidden_columns": hidden_cols[:50],
                "data_validations": len(getattr(sheet.data_validations, "dataValidation", []) or []),
                "conditional_formatting": len(list(sheet.conditional_formatting)),
            }
        )
        if sheet.sheet_state != "visible":
            risks.append({"code": "HIDDEN_SHEET", "detail": f"Sheet '{sheet.title}' is hidden."})
        if bool(sheet.protection.sheet):
            risks.append({"code": "SHEET_PROTECTED", "detail": f"Sheet '{sheet.title}' is protected."})
        if sheet.auto_filter.ref:
            risks.append({"code": "AUTO_FILTER", "detail": f"Sheet '{sheet.title}' has filter {sheet.auto_filter.ref}."})
        if hidden_rows:
            risks.append({"code": "HIDDEN_ROWS", "detail": f"Sheet '{sheet.title}' has {len(hidden_rows)} hidden row(s)."})
        if hidden_cols:
            risks.append(
                {"code": "HIDDEN_COLUMNS", "detail": f"Sheet '{sheet.title}' has {len(hidden_cols)} hidden column(s)."}
            )

        limit = min(sheet.max_row, args.max_rows)
        truncated = truncated or sheet.max_row > args.max_rows
        values = [
            [sheet.cell(row_number, column).value for column in range(1, sheet.max_column + 1)]
            for row_number in range(1, limit + 1)
        ]
        sheet_rows[sheet.title] = values
        candidates = build_candidates(values, args.header_scan_rows)
        all_candidates[sheet.title] = candidates
        best, _ = pick_best(candidates)
        proposals.append({"sheet": sheet.title, **best})

    workbook.close()
    ordered = sorted(proposals, key=lambda item: (-item["score"], item["sheet"]))
    best = ordered[0] if ordered else {"sheet": None, "row": None, "score": 0, "mapping": {}}
    runner_up = ordered[1] if len(ordered) > 1 else None
    if best["sheet"]:
        sheet_candidates = all_candidates[best["sheet"]]
        _, header_runner_up = pick_best(sheet_candidates)
    else:
        header_runner_up = None
    return {
        "kind": path.suffix.lower().lstrip("."),
        "sheets": sheets,
        "header_candidates": all_candidates,
        "workbook_risks": risks,
        "_best": best,
        "_runner_up": runner_up,
        "_header_runner_up": header_runner_up,
        "_rows": sheet_rows.get(best["sheet"], []),
        "_truncated": truncated,
    }


SCHEMA = {
    "script": "inspect_workbook.py",
    "schema_version": SCHEMA_VERSION,
    "input": {
        "description": "Positional path to .xlsx, .xlsm or .csv, OR --snapshot with a JSON dump of a "
        "browser-read Google Sheet: {title, tab, url, rows: [[...], [...]]}. Opened read-only.",
    },
    "output": {
        "type": "object",
        "required": ["schema_version", "path", "sha256", "kind", "sheets", "proposed", "rows"],
        "properties": {
            "schema_version": {"type": "string"},
            "path": {"type": "string"},
            "size_bytes": {"type": "integer"},
            "sha256": {"type": "string", "description": "Input fingerprint for the execution key."},
            "kind": {"enum": ["xlsx", "xlsm", "csv", "sheet_snapshot"]},
            "source": {
                "type": "object",
                "description": "Present for --snapshot: provenance of a browser-read live Sheet.",
            },
            "prompt_hygiene": {
                "type": "object",
                "description": "Prompt problems that would invalidate the benchmark.",
                "properties": {
                    "brand_terms_checked": {"type": "array", "items": {"type": "string"}},
                    "counts": {"type": "object"},
                    "codes": {"type": "array", "items": {"type": "string"}},
                },
            },
            "sheets": {"type": "array"},
            "header_candidates": {"type": "object"},
            "proposed": {
                "type": "object",
                "properties": {
                    "sheet": {"type": ["string", "null"]},
                    "row": {"type": ["integer", "null"], "description": "Proposed header row (1-based)"},
                    "score": {"type": "integer"},
                    "mapping": {"type": "object", "description": "logical field -> {column_index, column, header}"},
                },
            },
            "ambiguity": {
                "type": "object",
                "properties": {
                    "sheet_tie": {"type": "boolean"},
                    "header_row_tie": {"type": "boolean"},
                    "requires_user_decision": {"type": "boolean"},
                    "runner_up": {"type": ["object", "null"]},
                },
            },
            "row_model": {"enum": ["ROW_PER_PLATFORM", "PROMPT_WITH_PLATFORM_GROUPS", "AMBIGUOUS"]},
            "row_model_evidence": {"type": "object"},
            "platform_groups": {"type": "object"},
            "target_domain": {"type": "object"},
            "missing_output_fields": {"type": "array", "items": {"type": "string"}},
            "preservation_risks": {"type": "array", "items": {"type": "object"}},
            "rows": {
                "type": "object",
                "properties": {
                    "counts": {
                        "type": "object",
                        "properties": {
                            "total": {"type": "integer"},
                            "eligible": {"type": "integer"},
                            "completed": {"type": "integer"},
                            "invalid": {"type": "integer"},
                            "ambiguous": {"type": "integer"},
                        },
                    },
                    "detail": {"type": "array"},
                },
            },
            "proposed_pilot_rows": {"type": "array"},
            "caps": {
                "type": "object",
                "description": "Every applied limit is reported explicitly; nothing is silently truncated.",
            },
            "warnings": {"type": "array", "items": {"type": "string"}},
        },
    },
}


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("input", nargs="?", type=Path, help="Path to .xlsx, .xlsm or .csv")
    parser.add_argument(
        "--snapshot",
        type=Path,
        help="JSON snapshot of a live Google Sheet read in the browser: {title, tab, url, rows[][]}.",
    )
    parser.add_argument("--target-domain", help="Target domain, used to flag prompts naming the brand.")
    parser.add_argument(
        "--brand-term", action="append", default=[], help="Extra brand wording to flag in prompts. Repeatable."
    )
    parser.add_argument("--max-rows", type=int, default=5000, help="Row scan cap (reported in caps).")
    parser.add_argument("--header-scan-rows", type=int, default=20, help="Header-row search depth.")
    parser.add_argument("--max-merged-ranges", type=int, default=200, help="Merged ranges listed per sheet.")
    parser.add_argument("--include-prompts", action="store_true", help="Include full prompt text in row detail.")
    parser.add_argument("--print-schema", action="store_true")
    return parser


def main() -> None:
    parser = build_parser()
    args = parser.parse_args()
    if args.print_schema:
        print(json.dumps(SCHEMA, indent=2))
        return
    if args.input and args.snapshot:
        parser.error("Provide either an input path or --snapshot, not both")
    if not args.input and not args.snapshot:
        parser.error("input path or --snapshot is required")
    path = (args.snapshot or args.input).resolve()
    if not path.is_file():
        raise SystemExit(f"Input file not found: {path}")
    if args.snapshot:
        details = inspect_snapshot(path, args)
    else:
        suffix = path.suffix.lower()
        if suffix == ".csv":
            details = inspect_csv(path, args)
        elif suffix in {".xlsx", ".xlsm"}:
            details = inspect_xlsx(path, args)
        else:
            raise SystemExit("Supported inputs: .xlsx, .xlsm, .csv")

    warnings: list[str] = list(details.pop("_warnings", []))
    best = details.pop("_best")
    runner_up = details.pop("_runner_up", None)
    header_runner_up = details.pop("_header_runner_up", runner_up)
    rows_values: list[list[Any]] = details.pop("_rows")
    row_scan_truncated = details.pop("_truncated")
    risks: list[dict[str, Any]] = details.pop("workbook_risks", [])

    header_row = best.get("row")
    mapping = best.get("mapping", {})
    header_values = rows_values[header_row - 1] if header_row and header_row <= len(rows_values) else []
    platform_groups = detect_platform_groups(header_values)
    row_model, row_model_evidence = detect_row_model(mapping, platform_groups)

    data_rows = [(index + 1, values) for index, values in enumerate(rows_values) if header_row and index + 1 > header_row]

    brand_terms = derive_brand_terms(args.target_domain, args.brand_term)
    prompt_info = mapping.get("prompt")
    identity_counts: dict[tuple[str, str | None], int] = {}
    if prompt_info:
        column = prompt_info["column_index"] - 1
        platform_info = mapping.get("platform")
        platform_column = platform_info["column_index"] - 1 if platform_info else None
        for _, values in data_rows:
            text = str(values[column]) if column < len(values) and values[column] is not None else ""
            if text.strip():
                digest = sha256_text(text)
                platform = None
                if row_model == "ROW_PER_PLATFORM" and platform_column is not None:
                    raw_platform = values[platform_column] if platform_column < len(values) else None
                    platform, _ = recognize_platform(raw_platform)
                identity = (digest, platform)
                identity_counts[identity] = identity_counts.get(identity, 0) + 1
    duplicate_identities = frozenset(identity for identity, count in identity_counts.items() if count > 1)

    rows_report = classify_rows(
        data_rows, mapping, row_model, args.include_prompts, brand_terms, duplicate_identities
    )

    hygiene_counts: dict[str, int] = {}
    for row in rows_report["detail"]:
        for code in row.get("hygiene", []):
            hygiene_counts[code] = hygiene_counts.get(code, 0) + 1
    if hygiene_counts.get("BRAND_IN_PROMPT"):
        warnings.append(
            f"{hygiene_counts['BRAND_IN_PROMPT']} prompt(s) name the target brand. Naming the brand in the "
            "prompt biases the benchmark; confirm this is intended before running."
        )
    if hygiene_counts.get("DUPLICATE_PROMPT"):
        warnings.append(f"{hygiene_counts['DUPLICATE_PROMPT']} row(s) share a duplicate prompt.")
    for code in ("SMART_QUOTES", "NON_BREAKING_SPACE", "EDGE_WHITESPACE", "CONTROL_CHARS"):
        if hygiene_counts.get(code):
            warnings.append(
                f"{hygiene_counts[code]} prompt(s) flagged {code}; these characters must be submitted "
                "exactly as stored, so confirm the prompt text before running."
            )

    sheet_tie = bool(runner_up and runner_up.get("score") == best.get("score") and best.get("score", 0) > 0
                     and runner_up.get("sheet") != best.get("sheet"))
    header_tie = bool(
        header_runner_up
        and header_runner_up.get("score") == best.get("score")
        and best.get("score", 0) > 0
        and header_runner_up.get("row") != best.get("row")
        and header_runner_up.get("sheet", best.get("sheet")) == best.get("sheet")
    )
    if sheet_tie:
        warnings.append("Two or more sheets scored equally; the operator must choose the target tab.")
    if header_tie:
        warnings.append("Two or more header rows scored equally; the operator must choose the header row.")
    if row_model == "AMBIGUOUS":
        warnings.append("Row model is ambiguous; ask before running.")
    if row_scan_truncated:
        warnings.append(f"Row scan truncated at --max-rows={args.max_rows}; counts cover scanned rows only.")

    missing_output_fields = [field for field in OUTPUT_FIELDS if field not in mapping]
    target = target_domain_report(rows_report, mapping, data_rows)

    output_columns = {mapping[field]["column"] for field in OUTPUT_FIELDS if field in mapping}
    for sheet in details["sheets"]:
        if sheet["title"] != best.get("sheet"):
            continue
        for rng in sheet["merged_ranges"]:
            head = re.match(r"^([A-Z]{1,3})", rng)
            if head and head.group(1) in output_columns:
                risks.append({"code": "MERGED_RANGE_IN_OUTPUT_COLUMN", "detail": f"Merged range {rng} covers an output column."})
        if sheet["merged_ranges_truncated"]:
            warnings.append(
                f"Merged-range list truncated at --max-merged-ranges={args.max_merged_ranges} "
                f"({sheet['merged_ranges_total']} total on '{sheet['title']}')."
            )

    result = {
        "schema_version": SCHEMA_VERSION,
        "path": str(path),
        "size_bytes": path.stat().st_size,
        "sha256": sha256_file(path),
        **details,
        "proposed": best,
        "ambiguity": {
            "sheet_tie": sheet_tie,
            "header_row_tie": header_tie,
            "requires_user_decision": sheet_tie or header_tie or row_model == "AMBIGUOUS",
            "runner_up": runner_up,
        },
        "row_model": row_model,
        "row_model_evidence": row_model_evidence,
        "platform_groups": platform_groups,
        "target_domain": target,
        "missing_output_fields": missing_output_fields,
        "preservation_risks": risks,
        "prompt_hygiene": {
            "brand_terms_checked": list(brand_terms),
            "counts": hygiene_counts,
            "codes": list(HYGIENE_CODES),
        },
        "rows": {
            **rows_report,
            "rows_scanned": len(rows_values),
            "truncated": row_scan_truncated,
        },
        "proposed_pilot_rows": propose_pilot(rows_report, row_model, platform_groups),
        "caps": {
            "max_rows": args.max_rows,
            "header_scan_rows": args.header_scan_rows,
            "max_merged_ranges": args.max_merged_ranges,
            "row_scan_truncated": row_scan_truncated,
        },
        "warnings": warnings,
    }
    print(json.dumps(result, indent=2, ensure_ascii=False, default=str))


if __name__ == "__main__":
    main()
