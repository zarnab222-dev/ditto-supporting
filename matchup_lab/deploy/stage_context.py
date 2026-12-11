"""Assemble the Docker build context for `matchup_lab/deploy/Dockerfile` (no weights in it).

    .venv\\Scripts\\python.exe -m matchup_lab.deploy.stage_context --out ..\\ditto-lab-space ^
        --prizeline-lib .cache\\libprizeline_ffi_cb5160f.so          # prebuilt Linux .so, or
        --prizeline-src D:\\path\\to\\prizeline                         # Rust workspace / .tar.gz

Writes `Dockerfile`, `requirements.txt`, `.dockerignore`, an HF Space `README.md`, the
`matchup_lab/` package, `data/` (card map, schema descriptor, and a slim deck pool holding only
`cards` + `family` per deck) and `prizeline/`. Everything here becomes the Space repo, which is
public for a public Space: model weights never go in it (they live in a private model repo).
The library, card map and schema descriptor must come from the same prizeline revision.
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import tarfile
from pathlib import Path

from ..deck_parser import DEFAULT_POOL
from ..runner import DEFAULT_PRIZELINE_CARD_MAP, DEFAULT_PRIZELINE_SCHEMA, PRIZELINE_REV

HERE = Path(__file__).resolve().parent
PKG = HERE.parent
PKG_FILES = ("__init__.py", "_paths.py", "deck_parser.py", "ort_model.py", "prizeline_np.py", "runner.py", "server.py")
DEPLOY_FILES = ("__init__.py", "entrypoint.py")
SKIP_SRC = {"target", ".git", ".github", "__pycache__", "node_modules"}

SPACE_README = """---
title: Ditto 6 Matchup Lab
emoji: 🃏
colorFrom: gray
colorTo: indigo
sdk: docker
app_port: 7860
pinned: false
---

Ditto 6 Matchup Lab engine (JSON API behind a friend passphrase). Every result is a
simulation: one self-play policy pilots both seats.
"""


def slim_pool(src: Path) -> dict:
    pool = json.loads(src.read_text(encoding="utf-8"))
    decks = {k: {"cards": [int(c) for c in v["cards"]], "family": v.get("family", k)} for k, v in pool["pool"].items()}
    return {"schema": pool.get("schema"), "target": pool.get("target"), "pool": decks}


def _copy_src(src: Path, dest: Path) -> None:
    if src.is_file() and src.name.endswith((".tar.gz", ".tgz")):
        with tarfile.open(src) as tf:
            tf.extractall(dest, filter="data")
        return
    if not (src / "Cargo.toml").is_file():
        raise SystemExit(f"--prizeline-src {src} is not a Cargo workspace or .tar.gz")
    shutil.copytree(src, dest, ignore=lambda d, names: [n for n in names if n in SKIP_SRC], dirs_exist_ok=True)


def _rev_from_name(p: Path | None) -> str | None:
    m = re.search(r"(?:prizeline_ffi|prizeline_card_map)_([0-9a-f]{6,40})\b", p.name) if p is not None else None
    return m.group(1) if m else None


def stage(out: Path, *, prizeline_src: Path | None = None, prizeline_lib: Path | None = None, pool: Path = DEFAULT_POOL,
          card_map: Path = DEFAULT_PRIZELINE_CARD_MAP, schema: Path = DEFAULT_PRIZELINE_SCHEMA,
          prizeline_rev: str | None = None, force: bool = False) -> Path:
    if (prizeline_src is None) == (prizeline_lib is None):
        raise SystemExit("pass exactly one of --prizeline-src / --prizeline-lib")
    if out.exists() and any(out.iterdir()):
        if not force:
            raise SystemExit(f"{out} is not empty (use --force to replace the staged files)")
        for name in ("matchup_lab", "data", "prizeline"):
            shutil.rmtree(out / name, ignore_errors=True)
    out.mkdir(parents=True, exist_ok=True)
    for name in ("Dockerfile", "requirements.txt"):
        shutil.copy2(HERE / name, out / name)
    (out / ".dockerignore").write_text("**/__pycache__\n**/*.pyc\n.git\nprizeline/target\n", encoding="utf-8")
    if not (out / "README.md").exists() or force:
        (out / "README.md").write_text(SPACE_README, encoding="utf-8")

    pkg_out = out / "matchup_lab"
    (pkg_out / "deploy").mkdir(parents=True, exist_ok=True)
    for name in PKG_FILES:
        shutil.copy2(PKG / name, pkg_out / name)
    for name in DEPLOY_FILES:
        shutil.copy2(HERE / name, pkg_out / "deploy" / name)

    data = out / "data"
    data.mkdir(exist_ok=True)
    shutil.copy2(card_map, data / "prizeline_card_map.json")
    shutil.copy2(schema, data / "prizeline_schema_descriptor.json")
    (data / "opponent-pool.json").write_text(json.dumps(slim_pool(pool), separators=(",", ":")), encoding="utf-8")

    rev = prizeline_rev or _rev_from_name(prizeline_lib) or _rev_from_name(card_map) or "unknown"
    (data / "prizeline_rev.txt").write_text(rev + "\n", encoding="utf-8")

    pl = out / "prizeline"
    pl.mkdir(exist_ok=True)
    if prizeline_lib is not None:
        (pl / "prebuilt").mkdir(exist_ok=True)
        shutil.copy2(prizeline_lib, pl / "prebuilt" / "libprizeline_ffi.so")
    else:
        _copy_src(prizeline_src, pl)
    return out


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description="Stage the Matchup Lab Docker build context")
    ap.add_argument("--out", required=True)
    ap.add_argument("--prizeline-src", default=None, help="prizeline Rust workspace dir or .tar.gz (built in Docker)")
    ap.add_argument("--prizeline-lib", default=None,
                    help=f"prebuilt Linux libprizeline_ffi .so (e.g. .cache/libprizeline_ffi_{PRIZELINE_REV}.so)")
    ap.add_argument("--pool", default=str(DEFAULT_POOL))
    ap.add_argument("--card-map", default=str(DEFAULT_PRIZELINE_CARD_MAP))
    ap.add_argument("--schema", default=str(DEFAULT_PRIZELINE_SCHEMA))
    ap.add_argument("--prizeline-rev", default=None, help="rev shown in /api/health (default: from the lib or card map name)")
    ap.add_argument("--force", action="store_true")
    a = ap.parse_args(argv)
    out = stage(Path(a.out), prizeline_src=Path(a.prizeline_src) if a.prizeline_src else None,
                prizeline_lib=Path(a.prizeline_lib) if a.prizeline_lib else None, pool=Path(a.pool),
                card_map=Path(a.card_map), schema=Path(a.schema), prizeline_rev=a.prizeline_rev, force=a.force)
    print(f"[stage] build context ready: {out}")


if __name__ == "__main__":
    main()
