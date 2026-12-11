"""Export a Ditto 6 checkpoint to `model.onnx` + `meta.json` for `matchup_lab.ort_model` (CPU only).

    .venv\\Scripts\\python.exe -m matchup_lab.export_onnx --out-dir runs/onnx/spec_e_large
    .venv\\Scripts\\python.exe -m matchup_lab.export_onnx --ckpt <path.pt> --out-dir <dir> [--opset 17] [--fp16]

Needs torch, agent-lab (`imitation.model_v4`), `onnx` + `onnxscript` (the dynamo exporter) and,
for the parity check, `onnxruntime`. The container needs none of them but onnxruntime.

What it does
  1. Loads the **stock** `ModelV4` (`load_student(fast_model=False)`; the packed `FastModelV4`
     does not trace) on CPU. `CUDA_VISIBLE_DEVICES` is cleared before torch is imported.
  2. Plays a few greedy self-play games on the prizeline engine (served live mask, the same
     contract the lab serves) to collect real observation batches.
  3. Wraps the model in `OnnxModelWrapper`: 25 positional tensors in `INPUT_ORDER`
     (`family_count` + the 24 family arrays, `ptcg_rl.prizeline_schema.BATCH_ARRAY_NAMES`
     order), `seq_len` derived from the row axes, outputs `logits [B, C_F4]`, `value [B]`.
  4. `torch.onnx.export(..., dynamo=True)` with a dynamic batch axis and (default
     `--shape-mode dynamic`) a dynamic row axis per family. `ModelV4._forward` reads
     `int(b["seq_len"])`; during export only, `int` in the model module's namespace passes a
     symbolic size through so the row axes stay symbolic (see `symbolic_seq_len`).
     `--shape-mode static` pads every family to `--row-caps` instead (no shim).
  5. Writes `meta.json` and checks ORT CPU against PyTorch on every collected batch:
     max |Δlogit| < 1e-3 and max |Δvalue| < 1e-4 (looser for --fp16), identical -inf masks.
"""
from __future__ import annotations

import argparse
import builtins
import contextlib
import datetime as dt
import json
import os
import sys
import time
from pathlib import Path
from typing import Any, Iterator, Sequence

import numpy as np

from .ort_model import FAMILY_PREFIXES, INPUT_ORDER, OUTPUT_NAMES, family_index

DEFAULT_ROW_CAPS = (9, 16, 16, 64, 48, 16)
TOL_LOGIT, TOL_VALUE = 1e-3, 1e-4
TOL_LOGIT_FP16, TOL_VALUE_FP16 = 5e-2, 2e-2
FORMAT = "matchup-lab/onnx/1"


def _wrapper_class():
    import torch

    class OnnxModelWrapper(torch.nn.Module):
        """Stock `ModelV4` behind 25 positional tensors (`INPUT_ORDER`), so ONNX inputs are flat."""

        def __init__(self, model: torch.nn.Module) -> None:
            super().__init__()
            self.model = model

        def forward(self, family_count, f5_header, f5_num, f5_num_valid, f5_id, f5_id_valid,
                    f2_int32, f2_int16, f2_int8, f2_float16, f1a_int32, f1a_int16, f1a_int8, f1a_float16,
                    f1b_int32, f1b_int16, f1b_int8, f1b_float16, f4_int32, f4_int16, f4_int8, f4_float16,
                    f3_int32, f3_int16, f3_int8):
            b = {
                "family_count": family_count, "f5_header": f5_header, "f5_num": f5_num, "f5_num_valid": f5_num_valid,
                "f5_id": f5_id, "f5_id_valid": f5_id_valid, "f2_int32": f2_int32, "f2_int16": f2_int16,
                "f2_int8": f2_int8, "f2_float16": f2_float16, "f1a_int32": f1a_int32, "f1a_int16": f1a_int16,
                "f1a_int8": f1a_int8, "f1a_float16": f1a_float16, "f1b_int32": f1b_int32, "f1b_int16": f1b_int16,
                "f1b_int8": f1b_int8, "f1b_float16": f1b_float16, "f4_int32": f4_int32, "f4_int16": f4_int16,
                "f4_int8": f4_int8, "f4_float16": f4_float16, "f3_int32": f3_int32, "f3_int16": f3_int16,
                "f3_int8": f3_int8,
            }
            # Packed sequence = every token-family row (F5, F2, F1a, F1b, F4); padding rows are
            # masked by family_count, so a longer seq than the batch's own changes no output.
            b["seq_len"] = (f5_header.shape[1] + f2_int32.shape[1] + f1a_int32.shape[1]
                            + f1b_int32.shape[1] + f4_int32.shape[1])
            logits, value = self.model(b, validate=False)
            return logits.float(), value.float().reshape(-1)

    return OnnxModelWrapper


@contextlib.contextmanager
def symbolic_seq_len(model: Any) -> Iterator[None]:
    """During export only: `int(x)` inside the model's module returns symbolic sizes unchanged.

    `ModelV4._forward` does `seq = int(b["seq_len"])`. The wrapper passes `seq_len` as the
    (symbolic) sum of the row axes; builtin `int` would specialise that to the example's size
    and pin every row axis. Shadowing `int` in that module's globals keeps it symbolic; every
    other `int(...)` call on the `validate=False` forward path sees a plain int or tensor and
    gets builtin behaviour. ORT-vs-PyTorch parity on batches of other shapes checks the result.
    """
    import torch

    mod = sys.modules[type(model).__module__]
    had, old = "int" in vars(mod), vars(mod).get("int")

    def _int(x: Any = 0, *a: Any) -> Any:
        return x if not a and isinstance(x, torch.SymInt) else builtins.int(x, *a)

    mod.int = _int
    try:
        yield
    finally:
        if had:
            mod.int = old
        else:
            del mod.int


def _pad_rows(arr: np.ndarray, rows: int) -> np.ndarray:
    if arr.shape[1] >= rows:
        return arr[:, :rows]
    pad = np.zeros((arr.shape[0], rows - arr.shape[1], *arr.shape[2:]), dtype=arr.dtype)
    return np.concatenate([arr, pad], axis=1)


def example_inputs(batches: Sequence[dict[str, np.ndarray]], caps: Sequence[int], *, min_batch: int = 2) -> tuple[np.ndarray, ...]:
    """One export example: the largest batch, padded to `caps` rows, at least `min_batch` rows deep.

    Every dynamic axis must be >= 2 in the example or torch.export specialises it to 0/1.
    """
    b = max(batches, key=lambda x: int(x["family_count"].shape[0]))
    reps = max(1, -(-min_batch // b["family_count"].shape[0]))
    out = []
    for name in INPUT_ORDER:
        a = np.asarray(b[name])
        if name != "family_count":
            a = _pad_rows(a, int(caps[family_index(name)]))
        out.append(np.ascontiguousarray(np.concatenate([a] * reps, axis=0)))
    return tuple(out)


def collect_batches(model: Any, runtime: Any, pool_path: Path, *, games: int = 4, seed: int = 20261211,
                    every: int = 7, max_batches: int = 32) -> list[dict[str, np.ndarray]]:
    """Real served-live-masked prizeline batches from greedy self-play of `model` (torch, CPU)."""
    import torch

    from . import prizeline_np as pn

    pool = json.loads(Path(pool_path).read_text(encoding="utf-8"))["pool"]
    keys = sorted(pool)
    decks = np.stack([np.concatenate([pool[keys[i % len(keys)]]["cards"], pool[keys[(5 * i + 3) % len(keys)]]["cards"]])
                      for i in range(games)]).astype(np.int32)
    seeds = [seed + i for i in range(games)]
    g = pn.PrizelineNpGames(runtime, decks, seeds, seed=seeds[0] + 1, threads=1)
    out: list[dict[str, np.ndarray]] = []
    elig = runtime.f4_eligible_col
    step = 0
    try:
        while len(out) < max_batches and step < 4000:
            rec, batch = g.encode()
            if batch is None:
                if (rec["terminal"] == 1).all():
                    break
                g.step(np.full(games, -1, dtype=np.int32))
                continue
            if step % every == 0:
                out.append({k: v.copy() for k, v in batch.items()})
            t = {k: torch.as_tensor(v) for k, v in batch.items()}
            with torch.inference_mode():
                logits, _ = model(t, validate=False)
            lg = logits.float().numpy()
            sel = np.full(games, -1, dtype=np.int32)
            for s in range(games):
                r = int(rec["batchRow"][s])
                if r >= 0 and int(rec["terminal"][s]) == 0:
                    legal = np.flatnonzero(batch["f4_int8"][r, :, elig] != 0)
                    sel[s] = int(legal[np.argmax(lg[r, legal])])
            g.step(sel)
            step += 1
    finally:
        g.destroy()
    if not out:
        raise RuntimeError("collected no observation batches")
    return out


def parity(ort_model: Any, model: Any, batches: Sequence[dict[str, np.ndarray]]) -> dict[str, Any]:
    """Max |Δlogit| over finite PyTorch logits, max |Δvalue|, and whether the -inf masks agree."""
    import torch

    d_logit = d_value = 0.0
    masks_equal = True
    shapes = set()
    for b in batches:
        t = {k: torch.as_tensor(v) for k, v in b.items()}
        with torch.inference_mode():
            rl, rv = model(t, validate=False)
        rl, rv = rl.float().numpy(), rv.float().reshape(-1).numpy()
        ol, ov = ort_model.forward(b)
        fin_r, fin_o = np.isfinite(rl), np.isfinite(ol)
        masks_equal &= bool(np.array_equal(fin_r, fin_o))
        if fin_r.any():
            d_logit = max(d_logit, float(np.abs(rl[fin_r] - ol[fin_r]).max()))
        d_value = max(d_value, float(np.abs(rv - ov).max()))
        shapes.add(tuple(int(x) for x in np.asarray(b["family_count"]).max(axis=0)))
    return {"batches": len(batches), "distinct_family_maxima": len(shapes), "max_abs_dlogit": d_logit,
            "max_abs_dvalue": d_value, "inf_masks_equal": masks_equal}


def to_fp16(src: Path, dst: Path) -> None:
    import onnx
    from onnxruntime.transformers.float16 import convert_float_to_float16

    m = onnx.load(str(src), load_external_data=True)
    m16 = convert_float_to_float16(m, keep_io_types=True)
    onnx.save(m16, str(dst), save_as_external_data=m16.ByteSize() > 1_900_000_000)


def build_arg_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(description="Export a Ditto 6 checkpoint to ONNX for the Matchup Lab (CPU only)")
    ap.add_argument("--ckpt", default=None, help="checkpoint (default: $MATCHUP_LAB_CKPT, else newest ledger promotion)")
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--opset", type=int, default=17)
    ap.add_argument("--fp16", action="store_true", help="also cast weights to fp16 (io stays fp32; looser parity gate)")
    ap.add_argument("--shape-mode", choices=("dynamic", "static"), default="dynamic")
    ap.add_argument("--row-caps", default=",".join(map(str, DEFAULT_ROW_CAPS)),
                    help="per-family rows F5,F2,F1a,F1b,F4,F3 (static caps; dynamic: example padding)")
    ap.add_argument("--pool", default=None)
    ap.add_argument("--prizeline-dll", default=None)
    ap.add_argument("--prizeline-card-map", default=None)
    ap.add_argument("--prizeline-schema", default=None)
    ap.add_argument("--parity-games", type=int, default=4)
    ap.add_argument("--no-parity", action="store_true", help="skip the ORT check (when onnxruntime is absent)")
    return ap


def main(argv: list[str] | None = None) -> dict[str, Any]:
    args = build_arg_parser().parse_args(argv)
    os.environ["CUDA_VISIBLE_DEVICES"] = ""  # CPU only: never touch a GPU that a training run owns
    import torch

    from .deck_parser import DEFAULT_POOL
    from .runner import _ensure_repo_on_path, _rel, load_prizeline_runtime, model_label, resolve_checkpoint

    caps = [int(x) for x in str(args.row_caps).split(",")]
    if len(caps) != len(FAMILY_PREFIXES) or min(caps) < 2:
        raise SystemExit("--row-caps needs six integers >= 2 (F5,F2,F1a,F1b,F4,F3)")
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    onnx_path = out_dir / "model.onnx"
    pool_path = Path(args.pool or DEFAULT_POOL)

    ck = resolve_checkpoint(args.ckpt)
    _ensure_repo_on_path()
    from ptcg_rl.paths import bootstrap_native, resolve_paths

    bootstrap_native(resolve_paths(pool_json=pool_path, resolve_teachers=False, standalone=False))
    from ptcg_rl.model import load_student

    torch.set_num_threads(max(1, min(8, (os.cpu_count() or 4) // 2)))
    model, meta = load_student(ck["path"], device="cpu", fast_model=False)
    model.eval()
    if type(model).__name__ != "ModelV4":
        raise SystemExit(f"export needs the stock ModelV4, got {type(model).__name__} (factored-belief sidecars are not supported)")
    total_params = int(sum(p.numel() for p in model.parameters()))
    body_params = int(meta.get("body_params") or sum(p.numel() for p in model.body.parameters()))
    label = model_label(ck, meta)
    print(f"[export] {label} | sha16 {ck['sha16']} | {total_params / 1e6:.2f}M params", flush=True)

    runtime, why = load_prizeline_runtime(args.prizeline_dll, args.prizeline_card_map, args.prizeline_schema, required=True)
    t0 = time.perf_counter()
    batches = collect_batches(model, runtime, pool_path, games=max(1, args.parity_games))
    seen = np.max(np.stack([b["family_count"].max(axis=0) for b in batches]), axis=0)
    print(f"[export] {len(batches)} batches in {time.perf_counter() - t0:.1f}s; family maxima {seen.tolist()}", flush=True)
    if args.shape_mode == "static" and any(int(seen[f]) > caps[f] for f in range(len(caps))):
        raise SystemExit(f"static --row-caps {caps} are below observed family maxima {seen.tolist()}")
    ex_caps = [max(c, int(s)) for c, s in zip(caps, seen)]
    example = tuple(torch.as_tensor(a) for a in example_inputs(batches, ex_caps))

    wrapper = _wrapper_class()(model).eval()
    B = torch.export.Dim("B", min=1, max=4096)
    if args.shape_mode == "dynamic":
        rows = {p: torch.export.Dim(f"rows_{p}", min=1, max=2048) for p in FAMILY_PREFIXES}
        dyn = tuple({0: B} if n == "family_count" else {0: B, 1: rows[n.partition("_")[0]]} for n in INPUT_ORDER)
        shim = symbolic_seq_len(model)
    else:
        dyn = tuple({0: B} for _ in INPUT_ORDER)
        shim = contextlib.nullcontext()
    t0 = time.perf_counter()
    with shim, torch.inference_mode(False), torch.no_grad():
        prog = torch.onnx.export(wrapper, example, input_names=list(INPUT_ORDER), output_names=list(OUTPUT_NAMES),
                                 dynamic_shapes=dyn, dynamo=True, opset_version=int(args.opset), external_data=True)
    prog.save(str(onnx_path))
    print(f"[export] wrote {onnx_path.name} in {time.perf_counter() - t0:.1f}s", flush=True)

    files = sorted(p.name for p in out_dir.iterdir() if p.name.startswith("model.onnx"))
    inputs = []
    for name, a in zip(INPUT_ORDER, example):
        shape: list[Any] = ["B", *([] if name == "family_count" else
                                   [f"rows_{name.partition('_')[0]}" if args.shape_mode == "dynamic"
                                    else caps[family_index(name)]]), *a.shape[2:]]
        if name == "family_count":
            shape = ["B", len(FAMILY_PREFIXES)]
        inputs.append({"name": name, "dtype": "float32" if a.dtype.is_floating_point else "int64", "shape": shape,
                       "family": None if name == "family_count" else name.partition("_")[0]})
    record: dict[str, Any] = {
        "format": FORMAT,
        "model_label": label,
        "checkpoint": _rel(Path(ck["path"])),
        "ckpt_sha16": ck["sha16"],
        "promotion": ck.get("promotion"),
        "update": meta.get("update"),
        "total_decisions": meta.get("total_decisions"),
        "total_params": total_params,
        "body_params": body_params,
        "card_semantics": getattr(model.config, "card_semantics", None),
        "model_config": {k: v for k, v in vars(model.config).items() if isinstance(v, (int, float, str, bool))},
        "opset": int(args.opset),
        "fp16": False,
        "shape_mode": args.shape_mode,
        "row_caps": caps,
        "inputs": inputs,
        "outputs": [{"name": "logits", "dtype": "float32", "shape": ["B", "rows_f4" if args.shape_mode == "dynamic" else caps[4]],
                     "note": "-inf on non-options; column j = F4 row j"},
                    {"name": "value", "dtype": "float32", "shape": ["B"], "note": "logit; sigmoid = P(acting seat wins)"}],
        "observation_contract": "served_live_masked: ptcg_rl.mask.LiveMaskConfig() (served-repaired-v5)",
        "prizeline_rev": runtime.rev,
        "files": files,
        "torch_version": torch.__version__,
        "exported_utc": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "parity": None,
    }

    if not args.no_parity:
        from .ort_model import OrtPolicyValueModel

        ort_model = OrtPolicyValueModel(onnx_path, intra_op_threads=4, meta=record)
        res = parity(ort_model, model, batches)
        res.update(tol_logit=TOL_LOGIT, tol_value=TOL_VALUE, onnxruntime=__import__("onnxruntime").__version__)
        record["parity"] = res
        print(f"[export] parity {res}", flush=True)
        if not (res["inf_masks_equal"] and res["max_abs_dlogit"] < TOL_LOGIT and res["max_abs_dvalue"] < TOL_VALUE):
            (out_dir / "meta.json").write_text(json.dumps(record, indent=2), encoding="utf-8")
            raise SystemExit("ORT parity FAILED; meta.json records the numbers, do not deploy this model")

    if args.fp16:
        fp32_dir = out_dir / "fp32"
        fp32_dir.mkdir(exist_ok=True)
        for f in files:
            (out_dir / f).replace(fp32_dir / f)
        (fp32_dir / "meta.json").write_text(json.dumps(record, indent=2), encoding="utf-8")
        to_fp16(fp32_dir / "model.onnx", onnx_path)
        record["fp16"] = True
        record["files"] = sorted(p.name for p in out_dir.iterdir() if p.name.startswith("model.onnx"))
        if not args.no_parity:
            from .ort_model import OrtPolicyValueModel

            res = parity(OrtPolicyValueModel(onnx_path, intra_op_threads=4, meta=record), model, batches)
            res.update(tol_logit=TOL_LOGIT_FP16, tol_value=TOL_VALUE_FP16)
            record["parity"] = res
            print(f"[export] fp16 parity {res}", flush=True)
            if not (res["inf_masks_equal"] and res["max_abs_dlogit"] < TOL_LOGIT_FP16 and res["max_abs_dvalue"] < TOL_VALUE_FP16):
                (out_dir / "meta.json").write_text(json.dumps(record, indent=2), encoding="utf-8")
                raise SystemExit("fp16 ORT parity FAILED; the fp32 export is in fp32/")

    (out_dir / "meta.json").write_text(json.dumps(record, indent=2), encoding="utf-8")
    print(f"[export] done: {out_dir}", flush=True)
    return record


if __name__ == "__main__":
    main()
