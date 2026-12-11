"""ONNX Runtime CPU policy/value model: numpy + onnxruntime only (no torch, no agent-lab).

Loads the `model.onnx` + `meta.json` pair written by `matchup_lab.export_onnx`. `forward`
takes the same batch dict the engines produce (`family_count` plus the 24 family arrays;
`seq_len` and any extra keys are ignored) and returns `(logits [B, C_F4], value [B])` as
float32, where `C_F4` is the caller's `f4_*` row count so logit column `j` lines up with the
caller's legal mask. `value` is the raw value logit (apply a sigmoid for P(acting seat wins)),
exactly like `ModelV4.forward`.

Shape modes (from `meta.json`):
  * `dynamic`: the batch axis and every per-family row axis are dynamic; arrays go in as-is.
  * `static`: each family is padded with zero rows (or trimmed of padding rows) to the
    exported cap; a batch whose `family_count` exceeds a cap is refused rather than cropped.
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Mapping

import numpy as np

FAMILY_PREFIXES = ("f5", "f2", "f1a", "f1b", "f4", "f3")
INPUT_ORDER: tuple[str, ...] = (
    "family_count",
    "f5_header", "f5_num", "f5_num_valid", "f5_id", "f5_id_valid",
    "f2_int32", "f2_int16", "f2_int8", "f2_float16",
    "f1a_int32", "f1a_int16", "f1a_int8", "f1a_float16",
    "f1b_int32", "f1b_int16", "f1b_int8", "f1b_float16",
    "f4_int32", "f4_int16", "f4_int8", "f4_float16",
    "f3_int32", "f3_int16", "f3_int8",
)
OUTPUT_NAMES = ("logits", "value")
_NP_DTYPES = {"int64": np.int64, "float32": np.float32, "float16": np.float16, "int32": np.int32}
_ORT_TYPES = {"tensor(int64)": np.int64, "tensor(float)": np.float32, "tensor(float16)": np.float16,
              "tensor(int32)": np.int32}


def meta_path_for(onnx_path: str | Path) -> Path:
    """`meta.json` beside the model (or `<stem>.meta.json` when several models share a folder)."""
    p = Path(onnx_path)
    named = p.with_name(p.stem + ".meta.json")
    return named if named.is_file() else p.with_name("meta.json")


def family_index(name: str) -> int:
    return FAMILY_PREFIXES.index(name.partition("_")[0])


class OrtPolicyValueModel:
    """`model.onnx` on the ORT CPU execution provider, fed numpy batch dicts."""

    def __init__(self, onnx_path: str | Path, intra_op_threads: int = 2, *, meta: Mapping[str, Any] | None = None,
                 session: Any | None = None) -> None:
        self.path = Path(onnx_path)
        if meta is None:
            mp = meta_path_for(self.path)
            if not mp.is_file():
                raise FileNotFoundError(f"no meta.json next to {self.path.name}; re-export with matchup_lab.export_onnx")
            meta = json.loads(mp.read_text(encoding="utf-8"))
        self.raw_meta = dict(meta)
        self.shape_mode = str(meta.get("shape_mode", "dynamic"))
        if self.shape_mode not in ("dynamic", "static"):
            raise ValueError(f"meta.json shape_mode must be dynamic|static, got {self.shape_mode!r}")
        self.row_caps = [int(c) for c in meta.get("row_caps", ())] or None
        if self.shape_mode == "static" and (self.row_caps is None or len(self.row_caps) != len(FAMILY_PREFIXES)):
            raise ValueError("static shape_mode needs six row_caps in meta.json")
        if session is None:
            import onnxruntime as ort  # the only non-numpy dependency

            so = ort.SessionOptions()
            so.intra_op_num_threads = max(1, int(intra_op_threads))
            so.inter_op_num_threads = 1
            so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
            session = ort.InferenceSession(str(self.path), so, providers=["CPUExecutionProvider"])
        self.session = session
        self.inputs = [(i.name, _ORT_TYPES.get(i.type, np.float32)) for i in session.get_inputs()]
        unknown = [n for n, _ in self.inputs if n not in INPUT_ORDER]
        if unknown:
            raise ValueError(f"model.onnx has inputs outside the batch contract: {unknown}")
        outs = [o.name for o in session.get_outputs()]
        if list(outs[:2]) != list(OUTPUT_NAMES):
            raise ValueError(f"model.onnx outputs are {outs}, expected {list(OUTPUT_NAMES)}")
        self.meta = {
            "label": str(meta.get("model_label") or self.path.stem),
            "checkpoint": str(meta.get("checkpoint") or self.path.name),
            "sha16": meta.get("ckpt_sha16"),
            "promotion": meta.get("promotion"),
            "params_m": round(int(meta.get("total_params") or 0) / 1e6, 2),
            "body_params_m": round(int(meta.get("body_params") or 0) / 1e6, 2),
        }

    def _feed(self, name: str, arr: np.ndarray, dtype: type, counts: np.ndarray) -> np.ndarray:
        a = np.asarray(arr)
        if name != "family_count":
            if a.ndim != 3 or a.shape[0] != counts.shape[0]:
                raise ValueError(f"{name} has shape {a.shape}; expected [B={counts.shape[0]}, rows, width]")
            f = family_index(name)
            need = max(1, int(counts[:, f].max()))
            if self.shape_mode == "static":
                cap = self.row_caps[f]
                if need > cap:
                    raise ValueError(f"{name}: family_count needs {need} rows but the static export caps it at {cap}; "
                                     "re-export with --shape-mode dynamic or larger --row-caps")
                if a.shape[1] > cap:
                    a = a[:, :cap]
                elif a.shape[1] < cap:
                    a = np.concatenate([a, np.zeros((a.shape[0], cap - a.shape[1], a.shape[2]), dtype=a.dtype)], axis=1)
            elif a.shape[1] < need:
                raise ValueError(f"{name} has {a.shape[1]} rows but family_count needs {need}")
        return np.ascontiguousarray(a, dtype=dtype)

    def forward(self, batch_np: Mapping[str, np.ndarray]) -> tuple[np.ndarray, np.ndarray]:
        counts = np.asarray(batch_np["family_count"], dtype=np.int64)
        if counts.ndim != 2 or counts.shape[1] != len(FAMILY_PREFIXES):
            raise ValueError(f"family_count has shape {counts.shape}, expected [B, 6]")
        feeds = {n: self._feed(n, batch_np[n], dt, counts) for n, dt in self.inputs}
        logits, value = self.session.run(list(OUTPUT_NAMES), feeds)[:2]
        logits = np.asarray(logits, dtype=np.float32)
        b = counts.shape[0]
        width = int(np.asarray(batch_np["f4_int8"]).shape[1])
        if logits.shape[1] > width:
            logits = logits[:, :width]
        elif logits.shape[1] < width:
            logits = np.concatenate([logits, np.full((b, width - logits.shape[1]), -np.inf, dtype=np.float32)], axis=1)
        return np.ascontiguousarray(logits), np.asarray(value, dtype=np.float32).reshape(b)

    __call__ = forward
