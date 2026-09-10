#!/usr/bin/env python3
"""Packs extension/ into an installable .mcpb bundle.

A .mcpb is a zip archive with manifest.json at its root. This script validates
before it packs, because the failure mode it prevents is the expensive one:
Claude Desktop reports an invalid bundle without saying which field was wrong,
and a bundle that installs but cannot start looks like a broken application
rather than a broken manifest.

What it refuses to pack:

* a manifest missing a required field, or one this project relies on;
* an entry point the manifest names but the tree does not contain;
* a non-loopback default endpoint;
* a bearer token field that is not marked sensitive;
* any file whose contents look like a credential.

The last one is the important one. The bundle is a file a person will move
around, and a token baked into it would travel with it.

Usage:
    python scripts/pack_extension.py [--out dist/seo-automation.mcpb]
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import zipfile
from pathlib import Path

REPOSITORY = Path(__file__).resolve().parent.parent
SOURCE = REPOSITORY / "extension"

REQUIRED_TOP_LEVEL = ("manifest_version", "name", "version", "description", "author", "server")

# Anything credential-shaped. Deliberately broad: a false positive costs one
# conversation, a false negative ships a secret.
SECRET_PATTERNS = (
    re.compile(rb"\bBearer\s+[A-Za-z0-9._~+/-]{16,}", re.IGNORECASE),
    re.compile(rb"\b[a-f0-9]{64}\b"),
    re.compile(rb"(?i)(token|secret|password|api[_-]?key)\s*[:=]\s*['\"][^'\"]{12,}"),
)

# Files that legitimately discuss credentials without containing one.
SECRET_SCAN_EXEMPT_SUFFIXES = (".md",)


def fail(message: str) -> None:
    sys.stderr.write(f"pack_extension: {message}\n")
    raise SystemExit(1)


def load_manifest() -> dict:
    path = SOURCE / "manifest.json"
    if not path.is_file():
        fail("extension/manifest.json is missing")
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as error:
        fail(f"extension/manifest.json is not valid JSON: {error}")
    return {}


def validate(manifest: dict) -> None:
    missing = [field for field in REQUIRED_TOP_LEVEL if field not in manifest]
    if missing:
        fail(f"manifest is missing required field(s): {', '.join(missing)}")

    server = manifest.get("server", {})
    entry = server.get("entry_point")
    if not entry:
        fail("manifest.server.entry_point is missing")
    if not (SOURCE / entry).is_file():
        fail(f"manifest.server.entry_point names a file that does not exist: {entry}")

    config = manifest.get("user_config", {})

    token = config.get("bearer_token")
    if token is None:
        fail("manifest.user_config.bearer_token is missing; the bridge cannot authenticate")
    if token.get("sensitive") is not True:
        # Without this the value is stored and displayed as ordinary text.
        fail("manifest.user_config.bearer_token must set \"sensitive\": true")
    if token.get("required") is not True:
        fail("manifest.user_config.bearer_token must be required; the bridge fails closed without it")
    if "default" in token:
        fail("manifest.user_config.bearer_token must not carry a default value")

    endpoint = config.get("endpoint")
    if endpoint is None:
        fail("manifest.user_config.endpoint is missing")
    default = str(endpoint.get("default", ""))
    if not re.match(r"^https?://(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\])(:\d+)?/", default):
        fail(
            "manifest.user_config.endpoint.default must be a literal loopback address; "
            f"got {default!r}"
        )

    env = server.get("mcp_config", {}).get("env", {})
    if env.get("SEO_MCP_TOKEN") != "${user_config.bearer_token}":
        fail("server.mcp_config.env.SEO_MCP_TOKEN must reference ${user_config.bearer_token}")
    if "${user_config.bearer_token}" in json.dumps(server.get("mcp_config", {}).get("args", [])):
        # An argument is visible in the process list to every user on the machine.
        fail("the bearer token must be passed through the environment, never as an argument")


def scan_for_secrets(files: list[Path]) -> None:
    for path in files:
        if path.suffix.lower() in SECRET_SCAN_EXEMPT_SUFFIXES:
            continue
        content = path.read_bytes()
        for pattern in SECRET_PATTERNS:
            if pattern.search(content):
                fail(
                    f"{path.relative_to(SOURCE).as_posix()} contains something that looks like a "
                    "credential. A bundle is a file people move around; nothing secret may travel "
                    "in it."
                )


def collect() -> list[Path]:
    files = [
        path
        for path in sorted(SOURCE.rglob("*"))
        if path.is_file() and "node_modules" not in path.parts and not path.name.startswith(".")
    ]
    if not files:
        fail("extension/ contains no files")
    return files


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--out",
        default=str(REPOSITORY / "dist" / "seo-automation.mcpb"),
        help="output path (default: dist/seo-automation.mcpb)",
    )
    args = parser.parse_args()

    manifest = load_manifest()
    validate(manifest)
    files = collect()
    scan_for_secrets(files)

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    if out.exists():
        out.unlink()

    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as bundle:
        for path in files:
            # A fixed timestamp keeps the bundle byte-identical across rebuilds
            # of unchanged sources, so a changed checksum means changed content.
            info = zipfile.ZipInfo(path.relative_to(SOURCE).as_posix(), date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            bundle.writestr(info, path.read_bytes())

    names = zipfile.ZipFile(out).namelist()
    if "manifest.json" not in names:
        fail("the bundle has no manifest.json at its root")

    print(f"packed {len(files)} file(s) -> {out}")
    print(f"name:    {manifest['name']} {manifest['version']}")
    print(f"entry:   {manifest['server']['entry_point']}")
    print(f"size:    {out.stat().st_size} bytes")


if __name__ == "__main__":
    main()
