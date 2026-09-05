#!/usr/bin/env python3
"""Classify every captured benchmark row against the approved target domain.

Offline and deterministic. Reads the per-row evidence files written by the live
specs, runs the skill's `classify_citations.py` on each, and writes one combined
results file plus a human-readable summary.

Nothing here decides a competitor name: the classifier reports domain
candidates with `requires_judgment`, and those are carried through verbatim for
an operator decision. A row whose status is not CLASSIFIED never receives a
Y/N -- it is surfaced for review instead.

Usage:
    python scripts/classify_benchmark_rows.py --run-dir runs/user/<run> \\
        --target totalimageworks.com
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

SKILL_SCRIPTS = Path(".claude/skills/seo-automation/scripts")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-dir", required=True)
    parser.add_argument("--target", required=True)
    args = parser.parse_args()

    run_dir = Path(args.run_dir)
    rows_dir = run_dir / "rows"
    if not rows_dir.is_dir():
        print(f"no rows directory at {rows_dir}", file=sys.stderr)
        return 2

    results = []
    for evidence_path in sorted(rows_dir.glob("row*.json")):
        evidence = json.loads(evidence_path.read_text(encoding="utf-8"))
        completed = subprocess.run(
            [
                sys.executable,
                str(SKILL_SCRIPTS / "classify_citations.py"),
                "--target",
                args.target,
                "--urls-json",
                str(evidence_path),
                "--citations-rendered",
                evidence.get("citations_rendered", "unknown"),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
        )
        if completed.returncode != 0:
            results.append(
                {
                    "row": evidence.get("row"),
                    "rowId": evidence.get("rowId"),
                    "platform": evidence.get("platform"),
                    "status": "CLASSIFIER_ERROR",
                    "detail": completed.stderr.strip(),
                }
            )
            continue

        verdict = json.loads(completed.stdout)
        results.append(
            {
                "row": evidence.get("row"),
                "rowId": evidence.get("rowId"),
                "platform": evidence.get("platform"),
                "prompt": evidence.get("prompt"),
                "status": verdict["status"],
                # A review outcome returns citation null; it must never become Y/N.
                "citation": verdict["citation"],
                "target_urls": verdict["target_urls"],
                "citations_rendered": verdict["citations_rendered"],
                "competitor_candidates": verdict.get("other_provider_candidates", []),
                "competitor_review_required": verdict.get("competitor_review_required", False),
                "excluded": verdict.get("excluded", []),
                "review_reasons": verdict.get("review_reasons", []),
                "screenshot": evidence.get("screenshot"),
                "durableUrl": evidence.get("durableUrl"),
                "answerText": evidence.get("answerText", ""),
                "urlCount": len(evidence.get("urls", [])),
            }
        )

    out = run_dir / "classification.json"
    out.write_text(json.dumps(results, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    print(f"classified {len(results)} rows -> {out}\n")
    header = f"{'row':>4}  {'platform':<11} {'id':<4} {'cite':<5} {'status':<18} urls"
    print(header)
    print("-" * len(header))
    for item in results:
        print(
            f"{str(item.get('row')):>4}  {str(item.get('platform')):<11} "
            f"{str(item.get('rowId')):<4} {str(item.get('citation')):<5} "
            f"{str(item.get('status')):<18} {item.get('urlCount', '-')}"
        )

    classified = [r for r in results if r.get("status") == "CLASSIFIED"]
    yes = [r for r in classified if r.get("citation") == "Y"]
    no = [r for r in classified if r.get("citation") == "N"]
    review = [r for r in results if r.get("status") != "CLASSIFIED"]
    print(f"\nY: {len(yes)}   N: {len(no)}   review required: {len(review)}")
    for platform in ("chatgpt", "gemini", "perplexity"):
        per = [r for r in classified if r.get("platform") == platform]
        per_yes = len([r for r in per if r.get("citation") == "Y"])
        print(f"  {platform:<11} {per_yes}/{len(per)} cited")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
