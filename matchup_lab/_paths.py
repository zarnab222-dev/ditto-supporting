"""Path resolution shared by the Matchup Lab package.

The package is valid both inside the nested ``ditto/ditto-supporting`` checkout
and as a standalone Docker/HF Spaces checkout.  Training assets remain outside
the standalone package and are located through ``DITTO_ROOT`` when present.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

SUPPORTING_ROOT = Path(__file__).resolve().parents[1]


def resolve_ditto_root() -> Path:
    """Return the Ditto training root, preferring an explicit ``DITTO_ROOT``."""
    env = os.environ.get("DITTO_ROOT", "").strip()
    if env:
        return Path(env).resolve()
    candidate = Path(__file__).resolve().parents[2]
    if (candidate / "ptcg_rl").is_dir():
        return candidate
    return SUPPORTING_ROOT


def ensure_ditto_on_syspath() -> Path:
    """Put supporting modules and the optional Ditto root on ``sys.path``."""
    root = resolve_ditto_root()
    for entry in (SUPPORTING_ROOT, root):
        if entry.is_dir() and str(entry) not in sys.path:
            sys.path.insert(0, str(entry))
    return root

