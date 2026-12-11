"""Container boot: make sure the ONNX model is on disk, then exec the Matchup Lab server.

Model, in order:
  1. `$MATCHUP_LAB_ONNX` when that file exists (a mounted volume, a baked image);
  2. else `$MODEL_HF_REPO` (a **private** HF model repo) downloaded with `$HF_TOKEN` into
     `$MATCHUP_LAB_MODEL_DIR` (default `/tmp/models`): `model.onnx` (`$MODEL_HF_FILENAME`), its
     `*.onnx.data` external weights when present, and `meta.json`. Optional `$MODEL_HF_REVISION`
     (pin a commit) and `$MODEL_HF_SUBDIR`.

Then: `python -m matchup_lab.server --host 0.0.0.0 --port ${PORT:-7860} --device cpu --onnx <model>
--spread-backend prizeline --replay-backend ${MATCHUP_LAB_REPLAY_BACKEND:-auto}`. Replays need a
prizeline library that exports `prizeline_pool_snapshot_json`; `auto` turns them off (spreads
still run) when it does not, where `prizeline` would refuse to boot.

The passphrase and rate limit reach the server through its env defaults
(`MATCHUP_LAB_PASSPHRASE`, `MATCHUP_LAB_RATE_LIMIT`, `MATCHUP_LAB_MAX_GAMES`), never argv, and
`HF_TOKEN` is dropped from the server's environment after the download.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path
from typing import Mapping

# In a staged container this is /app; in either source layout it is the
# directory that contains matchup_lab/.
APP_ROOT = Path(__file__).resolve().parents[1]
WEIGHT_PATTERNS = ("*.onnx", "*.onnx.data", "*.onnx_data", "meta.json", "*.meta.json")
SECRET_ENV = ("HF_TOKEN", "HUGGING_FACE_HUB_TOKEN")


def _env(env: Mapping[str, str], name: str, default: str = "") -> str:
    return (env.get(name) or default).strip()


def resolve_model(env: Mapping[str, str] = os.environ) -> Path:
    explicit = _env(env, "MATCHUP_LAB_ONNX")
    if explicit and Path(explicit).is_file():
        return Path(explicit)
    repo = _env(env, "MODEL_HF_REPO")
    if not repo:
        where = f" ({explicit} does not exist)" if explicit else ""
        raise SystemExit(f"[entrypoint] no model{where}: set MATCHUP_LAB_ONNX to a file, or MODEL_HF_REPO (+ HF_TOKEN) "
                         "to download one from a private Hugging Face model repo")
    from huggingface_hub import snapshot_download

    sub = _env(env, "MODEL_HF_SUBDIR").strip("/")
    dest = Path(_env(env, "MATCHUP_LAB_MODEL_DIR", "/tmp/models"))
    dest.mkdir(parents=True, exist_ok=True)
    root = Path(snapshot_download(
        repo_id=repo, repo_type="model", revision=_env(env, "MODEL_HF_REVISION") or None,
        allow_patterns=[f"{sub}/{p}" if sub else p for p in WEIGHT_PATTERNS], local_dir=str(dest),
        token=_env(env, "HF_TOKEN") or _env(env, "HUGGING_FACE_HUB_TOKEN") or None))
    model = (root / sub if sub else root) / _env(env, "MODEL_HF_FILENAME", "model.onnx")
    if not model.is_file():
        raise SystemExit(f"[entrypoint] {repo} has no {model.relative_to(root).as_posix()}")
    if not (model.with_name(model.stem + ".meta.json").is_file() or model.with_name("meta.json").is_file()):
        raise SystemExit(f"[entrypoint] {repo} has no meta.json beside {model.name}; upload the export's meta.json too")
    return model


def server_argv(model: Path, env: Mapping[str, str] = os.environ) -> list[str]:
    return [sys.executable, "-m", "matchup_lab.server", "--host", "0.0.0.0", "--port", _env(env, "PORT", "7860"),
            "--device", "cpu", "--onnx", str(model),
            "--spread-backend", _env(env, "MATCHUP_LAB_SPREAD_BACKEND", "prizeline"),
            "--replay-backend", _env(env, "MATCHUP_LAB_REPLAY_BACKEND", "auto")]


def server_env(env: Mapping[str, str] = os.environ) -> dict[str, str]:
    out = {k: v for k, v in env.items() if k not in SECRET_ENV}
    out["PYTHONPATH"] = os.pathsep.join(p for p in (str(APP_ROOT), env.get("PYTHONPATH", "")) if p)
    rev_file = APP_ROOT / "data" / "prizeline_rev.txt"  # written by stage_context; the staged .so has no rev in its name
    if not out.get("MATCHUP_LAB_PRIZELINE_REV") and rev_file.is_file():
        out["MATCHUP_LAB_PRIZELINE_REV"] = rev_file.read_text(encoding="utf-8").strip()[:40]
    return out


def main() -> None:
    model = resolve_model()
    argv = server_argv(model)
    print(f"[entrypoint] model {model.name} ({model.stat().st_size / 1e6:.1f} MB); exec {' '.join(argv[1:])}", flush=True)
    os.chdir(APP_ROOT)
    os.execve(sys.executable, argv, server_env())


if __name__ == "__main__":
    main()
