# Ditto 6 Matchup Lab: Linux CPU container (no PyTorch, no CUDA, no fastenc).
#
# Build context = the folder `python -m matchup_lab.deploy.stage_context` writes:
#   Dockerfile  requirements.txt  README.md (HF Space card)
#   matchup_lab/                  the lab package (numpy + onnxruntime only at runtime)
#   data/                         prizeline card map, schema descriptor, slim deck pool
#   prizeline/                    prizeline Rust workspace, or prebuilt/libprizeline_ffi.so
#
# Targets Hugging Face Spaces (Docker SDK, free CPU tier: 2 vCPU / 16 GB, port 7860, uid 1000);
# also runs on Cloud Run / Render / Modal, which set $PORT.
#   docker build -t ditto-lab . && docker run -p 7860:7860 -e MODEL_HF_REPO=... -e HF_TOKEN=... ditto-lab

ARG RUST_IMAGE=rust:1.85-slim
ARG PYTHON_IMAGE=python:3.12-slim

# ---------------------------------------------------------------- libprizeline_ffi.so
FROM ${RUST_IMAGE} AS prizeline
WORKDIR /src
COPY prizeline/ ./
RUN set -eu; \
    if [ -f prebuilt/libprizeline_ffi.so ]; then \
        cp prebuilt/libprizeline_ffi.so /libprizeline_ffi.so; \
    else \
        cargo build --release -p prizeline-ffi; \
        cp target/release/libprizeline_ffi.so /libprizeline_ffi.so; \
    fi

# ---------------------------------------------------------------- runtime
FROM ${PYTHON_IMAGE}
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PYTHONPATH=/app \
    PORT=7860 \
    MATCHUP_LAB_PRIZELINE_DLL=/app/lib/libprizeline_ffi.so \
    MATCHUP_LAB_PRIZELINE_CARD_MAP=/app/data/prizeline_card_map.json \
    MATCHUP_LAB_PRIZELINE_SCHEMA=/app/data/prizeline_schema_descriptor.json \
    MATCHUP_LAB_POOL=/app/data/opponent-pool.json \
    MATCHUP_LAB_MODEL_DIR=/tmp/models \
    MATCHUP_LAB_THREADS=1 \
    MATCHUP_LAB_ORT_THREADS=2 \
    HF_HOME=/tmp/hf-home

RUN useradd --create-home --uid 1000 user
WORKDIR /app
COPY requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir -r /app/requirements.txt
COPY data/ /app/data/
COPY matchup_lab/ /app/matchup_lab/
COPY --from=prizeline /libprizeline_ffi.so /app/lib/libprizeline_ffi.so

USER user
EXPOSE 7860
CMD ["python", "/app/matchup_lab/deploy/entrypoint.py"]
