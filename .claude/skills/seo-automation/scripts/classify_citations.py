#!/usr/bin/env python3
"""Thin wrapper. The canonical implementation lives in the application.

Canonical: tools/workbook/classify_citations.py

The application runtime resolves its Python tools from `tools/workbook/`, which
is application-owned. This wrapper exists so the skill's documented command
lines keep working and so there is exactly one implementation to maintain --
editing this file would create the second copy it is here to prevent.
"""

from __future__ import annotations

import runpy
import sys
from pathlib import Path

CANONICAL = Path(__file__).resolve().parents[4] / "tools" / "workbook" / "classify_citations.py"

if not CANONICAL.is_file():
    sys.stderr.write(f"Canonical workbook tool is missing: {CANONICAL}\n")
    raise SystemExit(2)

# argv[0] is rewritten so the delegated script reports its own identity in
# usage and error messages rather than the wrapper's.
sys.argv[0] = str(CANONICAL)
runpy.run_path(str(CANONICAL), run_name="__main__")
