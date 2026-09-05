#!/usr/bin/env python3
"""Build the Screencast upload manifest, and harvest share URLs afterwards.

Two modes:

  --mode manifest   Collect every captured row screenshot into an upload
                    manifest. Screencast names an uploaded item after its FILE,
                    so each file must already carry a per-row unique name; this
                    refuses to build a manifest with duplicate basenames rather
                    than producing items that cannot be told apart.

  --mode harvest    Read the uploader's results and produce {row: share_url},
                    keeping only genuine per-item URLs. A folder URL is not a
                    share URL and is reported as missing.

Usage:
    python scripts/build_upload_manifest.py --mode manifest --run-dir <dir>
    python scripts/build_upload_manifest.py --mode harvest  --run-dir <dir>
"""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
from urllib.parse import urlparse

ITEM_URL = re.compile(r"^/[A-Za-z0-9_-]{6,}$")
NON_ITEM = {"folder", "myprofile", "teams", "trash", "account"}


def is_item_share_url(value: str) -> bool:
    try:
        parsed = urlparse(value)
    except ValueError:
        return False
    if parsed.scheme != "https":
        return False
    host = parsed.netloc.lower().removeprefix("www.")
    if host != "screencast.com" and not host.endswith(".screencast.com"):
        return False
    segments = [s for s in parsed.path.split("/") if s]
    return len(segments) == 1 and segments[0].lower() not in NON_ITEM


def build_manifest(run_dir: Path) -> int:
    entries = []
    basenames: dict[str, int] = {}
    missing = []
    for evidence_path in sorted((run_dir / "rows").glob("row*.json")):
        evidence = json.loads(evidence_path.read_text(encoding="utf-8"))
        shot = evidence.get("screenshot")
        if not shot or not Path(shot).exists():
            missing.append({"row": evidence.get("row"), "screenshot": shot})
            continue
        name = Path(shot).name
        basenames[name] = basenames.get(name, 0) + 1
        entries.append(
            {
                "run": run_dir.name,
                "row": evidence.get("row"),
                "rowId": evidence.get("rowId"),
                "platform": evidence.get("platform"),
                "file": str(Path(shot).resolve()),
                "title": Path(shot).stem,
            }
        )

    duplicates = {name: count for name, count in basenames.items() if count > 1}
    if duplicates:
        raise SystemExit(
            f"REFUSING: duplicate screenshot filenames would be indistinguishable "
            f"in Screencast: {duplicates}"
        )

    out = run_dir / "upload-manifest.json"
    out.write_text(json.dumps(entries, indent=2) + "\n", encoding="utf-8")
    print(f"manifest -> {out}\n  entries: {len(entries)}")
    if missing:
        print(f"  MISSING screenshots for rows: {[m['row'] for m in missing]}")
    return 0


def harvest(run_dir: Path) -> int:
    results_path = Path("artifacts/screencast-upload-results.json")
    payload = json.loads(results_path.read_text(encoding="utf-8"))
    results = payload["results"] if isinstance(payload, dict) else payload

    shares: dict[str, str] = {}
    rejected = []
    for item in results:
        row = item.get("row")
        url = item.get("shareUrl")
        if row is None:
            continue
        if item.get("status") == "SHARE_URL" and url and is_item_share_url(url):
            shares[str(row)] = url
        else:
            rejected.append({"row": row, "status": item.get("status"), "observed": url})

    out = run_dir / "share-urls.json"
    out.write_text(json.dumps(shares, indent=2) + "\n", encoding="utf-8")
    print(f"share urls -> {out}\n  usable: {len(shares)}")
    if rejected:
        print(f"  NOT usable ({len(rejected)}): {rejected}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=["manifest", "harvest"], required=True)
    parser.add_argument("--run-dir", required=True)
    args = parser.parse_args()
    run_dir = Path(args.run_dir)
    return build_manifest(run_dir) if args.mode == "manifest" else harvest(run_dir)


if __name__ == "__main__":
    raise SystemExit(main())
