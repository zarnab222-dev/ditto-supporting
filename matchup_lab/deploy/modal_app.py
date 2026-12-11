"""Modal Starter ($30/mo free credits) deploy for the Ditto 6 Matchup Lab.

Deploys the exact zero-PyTorch ONNX-ORT + Rust `prizeline` (replays + spreads) server on
scale-to-zero Linux CPU containers, pulling private weights ONCE into a Modal Volume from
a private Hugging Face model repo (`MODEL_HF_REPO` + `HF_TOKEN`), then scrubbing `HF_TOKEN`
before launching `matchup_lab.server`.

Usage (from the staged build context dir or with MATCHUP_LAB_STAGE_DIR set):
    python -m matchup_lab.deploy.stage_context --out <dir> --prizeline-src D:\\capstones\\prizeline --force
    modal secret create ditto-lab-secrets HF_TOKEN=... MODEL_HF_REPO=... MATCHUP_LAB_PASSPHRASE=...
    MATCHUP_LAB_STAGE_DIR=<dir> modal deploy matchup_lab/deploy/modal_app.py
"""
from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import modal

APP_NAME = "ditto-matchup-lab"
VOLUME_NAME = "ditto-matchup-lab-models"
SECRET_NAME = "ditto-lab-secrets"
SERVER_PORT = 7860

STAGE_DIR = Path(os.environ.get("MATCHUP_LAB_STAGE_DIR") or Path(__file__).resolve().parent / "_modal_context")

# Modal requires root (or a Modal-compatible Python image) so its worker runtime can inject cleanly.
# We generate a Modal-safe Dockerfile next to the staged context from the same multi-stage build.
MODAL_DOCKERFILE = """\
FROM rust:1-slim AS prizeline
WORKDIR /src
COPY prizeline/ ./
RUN set -eu; \\
    if [ -f prebuilt/libprizeline_ffi.so ]; then \\
        cp prebuilt/libprizeline_ffi.so /libprizeline_ffi.so; \\
    else \\
        cargo build --release -p prizeline-ffi; \\
        cp target/release/libprizeline_ffi.so /libprizeline_ffi.so; \\
    fi

FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 \\
    PYTHONUNBUFFERED=1 \\
    PIP_NO_CACHE_DIR=1 \\
    PIP_DISABLE_PIP_VERSION_CHECK=1 \\
    PYTHONPATH=/app \\
    MATCHUP_LAB_PRIZELINE_DLL=/app/lib/libprizeline_ffi.so \\
    MATCHUP_LAB_PRIZELINE_CARD_MAP=/app/data/prizeline_card_map.json \\
    MATCHUP_LAB_PRIZELINE_SCHEMA=/app/data/prizeline_schema_descriptor.json \\
    MATCHUP_LAB_POOL=/app/data/opponent-pool.json \\
    MATCHUP_LAB_MODEL_DIR=/models \\
    MATCHUP_LAB_THREADS=2 \\
    MATCHUP_LAB_ORT_THREADS=4 \\
    MATCHUP_LAB_REPLAY_BACKEND=prizeline \\
    MATCHUP_LAB_SPREAD_BACKEND=prizeline \\
    HF_HOME=/tmp/hf-home

WORKDIR /app
COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt
COPY data/ /app/data/
COPY matchup_lab/ /app/matchup_lab/
COPY --from=prizeline /libprizeline_ffi.so /app/lib/libprizeline_ffi.so
"""


def _build_image() -> modal.Image:
    if not STAGE_DIR.is_dir():
        # Allow importing this file for inspection without a staged context on disk.
        return modal.Image.debian_slim(python_version="3.12")
    df = STAGE_DIR / "Dockerfile.modal"
    df.write_text(MODAL_DOCKERFILE, encoding="utf-8")
    return modal.Image.from_dockerfile(df, context_dir=STAGE_DIR)


app = modal.App(APP_NAME)
volume = modal.Volume.from_name(VOLUME_NAME, create_if_missing=True)
image = _build_image()


@app.function(
    image=image,
    cpu=4.0,
    memory=2048,
    max_containers=2,
    scaledown_window=180,
    timeout=300,
    volumes={"/models": volume},
    secrets=[modal.Secret.from_name(SECRET_NAME)],
)
@modal.concurrent(max_inputs=4)
@modal.web_server(port=SERVER_PORT, startup_timeout=120.0)
def serve() -> None:
    sys.path.insert(0, "/app")
    from matchup_lab.deploy.entrypoint import resolve_model, server_argv, server_env

    had_model = (Path("/models") / os.environ.get("MODEL_HF_FILENAME", "model.onnx")).is_file()
    model = resolve_model(os.environ)
    if not had_model:
        volume.commit()

    env = server_env({**os.environ, "PORT": str(SERVER_PORT)})
    argv = server_argv(model, {**os.environ, "PORT": str(SERVER_PORT)})
    print(f"[modal] launching {' '.join(argv[1:])} (model={model})", flush=True)
    subprocess.Popen(argv, cwd="/app", env=env)
