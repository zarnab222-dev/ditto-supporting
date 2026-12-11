import os
import sys
from pathlib import Path

SUPPORTING_ROOT = Path(__file__).resolve().parents[1]


def resolve_ditto_root() -> Path:
    """Locate the parent Ditto repo root.

    Uses DITTO_ROOT when set (e.g. when this repo is checked out separately),
    otherwise assumes the default nested layout at <ditto>/ditto-supporting.
    """
    env = os.environ.get("DITTO_ROOT")
    if env:
        return Path(env).resolve()
    return Path(__file__).resolve().parents[2]


def ensure_import_paths() -> Path:
    """Put both this repo and the parent Ditto repo on sys.path; return Ditto root."""
    root = resolve_ditto_root()
    for entry in (SUPPORTING_ROOT, root):
        if str(entry) not in sys.path:
            sys.path.insert(0, str(entry))
    return root
