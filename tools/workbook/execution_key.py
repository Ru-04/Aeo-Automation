#!/usr/bin/env python3
"""Build the deterministic execution key required by references/workbook-contract.md.

Works for uploaded workbooks (fingerprint = file SHA-256) and for live Google
Sheets (fingerprint = the approved Sheet ID), so both modes checkpoint the same way.

Contract: references/script-contracts.md
Run with --print-schema to emit the input/output JSON schema.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path

SCHEMA_VERSION = "1.2.0"

PLATFORM_PATTERNS = {
    "ChatGPT": re.compile(r"\b(chat\s?gpt|gpt|openai)\b", re.I),
    "Gemini": re.compile(r"\b(gemini|bard)\b", re.I),
    "Perplexity": re.compile(r"\b(perplexity|pplx)\b", re.I),
}

SCHEMA = {
    "script": "execution_key.py",
    "schema_version": SCHEMA_VERSION,
    "input": {
        "description": "CLI arguments only. The prompt is read from a file so it never enters shell history.",
        "arguments": {
            "--input-file": "Workbook path; its SHA-256 becomes the fingerprint.",
            "--sheet-id": "Live Google Sheet ID; used as the fingerprint instead of --input-file.",
            "--tab": "Approved tab / worksheet title.",
            "--row": "Row identifier or 1-based row number.",
            "--platform": "Platform name; normalized to ChatGPT | Gemini | Perplexity.",
            "--prompt-file": "UTF-8 file containing the exact prompt text.",
        },
    },
    "output": {
        "type": "object",
        "required": ["schema_version", "execution_key", "prompt_sha256", "fingerprint"],
        "properties": {
            "schema_version": {"type": "string"},
            "fingerprint": {"type": "string"},
            "fingerprint_source": {"enum": ["FILE_SHA256", "SHEET_ID"]},
            "tab": {"type": "string"},
            "row": {"type": "string"},
            "platform": {"type": "string"},
            "prompt_sha256": {"type": "string"},
            "prompt_bytes": {"type": "integer"},
            "execution_key": {"type": "string", "description": "SHA-256 over the joined components."},
            "components": {"type": "array", "items": {"type": "string"}},
        },
    },
}


def normalize_platform(value: str) -> str:
    text = str(value or "").strip()
    hits = [name for name, pattern in PLATFORM_PATTERNS.items() if pattern.search(text)]
    if len(hits) != 1:
        raise SystemExit(
            f"Platform {value!r} is ambiguous or unrecognized (matched {hits or 'nothing'}). "
            "Use exactly one of ChatGPT, Gemini, Perplexity."
        )
    return hits[0]


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--input-file", type=Path)
    parser.add_argument("--sheet-id")
    parser.add_argument("--tab")
    parser.add_argument("--row")
    parser.add_argument("--platform")
    parser.add_argument("--prompt-file", type=Path)
    parser.add_argument("--print-schema", action="store_true")
    args = parser.parse_args()
    if args.print_schema:
        print(json.dumps(SCHEMA, indent=2))
        return
    if bool(args.input_file) == bool(args.sheet_id):
        parser.error("Provide exactly one of --input-file or --sheet-id")
    for required in ("tab", "row", "platform", "prompt_file"):
        if not getattr(args, required):
            parser.error(f"--{required.replace('_', '-')} is required")

    if args.input_file:
        path = args.input_file.resolve()
        if not path.is_file():
            raise SystemExit(f"Input file not found: {path}")
        fingerprint, source = sha256_file(path), "FILE_SHA256"
    else:
        fingerprint, source = str(args.sheet_id).strip(), "SHEET_ID"

    if not args.prompt_file.is_file():
        raise SystemExit(f"Prompt file not found: {args.prompt_file}")
    prompt = args.prompt_file.read_text(encoding="utf-8")
    prompt_sha = hashlib.sha256(prompt.encode("utf-8")).hexdigest()
    platform = normalize_platform(args.platform)
    components = [fingerprint, str(args.tab), str(args.row), platform, prompt_sha]
    key = hashlib.sha256("\x1f".join(components).encode("utf-8")).hexdigest()
    print(
        json.dumps(
            {
                "schema_version": SCHEMA_VERSION,
                "fingerprint": fingerprint,
                "fingerprint_source": source,
                "tab": str(args.tab),
                "row": str(args.row),
                "platform": platform,
                "prompt_sha256": prompt_sha,
                "prompt_bytes": len(prompt.encode("utf-8")),
                "execution_key": key,
                "components": components,
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
