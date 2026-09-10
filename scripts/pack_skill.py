#!/usr/bin/env python3
"""Packs skill/ into an installable .skill bundle.

A .skill is a zip archive holding one top-level directory named after the
skill, with SKILL.md at that directory's root.

The validation here exists because the failure mode is silent. A skill that
names a tool the application does not have, or that still tells a model to open
a browser, installs perfectly and then teaches the wrong thing -- to a
non-technical operator who has no way to know. So the bundle is checked against
`scripts/mcp-surface-manifest.json`, which is itself kept honest against the
running server by `tests/mcp-surface-manifest.test.ts`.

What it refuses to pack:

* a SKILL.md without the frontmatter fields a skill is loaded by;
* a skill that fails to name all eleven MCP operations;
* any mention of an operation the application does not offer;
* browser-driving, shell or bundled-script instructions;
* an executable script of any kind -- the application owns the automation, and
  a duplicate of it travelling in the skill is how the two drift apart;
* a missing approval gate, a batch that could precede a pilot approval, or a
  completion claim that does not require VERIFIED;
* any file whose contents look like a credential.

Usage:
    python scripts/pack_skill.py [--out dist/seo-automation.skill]
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import zipfile
from pathlib import Path

REPOSITORY = Path(__file__).resolve().parent.parent
SOURCE = REPOSITORY / "skill"
MANIFEST = REPOSITORY / "scripts" / "mcp-surface-manifest.json"

# The directory the bundle unpacks to, and the name the skill is loaded by.
SKILL_NAME = "seo-automation"

REQUIRED_FRONTMATTER = ("name", "description")

# Operations the application used to have, or never had. A skill that names one
# is teaching a call that will fail.
OBSOLETE_TOOL_NAMES = (
    "inspect_workbook.py",
    "classify_citations.py",
    "update_workbook.py",
    "checkpoint.py",
    "execution_key.py",
    "run_pilot",
    "run_batch",
    "start_run",
    "approve_mapping",
    "cancel_run",
    "list_runs",
    "get_output",
    "upload_evidence",
    "write_workbook",
    "update_workbook",
    "classify_citations",
)

# Instructions that would have a model do the application's job itself.
BROWSER_AND_SCRIPT_PATTERNS = (
    re.compile(r"\bbrowser_(navigate|click|type|snapshot|take_screenshot|tabs|evaluate)\b"),
    re.compile(r"\bPlaywright MCP\b", re.IGNORECASE),
    re.compile(r"^\s*python\s+scripts/", re.MULTILINE),
    re.compile(r"\bpip install\b"),
    re.compile(r"\buser-data-dir\b", re.IGNORECASE),
    re.compile(r"\bAwesome Screenshot\b", re.IGNORECASE),
    re.compile(r"\bAPPROVE (MAPPING|PILOT)\b"),
    re.compile(r"--(target-domain|snapshot|formula-policy|citations-rendered)\b"),
    # An imperative to operate a page, as opposed to a prohibition on doing so.
    re.compile(r"^\s*\d+\.\s+(Open|Navigate to|Click|Type)\s+the\s+", re.MULTILINE),
)

# Anything credential-shaped. Deliberately broad, and applied to every file:
# a skill is a file people move around, and a secret would travel in it. A
# 64-hex run of characters is included because an example plan hash is exactly
# the sort of thing that looks harmless and is not.
SECRET_PATTERNS = (
    re.compile(r"\bBearer\s+[A-Za-z0-9._~+/-]{16,}", re.IGNORECASE),
    re.compile(r"\b[a-f0-9]{64}\b"),
    re.compile(r"(?i)(token|secret|password|api[_-]?key)\s*[:=]\s*['\"][^'\"]{12,}"),
    # A Windows or POSIX path deep enough to identify a machine.
    re.compile(r"[A-Za-z]:\\\\?[A-Za-z0-9_.-]+\\\\?[A-Za-z0-9_.-]+"),
    re.compile(r"/(home|Users)/[A-Za-z0-9_.-]+/"),
)

# Executable content has no place in the bundle any more.
FORBIDDEN_SUFFIXES = (".py", ".js", ".mjs", ".cjs", ".ts", ".sh", ".ps1", ".bat", ".cmd", ".exe")
FORBIDDEN_NAMES = ("requirements.txt", "package.json", "pyproject.toml", "setup.py")


def fail(message: str) -> None:
    sys.stderr.write(f"pack_skill: {message}\n")
    raise SystemExit(1)


def expected_tool_names() -> list[str]:
    if not MANIFEST.is_file():
        fail(f"the MCP surface manifest is missing: {MANIFEST}")
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    names = sorted(tool["name"] for tool in manifest["tools"])
    if len(names) != manifest["toolCount"]:
        fail("the manifest's toolCount disagrees with its own tool list")
    return names


def frontmatter(text: str) -> dict[str, str]:
    if not text.startswith("---\n"):
        fail("SKILL.md does not begin with YAML frontmatter")
    end = text.find("\n---\n", 4)
    if end == -1:
        fail("SKILL.md frontmatter is not terminated")
    fields: dict[str, str] = {}
    for line in text[4:end].splitlines():
        if line.startswith(" ") or ":" not in line:
            continue
        key, _, value = line.partition(":")
        fields[key.strip()] = value.strip()
    return fields


def collect() -> list[Path]:
    files = [
        path
        for path in sorted(SOURCE.rglob("*"))
        if path.is_file() and not path.name.startswith(".")
    ]
    if not files:
        fail("skill/ contains no files")
    if not (SOURCE / "SKILL.md").is_file():
        fail("skill/SKILL.md is missing")
    return files


def validate_files(files: list[Path]) -> None:
    for path in files:
        relative = path.relative_to(SOURCE).as_posix()
        if path.suffix.lower() in FORBIDDEN_SUFFIXES or path.name.lower() in FORBIDDEN_NAMES:
            fail(
                f"{relative} is executable or dependency content. The application owns every "
                "automation step; a copy of it in the skill is how the two drift apart."
            )


def validate_text(files: list[Path], tools: list[str]) -> None:
    documents = {
        path.relative_to(SOURCE).as_posix(): path.read_text(encoding="utf-8")
        for path in files
        if path.suffix.lower() == ".md"
    }
    combined = "\n".join(documents.values())
    skill = documents.get("SKILL.md", "")

    fields = frontmatter(skill)
    for field in REQUIRED_FRONTMATTER:
        if not fields.get(field):
            fail(f"SKILL.md frontmatter is missing '{field}'")
    if fields["name"] != SKILL_NAME:
        fail(f"SKILL.md frontmatter name must be '{SKILL_NAME}'; got {fields['name']!r}")

    missing = [name for name in tools if name not in combined]
    if missing:
        fail(f"the skill never names these MCP operations: {', '.join(missing)}")
    missing_from_skill = [name for name in tools if name not in skill]
    if missing_from_skill:
        fail(
            "SKILL.md itself must name every operation, so a reader who opens nothing else "
            f"still sees the whole surface. Missing: {', '.join(missing_from_skill)}"
        )

    for name in OBSOLETE_TOOL_NAMES:
        if name in tools:
            continue
        if re.search(rf"(?<![A-Za-z0-9_.]){re.escape(name)}(?![A-Za-z0-9_])", combined):
            fail(f"the skill still names {name!r}, which the application does not offer")

    for pattern in BROWSER_AND_SCRIPT_PATTERNS:
        match = pattern.search(combined)
        if match:
            fail(
                f"the skill still carries a browser-driving or bundled-script instruction: "
                f"{match.group(0)!r}"
            )

    # The gates, stated in the skill itself rather than only in a reference.
    for requirement, probe in (
        ("both approval gates", ("approve_run_plan", "approve_pilot")),
        ("the pilot-before-batch order", ("start_pilot", "start_batch")),
    ):
        for name in probe:
            if name not in skill:
                fail(f"SKILL.md does not establish {requirement}: {name} is absent")
    if "gate 1" not in skill.lower() or "gate 2" not in skill.lower():
        fail("SKILL.md does not label the two approval gates")
    if not re.search(
        r"never call `?start_batch`? before `?approve_pilot`?", skill, re.IGNORECASE
    ):
        fail("SKILL.md does not forbid start_batch before approve_pilot")
    if "VERIFIED" not in skill:
        fail("SKILL.md never requires VERIFIED before a run is called finished")
    if "download_output" not in skill:
        fail("SKILL.md never explains when the output may be downloaded")


def scan_for_secrets(files: list[Path]) -> None:
    for path in files:
        content = path.read_text(encoding="utf-8", errors="replace")
        for pattern in SECRET_PATTERNS:
            match = pattern.search(content)
            if match:
                fail(
                    f"{path.relative_to(SOURCE).as_posix()} contains something that looks like a "
                    f"credential, a machine path or a digest: {match.group(0)[:32]!r}. Nothing "
                    "secret or machine-specific may travel in a skill."
                )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--out",
        default=str(REPOSITORY / "dist" / f"{SKILL_NAME}.skill"),
        help=f"output path (default: dist/{SKILL_NAME}.skill)",
    )
    args = parser.parse_args()

    tools = expected_tool_names()
    files = collect()
    validate_files(files)
    validate_text(files, tools)
    scan_for_secrets(files)

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    if out.exists():
        out.unlink()

    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as bundle:
        for path in files:
            name = f"{SKILL_NAME}/{path.relative_to(SOURCE).as_posix()}"
            # A fixed timestamp keeps the bundle byte-identical across rebuilds
            # of unchanged sources, so a changed checksum means changed content.
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            bundle.writestr(info, path.read_bytes())

    names = zipfile.ZipFile(out).namelist()
    if f"{SKILL_NAME}/SKILL.md" not in names:
        fail(f"the bundle has no {SKILL_NAME}/SKILL.md")

    print(f"packed {len(files)} file(s) -> {out}")
    print(f"name:    {SKILL_NAME}")
    print(f"tools:   {len(tools)} operation(s) verified against the MCP surface manifest")
    print(f"size:    {out.stat().st_size} bytes")


if __name__ == "__main__":
    main()
