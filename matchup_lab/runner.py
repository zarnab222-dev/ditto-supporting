"""Matchup Lab runner: one Ditto 6 policy pilots both seats of an arbitrary 60-card matchup.

Inference (`onnx_path` / `$MATCHUP_LAB_ONNX`)
  * set: `OrtPolicyValueModel` (numpy + onnxruntime; see `matchup_lab.export_onnx`).
  * unset: PyTorch `load_student` (needs torch + agent-lab), device per `choose_device`.

Engines
  * `prizeline` (`matchup_lab.prizeline_np`, numpy ctypes): the cb5160f library + card map the
    Cycle 5 Spec-E Large ledger numbers were measured on, with the live mask served in Rust.
  * `fastenc` (needs torch, ptcg_rl and the fastenc native runtime): live mask in Python.
  * `spread_backend="auto"` takes prizeline when it is on disk, else fastenc.
  * `replay_backend="auto"` takes prizeline when its library exports
    `prizeline_pool_snapshot_json` (then replay and spread share an engine, so a replay is
    game 0 of the spread on the same seed), else fastenc, else replays are unavailable.

With `onnx_path` set and both backends on prizeline the runner imports no torch, no fastenc,
no agent-lab and reads no `cards_standard.json`: that is the Linux container mode.

Both engines feed the model the live-masked observation contract (served-repaired-v5
`LiveMaskConfig()`), and both emit zero F3 rows for it (`tests/test_matchup_lab.py`).

Every result is a `simulation`: self-play of one policy, not a forecast of human games.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping, Sequence

import numpy as np

from . import prizeline_np as pn
from ._paths import SUPPORTING_ROOT, ensure_ditto_on_syspath, resolve_ditto_root
from .deck_parser import DEFAULT_POOL

ROOT = resolve_ditto_root()
SUPPORTING_ROOT = SUPPORTING_ROOT
ensure_ditto_on_syspath()
MILESTONES = ROOT / "ledger" / "milestones.jsonl"
PRIZELINE_REV = "cb5160f"
DEFAULT_PRIZELINE_DLL = ROOT / ".cache" / pn.default_lib_name(PRIZELINE_REV)
DEFAULT_PRIZELINE_CARD_MAP = ROOT / ".cache" / f"prizeline_card_map_{PRIZELINE_REV}.json"
DEFAULT_PRIZELINE_SCHEMA = ROOT / ".cache" / "prizeline_schema_descriptor.json"

# Ledger promotion id -> where that checkpoint lives on this machine (verified against ckpt_sha16).
PROMOTED_CHECKPOINT_PATHS: dict[str, tuple[str, ...]] = {
    "cycle5_spec_e_large_promote": ("runs/tick5_spec_e_large_g4/M50/ditto_ppo_final.pt",),
    "cycle4_spec_d_large_promote": ("runs/tick4_spec_d_large/M50/ditto_ppo_u0240.pt",),
}
UNLEDGERED_FALLBACKS: tuple[tuple[str, str], ...] = (
    ("Stage 2E Med u900", "runs/stage2e_g4_100m/M50/ditto_ppo_u0900.pt"),
)

MODES = ("greedy", "sample")
ENGINES = ("prizeline", "fastenc")
DECISION_LIMIT = 2500  # ptcg_rl.eval.evaluate_paired
MAX_TURN_STEPS = 120  # same-turn decision cap that censors greedy loops
MAX_SPREAD_GAMES = 256
TOP_ACTIONS = 6
_PATHLIKE = re.compile(r"([A-Za-z]:[\\/])|(/assets/)|(\\\\)|(\.png\b)|(\.pt\b)|(\.dll\b)|(/home/|/content/|/Users/)", re.I)


def _ensure_repo_on_path() -> None:
    """`ptcg_rl` / `scripts` live at the repo root; only the torch/fastenc paths import them."""
    ensure_ditto_on_syspath()


def _env_path(*names: str) -> str | None:
    for n in names:
        v = os.environ.get(n, "").strip()
        if v:
            return v
    return None


# ---------------------------------------------------------------------- device + checkpoint
def choose_device(requested: str = "auto") -> tuple[str, str]:
    """`(device, reason)`. `auto` takes CUDA only when it is idle: no live `gpu_lock.py` holder,
    no compute process, VRAM under the lock threshold. Anything else falls back to CPU."""
    req = (requested or "auto").lower()
    if req == "cpu":
        return "cpu", "requested cpu"
    if req not in ("auto", "cuda"):
        raise ValueError(f"device must be auto|cpu|cuda, got {requested!r}")
    try:
        import torch
    except ImportError:
        if req == "cuda":
            raise RuntimeError("--device cuda requested but torch is not installed") from None
        return "cpu", "torch not installed"
    if not torch.cuda.is_available():
        if req == "cuda":
            raise RuntimeError("--device cuda requested but CUDA is unavailable")
        return "cpu", "CUDA unavailable"
    busy = gpu_busy_reason()
    if busy:
        if req == "cuda":
            raise RuntimeError(f"--device cuda refused: GPU busy ({busy}); never contend with an active run")
        return "cpu", f"GPU busy: {busy}"
    return "cuda", "GPU idle (no gpu_lock holder, no compute apps)"


def gpu_busy_reason() -> str | None:
    """Why `scripts/gpu_lock.py` would consider the GPU taken, or None."""
    _ensure_repo_on_path()
    try:
        from scripts import gpu_lock
    except Exception as exc:  # pragma: no cover - lock module missing means we cannot prove idleness
        return f"gpu_lock unavailable ({exc})"
    holder = gpu_lock.read_lock()
    if holder is not None:
        pid = int(holder.get("pid", -1))
        if pid != os.getpid() and (pid <= 0 or gpu_lock.is_pid_alive(pid)):
            return f"lock held by {holder.get('owner')!r} pid {pid}"
    apps, vram = gpu_lock.query_nvidia_smi()
    busy = gpu_lock.find_busy_compute_apps(apps, ignore_pids={os.getpid()})
    if busy:
        return f"{len(busy)} compute app(s) on GPU, {vram} MiB used"
    if vram > 1800:
        return f"{vram} MiB VRAM in use"
    return None


def _sha16(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()[:16]


def _rel(path: Path) -> str:
    try:
        return path.resolve().relative_to(ROOT).as_posix()
    except ValueError:
        return path.name


def _promotions(milestones: Path = MILESTONES) -> list[dict[str, Any]]:
    promos = []
    if milestones.is_file():
        for line in milestones.read_text(encoding="utf-8").splitlines():
            if line.strip():
                rec = json.loads(line)
                if rec.get("kind") == "promote" and rec.get("verdict") == "PROMOTED":
                    promos.append(rec)
    promos.sort(key=lambda r: r.get("date_utc", ""), reverse=True)
    return promos


def _promo_label(rec: Mapping[str, Any]) -> str:
    return str(rec.get("label", rec["id"])).split(" (")[0].split(" vs ")[0].strip()


def discover_checkpoints(milestones: Path = MILESTONES) -> list[dict[str, Any]]:
    """Promoted checkpoints present on disk, newest promotion first, sha-verified against the ledger."""
    out: list[dict[str, Any]] = []
    for rec in _promotions(milestones):
        for rel in PROMOTED_CHECKPOINT_PATHS.get(rec["id"], ()):
            p = ROOT / rel
            if p.is_file():
                out.append({"label": _promo_label(rec), "path": p, "promotion": rec["id"], "sha16": rec.get("ckpt_sha16"),
                            "verify": True})
    for label, rel in UNLEDGERED_FALLBACKS:
        p = ROOT / rel
        if p.is_file():
            out.append({"label": label, "path": p, "promotion": None, "sha16": None, "verify": False})
    return out


def resolve_checkpoint(explicit: str | Path | None = None) -> dict[str, Any]:
    """`explicit` > `$MATCHUP_LAB_CKPT` > newest ledger-promoted checkpoint whose sha matches.

    An explicit checkpoint whose sha16 matches a ledger promotion takes that promotion's label.
    """
    for src in (explicit, os.environ.get("MATCHUP_LAB_CKPT", "").strip() or None):
        if src:
            p = Path(src)
            if not p.is_file():
                raise FileNotFoundError(f"checkpoint not found: {p}")
            sha = _sha16(p)
            promo = next((r for r in _promotions() if r.get("ckpt_sha16") == sha), None)
            if promo is not None:
                return {"label": _promo_label(promo), "path": p, "promotion": promo["id"], "sha16": sha, "verify": True}
            return {"label": p.parent.parent.name + "/" + p.stem, "path": p, "promotion": None, "sha16": sha, "verify": False}
    for cand in discover_checkpoints():
        if cand["verify"]:
            got = _sha16(cand["path"])
            if got != cand["sha16"]:
                continue
        else:
            cand["sha16"] = _sha16(cand["path"])
        return cand
    raise FileNotFoundError("no promoted Ditto 6 checkpoint found on disk; pass --ckpt or set MATCHUP_LAB_CKPT")


def model_label(ckpt_info: Mapping[str, Any], meta: Mapping[str, Any]) -> str:
    """`Ditto 6 · <label>`, plus update and decision count when the checkpoint is not ledger-promoted."""
    upd = meta.get("update")
    dec = meta.get("total_decisions") or 0
    return f"Ditto 6 · {ckpt_info['label']}" + (
        "" if ckpt_info.get("promotion") else f" · u{upd} ({dec / 1e6:.1f}M decisions)")


# ---------------------------------------------------------------------- statistics
def paired_bootstrap_ci(cluster_scores: np.ndarray, *, resamples: int = 10_000, seed: int = 12345) -> tuple[float, float, float]:
    """`ptcg_rl.eval.paired_bootstrap_ci`: mean and 95% percentile CI over pair-cluster means."""
    n = int(cluster_scores.shape[0])
    if n == 0:
        return float("nan"), float("nan"), float("nan")
    rng = np.random.default_rng(seed)
    means = cluster_scores[rng.integers(0, n, size=(resamples, n))].mean(axis=1)
    lo, hi = np.quantile(means, [0.025, 0.975])
    return float(cluster_scores.mean()), float(lo), float(hi)


def _r(x: float | None, nd: int = 4) -> float | None:
    return None if x is None or (isinstance(x, float) and math.isnan(x)) else round(float(x), nd)


# ---------------------------------------------------------------------- sanitizing
def strip_assets(obj: Any) -> Any:
    """Drop every art/texture/UI key (same contract as `scripts/export_static_replays.py`)."""
    if isinstance(obj, dict):
        return {k: strip_assets(v) for k, v in obj.items() if k not in ("art", "icon", "boardBg", "cardBack", "ui")}
    if isinstance(obj, list):
        return [strip_assets(x) for x in obj]
    return obj


def assert_sanitized(obj: Any) -> None:
    """Raise if any string in `obj` looks like a local path, asset URL or weight file."""
    stack = [obj]
    while stack:
        x = stack.pop()
        if isinstance(x, dict):
            for k, v in x.items():
                if k in ("art", "icon", "boardBg", "cardBack", "ui"):
                    raise ValueError(f"asset key {k!r} survived sanitizing")
                stack.append(v)
        elif isinstance(x, list):
            stack.extend(x)
        elif isinstance(x, str) and _PATHLIKE.search(x):
            raise ValueError(f"path-like string in public output: {x[:80]!r}")


def deck_slug(card_ids: Sequence[int]) -> str:
    return "deck-" + hashlib.sha1(",".join(str(int(c)) for c in sorted(card_ids)).encode()).hexdigest()[:10]


# ---------------------------------------------------------------------- prizeline snapshot -> replay step
ENERGY_LETTER_MAP = {"G": "grass", "R": "fire", "W": "water", "L": "lightning", "P": "psychic", "F": "fighting",
                     "D": "dark", "M": "metal", "N": "dragon", "C": "colorless", "Y": "fairy"}
_ENERGY_WORDS = (("fire", "fire"), ("psychic", "psychic"), ("dark", "dark"), ("grass", "grass"), ("water", "water"),
                 ("lightning", "lightning"), ("fighting", "fighting"), ("metal", "metal"), ("dragon", "dragon"))
_STATUSES = ("poisoned", "burned", "asleep", "paralyzed", "confused")


def energy_key_from_name(name: str) -> str:
    """`scripts.watch_mirror.energy_key_from_name` (copied: the container has no `scripts/`)."""
    m = re.search(r"\{([A-Z])\}", name or "")
    if m and m.group(1) in ENERGY_LETTER_MAP:
        return ENERGY_LETTER_MAP[m.group(1)]
    low = (name or "").lower()
    for word, key in _ENERGY_WORDS:
        if word in low:
            return key
    return "colorless"


def _snap_card(c: Any) -> dict[str, Any]:
    if isinstance(c, dict):
        return {"name": str(c.get("name") or f"#{c.get('id', '?')}")}
    return {"name": str(c)}


def _snap_list(x: Any) -> list[Any]:
    if x is None:
        return []
    return x if isinstance(x, list) else [x]


def _snap_pokemon(p: Mapping[str, Any]) -> dict[str, Any]:
    hp, max_hp = int(p.get("hp", 0) or 0), int(p.get("maxHp", 0) or 0)
    energies = []
    for e in _snap_list(p.get("energies", p.get("energyCards"))):
        nm = str(e.get("name", "?")) if isinstance(e, dict) else str(e)
        key = e.get("key") if isinstance(e, dict) and e.get("key") else energy_key_from_name(nm)
        energies.append({"name": nm, "key": str(key)})
    return {
        "name": str(p.get("name") or f"#{p.get('id', '?')}"),
        "hp": hp, "maxHp": max_hp, "dmg": int(p.get("dmg", max(0, max_hp - hp)) or 0),
        "energies": energies,
        "tools": [_snap_card(t) for t in _snap_list(p.get("tools"))],
        "new": bool(p.get("new", p.get("appearThisTurn", False))),
    }


def _snap_player(pl: Mapping[str, Any]) -> dict[str, Any]:
    hand = pl.get("hand")
    hand_out = [{"name": "(hidden)"}] * int(hand) if isinstance(hand, int) else [_snap_card(c) for c in _snap_list(hand)]
    prizes = pl.get("prizes", pl.get("prize", 0))
    discard = pl.get("discard")
    if isinstance(discard, list):
        disc = [_snap_card(c) for c in discard]
        d_count, d_top, d_recent = len(disc), (disc[-1] if disc else None), [c["name"] for c in disc[-5:]]
    else:
        d_count = int(pl.get("discardCount", discard if isinstance(discard, int) else 0) or 0)
        d_top = _snap_card(pl["discardTop"]) if pl.get("discardTop") else None
        d_recent = [str(x.get("name") if isinstance(x, dict) else x) for x in _snap_list(pl.get("discardRecent"))][-5:]
    status = pl.get("status")
    status_out = ([str(s) for s in status] if isinstance(status, list)
                  else [s for s in _STATUSES if pl.get(s)])
    return {
        "active": [_snap_pokemon(p) for p in _snap_list(pl.get("active")) if isinstance(p, dict)],
        "bench": [_snap_pokemon(p) for p in _snap_list(pl.get("bench")) if isinstance(p, dict)],
        "hand": hand_out,
        "prizes": len(prizes) if isinstance(prizes, list) else int(prizes or 0),
        "deckCount": int(pl.get("deckCount", 0) or 0),
        "discardCount": d_count,
        "discardTop": d_top,
        "discardRecent": d_recent,
        "status": status_out,
    }


def board_from_snapshot(snap: Mapping[str, Any]) -> dict[str, Any]:
    """`prizeline_pool_snapshot_json` JSON as the ditto-site `board` (the `compact_board` shape, no art)."""
    stadium = snap.get("stadium")
    if isinstance(stadium, list):
        stadium = stadium[0] if stadium else None
    return {
        "turn": int(snap.get("turn", 0) or 0),
        "firstPlayer": int(snap.get("firstPlayer", -1)),
        "supporterPlayed": bool(snap.get("supporterPlayed", False)),
        "energyAttached": bool(snap.get("energyAttached", False)),
        "retreated": bool(snap.get("retreated", False)),
        "stadium": _snap_card(stadium) if stadium else None,
        "players": [_snap_player(p) for p in _snap_list(snap.get("players")) if isinstance(p, dict)],
    }


def snapshot_labeler(snap: Mapping[str, Any]):
    """`label(action_id)` from the snapshot's `select.options[{action, label}]`."""
    sel = snap.get("select") or {}
    opts = [o for o in _snap_list(sel.get("options")) if isinstance(o, dict) and "action" in o]
    labels = {int(o["action"]): str(o.get("label") or "") for o in opts}
    submit_row = (max(labels) + 1) if labels else 0
    ctx = str(sel.get("promptContext") or "")

    def label(a: int) -> str:
        if labels.get(a):
            return labels[a]
        if a == submit_row:  # the F4 row after the options is SUBMIT on multi-select prompts
            return f"Done ({ctx or 'submit selection'})"
        return f"Action#{a}"

    return label


def prizeline_decision_step(snap: Mapping[str, Any], *, seat: int, legal: np.ndarray, probs: np.ndarray, chosen: int,
                            v_seat: float, dec_i: int) -> dict[str, Any]:
    """One ditto-site replay step built from a `prizeline_pool_snapshot_json` view."""
    sel = snap.get("select") or {}
    label = snapshot_labeler(snap)
    order = np.argsort(-probs, kind="stable")
    top = [{"action": int(legal[j]), "label": label(int(legal[j])), "prob": round(float(probs[j]), 4),
            "chosen": int(legal[j]) == chosen} for j in order[:TOP_ACTIONS]]
    if not any(a["chosen"] for a in top):
        j = int(np.flatnonzero(legal == chosen)[0])
        top.append({"action": chosen, "label": label(chosen), "prob": round(float(probs[j]), 4), "chosen": True})
    v_p0 = v_seat if seat == 0 else 1.0 - v_seat
    return {
        "step": dec_i, "seat": seat, "nLegal": int(legal.size),
        "promptType": str(sel.get("promptType") or ""), "promptContext": str(sel.get("promptContext") or ""),
        "chosenLabel": label(chosen), "vSeat": round(v_seat, 4), "vP0": round(v_p0, 4),
        "topActions": top, "board": board_from_snapshot(snap),
    }


def terminal_step(board: dict[str, Any], decisions: int, winner: int) -> dict[str, Any]:
    return {
        "step": decisions, "seat": -1, "nLegal": 0, "promptType": "Terminal", "promptContext": "GameOver",
        "chosenLabel": f"Game Over — {'P0 wins!' if winner == 0 else 'P1 wins!' if winner == 1 else 'Draw/Censored'}",
        "vSeat": 1.0 if winner == 0 else 0.0, "vP0": 1.0 if winner == 0 else (0.0 if winner == 1 else 0.5),
        "topActions": [], "board": board,
    }


# ---------------------------------------------------------------------- engines
@dataclass
class _Job:
    pair: np.ndarray  # int32[120]: seat-0 deck, seat-1 deck
    seed: int


@dataclass
class _Outcome:
    winner: int = -1
    censored: bool = False
    aborted: bool = False
    error: str | None = None
    decisions: int = 0
    turns: int = 0
    steps: list[dict[str, Any]] = field(default_factory=list)


class ReplayUnavailable(RuntimeError):
    """No loaded engine can record a replay (no fastenc, prizeline without the snapshot symbol)."""


class _NameCatalog:
    """Attack/ability names for fastenc action labels, without any card art (cards_standard.json, optional)."""

    def __init__(self, cards_std: Path | None) -> None:
        from tools.watch_mirror import norm_card_name

        self._norm = norm_card_name
        self.name_to_ability: dict[str, str] = {}
        self.name_to_attacks: dict[str, list[str]] = {}
        self.energy_paths: dict[str, str] = {}
        self.ui_paths: dict[str, str] = {}
        if cards_std is None or not cards_std.is_file():
            return
        for c in sorted(json.loads(cards_std.read_text(encoding="utf-8")),
                        key=lambda x: str(x.get("releaseDate") or ""), reverse=True):
            nm = norm_card_name(c.get("cardName"))
            if not nm:
                continue
            acts = c.get("useActions") or []
            if nm not in self.name_to_ability:
                for a in acts:
                    if a.get("actionType") == 2 and a.get("actionName"):
                        self.name_to_ability[nm] = str(a["actionName"]).replace("[Ability] ", "").strip()
                        break
            if nm not in self.name_to_attacks:
                atks = [str(a["actionName"]).strip() for a in acts if a.get("actionType") == 1 and a.get("actionName")]
                if atks:
                    self.name_to_attacks[nm] = atks

    def art_url(self, card_name: str) -> None:
        return None

    def ability_name(self, card_name: str) -> str | None:
        return self.name_to_ability.get(self._norm(card_name))

    def attack_names(self, card_name: str) -> list[str]:
        return self.name_to_attacks.get(self._norm(card_name), [])


def _to_numpy(v: Any) -> np.ndarray:
    return v.detach().cpu().numpy() if hasattr(v, "detach") else np.asarray(v)


def _take_rows(batch: Mapping[str, Any], rows: np.ndarray) -> dict[str, Any]:
    if isinstance(batch["family_count"], np.ndarray):
        return {k: (v if k == "seq_len" else v[rows]) for k, v in batch.items()}
    import torch

    idx = torch.as_tensor(rows, dtype=torch.long, device=batch["family_count"].device)
    return {k: (v if k == "seq_len" else v.index_select(0, idx)) for k, v in batch.items()}


def load_prizeline_runtime(dll: str | Path | None = None, card_map: str | Path | None = None,
                           schema: str | Path | None = None, *, required: bool = False) -> tuple[Any, str | None]:
    """`(PrizelineNpRuntime | None, reason-if-missing)` from args > env > `.cache/` defaults."""
    dll_p = Path(dll or _env_path("MATCHUP_LAB_PRIZELINE_DLL") or DEFAULT_PRIZELINE_DLL)
    map_p = Path(card_map or _env_path("MATCHUP_LAB_PRIZELINE_CARD_MAP") or DEFAULT_PRIZELINE_CARD_MAP)
    sch_p = Path(schema or _env_path("MATCHUP_LAB_PRIZELINE_SCHEMA", "PRIZELINE_SCHEMA_DESCRIPTOR") or DEFAULT_PRIZELINE_SCHEMA)
    missing = [p.name for p in (dll_p, map_p, sch_p) if not p.is_file()]
    if missing:
        if required:
            raise FileNotFoundError(f"prizeline backend needs {dll_p.name}, {map_p.name} and {sch_p.name}; missing {missing}")
        return None, f"prizeline files missing: {missing}"
    rt = pn.PrizelineNpRuntime(dll_p, map_p, sch_p)
    rt.rev = _env_path("MATCHUP_LAB_PRIZELINE_REV") or re.sub(r"^(lib)?prizeline_ffi_?", "", dll_p.stem) or "local"
    return rt, None


class MatchupLabRunner:
    """Loads one policy plus the engines once; thread-safe `play_replay` / `run_spread`."""

    def __init__(
        self,
        ckpt: str | Path | None = None,
        *,
        device: str = "auto",
        pool_path: str | Path = DEFAULT_POOL,
        spread_backend: str = "auto",
        replay_backend: str = "auto",
        onnx_path: str | Path | None = None,
        prizeline_dll: str | Path | None = None,
        prizeline_card_map: str | Path | None = None,
        prizeline_schema: str | Path | None = None,
        threads: int | None = None,
        torch_threads: int | None = None,
        ort_threads: int | None = None,
    ) -> None:
        self.lock = threading.Lock()
        self.pool_path = Path(pool_path)
        self.threads = int(threads or max(1, min(8, (os.cpu_count() or 4) // 2)))
        spread_backend, replay_backend = (spread_backend or "auto").lower(), (replay_backend or "auto").lower()
        if spread_backend not in ("auto", *ENGINES):
            raise ValueError(f"spread_backend must be auto|fastenc|prizeline, got {spread_backend!r}")
        if replay_backend not in ("auto", "none", *ENGINES):
            raise ValueError(f"replay_backend must be auto|fastenc|prizeline|none, got {replay_backend!r}")

        self._fast_ready = False
        self._fast_error: str | None = None
        self._native_ready = False
        self.model = None
        self.ort = None
        self.device = None  # torch.device when torch is in play

        self.prizeline, pl_missing = load_prizeline_runtime(
            prizeline_dll, prizeline_card_map, prizeline_schema, required="prizeline" in (spread_backend, replay_backend))
        self.prizeline_rev = getattr(self.prizeline, "rev", None)
        self.spread_backend = self._pick_spread(spread_backend, pl_missing)
        self.replay_backend, self.replay_reason = self._pick_replay(replay_backend)

        onnx = onnx_path or _env_path("MATCHUP_LAB_ONNX")
        if onnx:
            self._init_ort(Path(onnx), device, ort_threads or torch_threads)
        else:
            self._init_torch(ckpt, device, torch_threads)
        self.smoke = self._smoke_forward()

    # ------------------------------------------------------------------ setup
    def _pick_spread(self, choice: str, pl_missing: str | None) -> str:
        if choice == "prizeline" or (choice == "auto" and self.prizeline is not None):
            return "prizeline"
        try:
            self._init_fastenc()
        except Exception as exc:
            raise RuntimeError(f"no spread engine: {pl_missing or 'prizeline not loaded'}; fastenc: {exc}") from exc
        return "fastenc"

    def _pick_replay(self, choice: str) -> tuple[str | None, str | None]:
        if choice == "none":
            return None, "replays disabled (replay_backend=none)"
        pl_ok = self.prizeline is not None and self.prizeline.has_snapshot
        if choice == "prizeline":
            if not pl_ok:
                raise RuntimeError(f"replay_backend=prizeline needs a prizeline library exporting {pn.SNAPSHOT_SYMBOL}")
            return "prizeline", None
        if choice == "auto" and pl_ok:
            return "prizeline", None
        try:
            self._init_fastenc()
            return "fastenc", None
        except Exception as exc:
            if choice == "fastenc":
                raise
            why = ("prizeline library lacks " + pn.SNAPSHOT_SYMBOL) if self.prizeline is not None else "prizeline not loaded"
            return None, f"no replay engine ({why}; fastenc unavailable: {type(exc).__name__})"

    def _bootstrap_native(self) -> None:
        if self._native_ready:
            return
        _ensure_repo_on_path()
        from ptcg_rl.paths import bootstrap_native, resolve_paths

        bootstrap_native(resolve_paths(pool_json=self.pool_path, resolve_teachers=False, standalone=False))
        self._native_ready = True

    def _init_fastenc(self) -> None:
        if self._fast_ready:
            return
        if self._fast_error is not None:
            raise RuntimeError(self._fast_error)
        try:
            self._bootstrap_native()
            from fastenc import lib as fe
            from fastenc.games import Games
            from ptcg_rl.mask import LiveMaskConfig, LiveObservationMask
            from tools.watch_mirror import DEFAULT_CARDS_STD
        except Exception as exc:
            self._fast_error = f"{type(exc).__name__}: {exc}"
            raise
        self._FastGames = Games
        self.names = _NameCatalog(DEFAULT_CARDS_STD)
        self.live_mask = LiveObservationMask(LiveMaskConfig(enabled=True))
        self._fast_elig = int(fe.F4_ELIGIBLE_SLOT)
        self._fast_ready = True

    def _init_torch(self, ckpt: str | Path | None, device: str, torch_threads: int | None) -> None:
        import torch

        self.inference = "torch"
        self.ckpt_info = resolve_checkpoint(ckpt)
        self.device_name, self.device_reason = choose_device(device)
        self.device = torch.device(self.device_name)
        if self.device.type == "cpu" and torch_threads:
            torch.set_num_threads(int(torch_threads))
        self._bootstrap_native()
        from ptcg_rl.model import load_student

        self.model, self.meta = load_student(self.ckpt_info["path"], device=self.device, fast_model=True)
        self.model.eval()
        self.total_params = int(sum(p.numel() for p in self.model.parameters()))
        self.body_params = int(self.meta.get("body_params") or 0)
        self.model_label = model_label(self.ckpt_info, self.meta)
        self.checkpoint_name = _rel(self.ckpt_info["path"])

    def _init_ort(self, onnx: Path, device: str, threads: int | None) -> None:
        from .ort_model import OrtPolicyValueModel

        if (device or "auto").lower() == "cuda":
            raise ValueError("the ONNX backend is CPU-only; use --device cpu or auto")
        if not onnx.is_file():
            raise FileNotFoundError(f"ONNX model not found: {onnx}")
        self.inference = "onnxruntime"
        self.ort = OrtPolicyValueModel(onnx, intra_op_threads=int(threads or max(1, min(4, os.cpu_count() or 2))))
        m = self.ort.meta
        self.device_name, self.device_reason = "cpu", "onnxruntime CPUExecutionProvider"
        self.ckpt_info = {"label": m["label"], "path": None, "promotion": m["promotion"], "sha16": m["sha16"]}
        self.meta = dict(self.ort.raw_meta)
        self.total_params = int(round(m["params_m"] * 1e6))
        self.body_params = int(round(m["body_params_m"] * 1e6))
        self.model_label = m["label"]
        self.checkpoint_name = m["checkpoint"]

    def _smoke_pair(self) -> np.ndarray:
        pool = json.loads(self.pool_path.read_text(encoding="utf-8"))
        key = pool.get("target") if pool.get("target") in pool["pool"] else next(iter(pool["pool"]))
        cards = np.asarray(pool["pool"][key]["cards"], dtype=np.int32)
        return np.concatenate([cards, cards])

    def _smoke_forward(self) -> dict[str, Any]:
        """One real observation through the model on the spread engine: finite logits and value, or raise."""
        engine = self.spread_backend
        pair = self._smoke_pair()
        games = self._make_games(engine, pair[None, :], [7])
        try:
            rec, batch = self._encode(engine, games)
            if batch is None:
                raise RuntimeError(f"{engine} produced no decision row for the smoke game")
            inp = self._model_input(engine, batch, seeds=np.array([7], dtype=np.int64),
                                    seats=rec["selectPlayer"][:1].astype(np.int64), dec_idx=np.zeros(1, dtype=np.int64))
            logits, value = self._infer(inp)
        finally:
            games.destroy()
        ok = bool(np.isfinite(value).all()) and bool(np.isfinite(logits[logits > -1e30]).all())
        if not ok:
            raise RuntimeError(f"model {self.model_label} produced non-finite outputs on {engine}")
        return {"engine": engine, "finite": ok}

    # ------------------------------------------------------------------ public info
    def info(self) -> dict[str, Any]:
        spread = (f"prizeline {self.prizeline_rev} (rust live mask)" if self.spread_backend == "prizeline"
                  else "fastenc (python live mask)")
        replay = self.replay_backend or "unavailable"
        out = {
            "model": {"label": self.model_label, "checkpoint": self.checkpoint_name,
                      "sha16": self.ckpt_info.get("sha16"), "promotion": self.ckpt_info.get("promotion"),
                      "params_m": round(self.total_params / 1e6, 2), "body_params_m": round(self.body_params / 1e6, 2)},
            "device": self.device_name,
            "device_reason": self.device_reason,
            "inference": self.inference,
            "backend": f"replay: {replay} · spread: {spread} · {self.inference}",
            "engines": {"replay": self.replay_backend, "spread": self.spread_backend, "inference": self.inference,
                        **({"prizeline_rev": self.prizeline_rev} if self.prizeline is not None else {})},
            "modes": list(MODES),
            "replay_available": self.replay_backend is not None,
        }
        if self.replay_backend is None:
            out["replay_unavailable"] = self.replay_reason
        return out

    def _unsupported(self, engine: str | None, card_ids: Sequence[int]) -> int | None:
        if engine != "prizeline" or self.prizeline is None:
            return None
        bad = self.prizeline.unsupported_card(np.asarray(card_ids, dtype=np.int32))
        return None if bad is None else int(bad)

    def unsupported_for_spread(self, card_ids: Sequence[int]) -> int | None:
        """First card the spread engine cannot load, or None."""
        return self._unsupported(self.spread_backend, card_ids)

    def unsupported_for_replay(self, card_ids: Sequence[int]) -> int | None:
        """First card the replay engine cannot load, or None."""
        return self._unsupported(self.replay_backend, card_ids)

    # ------------------------------------------------------------------ model
    def _infer(self, inp: Mapping[str, Any]) -> tuple[np.ndarray, np.ndarray]:
        """`(logits [B, C_F4], value logit [B])` as float32 numpy, from a numpy or torch batch."""
        if self.ort is not None:
            return self.ort.forward({k: _to_numpy(v) for k, v in inp.items()})
        import torch

        t = {k: (v if torch.is_tensor(v) else torch.as_tensor(np.asarray(v))) for k, v in inp.items()}
        t = {k: (v if k == "seq_len" else v.to(self.device)) for k, v in t.items()}
        with torch.inference_mode():
            if self.device.type == "cuda":
                with torch.autocast("cuda", dtype=torch.bfloat16):
                    logits, value = self.model(t, validate=False)
            else:
                logits, value = self.model(t, validate=False)
        return logits.float().cpu().numpy(), value.float().flatten().cpu().numpy()

    def _fast_tensors(self, gb: Any) -> dict[str, Any]:
        import torch
        from ptcg_rl.eval import _games_batch  # fastenc branch while the process backend is fastenc

        return _games_batch(gb, self.device if self.device is not None else torch.device("cpu"))

    def _model_input(self, engine: str, sub: Mapping[str, Any], *, seeds: np.ndarray, seats: np.ndarray,
                     dec_idx: np.ndarray) -> Mapping[str, Any]:
        if engine == "fastenc":
            return self.live_mask.apply(sub, seeds=seeds, seats=seats, dec_idx=dec_idx, clone=True)
        return sub  # prizeline already served the live mask

    # ------------------------------------------------------------------ core loop
    def _make_games(self, backend: str, decks: np.ndarray, seeds: list[int]) -> Any:
        if backend == "fastenc":
            return self._FastGames(decks, seed=int(seeds[0]) + 1, threads=self.threads, seeds=seeds)
        return pn.PrizelineNpGames(self.prizeline, decks, seeds, seed=int(seeds[0]) + 1, threads=self.threads)

    def _encode(self, backend: str, games: Any) -> tuple[np.ndarray, Any]:
        if backend == "fastenc":
            enc = games.encode()
            try:
                return enc.records, (self._fast_tensors(enc.batch) if enc.batch is not None else None)
            finally:
                enc.release()
        return games.encode()

    def _play(self, jobs: list[_Job], *, backend: str, mode: str, record: bool) -> list[_Outcome]:
        if mode not in MODES:
            raise ValueError(f"mode must be one of {MODES}")
        if record and backend == "prizeline" and not self.prizeline.has_snapshot:
            raise ReplayUnavailable(f"prizeline replays need {pn.SNAPSHOT_SYMBOL}")
        n = len(jobs)
        decks = np.stack([j.pair for j in jobs]).astype(np.int32)
        seeds = [int(j.seed) for j in jobs]
        outs = [_Outcome() for _ in range(n)]
        done = np.zeros(n, dtype=bool)
        last_turn = np.full(n, -1, dtype=np.int64)
        turn_steps = np.zeros(n, dtype=np.int64)
        rngs = [np.random.default_rng(int(s) ^ 0x5A5A) for s in seeds]
        elig = self._fast_elig if backend == "fastenc" else int(self.prizeline.f4_eligible_col)
        games = self._make_games(backend, decks, seeds)
        stalls = 0
        try:
            while not done.all():
                rec, batch = self._encode(backend, games)
                for s in np.flatnonzero(~done):
                    outs[s].turns = max(outs[s].turns, int(rec["turn"][s]))
                    if int(rec["terminal"][s]) == 1:
                        done[s] = True
                        outs[s].winner = int(rec["winner"][s]) if int(rec["winner"][s]) in (0, 1) else -1
                        if record:
                            outs[s].steps.append(self._terminal_step(backend, games, s, outs[s]))
                    elif outs[s].decisions >= DECISION_LIMIT or turn_steps[s] >= MAX_TURN_STEPS:
                        done[s] = True
                        outs[s].censored = True
                active = np.array([s for s in np.flatnonzero(~done) if int(rec["batchRow"][s]) >= 0], dtype=np.int64)
                if active.size == 0 or batch is None:
                    if done.all():
                        break
                    stalls += 1
                    if stalls > 8:
                        raise RuntimeError("engine stalled: live games with no decision rows")
                    games.step(np.full(n, -1, dtype=np.int32))
                    continue
                stalls = 0
                sub = _take_rows(batch, rec["batchRow"][active].astype(np.int64))
                seats = rec["selectPlayer"][active].astype(np.int64)
                legal_mask = _to_numpy(sub["f4_int8"])[:, :, elig] != 0
                inp = self._model_input(backend, sub, seeds=np.array([seeds[s] for s in active], dtype=np.int64), seats=seats,
                                        dec_idx=np.array([outs[s].decisions for s in active], dtype=np.int64))
                lg, value = self._infer(inp)
                v_seat = 1.0 / (1.0 + np.exp(-value.astype(np.float64)))
                sel = np.full(n, -1, dtype=np.int32)
                for i, s in enumerate(active):
                    legal = np.flatnonzero(legal_mask[i])
                    if legal.size == 0:
                        raise RuntimeError(f"no legal actions for slot {s}")
                    ll = lg[i, legal].astype(np.float64)
                    probs = np.exp(ll - ll.max())
                    probs /= probs.sum()
                    if mode == "sample" and legal.size > 1:
                        k = int(rngs[s].choice(legal.size, p=probs))
                    else:
                        k = int(np.argmax(probs))
                    chosen = int(legal[k])
                    sel[s] = chosen
                    if record:
                        outs[s].steps.append(self._decision_step(backend, games, int(s), int(seats[i]), legal, probs,
                                                                 chosen, float(v_seat[i]), outs[s].decisions))
                    outs[s].decisions += 1
                    t = int(rec["turn"][s])
                    turn_steps[s] = turn_steps[s] + 1 if t == last_turn[s] else 1
                    last_turn[s] = t
                games.step(sel)
        finally:
            games.destroy()
        return outs

    def _play_isolated(self, jobs: list[_Job], *, backend: str, mode: str) -> list[_Outcome]:
        """Slice-and-bisect: an engine exception aborts only the game(s) that raise it."""
        try:
            return self._play(jobs, backend=backend, mode=mode, record=False)
        except Exception as exc:  # noqa: BLE001 - isolate, report, never hide
            if len(jobs) == 1:
                return [_Outcome(aborted=True, error=f"{type(exc).__name__}: {exc}"[:300])]
            mid = len(jobs) // 2
            return (self._play_isolated(jobs[:mid], backend=backend, mode=mode)
                    + self._play_isolated(jobs[mid:], backend=backend, mode=mode))

    # ------------------------------------------------------------------ replay telemetry
    def _decision_step(self, backend: str, games: Any, slot: int, seat: int, legal: np.ndarray, probs: np.ndarray,
                       chosen: int, v_seat: float, dec_i: int) -> dict[str, Any]:
        if backend == "prizeline":
            return prizeline_decision_step(games.snapshot(slot), seat=seat, legal=legal, probs=probs, chosen=chosen,
                                           v_seat=v_seat, dec_i=dec_i)
        from tools.watch_mirror import compact_board, describe_option

        snap = games.snapshot(slot)
        sel = snap.get("select") or {}
        opts = sel.get("option") or []
        atk_ids = sorted({int(o.get("attackId", 0)) for o in opts if o.get("type") == "Attack"})

        def label(a_id: int) -> str:
            if 0 <= a_id < len(opts):
                o = opts[a_id]
                aslot = atk_ids.index(int(o.get("attackId", 0))) if o.get("type") == "Attack" else 0
                return describe_option(o, snap, seat, self.names, attack_slot=aslot)
            if a_id == len(opts):  # the F4 row after the options is SUBMIT on multi-select prompts
                return f"Done ({sel.get('context') or 'submit selection'})"
            return f"Action#{a_id}"

        order = np.argsort(-probs)
        top = [{"action": int(legal[j]), "label": label(int(legal[j])), "prob": round(float(probs[j]), 4),
                "chosen": int(legal[j]) == chosen} for j in order[:TOP_ACTIONS]]
        if not any(a["chosen"] for a in top):
            j = int(np.flatnonzero(legal == chosen)[0])
            top.append({"action": chosen, "label": label(chosen), "prob": round(float(probs[j]), 4), "chosen": True})
        v_p0 = v_seat if seat == 0 else 1.0 - v_seat
        return {
            "step": dec_i, "seat": seat, "nLegal": int(legal.size),
            "promptType": sel.get("type") or "", "promptContext": sel.get("context") or "",
            "chosenLabel": label(chosen), "vSeat": round(v_seat, 4), "vP0": round(v_p0, 4),
            "topActions": top, "board": strip_assets(compact_board(snap, self.names)),
        }

    def _terminal_step(self, backend: str, games: Any, slot: int, out: _Outcome) -> dict[str, Any]:
        if backend == "prizeline":
            board = board_from_snapshot(games.snapshot(slot))
        else:
            from tools.watch_mirror import compact_board

            board = strip_assets(compact_board(games.snapshot(slot), self.names))
        return terminal_step(board, out.decisions, out.winner)

    # ------------------------------------------------------------------ public API
    @staticmethod
    def _deck(ids: Sequence[int]) -> np.ndarray:
        arr = np.asarray(list(ids), dtype=np.int32)
        if arr.shape != (60,):
            raise ValueError(f"a deck needs exactly 60 card ids, got {arr.shape[0] if arr.ndim == 1 else arr.shape}")
        return arr

    @staticmethod
    def _seed(seed: int | None) -> int:
        if seed is None:
            return int(np.random.default_rng().integers(100_000, 2**31 - 1 - MAX_SPREAD_GAMES))
        s = int(seed)
        if not 0 < s < 2**31 - 1 - MAX_SPREAD_GAMES:
            raise ValueError("seed must be in [1, 2^31 - 258)")
        return s

    def play_replay(self, deck0_ids: Sequence[int], deck1_ids: Sequence[int], *, deck0_name: str = "Deck A",
                    deck1_name: str = "Deck B", seed: int | None = None, mode: str = "greedy") -> dict[str, Any]:
        """One full game (deck0 in seat 0) as a ditto-site replay JSON with no paths or art."""
        if self.replay_backend is None:
            raise ReplayUnavailable(self.replay_reason or "no replay engine")
        d0, d1 = self._deck(deck0_ids), self._deck(deck1_ids)
        seed = self._seed(seed)
        t0 = time.perf_counter()
        with self.lock:
            out = self._play([_Job(np.concatenate([d0, d1]), seed)], backend=self.replay_backend, mode=mode, record=True)[0]
        slug0, slug1 = deck_slug(d0), deck_slug(d1)
        replay = {
            "model": self.model_label,
            "deck0": slug0, "deck1": slug1,
            "deck0Name": str(deck0_name)[:80], "deck1Name": str(deck1_name)[:80],
            "seed": seed, "winner": out.winner, "censored": out.censored,
            "decisions": len(out.steps), "wall_s": round(time.perf_counter() - t0, 2),
            "id": f"lab-{slug0[5:11]}-{slug1[5:11]}-{seed}",
            "title": f"{str(deck0_name)[:80]} vs {str(deck1_name)[:80]}",
            "steps": out.steps,
        }
        assert_sanitized(replay)
        return replay

    def run_spread(self, deck0_ids: Sequence[int], deck1_ids: Sequence[int], *, n_games: int = 8,
                   base_seed: int | None = None, mode: str = "greedy", backend: str | None = None) -> dict[str, Any]:
        """`n_games` as `n_games/2` seat-swapped pairs: pair i plays (deck0, deck1) and (deck1, deck0) on seed base+i."""
        d0, d1 = self._deck(deck0_ids), self._deck(deck1_ids)
        n_games = int(n_games)
        if n_games < 2 or n_games % 2 or n_games > MAX_SPREAD_GAMES:
            raise ValueError(f"n_games must be even and in [2, {MAX_SPREAD_GAMES}]")
        backend = backend or self.spread_backend
        if backend == "prizeline" and self.prizeline is None:
            raise ValueError("prizeline backend is not loaded")
        if backend == "fastenc":
            self._init_fastenc()
        base = self._seed(base_seed)
        n_pairs = n_games // 2
        jobs: list[_Job] = []
        meta: list[tuple[int, int, int]] = []  # (pair, deck0_seat, seed)
        for i in range(n_pairs):
            jobs.append(_Job(np.concatenate([d0, d1]), base + i))
            meta.append((i, 0, base + i))
            jobs.append(_Job(np.concatenate([d1, d0]), base + i))
            meta.append((i, 1, base + i))
        t0 = time.perf_counter()
        with self.lock:
            outs = self._play_isolated(jobs, backend=backend, mode=mode)
        wall = time.perf_counter() - t0

        games: list[dict[str, Any]] = []
        pair_scores: dict[int, list[float]] = {}
        aborted_pairs: set[int] = set()
        tallies = {"deck0_wins": 0, "deck1_wins": 0, "draws": 0, "censored": 0, "aborts": 0,
                   "seat0_wins": 0, "seat1_wins": 0}
        for g, ((pair, d0_seat, seed), o) in enumerate(zip(meta, outs)):
            if o.aborted:
                tallies["aborts"] += 1
                aborted_pairs.add(pair)
                score = None
                winner_deck = None
            elif o.censored:
                tallies["censored"] += 1
                score, winner_deck = 0.5, None
            elif o.winner in (0, 1):
                tallies["seat0_wins" if o.winner == 0 else "seat1_wins"] += 1
                deck0_won = o.winner == d0_seat
                tallies["deck0_wins" if deck0_won else "deck1_wins"] += 1
                score, winner_deck = (1.0 if deck0_won else 0.0), ("deck0" if deck0_won else "deck1")
            else:
                tallies["draws"] += 1
                score, winner_deck = 0.5, None
            if score is not None:
                pair_scores.setdefault(pair, []).append(score)
            games.append({"game": g, "pair": pair, "seed": seed, "deck0_seat": d0_seat,
                          "seat0_deck": "deck0" if d0_seat == 0 else "deck1", "swapped": bool(d0_seat == 1),
                          "winner_seat": o.winner, "winner_deck": winner_deck, "censored": o.censored,
                          "aborted": o.aborted, "error": o.error, "decisions": o.decisions, "turns": o.turns})

        clusters = np.array([np.mean(v) for p, v in sorted(pair_scores.items())
                             if p not in aborted_pairs and len(v) == 2], dtype=np.float64)
        mean, lo, hi = paired_bootstrap_ci(clusters)
        played = [g for g in games if not g["aborted"]]
        engine = f"prizeline {self.prizeline_rev}" if backend == "prizeline" else "fastenc"
        return {
            "tag": "simulation",
            "engine": engine,
            "mode": mode,
            "n_games": n_games,
            "n_pairs": n_pairs,
            "pairs_scored": int(clusters.shape[0]),
            "base_seed": base,
            "deck0_winrate": _r(mean),
            "ci95": [_r(lo), _r(hi)],
            "ci_method": "95% percentile bootstrap over seat-swapped pair means (10k resamples); draws/censored = 0.5",
            **tallies,
            "decided": tallies["deck0_wins"] + tallies["deck1_wins"],
            "mean_decisions": _r(float(np.mean([g["decisions"] for g in played])) if played else None, 1),
            "mean_turns": _r(float(np.mean([g["turns"] for g in played])) if played else None, 2),
            "wall_s": round(wall, 2),
            "games": games,
        }
