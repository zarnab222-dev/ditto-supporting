"""Build and sanitize `ditto6.json` (Ditto 6 Pure Self-Play Lab telemetry + raw log traces).

Imported by `tools/publish_all.py` so `DittoUnifiedPublisher` batches `ditto6.json`
into its single 60-second Gist PATCH (0 extra API calls, 0 private leaks).
"""
from __future__ import annotations

import json
import math
import re
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from tools import _ditto_root  # noqa: E402

ROOT = _ditto_root.ensure_import_paths()
PHASE2_DIR = ROOT / "runs" / "phase2_factorial_2x2"
STAGE2E_DIR = ROOT / "runs" / "stage2e_g4_100m"
TICK1_DIR = ROOT / "runs" / "tick1_hammers_specialist"
DITTO52_BASELINE_PATH = TICK1_DIR / "unsealed_ditto52_baseline" / "summary.json"
TICK2_E1_COLAB_DIR = ROOT / "runs" / "tick2_e1_colab"
TICK2_E1_LOCAL_DIR = ROOT / "runs" / "tick2_e1_exploiter"
TICK2_SPEC_A_DIR = ROOT / "runs" / "tick2_specialist_a"
TICK2_SPEC_A_SESSION = "ditto-tick2-spec-a"
TICK2_STALE_AFTER_S = 900.0
PHASE1_DIR = ROOT / "runs" / "scratch_p1_pfsp_overnight_20261202"
PHASE0_DIR = ROOT / "runs" / "scratch_p0_32k_u200"
CACHE_DIR = ROOT / ".cache"

_DQUOTED_PATH_RE = re.compile(
    r'"(?:[A-Za-z]:[\\/]|\\\\|/)[^"\r\n]*"'
)
_SQUOTED_PATH_RE = re.compile(
    r"'(?:[A-Za-z]:[\\/]|\\\\|/)[^'\r\n]*'"
)
_BRACKET_PATH_RE = re.compile(
    r"\[(?:[A-Za-z]:[\\/]|\\\\|/)[^\]\r\n]*\]"
)
_PRIVATE_RE = re.compile(
    # Bare UNC paths can contain spaces. Consume through the next log delimiter.
    r"(?:\\\\[^\s\\/:\"'\])},]+[\\/][^\"'\])},\r\n]*|[A-Za-z]:[\\/]+86agent[\\/]+private[^\s\"'\])},]*|[A-Za-z]:[\\/]+Users[\\/]+[^\s\"'\])},]*|[A-Za-z]:[\\/]+Projects[\\/]+ditto[\\/]+|[A-Za-z]:[\\/]+[^\s\"'\])},]+|\.?cache[\\/]+[^\s\"'\])},]*|(?:(?<=^)|(?<=[\s=:\"'(,{\[]))/[A-Za-z0-9._-]+(?:[\\/][A-Za-z0-9._-]+)*[\\/]*|(?<![0-9a-fA-F])[0-9a-fA-F]{32,64}(?![0-9a-fA-F])|github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9_]+|Bearer\s+[A-Za-z0-9._-]+|nbh=[A-Za-z0-9_.-]+)",
    re.IGNORECASE,
)
_SAFE_OPP_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$")
_EMBEDDED_HEX_RE = re.compile(r"[0-9a-fA-F]{16,}")
_SPECIALIST_DIR_RE = re.compile(r"^tick([2-9]\d*)_specialist_([a-z0-9_]+)$")
_TICK2_RUN_RE = re.compile(r"^tick([2-9])_([a-z0-9_]+)$")
_NON_TRAINING_RE = re.compile(r"_(?:eval|promote|vet|probe|baseline|gate|scaling)")
_QUARANTINED_RE = re.compile(
    r"(?<![a-z0-9])(?:tick[2-9]_e2_mirror|e2_mirror)(?!_clean(?:_|\b))(?:_[a-z0-9_]+)?\b", re.I,
)
_LIVE_TICK2_STATUSES = ("training", "launching")
_SECRET_RE = re.compile(
    r"\b(?:[a-z_]*(?:sha(?:16|256)?|token|api[_-]?key|secret|password|session[_-]?hash|nbh)|user(?:name)?)"
    r"\s*[:=]\s*(?:\"[^\"\r\n]*\"|'[^'\r\n]*'|[^\s,;\])}]+)"
    r"|\b(?:sk-[A-Za-z0-9_-]{12,}|hf_[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9_-]+)\b",
    re.I,
)


def sanitize_trace_line(line: str) -> str:
    """Strip local filesystem/user paths (including quoted spaces, apostrophes & brackets), tokens, and hashes."""
    s = line.replace("\r", "").rstrip()
    if not s:
        return ""
    s = _SECRET_RE.sub("<redacted>", s)
    s = _DQUOTED_PATH_RE.sub('"<local>"', s)
    s = _SQUOTED_PATH_RE.sub("'<local>'", s)
    s = _BRACKET_PATH_RE.sub("[<local>]", s)
    def _repl(m: re.Match[str]) -> str:
        tok = m.group(0)
        low = tok.lower()
        if "86agent" in low:
            return "<private-runtime>"
        if "users\\" in low or "users/" in low:
            return "<local-bin>"
        if re.fullmatch(r"[a-z]:[\\/]projects[\\/]ditto[\\/]+", low):
            return ""
        if "nbh=" in low:
            return "nbh=<redacted>"
        if low.startswith(("ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "bearer")):
            return "<redacted>"
        if re.fullmatch(r"[0-9a-f]{32,64}", low):
            return "<sha-redacted>"
        return "<local>"
    s = _PRIVATE_RE.sub(_repl, s)
    return s[:280]


def _is_safe_opp_name(s: str) -> bool:
    return bool(
        _SAFE_OPP_NAME_RE.fullmatch(s) and not _EMBEDDED_HEX_RE.search(s)
        and not _QUARANTINED_RE.search(s) and sanitize_trace_line(s) == s
    )


def _assign_safe_opp_names(raw_names: list[Any]) -> list[str]:
    """Preserve safe public aliases first, then assign collision-free `opp_k` fallbacks to unsafe keys."""
    strs = [str(n).strip() for n in raw_names]
    reserved = {s for s in strs if _is_safe_opp_name(s)}
    used: set[str] = set()
    out: list[str] = []
    next_k = 1
    for s in strs:
        if _is_safe_opp_name(s) and s not in used:
            used.add(s)
            out.append(s)
        else:
            while f"opp_{next_k}" in reserved or f"opp_{next_k}" in used:
                next_k += 1
            alias = f"opp_{next_k}"
            next_k += 1
            used.add(alias)
            out.append(alias)
    return out


def _read_tail_sanitized(path: Path, max_lines: int = 120) -> list[str]:
    if not path.is_file():
        return []
    try:
        raw = path.read_bytes()
        if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
            txt = raw.decode("utf-16", errors="replace")
        else:
            txt = raw.decode("utf-8", errors="replace")
    except Exception:
        return []
    noise_prefixes = ("At ", "+ ", "CategoryInfo", "FullyQualifiedErrorId", "~~~~")
    out: list[str] = []
    for ln in txt.splitlines():
        st = ln.strip()
        if not st:
            continue
        if any(st.startswith(p) for p in noise_prefixes):
            continue
        if "NativeCommandError" in st or "RemoteException" in st:
            continue
        if _QUARANTINED_RE.search(ln):
            continue
        clean = sanitize_trace_line(ln)
        if clean:
            out.append(clean)
    return out[-max_lines:]


def _downsample(rows: list[dict], max_pts: int = 140) -> list[dict]:
    if len(rows) <= max_pts:
        return rows
    step = (len(rows) - 1) / float(max_pts - 1)
    idxs = sorted({int(round(i * step)) for i in range(max_pts - 1)} | {len(rows) - 1})
    return [rows[i] for i in idxs]


_PPO_LOG_RE = re.compile(
    r"\[ppo u(\d+)\]\s+dec=\s*([\d,]+)\s*\|\s*([\d.]+)\s+dec/s\s+\(col=\s*([\d.]+)s\s+opt=\s*([\d.]+)s\)\s*\|\s*"
    r"lr=([0-9.eE+-]+)\s+vf=([0-9.eE+-]+)\s+ent=([0-9.eE+-]+)\s+kl=([0-9.eE+-]+)\s+clip=([0-9.eE+-]+)\s+"
    r"pfsp=([^\s(]+)\(([^)]+)\)"
)
_CELL_LAUNCH_RE = re.compile(r"\[phase2\]\s+(M50|M25|S25|S50)\s+\(")


def _parse_remote_log_cells(log_path: Path) -> dict[str, list[dict]]:
    """Fallback parser for remote Colab cells (M50/M25) streamed into phase2_<session>.log."""
    out: dict[str, list[dict]] = {}
    if not log_path.is_file():
        return out
    cur_cell: str | None = None
    for ln in log_path.read_text(encoding="utf-8", errors="replace").splitlines():
        m_c = _CELL_LAUNCH_RE.search(ln)
        if m_c:
            cur_cell = m_c.group(1)
            continue
        if not cur_cell:
            continue
        m = _PPO_LOG_RE.search(ln)
        if not m:
            continue
        wr_s = m.group(12)
        wr_v = None if wr_s == "None" else round(float(wr_s), 3)
        out.setdefault(cur_cell, []).append({
            "u": int(m.group(1)),
            "dec": int(m.group(2).replace(",", "")),
            "dec_s": round(float(m.group(3)), 1),
            "col_s": round(float(m.group(4)), 2),
            "opt_s": round(float(m.group(5)), 2),
            "lr": round(float(m.group(6)), 7),
            "vf": round(float(m.group(7)), 4),
            "ent": round(float(m.group(8)), 4),
            "kl": round(float(m.group(9)), 5),
            "clip": round(float(m.group(10)), 4),
            "pfsp_opp": m.group(11),
            "pfsp_wr": wr_v,
        })
    return out


def _read_ppo_cell(
    cell_dir: Path,
    preset: str,
    pfsp_frac: float,
    target_u: int = 700,
    fallback_rows: list[dict] | None = None,
) -> dict[str, Any]:
    ppo_path = cell_dir / "ppo_log.jsonl"
    by_u: dict[int, dict] = {}
    raw_tail: list[dict] = []
    if ppo_path.is_file():
        for ln in ppo_path.read_text(encoding="utf-8", errors="replace").splitlines():
            ln = ln.strip()
            if not ln:
                continue
            try:
                r = json.loads(ln)
                u = int(r["update"])
                pt = {
                    "u": u,
                    "dec": int(r.get("total_decisions") or 0),
                    "dec_s": round(float(r["dec_per_s"]), 1) if r.get("dec_per_s") is not None else None,
                    "col_s": round(float(r["collect_s"]), 2) if r.get("collect_s") is not None else None,
                    "opt_s": round(float(r["opt_s"]), 2) if r.get("opt_s") is not None else None,
                    "lr": round(float(r["lr"]), 7) if r.get("lr") is not None else None,
                    "vf": round(float(r["vf_loss"]), 4) if r.get("vf_loss") is not None else None,
                    "ent": round(float(r["entropy"]), 4) if r.get("entropy") is not None else None,
                    "kl": round(float(r["approx_kl"]), 5) if r.get("approx_kl") is not None else None,
                    "clip": round(float(r["clip_frac"]), 4) if r.get("clip_frac") is not None else None,
                    "pfsp_opp": r.get("pfsp_opp"),
                    "pfsp_wr": round(float(r["pfsp_wr"]), 3) if r.get("pfsp_wr") is not None else None,
                }
                by_u[u] = pt
                raw_tail.append(pt)
            except Exception:
                continue
    elif fallback_rows:
        for pt in fallback_rows:
            by_u[int(pt["u"])] = pt
            raw_tail.append(pt)

    ordered = [by_u[k] for k in sorted(by_u)]
    final_exists = (cell_dir / "ditto_ppo_final.pt").is_file() or (cell_dir / f"ditto_ppo_u{target_u:04d}.pt").is_file()
    if (final_exists and ordered and ordered[-1]["u"] >= target_u) or (ordered and ordered[-1]["u"] >= target_u and fallback_rows):
        status = "done"
    elif ordered:
        status = "training"
    else:
        status = "queued"

    return {
        "cell": cell_dir.name,
        "preset": preset,
        "params": "3.2M" if preset == "med" else "1.3M",
        "pfsp_frac": pfsp_frac,
        "host": "Colab" if preset == "med" else "Local RTX 3080",
        "status": status,
        "updates": ordered[-1]["u"] if ordered else 0,
        "target_updates": target_u,
        "total_decisions": ordered[-1]["dec"] if ordered else 0,
        "target_decisions": target_u * 32768,
        "latest": ordered[-1] if ordered else None,
        "series": _downsample(ordered, 140),
        "raw_recent": raw_tail[-25:],
    }


def _query_tasks() -> list[dict[str, str]]:
    names = [
        "DittoTick[2-9]*",
        "DittoStage2BWatchdog_*",
        "DittoUnifiedPublisher",
    ]
    ps = (
        "$names = @(" + ",".join(f"'{n}'" for n in names) + "); "
        "Get-ScheduledTask -TaskName $names -ErrorAction SilentlyContinue | "
        "Select-Object @{n='name';e={$_.TaskName}}, @{n='state';e={$_.State.ToString()}} | "
        "ConvertTo-Json -Compress"
    )
    try:
        r = subprocess.run(
            ["powershell.exe", "-NoProfile", "-Command", ps],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=10,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        txt = (r.stdout or "").strip()
        if not txt:
            return []
        parsed = json.loads(txt)
        return [
            t for t in (parsed if isinstance(parsed, list) else [parsed])
            if isinstance(t, dict) and re.fullmatch(
                r"Ditto(?:Tick[2-9][\w-]+|Stage2BWatchdog_[\w-]+|UnifiedPublisher)", t.get("name", ""),
            )
        ]
    except Exception:
        return []


def _query_gpu() -> dict[str, Any] | None:
    try:
        r = subprocess.run(
            [
                "nvidia-smi",
                "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=8,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        line = (r.stdout or "").strip().splitlines()[0]
        parts = [p.strip() for p in line.split(",")]
        return {
            "name": parts[0],
            "util_pct": float(parts[1]),
            "mem_used_mb": float(parts[2]),
            "mem_total_mb": float(parts[3]),
            "temp_c": float(parts[4]),
            "power_w": float(parts[5]),
        }
    except Exception:
        return None


def _summarize_brier_entry(cal: dict[str, Any]) -> dict[str, Any]:
    phase_sums: dict[str, list[float]] = {}
    for row in cal.get("reliability") or []:
        ph = row["phase"]
        n = float(row["decisions"])
        cur = phase_sums.setdefault(ph, [0.0, 0.0, 0.0])
        cur[0] += n
        cur[1] += n * float(row["predicted"])
        cur[2] += n * float(row["observed"])
    biases = {
        ph: round((v[1] - v[2]) / max(1.0, v[0]), 4)
        for ph, v in phase_sums.items()
    }
    return {
        "brier": round(float(cal["brier"]), 4),
        "constant_brier": round(float(cal.get("constant_brier", 0.25)), 4),
        "scored_games": int(cal.get("scored_games", 0)),
        "censored": int(cal.get("censored", 0)),
        "phase_bias": biases,
        "max_abs_bias": round(max((abs(x) for x in biases.values()), default=0.0), 4),
    }


def _compact_match(v: dict[str, Any]) -> dict[str, Any]:
    return {
        "wr": round(float(v["half_credit_score"]), 4),
        "ci95": [round(float(x), 4) for x in v["paired_95_ci"]],
        "elo": round(float(v["elo_delta"]), 1),
        "elo_ci95": [round(float(x), 1) for x in v["elo_95_ci"]],
        "wins": int(v["wins"]),
        "losses": int(v["losses"]),
        "draws": int(v.get("draws", 0)),
        "games": int(v.get("games", int(v["wins"]) + int(v["losses"]) + int(v.get("draws", 0)))),
        "censored": int(v.get("censored", 0)),
    }


def _fit_bt_elo(h2h: dict[str, dict[str, Any]], anchor: str = "S25") -> dict[str, float]:
    """Pooled Bradley-Terry MLE (anchored at `anchor = 0.0`) from completed pairwise H2H results."""
    import math

    players = sorted({p for k in h2h for p in k.split("_vs_")})
    if len(players) < 2:
        return {}
    if anchor not in players:
        anchor = players[0]
    w_tot: dict[str, float] = {p: 0.0 for p in players}
    n_pair: dict[tuple[str, str], float] = {}
    for k, v in h2h.items():
        a, b = k.split("_vs_")
        w = float(v["wins"]) + 0.5 * float(v.get("draws", 0))
        l = float(v["losses"]) + 0.5 * float(v.get("draws", 0))
        n = w + l
        if n <= 0:
            continue
        w_tot[a] += w
        w_tot[b] += l
        n_pair[(a, b)] = n_pair.get((a, b), 0.0) + n
        n_pair[(b, a)] = n_pair.get((b, a), 0.0) + n
    strength = {p: 1.0 for p in players}
    for _ in range(300):
        nxt = {}
        for p in players:
            denom = sum(
                n_pair[(p, q)] / (strength[p] + strength[q])
                for q in players
                if q != p and (p, q) in n_pair
            )
            nxt[p] = (w_tot[p] / denom) if denom > 0 and w_tot[p] > 0 else strength[p]
        scale = nxt[anchor] or 1.0
        strength = {p: nxt[p] / scale for p in players}
    return {p: round(400.0 * math.log10(strength[p]), 1) for p in players}


def _load_phase2_summary() -> dict[str, Any] | None:
    """Load complete Phase 2 summary.json if present, else aggregate completed eval_cache/*.json panels."""
    full_path = PHASE2_DIR / "summary.json"
    if full_path.is_file():
        try:
            raw = json.loads(full_path.read_text(encoding="utf-8"))
            h2h_src = raw.get("h2h") or raw.get("h2h_512c") or {}
            prog_src = raw.get("prog") or raw.get("prog_256c") or {}
            h2h = {k: _compact_match(v) for k, v in h2h_src.items()}
            prog = {
                arm: {pk: _compact_match(pv) for pk, pv in pd.items()}
                for arm, pd in prog_src.items()
            }
            brier = {arm: _summarize_brier_entry(v) for arm, v in (raw.get("value_calibration") or {}).items()}
            raw_bt = raw.get("bradley_terry_elo") or raw.get("bt_elo")
            if isinstance(raw_bt, dict) and "S25" in raw_bt:
                anchor_val = float(raw_bt["S25"])
                bt = {k: round(float(v) - anchor_val, 1) for k, v in raw_bt.items()}
            else:
                bt = _fit_bt_elo(h2h, anchor="S25")
            fc = raw.get("factorial_contrasts") or {}
            inter = raw.get("interaction_contrast") or raw.get("interaction")
            if inter is None and "capacity_x_pfsp_interaction_elo" in fc:
                inter = round(float(fc["capacity_x_pfsp_interaction_elo"]), 2)
            return {
                "partial": False,
                "panels_done": len(h2h) + sum(len(d) for d in prog.values()) + len(brier),
                "panels_total": 22,
                "bt_elo": bt,
                "interaction": inter,
                "factorial_contrasts": fc,
                "h2h_512c": h2h,
                "prog_256c": prog,
                "brier": brier,
            }
        except Exception:
            pass

    cache_dir = PHASE2_DIR / "eval_cache"
    if not cache_dir.is_dir():
        return None
    h2h: dict[str, dict[str, Any]] = {}
    prog: dict[str, dict[str, dict[str, Any]]] = {}
    brier: dict[str, dict[str, Any]] = {}
    for p in sorted(cache_dir.glob("*.json")):
        try:
            d = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            continue
        stem = p.stem
        if stem.startswith("h2h512_"):
            h2h[stem[len("h2h512_"):]] = _compact_match(d)
        elif stem.startswith("prog256_"):
            rest = stem[len("prog256_"):]
            arm, _, pair = rest.partition("_")
            if arm and pair:
                prog.setdefault(arm, {})[pair] = _compact_match(d)
        elif stem.startswith("brier256_"):
            brier[stem[len("brier256_"):]] = _summarize_brier_entry(d)
    panels_done = len(h2h) + sum(len(d) for d in prog.values()) + len(brier)
    if panels_done == 0:
        return None
    pending_cells = [c for c in ("M50", "M25", "S25", "S50") if c not in brier]
    return {
        "partial": panels_done < 22,
        "panels_done": panels_done,
        "panels_total": 22,
        "pending_cells": pending_cells,
        "bt_elo": _fit_bt_elo(h2h, anchor="S25"),
        "interaction": None,
        "h2h_512c": h2h,
        "prog_256c": prog,
        "brier": brier,
    }


def _load_phase1_receipts() -> dict[str, Any] | None:
    p = PHASE1_DIR / "summary.json"
    if not p.is_file():
        return None
    try:
        s = json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return None

    brier_summary = {
        arm: _summarize_brier_entry(cal)
        for arm, cal in (s.get("value_calibration") or {}).items()
    }

    return {
        "issue": 37,
        "experiment": s.get("experiment"),
        "h2h_512c": {
            k: {
                "wr": round(float(v["half_credit_score"]), 4),
                "ci95": [round(float(x), 4) for x in v["paired_95_ci"]],
                "elo": round(float(v["elo_delta"]), 1),
                "elo_ci95": [round(float(x), 1) for x in v["elo_95_ci"]],
                "wins": int(v["wins"]),
                "losses": int(v["losses"]),
                "censored": int(v["censored"]),
            }
            for k, v in (s.get("h2h_512c") or {}).items()
        },
        "prog_256c": {
            arm: {
                pk: {
                    "wr": round(float(pv["half_credit_score"]), 4),
                    "ci95": [round(float(x), 4) for x in pv["paired_95_ci"]],
                    "elo": round(float(pv["elo_delta"]), 1),
                    "elo_ci95": [round(float(x), 1) for x in pv["elo_95_ci"]],
                    "censored": int(pv["censored"]),
                }
                for pk, pv in pd.items()
            }
            for arm, pd in (s.get("prog_256c") or {}).items()
        },
        "brier": brier_summary,
    }


# ----------------------------------------------------------------------------------------------
# Tick 2 telemetry: E1 exploiter gates, unsealed Ditto 5.2 yardstick, live Specialist-A run.
# Every reader returns plain allowlisted fields passed through `_scrub` (zero paths/tokens/hashes).
# ----------------------------------------------------------------------------------------------

_TICK2_PPO_RE = re.compile(
    r"\[ppo u(?P<u>\d+)\]\s+dec=\s*(?P<dec>[\d,]+)\s*\|\s*(?P<dec_s>[\d.]+)\s+dec/s\s+"
    r"\(col=\s*(?P<col>[\d.]+)s\s+opt=\s*(?P<opt>[\d.]+)s\)\s*\|\s*"
    r"lr=(?P<lr>[0-9.eE+-]+)\s+vf=(?P<vf>[0-9.eE+-]+)\s+ent=(?P<ent>[0-9.eE+-]+)\s+"
    r"kl=(?P<kl>[0-9.eE+-]+)\s+clip=(?P<clip>[0-9.eE+-]+)"
    r"(?:\s+pfsp=(?P<opp>[^\s(]+)\((?P<wr>[^)]*)\))?"
    r"(?:\s+anc=(?P<anc>[0-9.eE+-]+|None))?"
)
_TICK2_ROW_KEYS = (
    "update", "total_decisions", "elapsed_s", "dec_per_s", "col_s", "opt_s", "lr", "pg_loss",
    "vf_loss", "entropy", "approx_kl", "clip_frac", "early_stop", "pfsp_opp", "pfsp_wr", "anchor_wr",
    "cohort_finished_games", "cohort_censored_games", "unfinished_trajectories",
    "wrong_role_transitions", "learner_seat0_frac",
)
# Per-opponent `frozen_pool_stats` allowlist: published key -> accepted ppo_log.jsonl source keys.
_PER_OPP_KEYS = {
    "starts": ("starts",),
    "games": ("games",),
    "decided": ("decided", "decided_games"),
    "censored": ("censored", "censored_games"),
    "wins": ("decided_wins", "wins"),
    "score_sum": ("score_sum",),
    "wr": ("wr",),
    "harvested_dec": ("harvested_dec", "harvested_learner_decisions"),
}
_PER_OPP_MAX = 16
_TICK2_META_KEYS = (
    "session", "run_dir_name", "run_name", "role", "issue", "target_deck", "gpu", "target_updates",
    "games", "rollout_decisions", "ppo_epochs", "microbatch", "grad_accum", "lr", "lr_min", "ent_coef",
    "gae_lambda", "frozen_opponent_greedy", "base_seed", "alloc_start_epoch", "cu_before", "rate_per_vm",
    "cu_cap", "max_minutes",
    "host", "backend", "compile_fast", "learner_stratum",
)
_TICK2_STATUS_KEYS = (
    "updated_at", "phase", "experiment", "role", "issue", "target_deck", "current_update", "update",
    "target_updates", "total_decisions", "retries", "rc", "wall_seconds", "ent_coef", "frozen_opponent_greedy",
)
_TERMINAL_OK = ("done", "complete", "completed")
_TERMINAL_FAIL = ("failed", "error", "aborted")


def _scrub(obj: Any) -> Any:
    """Recursively pass every string (including dict keys) through `sanitize_trace_line`."""
    if isinstance(obj, str):
        return sanitize_trace_line(obj)
    if isinstance(obj, dict):
        return {sanitize_trace_line(str(k)): _scrub(v) for k, v in obj.items()}
    if isinstance(obj, (list, tuple)):
        return [_scrub(v) for v in obj]
    return obj


def _read_json_dict(path: Path) -> dict[str, Any] | None:
    if not path.is_file():
        return None
    try:
        obj = json.loads(path.read_text(encoding="utf-8-sig"))
    except Exception:
        return None
    return obj if isinstance(obj, dict) else None


def _find_run_json(
    run_dir: Path,
    prefix: str,
    session: str | None = None,
    *,
    strict_session: bool = False,
    allow_unscoped_fallback: bool = True,
    min_mtime: float | None = None,
) -> dict[str, Any] | None:
    """`<prefix>_<session>.json`, else (unless strict_session) newest `<prefix>_*.json`, else `<prefix>.json`."""
    cands: list[tuple[Path, bool]] = []
    if session:
        cands.append((run_dir / f"{prefix}_{session}.json", True))
    if not strict_session and run_dir.is_dir():
        try:
            for p in sorted(run_dir.glob(f"{prefix}_*.json"), key=lambda p: p.stat().st_mtime, reverse=True):
                cands.append((p, False))
        except OSError:
            pass
    if allow_unscoped_fallback:
        cands.append((run_dir / f"{prefix}.json", False))
    for c, is_exact_session in cands:
        if not c.is_file():
            continue
        if min_mtime is not None:
            try:
                if c.stat().st_mtime < min_mtime:
                    continue
            except OSError:
                continue
        d = _read_json_dict(c)
        if d is not None:
            return d
    return None


def _allow(obj: dict[str, Any] | None, keys: tuple[str, ...]) -> dict[str, Any] | None:
    if not isinstance(obj, dict):
        return None
    return {k: obj[k] for k in keys if k in obj}


def _num(s: str | None) -> float | None:
    if s is None or s == "None":
        return None
    try:
        return float(s)
    except ValueError:
        return None


def parse_tick2_ppo_line(line: str) -> dict[str, Any] | None:
    """Parse one `[ppo uNNNN] dec=... | ... anc=...` line into canonical ppo_log.jsonl keys."""
    m = _TICK2_PPO_RE.search(line)
    if not m:
        return None
    try:
        return {
            "update": int(m["u"]),
            "total_decisions": int(m["dec"].replace(",", "")),
            "dec_per_s": float(m["dec_s"]),
            "col_s": float(m["col"]),
            "opt_s": float(m["opt"]),
            "lr": float(m["lr"]),
            "vf_loss": float(m["vf"]),
            "entropy": float(m["ent"]),
            "approx_kl": float(m["kl"]),
            "clip_frac": float(m["clip"]),
            "pfsp_opp": m["opp"],
            "pfsp_wr": _num(m["wr"]),
            "anchor_wr": _num(m["anc"]),
        }
    except (TypeError, ValueError):
        return None


def _sanitize_frozen_pool_stats(raw: Any) -> dict[str, dict[str, float | int | None]] | None:
    """Allowlisted numeric per-opponent stats; opponent names restricted to safe public aliases."""
    if not isinstance(raw, dict):
        return None
    items = [
        (n, s) for n, s in raw.items() if isinstance(s, dict) and not _QUARANTINED_RE.search(n)
    ][:_PER_OPP_MAX]
    if not items:
        return None
    clean_names = _assign_safe_opp_names([n for n, _ in items])
    out: dict[str, dict[str, float | int | None]] = {}
    for clean_name, (_raw_name, stats) in zip(clean_names, items):
        row: dict[str, float | int | None] = {}
        for key, sources in _PER_OPP_KEYS.items():
            val = next((stats[src] for src in sources if src in stats), None)
            if isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(float(val)):
                row[key] = val
            elif key == "wr" and val is None and any(src in stats for src in sources):
                row[key] = None
        if row:
            out[clean_name] = row
    return out or None


def _dedupe_rows(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    by_u: dict[int, dict[str, Any]] = {}
    for r in rows:
        by_u[int(r["update"])] = r  # last attempt wins after a native-abort resume
    return [by_u[k] for k in sorted(by_u)]


def _decode_text(path: Path) -> str:
    raw = path.read_bytes()
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        return raw.decode("utf-16", errors="replace")
    return raw.decode("utf-8", errors="replace")


def _tick2_log_rows(log_path: Path | None) -> list[dict[str, Any]]:
    if log_path is None or not log_path.is_file():
        return []
    try:
        txt = _decode_text(log_path)
    except OSError:
        return []
    lines = (ln for ln in txt.splitlines() if not _QUARANTINED_RE.search(ln))
    return _dedupe_rows([r for r in (parse_tick2_ppo_line(ln) for ln in lines) if r])


def _tick2_jsonl_rows(path: Path) -> list[dict[str, Any]]:
    if not path.is_file():
        return []
    out: list[dict[str, Any]] = []
    try:
        lines = _decode_text(path).splitlines()
    except OSError:
        return []
    for ln in lines:
        ln = ln.strip()
        if not ln or _QUARANTINED_RE.search(ln):
            continue
        try:
            r = json.loads(ln)
            if not isinstance(r, dict) or r.get("update") is None:
                continue
            if r.get("col_s") is None and r.get("collect_s") is not None:
                r["col_s"] = r["collect_s"]
            row = {k: r[k] for k in _TICK2_ROW_KEYS if k in r}
            per_opp = _sanitize_frozen_pool_stats(r.get("frozen_pool_stats"))
            if per_opp:
                row["per_opp"] = per_opp
            row["update"] = int(row["update"])
            row["total_decisions"] = int(row.get("total_decisions") or 0)
            out.append(row)
        except (ValueError, TypeError):
            continue
    return _dedupe_rows(out)


def _tick2_log_path(
    run_dir: Path,
    session: str | None,
    *,
    strict_session: bool = False,
    allow_unscoped_fallback: bool = True,
    min_mtime: float | None = None,
) -> Path | None:
    def _fresh(p: Path) -> bool:
        if not p.is_file():
            return False
        if min_mtime is not None:
            try:
                if p.stat().st_mtime < min_mtime:
                    return False
            except OSError:
                return False
        return True

    if session and _fresh(run_dir / f"stage2b_{session}.log"):
        return run_dir / f"stage2b_{session}.log"
    if not strict_session and run_dir.is_dir():
        try:
            cands = sorted(run_dir.glob("stage2b_*.log"), key=lambda p: p.stat().st_mtime, reverse=True)
        except OSError:
            cands = []
        for c in cands:
            if _fresh(c):
                return c
    if allow_unscoped_fallback:
        for name in ("stage2b.log", "run.log"):
            p = run_dir / name
            if _fresh(p):
                return p
    return None


def _tick2_jsonl_path(
    run_dir: Path,
    session: str | None,
    *,
    launch_id: int | str | None = None,
    allow_unscoped_fallback: bool = True,
    min_mtime: float | None = None,
) -> Path | None:
    def _fresh(p: Path, *, check_mtime: bool = True) -> bool:
        if not p.is_file():
            return False
        if check_mtime and min_mtime is not None:
            try:
                if p.stat().st_mtime < min_mtime:
                    return False
            except OSError:
                return False
        return True

    if session and launch_id:
        launch_scoped = run_dir / f"ppo_log_{session}_{launch_id}.jsonl"
        if _fresh(launch_scoped, check_mtime=False):
            return launch_scoped
    if session:
        scoped = run_dir / f"ppo_log_{session}.jsonl"
        if _fresh(scoped, check_mtime=True):
            return scoped
    if allow_unscoped_fallback:
        unscoped = run_dir / "M50" / "ppo_log.jsonl"
        if _fresh(unscoped, check_mtime=True):
            return unscoped
    return None


def load_tick2_ppo_rows(
    run_dir: Path,
    session: str | None = None,
    *,
    launch_id: int | str | None = None,
    strict_session: bool = False,
    allow_unscoped_fallback: bool = True,
    min_mtime: float | None = None,
) -> tuple[list[dict[str, Any]], str]:
    """Merge launch/session-scoped (or eligible) `ppo_log.jsonl` and live text log by update (retaining per_opp)."""
    jsonl_path = _tick2_jsonl_path(
        run_dir, session, launch_id=launch_id, allow_unscoped_fallback=allow_unscoped_fallback, min_mtime=min_mtime
    )
    jsonl = _tick2_jsonl_rows(jsonl_path) if jsonl_path is not None else []
    log_rows = _tick2_log_rows(
        _tick2_log_path(
            run_dir, session, strict_session=strict_session,
            allow_unscoped_fallback=allow_unscoped_fallback, min_mtime=min_mtime,
        )
    )
    if not jsonl and not log_rows:
        return [], "none"
    if jsonl and not log_rows:
        return jsonl, "ppo_log.jsonl"
    if log_rows and not jsonl:
        return log_rows, "stage2b log"
    if jsonl[-1]["update"] >= log_rows[-1]["update"]:
        return jsonl, "ppo_log.jsonl"
    # Text log is ahead of JSONL: merge JSONL rows by update so earlier per_opp telemetry is retained.
    by_u: dict[int, dict[str, Any]] = {int(r["update"]): dict(r) for r in log_rows}
    for jr in jsonl:
        u = int(jr["update"])
        if u in by_u:
            merged = dict(by_u[u])
            merged.update(jr)
            by_u[u] = merged
        else:
            by_u[u] = dict(jr)
    return [by_u[u] for u in sorted(by_u)], "stage2b log"


def tick2_sync_mtime(
    run_dir: Path,
    session: str | None = None,
    *,
    launch_id: int | str | None = None,
    strict_session: bool = False,
    allow_unscoped_fallback: bool = True,
    min_mtime: float | None = None,
) -> float | None:
    """Newest mtime across watchdog-synced Tick 2 files (None when nothing is synced yet)."""
    paths: list[tuple[Path, bool]] = []
    jp = _tick2_jsonl_path(
        run_dir, session, launch_id=launch_id, allow_unscoped_fallback=allow_unscoped_fallback, min_mtime=min_mtime
    )
    if jp is not None:
        paths.append((jp, False))
    lp = _tick2_log_path(
        run_dir, session, strict_session=strict_session,
        allow_unscoped_fallback=allow_unscoped_fallback, min_mtime=min_mtime,
    )
    if lp is not None:
        paths.append((lp, False))
    if session:
        paths += [
            (run_dir / f"status_{session}.json", True),
            (run_dir / f"launch_meta_{session}.json", False),
        ]
    if allow_unscoped_fallback:
        paths.extend((run_dir / name, True) for name in ("status.json", "launch_meta.json", "run_provenance.json"))
    best = None
    for p, check_min in paths:
        try:
            if p.is_file():
                mt = p.stat().st_mtime
                if check_min and min_mtime is not None and mt < min_mtime:
                    continue
                best = mt if best is None else max(best, mt)
        except OSError:
            continue
    return best


def _compact_ppo(r: dict[str, Any]) -> dict[str, Any]:
    def _rd(k: str, nd: int) -> float | None:
        v = r.get(k)
        return round(float(v), nd) if v is not None else None
    out = {
        "u": int(r["update"]),
        "dec": int(r.get("total_decisions") or 0),
        "dec_s": _rd("dec_per_s", 1),
        "col_s": _rd("col_s", 2),
        "opt_s": _rd("opt_s", 2),
        "lr": _rd("lr", 9),
        "vf": _rd("vf_loss", 4),
        "ent": _rd("entropy", 4),
        "kl": _rd("approx_kl", 5),
        "clip": _rd("clip_frac", 4),
        "pfsp_opp": r.get("pfsp_opp"),
        "pfsp_wr": _rd("pfsp_wr", 3),
        "anc": _rd("anchor_wr", 4),
    }
    if isinstance(r.get("per_opp"), dict) and r["per_opp"]:
        out["per_opp"] = r["per_opp"]
    return out


def _pp(x: Any) -> float | None:
    return round(100.0 * float(x), 2) if isinstance(x, (int, float)) else None


def _pp_ci(ci: Any) -> list[float] | None:
    if isinstance(ci, (list, tuple)) and len(ci) == 2 and all(isinstance(v, (int, float)) for v in ci):
        return [round(100.0 * float(ci[0]), 2), round(100.0 * float(ci[1]), 2)]
    return None


def _r4(x: Any) -> float | None:
    return round(float(x), 4) if isinstance(x, (int, float)) else None


def _ci4(ci: Any) -> list[float] | None:
    if isinstance(ci, (list, tuple)) and len(ci) == 2 and all(isinstance(v, (int, float)) for v in ci):
        return [round(float(ci[0]), 4), round(float(ci[1]), 4)]
    return None


def load_tick2_e1_gate(run_dir: Path, *, gate_id: str, label: str, host: str) -> dict[str, Any] | None:
    """Phase 1 E1 exploiter: training receipt + paired E1-vs-parent(u1100) 1024c gate summary."""
    summ = _read_json_dict(run_dir / "e1_gate_1024c" / "e1_gate_summary.json")
    train = _find_run_json(run_dir, "status") or _read_json_dict(run_dir / "train_summary.json")
    if summ is None and train is None:
        return None
    gate = None
    if summ is not None:
        gate = {
            "panel": "e1_gate_1024c",
            "estimand": "parent_u80_field_wr - u80_field_wr (paired seat-swapped clusters; + = E1 beats tick1 u80 harder than parent u1100)",
            "completed_utc": summ.get("completed_utc"),
            "wall_seconds": summ.get("wall_seconds"),
            "gate_pass": summ.get("gate_pass"),
            "paired_parent_gate_pass": summ.get("paired_parent_gate_pass"),
            "futility_stop": summ.get("futility_stop"),
            "raw_u80_under_45": summ.get("raw_u80_under_45"),
            "min_parent_gain_pp": summ.get("min_parent_gain_pp"),
            "e1_field_gain_pp": _pp(summ.get("e1_field_gain")),
            "e1_field_gain_ci95_pp": _pp_ci(summ.get("e1_field_gain_95_ci")),
            "worst_case_e1_field_gain_pp": _pp(summ.get("worst_case_e1_field_gain")),
            "worst_case_e1_field_gain_ci95_pp": _pp_ci(summ.get("worst_case_e1_field_gain_95_ci")),
            "u80_field_wr": _r4(summ.get("u80_field_wr")),
            "u80_field_wr_ci95": _ci4(summ.get("u80_field_wr_95_ci")),
            "parent_u80_field_wr": _r4(summ.get("parent_u80_field_wr")),
            "parent_u80_field_wr_ci95": _ci4(summ.get("parent_u80_field_wr_95_ci")),
            "u80_mirror_wr": _r4(summ.get("u80_mirror_wr")),
            "u80_mirror_wr_ci95": _ci4(summ.get("u80_mirror_wr_95_ci")),
            "parent_u80_mirror_wr": _r4(summ.get("parent_u80_mirror_wr")),
            "parent_u80_mirror_wr_ci95": _ci4(summ.get("parent_u80_mirror_wr_95_ci")),
            "censored": {
                "u80_field": summ.get("u80_field_censored_games"),
                "parent_u80_field": summ.get("parent_u80_field_censored_games"),
            },
            "aborts": {
                k: summ.get(f"{k}_aborts")
                for k in ("u80_field", "u80_mirror", "parent_u80_field", "parent_u80_mirror")
            },
        }
    if gate is not None:
        dm = summ.get("direct_mirror") if isinstance(summ.get("direct_mirror"), dict) else {}
        pm = ((summ.get("paired_parent_contrast") or {}).get("direct_mirror") or {}) if isinstance(summ.get("paired_parent_contrast"), dict) else {}
        u80_m_ci = _ci4(summ.get("u80_mirror_wr_95_ci"))
        gate["e1_field_wr"] = _r4(summ.get("e1_field_wr"))
        gate["e1_field_wr_ci95"] = _ci4(summ.get("e1_field_wr_95_ci"))
        # E1's own mirror win rate (half-credit complement of the u80 pilot's score in the same games)
        e1_m = dm.get("opp_winrate") if isinstance(dm.get("opp_winrate"), (int, float)) else (
            1.0 - float(summ["u80_mirror_wr"]) if isinstance(summ.get("u80_mirror_wr"), (int, float)) else None
        )
        gate["e1_mirror_wr"] = _r4(e1_m)
        gate["e1_mirror_wr_ci95"] = [round(1.0 - u80_m_ci[1], 4), round(1.0 - u80_m_ci[0], 4)] if u80_m_ci else None
        gate["e1_mirror_gain_pp"] = _pp(pm.get("e1_mirror_gain"))
        gate["e1_mirror_gain_ci95_pp"] = _pp_ci(pm.get("e1_mirror_gain_95_ci"))
        gate["parent_label"] = "stage2e_u1100"
    phase = str((train or {}).get("phase") or "")
    status = "gated" if gate is not None else (phase or ("trained" if train else "unknown"))
    return _scrub({
        "id": gate_id,
        "label": label,
        "host": host,
        "status": status,
        "gate": gate,
        "train": {
            k: (train or {}).get(k)
            for k in ("experiment", "role", "target_deck", "phase", "update", "total_decisions", "wall_seconds", "retries")
        } if train else None,
    })


def load_tick2_e1_gates() -> dict[str, Any]:
    return {
        "colab": load_tick2_e1_gate(TICK2_E1_COLAB_DIR, gate_id="E1_colab", label="E1 · colab L4 exploiter (u80)", host="Colab L4"),
        "local": load_tick2_e1_gate(TICK2_E1_LOCAL_DIR, gate_id="E1_local", label="E1 · local 3080 exploiter (u160)", host="Local RTX 3080"),
    }


def load_unsealed_ditto52_yardstick(path: Path | None = None) -> dict[str, Any] | None:
    """Permanent unsealed Ditto 5.2 baseline: eval-only yardstick, never a training opponent."""
    s = _read_json_dict(path or DITTO52_BASELINE_PATH)
    if s is None:
        return None
    panels: dict[str, Any] = {}
    dm = s.get("direct_mirror_512c")
    if isinstance(dm, dict):
        panels["direct_mirror_512c"] = {
            "deck": dm.get("deck"),
            "clusters": dm.get("clusters"),
            "games": dm.get("games"),
            "u80_wr": _r4(dm.get("u80_winrate")),
            "u80_wr_ci95": _ci4(dm.get("u80_winrate_95_ci")),
            "u80_minus_50_pp": _pp(dm.get("u80_minus_50pp")),
            "u80_minus_50_ci95_pp": _pp_ci(dm.get("u80_minus_50pp_95_ci")),
            "sim_elo": dm.get("sim_elo_u80_minus_ditto52"),
            "censored": dm.get("censored_games"),
            "aborts": dm.get("native_aborts"),
        }
    for key in ("field_70_30_vs_ditto52_512c", "field_70_30_vs_u900_1024c", "heldout_26_vs_u900_512c"):
        p = s.get(key)
        if not isinstance(p, dict):
            continue
        panels[key] = {
            "reference_pilot": p.get("opponent"),
            "clusters": p.get("clusters"),
            "games_per_pilot": p.get("games_per_pilot"),
            "primary_scheme": p.get("primary_scheme"),
            "u80_mean_score": _r4(p.get("u80_mean_score")),
            "reference_mean_score": _r4(p.get("ditto52_mean_score")),
            "delta_pp": _pp(p.get("primary_delta_u80_minus_ditto52")),
            "delta_ci95_pp": _pp_ci(p.get("primary_95_ci")),
            "worst_case_delta_pp": _pp(p.get("worst_case_delta")),
            "worst_case_ci95_pp": _pp_ci(p.get("worst_case_95_ci")),
            "unweighted_delta_pp": _pp(p.get("unweighted_delta")),
            "sim_elo": p.get("sim_elo_delta"),
            "censored": p.get("censored"),
            "aborts": p.get("native_aborts"),
        }
    energy: dict[str, Any] = {}
    for key, collector in (("energy_probe_u80_collector_160g", "u80"), ("energy_probe_ditto52_collector_160g", "ditto52")):
        e = s.get(key)
        dup = ((e or {}).get("by_kind") or {}).get("duplicate_type") if isinstance(e, dict) else None
        if not isinstance(dup, dict):
            continue
        models = dup.get("models") or {}
        delta = dup.get("paired_delta_greedy_inf") or {}
        energy[collector] = {
            "kind": "duplicate_type",
            "games": e.get("games"),
            "n_obs": dup.get("n_obs"),
            "n_games": dup.get("n_games"),
            "u80_greedy_inferior": _r4((models.get("tick1_u80") or {}).get("mean_greedy_inf")),
            "ditto52_greedy_inferior": _r4((models.get("ditto52") or {}).get("mean_greedy_inf")),
            "u80_greedy_cond_err": _r4((models.get("tick1_u80") or {}).get("greedy_cond_err")),
            "ditto52_greedy_cond_err": _r4((models.get("ditto52") or {}).get("greedy_cond_err")),
            "delta_greedy_inferior_pp": _pp(delta.get("mean")),
            "delta_greedy_inferior_ci95_pp": _pp_ci(delta.get("ci95")),
        }
    if energy:
        panels["energy_probe_dup"] = energy
    return _scrub({
        "role": "eval-only yardstick (unsealed ditto 5.2; never a training opponent)",
        "eval_only": bool(s.get("evaluation_only_zero_training_contamination")),
        "unsealed_by_user": bool(s.get("ditto52_unsealed_by_user")),
        "completed_utc": s.get("completed_utc"),
        "wall_seconds": s.get("wall_seconds"),
        "panels": panels,
    })


def discover_active_specialist_run(runs_dir: Path | None = None) -> tuple[Path, str | None]:
    """Select the newest active `tick[2-9]_specialist_*` run dir (by launch epoch / file mtime)."""
    base = runs_dir if runs_dir is not None else TICK2_SPEC_A_DIR.parent
    best: tuple[float, Path, str | None] | None = None
    if base.is_dir():
        for cand in sorted(base.iterdir()):
            if not cand.is_dir() or not _SPECIALIST_DIR_RE.fullmatch(cand.name):
                continue
            if cand.name.endswith("_eval"):
                continue
            # Pick newest launch_meta inside cand by alloc_start_epoch (then mtime).
            best_lm: tuple[float, dict[str, Any], Path] | None = None
            for lm in sorted(cand.glob("launch_meta_*.json"), key=lambda p: p.stat().st_mtime, reverse=True):
                d = _read_json_dict(lm)
                if d is None:
                    continue
                ep = 0.0
                try:
                    if d.get("alloc_start_epoch") is not None:
                        ep = float(d["alloc_start_epoch"])
                except (TypeError, ValueError):
                    ep = 0.0
                lm_score = ep if ep > 0.0 else float(lm.stat().st_mtime)
                if best_lm is None or lm_score > best_lm[0]:
                    best_lm = (lm_score, d, lm)
            meta = best_lm[1] if best_lm is not None else _find_run_json(cand, "launch_meta")
            st = _find_run_json(cand, "status")
            has_data = bool(
                meta
                or st
                or (cand / "M50" / "ppo_log.jsonl").is_file()
                or _tick2_log_path(cand, None) is not None
            )
            if not has_data:
                continue
            sess: str | None = None
            if isinstance(meta, dict) and meta.get("session"):
                sess = str(meta["session"])
            elif best_lm is not None:
                sess = best_lm[2].stem[len("launch_meta_"):]
            elif cand.name == TICK2_SPEC_A_DIR.name:
                sess = TICK2_SPEC_A_SESSION
            score = best_lm[0] if best_lm is not None else 0.0
            mt = tick2_sync_mtime(cand, sess, strict_session=bool(sess))
            if score <= 0.0 and mt is not None:
                score = float(mt)
            if best is None or score > best[0]:
                best = (score, cand, sess)
    if best is not None:
        return best[1], best[2]
    return TICK2_SPEC_A_DIR, TICK2_SPEC_A_SESSION


def _tick2_candidate(name: str) -> bool:
    return bool(_TICK2_RUN_RE.fullmatch(name) and not _NON_TRAINING_RE.search(name) and not _QUARANTINED_RE.search(name))


def _tick2_launch(run_dir: Path) -> tuple[dict[str, Any] | None, str | None]:
    candidates = []
    for path in run_dir.glob("launch_meta_*.json"):
        meta = _read_json_dict(path)
        if meta is None:
            continue
        try:
            epoch = float(meta.get("alloc_start_epoch") or 0)
            score = epoch if math.isfinite(epoch) and epoch > 0 else path.stat().st_mtime
        except (ValueError, TypeError, OSError):
            continue
        candidates.append((score, path.name, meta))
    if candidates:
        _, name, meta = max(candidates, key=lambda x: x[:2])
        return meta, name[len("launch_meta_"):-len(".json")]
    meta = _read_json_dict(run_dir / "launch_meta.json")
    return meta, (meta or {}).get("session")


def _tick2_task_names(
    run_dir: Path, session: str | None, tasks: list[dict[str, str]], *, local_task: str | None = None,
) -> tuple[str | None, str | None]:
    watchdog = f"DittoStage2BWatchdog_{session}" if session else None
    names = {t["name"].lower(): t["name"] for t in tasks}
    stem = re.sub(r"[^a-z0-9]", "", run_dir.name.lower())
    if session:
        # Clean mirror keeps the session name from the launcher. Only the launch task
        # and the session's watchdog are relevant to that Colab run.
        stem = re.sub(r"[^a-z0-9]", "", session.lower()).removeprefix("ditto")
        return names.get(f"ditto{stem}launch") or watchdog, watchdog
    return names.get(f"ditto{stem}") or local_task, None


def _tick2_parent(meta: dict[str, Any], run_dir: Path, promotion: dict[str, Any] | None) -> str | None:
    label = meta.get("parent")
    if isinstance(label, str) and _is_safe_opp_name(label):
        return label
    path = str(meta.get("parent_ckpt") or "").replace("\\", "/")
    match = re.search(r"/(tick2_specialist_a|tick1_hammers_specialist|stage2e_g4_100m)/M50/ditto_ppo_u0*(\d+)\.pt$", path)
    if match:
        prefixes = {"tick2_specialist_a": "spec_a", "tick1_hammers_specialist": "tick1", "stage2e_g4_100m": "stage2e"}
        return f"{prefixes[match[1]]}_u{match[2]}"
    selected = (promotion or {}).get("spec_a_star") or {}
    parent_sha = meta.get("parent_sha256")
    if parent_sha and parent_sha == selected.get("sha256"):
        return _spec_a_checkpoint(selected.get("path"))
    if parent_sha:
        for directory, alias in (("tick2_e1_colab", "e1_colab"), ("tick2_e1_exploiter", "e1_local")):
            receipt = _read_json_dict(run_dir.parent / directory / "train_summary.json") or {}
            if parent_sha == receipt.get("final_sha256"):
                return alias
    return "tick1_u80" if run_dir.name == "tick2_specialist_a" else None


def _tick2_league(meta: dict[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    raw = meta.get("frozen_pool")
    items = list(raw.items()) if isinstance(raw, dict) else [
        (r[0], r[1]) for r in raw if isinstance(r, list) and len(r) >= 2
    ] if isinstance(raw, list) else []
    items = [(n, w) for n, w in items if not _QUARANTINED_RE.search(str(n))]
    names = _assign_safe_opp_names([n for n, _ in items])
    weights = {}
    league = []
    for name, (_, weight) in zip(names, items):
        weight = weight.get("weight") if isinstance(weight, dict) else weight
        try:
            value = float(weight)
            if not math.isfinite(value):
                continue
        except (ValueError, TypeError):
            continue
        weights[name] = weight
        league.append({"name": name, "weight": round(value, 4)})
    return weights, league


def _tick2_recipe(meta: dict[str, Any], league: list[dict], host: str, parent: str | None) -> dict[str, Any]:
    strata = meta.get("frozen_pool_strata")
    strata = strata.items() if isinstance(strata, dict) else strata
    strata = [
        item.rsplit("=", 1) if isinstance(item, str) else item for item in (strata or ())
    ]
    names = {r["name"] for r in league}
    stochastic = meta.get("frozen_pool_stochastic") or []
    return {
        **{k: meta.get(k) for k in (
            "role", "target_deck", "learner_stratum", "backend", "compile_fast", "rollout_decisions",
            "games", "ppo_epochs", "microbatch", "grad_accum", "lr", "lr_min", "ent_coef",
            "frozen_opponent_greedy", "alloc_start_epoch", "max_minutes", "cu_cap", "issue",
        )},
        "host": host,
        "parent": parent,
        "frozen_pool_strata": [
            [n, st] for item in strata if isinstance(item, (tuple, list)) and len(item) == 2
            for n, st in [item]
            if isinstance(n, str) and n in names and st in ("canonical_field", "direct_mirror", "dragapult_variants")
        ],
        "frozen_pool_stochastic": [n for n in stochastic if isinstance(n, str) and n in names],
        "league": league,
        "legacy_weights": sum(1 for e in league if _LEGACY_RE.search(e["name"]) and e["weight"] > 0),
    }


def load_tick2_specialist_a(
    run_dir: Path | None = None,
    session: str | None = None,
    *,
    now: float | None = None,
) -> dict[str, Any] | None:
    """Compatibility entry point for the legacy tracker publisher."""
    if run_dir is None:
        discovered_dir, discovered_sess = discover_active_specialist_run()
        run_dir = discovered_dir
        if session is None:
            session = discovered_sess
    return load_tick2_run(run_dir, session, now=now)


def load_tick2_run(
    run_dir: Path,
    session: str | None = None,
    *,
    now: float | None = None,
    tasks: list[dict[str, str]] | None = None,
    local_task: str | None = None,
    promotion: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    """Read one training run from local or watchdog-synced files."""
    if not run_dir.is_dir() or _QUARANTINED_RE.search(run_dir.name):
        return None
    multi_session_dir = len(list(run_dir.glob("launch_meta_*.json"))) > 1
    allow_unscoped = not multi_session_dir
    if session:
        meta = _find_run_json(
            run_dir, "launch_meta", session, strict_session=True, allow_unscoped_fallback=allow_unscoped,
        )
    else:
        meta, session = _tick2_launch(run_dir)
        if not session and run_dir.name == TICK2_SPEC_A_DIR.name:
            session = TICK2_SPEC_A_SESSION
    if session is not None and not (
        isinstance(session, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}", session)
        and not _EMBEDDED_HEX_RE.search(session) and not _QUARANTINED_RE.search(session)
    ):
        return None
    provenance = _read_json_dict(run_dir / "run_provenance.json") if not session else None
    strict_sess = bool(session) and (meta is not None or multi_session_dir)
    launch_cutoff: float | None = None
    launch_id: int | None = None
    if strict_sess and isinstance(meta, dict):
        lm_file = run_dir / f"launch_meta_{session}.json"
        ep_val = None
        if meta.get("alloc_start_epoch") is not None:
            try:
                ep_val = float(meta["alloc_start_epoch"])
                if math.isfinite(ep_val) and ep_val > 0.0:
                    launch_id = int(ep_val)
                else:
                    ep_val = None
            except (TypeError, ValueError):
                ep_val = None
        # Strict cutoff (`>= alloc_start_epoch`) applied to BOTH scoped and unscoped files so reusing a
        # session name `s` with a new launch ignores stale `ppo_log_s.jsonl` / `status_s.json` / `stage2b_s.log`.
        if ep_val is not None and ep_val > 0.0:
            launch_cutoff = ep_val
        elif lm_file.is_file():
            try:
                launch_cutoff = lm_file.stat().st_mtime
            except OSError:
                launch_cutoff = None
    st = _find_run_json(
        run_dir, "status", session, strict_session=strict_sess,
        allow_unscoped_fallback=allow_unscoped, min_mtime=launch_cutoff,
    )
    rows, source = load_tick2_ppo_rows(
        run_dir, session, launch_id=launch_id, strict_session=strict_sess,
        allow_unscoped_fallback=allow_unscoped, min_mtime=launch_cutoff,
    )
    log_path = _tick2_log_path(
        run_dir, session, strict_session=strict_sess,
        allow_unscoped_fallback=allow_unscoped, min_mtime=launch_cutoff,
    )
    if not (meta or provenance or st or rows or log_path):
        return None

    def _int(*vals: Any, default: int) -> int:
        for v in vals:
            try:
                if v is not None:
                    return int(v)
            except (TypeError, ValueError, OverflowError):
                continue
        return default

    st = st or {}
    settings = {**st, **(provenance or {}), **(meta or {})}
    if _QUARANTINED_RE.search(json.dumps(settings)):
        return None
    if (provenance or {}).get("schema") == "tick2_run_provenance/3":
        # Match the asymmetric runner's compatibility defaults for older receipts.
        settings = {"learner_stratum": "canonical_field", "backend": "fastenc", "compile_fast": False, **settings}
    target_u = _int(settings.get("target_updates"), default=128 if run_dir.name == TICK2_SPEC_A_DIR.name else 0)
    rollout = _int(settings.get("rollout_decisions"), default=262_144 if run_dir.name == TICK2_SPEC_A_DIR.name else 0)
    latest = rows[-1] if rows else None
    synced = tick2_sync_mtime(
        run_dir, session, launch_id=launch_id, strict_session=strict_sess,
        allow_unscoped_fallback=allow_unscoped, min_mtime=launch_cutoff,
    )
    now_ts = time.time() if now is None else now
    age = round(max(0.0, now_ts - synced), 1) if synced is not None else None
    phase = str(st.get("phase") or st.get("status") or "").lower()
    update = max(latest["update"] if latest else 0, _int(st.get("current_update"), st.get("update"), default=0))
    task_name, watchdog_task = _tick2_task_names(run_dir, session, tasks or [], local_task=local_task)
    running = any(
        t["name"] in (task_name, watchdog_task) and t["state"].lower() == "running" for t in (tasks or [])
    )
    teardown = _find_run_json(
        run_dir, "watchdog_done", session, strict_session=True, allow_unscoped_fallback=False, min_mtime=launch_cutoff,
    ) if session else None
    if phase in _TERMINAL_OK or (target_u > 0 and update >= target_u):
        status = "done"
    elif phase in _TERMINAL_FAIL:
        status = "failed"
    elif phase in ("stopped", "cancelled", "canceled") or (teardown or {}).get("teardown_verified") is True:
        status = "stopped"
    elif running or (age is not None and age <= TICK2_STALE_AFTER_S):
        status = "training" if latest else "launching"
    else:
        status = "stale" if age is not None else "stopped"
    gpu = str(settings.get("gpu") or "")
    host = settings.get("host") or ((f"Colab {gpu}" if gpu else "Colab") if session else "Local RTX 3080")
    compact = [_compact_ppo(r) for r in rows]
    meta_out = _allow(settings, _TICK2_META_KEYS)
    weights, league = _tick2_league(settings)
    if "frozen_pool" in settings:
        meta_out["frozen_pool"] = weights
    settings.update(issue=_int(settings.get("issue"), default=0) or None, rollout_decisions=rollout or None)
    recipe = _tick2_recipe(settings, league, host, _tick2_parent(settings, run_dir, promotion))
    match = _TICK2_RUN_RE.fullmatch(run_dir.name)
    tick, name = match.groups() if match else ("2", "specialist_a")
    short = name.replace("_", "-" if name.startswith("specialist_") else " ")
    stage_lbl = f"tick {tick} · {short}"

    def _lv(k: str) -> Any:
        return latest.get(k) if latest else None

    return _scrub({
        "id": run_dir.name,
        "stage_label": stage_lbl,
        "label": f"{stage_lbl} ({host})",
        "short": short,
        "run_name": settings.get("run_name") or st.get("experiment") or run_dir.name,
        "session": session,
        "task_name": task_name,
        "watchdog_task": watchdog_task,
        **{k: recipe[k] for k in ("role", "target_deck", "learner_stratum", "backend", "issue", "host", "legacy_weights")},
        "recipe": recipe,
        "status": status,
        "phase": phase or None,
        "source": source,
        "synced_utc": (
            datetime.fromtimestamp(synced, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ") if synced is not None else None
        ),
        "sync_age_s": age,
        "stale": status == "stale",
        "update": update,
        "target_updates": target_u,
        "total_decisions": max(int(latest.get("total_decisions") or 0) if latest else 0, _int(st.get("total_decisions"), default=0)),
        "target_decisions": target_u * rollout,
        "dec_per_s": _lv("dec_per_s"),
        "lr": _lv("lr"),
        "vf_loss": _lv("vf_loss"),
        "entropy": _lv("entropy"),
        "approx_kl": _lv("approx_kl"),
        "clip_frac": _lv("clip_frac"),
        "anchor_wr": _lv("anchor_wr"),
        "pfsp_opp": _lv("pfsp_opp"),
        "pfsp_wr": _lv("pfsp_wr"),
        "latest": compact[-1] if compact else None,
        "series": _downsample(compact, 200),
        "raw_recent": compact[-25:],
        "log_tail": _read_tail_sanitized(log_path, 120) if log_path else [],
        "league": league,
        "meta": meta_out,
        "status_doc": _allow(st, _TICK2_STATUS_KEYS),
    })


TICK1_ENT_REF = 0.571  # tick 1 u80 mean entropy (flat/pinned reference)
PFSP_ANC_BANDS = ((0.25, "starved", "starved <25%"), (0.45, "low", "low 25–45%"), (0.75, "productive", "productive 45–75%"),
                  (0.85, "saturation_watch", "saturation watch 75–85%"), (float("inf"), "overfit_risk", "overfit risk ≥85%"))
SHARPEN_LABELS = {
    "waiting": "waiting for first entropy point",
    "collapse_risk": "collapse risk (ent <0.25 or kl >0.025)",
    "sharpening": "sharpening (ent falling, kl calm)",
    "flat_pinned": "pinned near tick 1 entropy",
    "warming": "warming up",
}


def _ema(vals: list[float], span: int) -> float | None:
    if not vals:
        return None
    a = 2.0 / (span + 1.0)
    e = vals[0]
    for v in vals[1:]:
        e = a * v + (1.0 - a) * e
    return e


def _r(x: float | None, nd: int) -> float | None:
    return round(float(x), nd) if x is not None else None


def compute_pfsp_diagnostics(
    series: list[dict[str, Any]],
    e1_gates: dict[str, Any] | None,
    recipe: dict[str, Any] | None,
    *,
    kl_window: int = 10,
) -> dict[str, Any]:
    """Deterministic PFSP/exploiter health summary from real compact series + E1 receipts (no synthetic values)."""
    pts = sorted((p for p in series or [] if isinstance(p, dict) and p.get("u") is not None), key=lambda p: p["u"])
    fnum = lambda v: float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None  # noqa: E731

    anc = [(p["u"], fnum(p.get("anc"))) for p in pts if fnum(p.get("anc")) is not None]
    anc_v = [v for _, v in anc]
    ema5 = _r(_ema(anc_v, 5), 4)  # band on the published (rounded) value so label and number never disagree at a boundary
    if ema5 is None:
        band, band_label = "waiting", "waiting for first league wr point"
    else:
        band, band_label = next((k, lbl) for hi, k, lbl in PFSP_ANC_BANDS if ema5 < hi)
    pressure = {
        "anc_start": _r(anc_v[0], 4) if anc_v else None,
        "anc_start_u": anc[0][0] if anc else None,
        "anc_latest": _r(anc_v[-1], 4) if anc_v else None,
        "anc_latest_u": anc[-1][0] if anc else None,
        "anc_ema5": ema5,
        "anc_delta_pp": _r(100.0 * (anc_v[-1] - anc_v[0]), 2) if len(anc_v) > 1 else None,
        "anc_max": _r(max(anc_v), 4) if anc_v else None,
        "band_basis": "anc_ema5",
        "band_status": band,
        "band_label": band_label,
    }

    ent = [fnum(p.get("ent")) for p in pts if fnum(p.get("ent")) is not None]
    kl = [fnum(p.get("kl")) for p in pts if fnum(p.get("kl")) is not None]
    vf = [fnum(p.get("vf")) for p in pts if fnum(p.get("vf")) is not None]
    clip = [fnum(p.get("clip")) for p in pts if fnum(p.get("clip")) is not None]
    u_latest = pts[-1]["u"] if pts else 0
    kl_recent = kl[-kl_window:]
    kl_max = max(kl_recent) if kl_recent else None
    ent_delta = ent[-1] - ent[0] if len(ent) > 1 else None
    if not ent:
        sstat = "waiting"
    elif ent[-1] < 0.25 or (kl_max is not None and kl_max > 0.025):
        sstat = "collapse_risk"
    elif ent_delta is not None and ent_delta < -0.015 and 0.25 <= ent[-1] < 0.56 and (kl_max is None or kl_max <= 0.015):
        sstat = "sharpening"
    elif ent[-1] >= 0.56 and u_latest >= 10:
        sstat = "flat_pinned"
    else:
        sstat = "warming"
    sharpening = {
        "ent_start": _r(ent[0], 4) if ent else None,
        "ent_latest": _r(ent[-1], 4) if ent else None,
        "ent_delta": _r(ent_delta, 4),
        "ent_tick1_ref": TICK1_ENT_REF,
        "kl_latest": _r(kl[-1], 5) if kl else None,
        "kl_max_recent": _r(kl_max, 5),
        "kl_window": kl_window,
        "clip_latest": _r(clip[-1], 4) if clip else None,
        "vf_start": _r(vf[0], 4) if vf else None,
        "vf_latest": _r(vf[-1], 4) if vf else None,
        "u_latest": u_latest,
        "status": sstat,
        "label": SHARPEN_LABELS[sstat],
    }

    gates = e1_gates if isinstance(e1_gates, dict) else {}
    rc = recipe if isinstance(recipe, dict) else {}

    def _g(key: str) -> dict[str, Any]:
        g = gates.get(key)
        return (g.get("gate") or {}) if isinstance(g, dict) and isinstance(g.get("gate"), dict) else {}

    gc, gl = _g("colab"), _g("local")
    thr = next((fnum(g.get("min_parent_gain_pp")) for g in (gc, gl) if fnum(g.get("min_parent_gain_pp")) is not None), 3.0)
    exploiter = {
        "cycle1_e1_colab_pp": gc.get("e1_field_gain_pp"),
        "cycle1_e1_colab_ci95_pp": gc.get("e1_field_gain_ci95_pp"),
        "cycle1_e1_local_pp": gl.get("e1_field_gain_pp"),
        "cycle1_e1_local_ci95_pp": gl.get("e1_field_gain_ci95_pp"),
        "cycle1_e1_colab_mirror": gc.get("e1_mirror_wr"),
        "cycle1_e1_colab_mirror_ci95": gc.get("e1_mirror_wr_ci95"),
        "cycle1_e1_local_mirror": gl.get("e1_mirror_wr"),
        "cycle1_e1_local_mirror_ci95": gl.get("e1_mirror_wr_ci95"),
        "gate_threshold_pp": thr,
        "both_pass": bool(gc) and bool(gl) and gc.get("gate_pass") is True and gl.get("gate_pass") is True,
        "legacy_weights": int(rc.get("legacy_weights") or 0),
    }

    latest_per_opp: dict[str, Any] = {}
    latest_per_opp_u = None
    fallback_per_opp: dict[str, Any] = {}
    fallback_per_opp_u = None
    for p in reversed(pts):
        po = p.get("per_opp")
        if isinstance(po, dict) and po:
            if not fallback_per_opp:
                fallback_per_opp, fallback_per_opp_u = po, p["u"]
            if any(isinstance(v, dict) and fnum(v.get("wr")) is not None for v in po.values()):
                latest_per_opp, latest_per_opp_u = po, p["u"]
                break
    if not latest_per_opp and fallback_per_opp:
        latest_per_opp, latest_per_opp_u = fallback_per_opp, fallback_per_opp_u
    has_non_null_wr = any(isinstance(v, dict) and fnum(v.get("wr")) is not None for v in latest_per_opp.values())

    league = [e for e in (rc.get("league") or []) if isinstance(e, dict)]
    ws = [fnum(e.get("weight")) for e in league]
    tot = sum(w for w in ws if w is not None)
    fog = rc.get("frozen_opponent_greedy")
    pool_guard = {
        "mode": "static_greedy_mixture",
        "dynamic_pfsp": False,  # train_ppo samples frozen-pool slots with fixed launch weights every update
        "frozen_opponent_greedy": bool(fog) if fog is not None else None,
        "pool_size": len(league),
        "weights_label": "/".join(str(round(100 * w / tot)) for w in ws) if tot > 0 and all(w is not None for w in ws) else None,
        "per_opponent_wr_logged": bool(has_non_null_wr),
        "heldout_scaling_status": "pending_3080_eval",
        "next_cycle_label": "E2 headroom (pending)",
    }
    if latest_per_opp:
        pool_guard["per_opponent_latest_u"] = latest_per_opp_u
        pool_guard["per_opponent_latest"] = {
            str(n): {k: v.get(k) for k in ("wr", "decided", "games", "censored", "starts")}
            for n, v in latest_per_opp.items()
            if isinstance(v, dict)
        }

    phase_points = [
        {"u": p["u"], "dec": p.get("dec"), "ent": p["ent"], "anc": p["anc"], "kl": p.get("kl"), "vf": p.get("vf")}
        for p in pts
        if fnum(p.get("ent")) is not None and fnum(p.get("anc")) is not None
    ]
    return {
        "pressure": pressure,
        "sharpening": sharpening,
        "exploiter_signal": exploiter,
        "pool_guard": pool_guard,
        "phase_points": phase_points,
    }


_LEGACY_RE = re.compile(r"ditto[ _-]?[1-5](?:\D|$)|u106\b", re.IGNORECASE)
_CMP_KEYS = ("u", "dec", "dec_s", "lr", "vf", "ent", "kl", "clip", "anc")
TICK2_COMPARISONS = (
    # (id, label, run_dir attr, role, host) — finished Ditto 6 runs, comparison-only curves
    ("tick1_u80", "tick 1 · u80 specialist", "TICK1_DIR", "target_main", "Colab L4"),
    ("E1_colab", "tick 2 · e1 colab exploiter", "TICK2_E1_COLAB_DIR", "field_exploiter", "Colab L4"),
    ("E1_local", "tick 2 · e1 local exploiter", "TICK2_E1_LOCAL_DIR", "field_exploiter", "Local RTX 3080"),
)


def load_tick2_comparisons(max_pts: int = 100) -> list[dict[str, Any]]:
    """Finished runs' training curves for optional overlay. `anc` is vs each run's OWN frozen pool (not comparable)."""
    out: list[dict[str, Any]] = []
    for cid, label, attr, role, host in TICK2_COMPARISONS:
        run_dir = globals()[attr]
        rows = _tick2_jsonl_rows(run_dir / "M50" / "ppo_log.jsonl")
        if not rows:
            continue
        pts = [{k: v for k, v in _compact_ppo(r).items() if k in _CMP_KEYS} for r in rows]
        last = rows[-1]
        per_u = int(last.get("total_decisions") or 0) // max(1, int(last["update"]))
        out.append(_scrub({
            "id": cid,
            "label": label,
            "role": role,
            "host": host,
            "updates": int(last["update"]),
            "total_decisions": int(last.get("total_decisions") or 0),
            "rollout_decisions": per_u,
            "series": _downsample(pts, max_pts),
        }))
    return out


def discover_active_tick2_runs(
    runs_dir: Path | None = None, *, tasks: list[dict[str, str]] | None = None, now: float | None = None,
    promotion: dict[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Return all live Tick 2+ runs or the most recently launched run."""
    base = runs_dir if runs_dir is not None else TICK2_SPEC_A_DIR.parent
    if not base.is_dir():
        return []
    tasks = _query_tasks() if tasks is None else tasks
    now = time.time() if now is None else now
    candidates = [p for p in sorted(base.iterdir()) if p.is_dir() and _tick2_candidate(p.name)]
    local = [p for p in candidates if (p / "run_provenance.json").is_file()]
    unclaimed = [p for p in local if not _tick2_task_names(p, None, tasks)[0]]
    claimed = {_tick2_task_names(p, None, tasks)[0] for p in local}
    unmatched_tasks = [
        t["name"] for t in tasks if t["state"].lower() == "running"
        and t["name"].lower().startswith("dittotick")
        and t["name"] not in claimed
        and not re.search(r"eval|probe|promote|gate|scaling|baseline|vet|launch|acquire|mirror", t["name"], re.I)
    ]
    runs = []
    launch_mtimes = {}
    for path in candidates:
        local_task = unmatched_tasks[0] if unclaimed == [path] and len(unmatched_tasks) == 1 else None
        run = load_tick2_run(path, tasks=tasks, now=now, local_task=local_task, promotion=promotion)
        if run:
            runs.append(run)
            provenance = path / "run_provenance.json"
            if not run["session"] and provenance.is_file():
                try:
                    launch_mtimes[run["id"]] = provenance.stat().st_mtime
                except OSError:
                    pass

    def newest(run: dict[str, Any]) -> float:
        epoch = _num(run["recipe"].get("alloc_start_epoch"))
        if epoch is not None and math.isfinite(epoch) and epoch > 0:
            return epoch
        synced = (now - run["sync_age_s"]) if run["sync_age_s"] is not None else 0
        return launch_mtimes.get(run["id"], synced)

    runs.sort(key=newest, reverse=True)
    live = [r for r in runs if r["status"] in _LIVE_TICK2_STATUSES]
    return sorted(live, key=lambda r: not bool(r["session"])) if live else runs[:1]


_MATCH_RECEIPT_KEYS = (
    "clusters", "games", "decided_games", "winrate", "winrate_95_ci", "minus_50pp", "minus_50pp_95_ci",
    "worst_case_winrate_bounds", "worst_case_95_ci_envelope", "sim_elo", "censored_games", "native_aborts",
)
_PAIRED_RECEIPT_KEYS = (
    "clusters", "games_per_arm", "diff", "diff_95_ci", "a_wr", "b_wr", "a_wr_95_ci", "b_wr_95_ci",
    "decided_games_a", "decided_games_b", "censored_games_a", "censored_games_b",
    "worst_case_diff", "worst_case_95_ci",
)


def _spec_a_checkpoint(path: Any) -> str | None:
    match = re.search(r"(?:^|[\\/])ditto_ppo_u0*(\d+)\.pt$", str(path or ""))
    return f"spec_a_u{match[1]}" if match else None


def _spec_a_promotion(raw: dict[str, Any] | None) -> dict[str, Any] | None:
    if not raw or _QUARANTINED_RE.search(json.dumps(raw)):
        return None
    a, b = raw.get("step_a") or {}, raw.get("step_b") or {}
    confirm = b.get("contrast") or {}
    family = confirm.get("per_family_diff") or {}
    selected = raw.get("spec_a_star") or {}
    checkpoints = raw.get("checkpoints") or {}
    return {
        **_allow(raw, ("completed_utc", "evaluation_only_zero_training_contamination", "regression_threshold_pp")),
        "candidate": _spec_a_checkpoint((checkpoints.get("candidate") or {}).get("path")),
        "baseline": _spec_a_checkpoint((checkpoints.get("baseline") or {}).get("path")),
        "selected": selected.get("selected"),
        "promoted_checkpoint": _spec_a_checkpoint(selected.get("path")),
        "step_a": {
            "mirror": _allow(a.get("mirror"), _MATCH_RECEIPT_KEYS),
            "heldout": _allow(a.get("heldout"), _PAIRED_RECEIPT_KEYS),
            "native_aborts": a.get("heldout_native_aborts"),
            "regression": _allow(a.get("regression"), ("regressed", "heldout_regressed", "mirror_regressed")),
        },
        "step_b": {
            "contrast": _allow(confirm, _PAIRED_RECEIPT_KEYS),
            "native_aborts": b.get("native_aborts"),
            "family_wins": sum(isinstance(v, (int, float)) and v > 0 for v in family.values()),
            "heldout_families": b.get("heldout_played_families", b.get("heldout_families")),
        },
    }


def _spec_a_duplicate_probe(raw: dict[str, Any] | None, models: tuple[str, ...]) -> dict[str, Any] | None:
    dup = ((raw or {}).get("by_kind") or {}).get("duplicate_type")
    if not isinstance(dup, dict):
        return None
    raw_models = dup.get("models") or {}
    out = {
        "games": raw.get("games"),
        "estimand": raw.get("estimand"),
        **_allow(dup, ("n_obs", "n_games", "n_obs_common_cond", "n_games_common_cond")),
        "models": {
            k: _allow(raw_models[k], ("greedy_cond_err", "mean_p_inf", "mean_greedy_inf", "mean_cond_err"))
            for k in models if k in raw_models
        },
    }
    for key in ("paired_delta_p_inf", "paired_delta_greedy_inf", "paired_delta_cond_err"):
        panel = dup.get(key)
        if isinstance(panel, dict) and not _QUARANTINED_RE.search(json.dumps(panel)):
            out[key] = _allow(panel, ("mean", "ci95"))
    return out


def load_tick2_archive(
    runs_dir: Path | None = None, *, promotion: dict[str, Any] | None = None,
    specialist_a: dict[str, Any] | None = None,
) -> dict[str, Any]:
    base = runs_dir if runs_dir is not None else TICK2_SPEC_A_DIR.parent
    promote_dir = base / "tick2_promote_u280_vs_u240"
    if promotion is None:
        promotion = _read_json_dict(promote_dir / "promote_summary.json")
    promote = _spec_a_promotion(promotion)
    if specialist_a is None:
        specialist_a = load_tick2_run(base / "tick2_specialist_a")
    scaling_dir = base / "tick2_scaling_eval"
    energy = _spec_a_duplicate_probe(
        _read_json_dict(promote_dir / "energy_probe_u240_u280.json"), ("spec_a_u240", "spec_a_u280"),
    )
    if energy:
        energy["tick1_reference"] = _spec_a_duplicate_probe(
            _read_json_dict(scaling_dir / "energy_probe_u80col.json"), ("tick1_u80",),
        )
    milestones = {}
    for directory, allowed in (
        (scaling_dir, ("tick1_u80", "spec_a_u160", "spec_a_u240")),
        (base / "tick2_scaling_eval_u280", ("spec_a_u280",)),
    ):
        receipt = _read_json_dict(directory / "scaling_summary.json") or {}
        for row in receipt.get("milestones") or []:
            if not isinstance(row, dict):
                continue
            label = row.get("label")
            if label not in allowed or _QUARANTINED_RE.search(json.dumps(row)):
                continue
            milestones[label] = {
                "label": label,
                "completed_utc": receipt.get("completed_utc"),
                "eval_only": receipt.get("evaluation_only_zero_training_contamination"),
                **{k: _allow(row.get(k), _MATCH_RECEIPT_KEYS) for k in ("direct_mirror_vs_ditto52", "field_70_30_vs_ditto52")},
            }
    e2_gates = {}
    for name in ("tick2_e2_field", "tick2_e2_mirror_clean", "tick2_e2_direct_mirror"):
        for path in sorted((base / name).rglob("*gate*summary.json")):
            if any(_QUARANTINED_RE.search(part) for part in path.relative_to(base / name).parts[:-1]):
                continue
            receipt = _read_json_dict(path)
            if not receipt or _QUARANTINED_RE.search(json.dumps(receipt)):
                continue
            tests = {
                k: v for k, v in receipt.items()
                if (isinstance(v, (bool, int, float)) or _ci4(v) is not None)
                and re.fullmatch(r"[a-z][a-z0-9_]*(?:pass|stop|wr|gain|ci|ci95|pp|aborts|censored_games|clusters|games|winrate|diff|delta)", k)
            }
            for k in ("direct_mirror", "field", "direct_mirror_vs_parent"):
                panel = _allow(receipt.get(k), _MATCH_RECEIPT_KEYS)
                if panel:
                    tests[k] = panel
            if tests:
                e2_gates.setdefault(name, []).append({"completed_utc": receipt.get("completed_utc"), "metrics": tests})
    return _scrub({
        "spec_a_promote": promote,
        "spec_a_energy_probe": energy,
        "spec_a_scaling_52": {"milestones": list(milestones.values())} if milestones else None,
        "spec_a_train": {
            "updates": specialist_a["update"],
            "target_updates": specialist_a["target_updates"],
            "total_decisions": specialist_a["total_decisions"],
            "promoted_checkpoint": (promote or {}).get("promoted_checkpoint"),
        } if specialist_a else None,
        "e2_gates": e2_gates,
    })


def _load_tick1_eval() -> dict[str, Any] | None:
    raw = _read_json_dict(TICK1_DIR / "eval_cache" / "tick1_eval_summary.json")
    if not raw:
        return None
    return {
        "promoted": raw.get("verdict_promoted"),
        "train": _allow(_read_json_dict(TICK1_DIR / "train_summary.json"), ("update", "total_decisions")),
        "field": _allow(raw.get("primary_70_30_2048c"), (
            "clusters", "paired_delta_live_weighted", "paired_delta_live_weighted_95_ci",
        )),
        "heldout": _allow(raw.get("heldout_26_512c"), (
            "clusters", "paired_delta_uniform_family", "paired_delta_uniform_family_95_ci",
        )),
        "calibration": _allow(raw.get("value_calibration_u80"), ("brier", "pass", "scored_games", "censored")),
    }


def _load_stage2e_eval() -> list[dict[str, Any]]:
    summary_re = re.compile(
        r"\[stage2d\] EVAL DONE\s+(\w+) \([\d.]+s\): WR=([\d.]+) CI=\[([\d.]+), ([\d.]+)\]"
        r" Elo=([+-]?[\d.]+) \[(-?[\d.]+), (-?[\d.]+)\] cens=(\d+)"
    )
    abort_re = re.compile(r"\[stage2e_\w+\] (\w+): .* aborts=(\d+)")
    rows = []
    for filename in ("eval_confirm512.log", "eval_u1100.log", "eval_u1000.log"):
        lines = _read_tail_sanitized(STAGE2E_DIR / filename)
        aborts = {m[1]: int(m[2]) for line in lines if (m := abort_re.search(line))}
        for line in lines:
            if not (m := summary_re.search(line)):
                continue
            rows.append({
                "panel": m[1].lower(), "winrate": float(m[2]), "winrate_95_ci": [float(m[3]), float(m[4])],
                "elo": float(m[5]), "elo_ci95": [float(m[6]), float(m[7])], "censored": int(m[8]),
                "aborts": aborts.get(m[1]),
            })
    return rows


def _tick2_arm(run: dict[str, Any], gates: dict[str, Any]) -> dict[str, Any]:
    cell = {k: run[k] for k in (
        "series", "latest", "raw_recent", "target_updates", "total_decisions", "target_decisions", "status", "host",
    )}
    cell.update(cell="M50", preset="med", params="3.2M", updates=run["update"])
    return {
        **{k: run[k] for k in (
            "id", "label", "short", "stage_label", "issue", "host", "role", "target_deck", "learner_stratum",
            "backend", "status", "sync_age_s", "synced_utc", "session", "task_name", "watchdog_task", "recipe",
            "meta", "target_updates",
        )},
        "start_updates": 0,
        "cell": cell,
        "pfsp_diagnostics": compute_pfsp_diagnostics(run["series"], gates, run["recipe"]),
    }


def fetch_ditto6_state(cu_obj: dict[str, Any] | None = None) -> dict[str, Any]:
    colab_log_path = next(
        iter(sorted(PHASE2_DIR.glob("phase2_*.log"), key=lambda p: p.stat().st_mtime, reverse=True)),
        PHASE2_DIR / "phase2_ditto-phase2-med.log",
    )
    remote_parsed = _parse_remote_log_cells(colab_log_path)

    cell_specs = [
        ("S25", "small", 0.25),
        ("S50", "small", 0.50),
        ("M25", "med", 0.25),
        ("M50", "med", 0.50),
    ]
    cells = {
        name: _read_ppo_cell(PHASE2_DIR / name, preset, pfsp, fallback_rows=remote_parsed.get(name))
        for name, preset, pfsp in cell_specs
    }

    p2_summary = _load_phase2_summary()

    colab_meta = None
    for cand in sorted(PHASE2_DIR.glob("launch_meta_*.json"), key=lambda p: p.stat().st_mtime, reverse=True):
        try:
            colab_meta = json.loads(cand.read_text(encoding="utf-8"))
            break
        except Exception:
            pass

    colab_status = None
    for cand in sorted(PHASE2_DIR.glob("status_*.json"), key=lambda p: p.stat().st_mtime, reverse=True):
        try:
            colab_status = json.loads(cand.read_text(encoding="utf-8"))
            break
        except Exception:
            pass

    tasks = _query_tasks()
    promotion = _read_json_dict(TICK2_SPEC_A_DIR.parent / "tick2_promote_u280_vs_u240" / "promote_summary.json")
    runs = discover_active_tick2_runs(tasks=tasks, promotion=promotion)
    live = [r for r in runs if r["status"] in _LIVE_TICK2_STATUSES]
    e1_gates = load_tick2_e1_gates()
    tick2a = next((r for r in runs if r["id"] == TICK2_SPEC_A_DIR.name), None)
    if tick2a is None:
        tick2a = load_tick2_run(TICK2_SPEC_A_DIR, tasks=tasks, promotion=promotion)
    arms = [_tick2_arm(run, e1_gates) for run in runs]
    current = runs[0] if runs else {}
    first_arm = arms[0] if arms else {}
    active_cont = {
        "kind": current.get("id", "tick2"),
        "active_specialist_id": current.get("id"),
        "stage_label": current.get("stage_label"),
        "issue": current.get("issue"),
        "title": current.get("run_name"),
        "status": current.get("status"),
        "sync_age_s": current.get("sync_age_s"),
        "synced_utc": current.get("synced_utc"),
        "recipe": current.get("recipe"),
        "comparisons": [],
        "start_updates": 0,
        "target_updates": current.get("target_updates"),
        "cell": first_arm.get("cell"),
        "meta": current.get("meta"),
        "status_doc": current.get("status_doc"),
        "arms": arms,
        "pfsp_diagnostics": first_arm.get("pfsp_diagnostics"),
    }
    traces = {}
    for run in live:
        rid = run["id"]
        label = f"{run['short']} · {run['host']}".lower()
        traces[rid] = {"label": label, "lines": run["log_tail"]}
        if run["watchdog_task"]:
            traces[f"{rid}_watchdog"] = {
                "label": f"{label} watchdog",
                "lines": _read_tail_sanitized(CACHE_DIR / f"{run['watchdog_task']}.log", 80),
            }
    traces["publisher"] = {
        "label": "publisher",
        "lines": _read_tail_sanitized(CACHE_DIR / "unified-publisher.log", 60),
    }
    task_names = {"DittoUnifiedPublisher"}
    task_names.update(r[k] for r in live for k in ("task_name", "watchdog_task"))

    return _scrub({
        "schema": "ditto6-lab/1",
        "updated_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "gpu": _query_gpu(),
        "compute_units": cu_obj,
        "tasks": [t for t in tasks if t["name"] in task_names],
        "stage2b": active_cont,
        "phase2": {
            "issue": 38,
            "title": "2x2 Factorial: Capacity (Small 1.3M / Med 3.2M) x PFSP (25% / 50%) · Cosine LR 1e-4 -> 3e-5",
            "pool": "opponent-pool-v3-hammers.json (147 decks · 98 families · 26 heldout)",
            "cells": cells,
            "colab_meta": _allow(colab_meta, _TICK2_META_KEYS),
            "colab_status": _allow(colab_status, _TICK2_STATUS_KEYS),
            "summary": p2_summary,
            "recent_ppo_rows": [
                {"cell": r["id"], **row} for r in live for row in r["raw_recent"]
            ],
        },
        "phase1": _load_phase1_receipts(),
        "tick2_e1_gates": e1_gates,
        "unsealed_ditto52_yardstick": load_unsealed_ditto52_yardstick(),
        "tick2_specialist_a": tick2a if tick2a in live else None,
        "tick2_archive": load_tick2_archive(promotion=promotion, specialist_a=tick2a),
        "tick1_eval": _load_tick1_eval(),
        "stage2e_eval": _load_stage2e_eval(),
        "phase0": {
            "issue": 36,
            "p0_32k_vs_8k_wr": 0.6533,
            "p0_32k_vs_8k_elo": 110.1,
            "p0_32k_u200_vs_u50_elo": 97.5,
            "p0_32k_u200_brier": 0.1660,
        },
        "traces": traces,
    })


if __name__ == "__main__":
    from tools.publish_all import GIST_ID, fetch_compute_units, patch_gist_files

    cu = fetch_compute_units(ttl_sec=0.0)
    payload = fetch_ditto6_state(cu)
    out = CACHE_DIR / "ditto6_preview.json"
    out.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    patch_gist_files(GIST_ID, {"ditto6.json": payload})
    print(f"[ditto6] pushed ditto6.json ({out.stat().st_size/1024:.1f} KB) to Gist {GIST_ID}")
