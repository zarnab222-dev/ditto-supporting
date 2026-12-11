"""Zero-maintenance auto-discovering nightly training feed (`nightly.json`).

Scans `runs/*` (`stage2b.log`, `run.log`, `M50/ppo_log.jsonl`, `status.json`,
`run_provenance.json`) and `.cache/*.log` for PPO training runs, parses every
`[ppo uXXXX]` line + target update count + mtime freshness, and builds a tiny,
public-safe JSON payload (no local paths) for `https://ditto-tracker.vercel.app/nightly`.
"""
from __future__ import annotations

import json
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from tools import _ditto_root  # noqa: E402

ROOT = _ditto_root.ensure_import_paths()
RUNS_DIR = ROOT / "runs"
CACHE_DIR = ROOT / ".cache"

_PPO_RE = re.compile(
    r"\[ppo u(?P<u>\d+)\]\s+dec=\s*(?P<dec>[\d,]+)\s*\|\s*(?P<dps>[\d.]+)\s*dec/s\s*"
    r"\(col=(?P<col>[\d.]+)s\s+opt=(?P<opt>[\d.]+)s\)\s*\|\s*"
    r"lr=(?P<lr>[\deE.+\-]+)\s+vf=(?P<vf>[\d.]+)\s+ent=(?P<ent>[\d.]+)\s+"
    r"kl=(?P<kl>[\d.]+)\s+clip=(?P<clip>[\d.]+)(?P<tail>[^\n]*)"
)
_ANC_RE = re.compile(r"\banc=(?P<anc>[\d.]+)")
_LAUNCH_TARGET_RE = re.compile(r"cur_u=\d+/(?P<target>\d+)")
_EXP_RE = re.compile(r'"experiment"\s*:\s*"([^"]+)"')
_OUT_DIR_RE = re.compile(r"--out-dir\s+[^\s]*(?:[/\\])(tick\d+_[a-zA-Z0-9_\-]+)")


def _human_title(run_id: str) -> str:
    clean = re.sub(r"^tick\d+_", "", run_id)
    parts = [p for p in clean.split("_") if p]
    mapping = {
        "spec": "Spec",
        "specialist": "Specialist",
        "d": "D",
        "c": "C",
        "b": "B",
        "a": "A",
        "large": "Large",
        "med": "Med",
        "3080": "(3080)",
        "e4": "E4",
        "e3": "E3",
        "e2": "E2",
        "e1": "E1",
        "field": "Field",
        "direct": "Direct",
        "mirror": "Mirror",
        "clean": "Clean",
    }
    return " ".join(mapping.get(p.lower(), p) for p in parts) or run_id


def _parse_ppo_log(text: str) -> tuple[list[dict[str, Any]], int | None]:
    rows: list[dict[str, Any]] = []
    target_u: int | None = None
    for m in _LAUNCH_TARGET_RE.finditer(text):
        target_u = int(m.group("target"))
    by_u: dict[int, dict[str, Any]] = {}
    for m in _PPO_RE.finditer(text):
        u = int(m.group("u"))
        row: dict[str, Any] = {
            "u": u,
            "dec": int(m.group("dec").replace(",", "")),
            "dps": round(float(m.group("dps")), 0),
            "col_s": round(float(m.group("col")), 1),
            "opt_s": round(float(m.group("opt")), 1),
            "lr": float(m.group("lr")),
            "vf": round(float(m.group("vf")), 4),
            "ent": round(float(m.group("ent")), 3),
            "kl": round(float(m.group("kl")), 4),
            "clip": round(float(m.group("clip")), 3),
        }
        am = _ANC_RE.search(m.group("tail") or "")
        if am is not None:
            row["anc"] = round(float(am.group("anc")), 4)
        by_u[u] = row
    rows = [by_u[k] for k in sorted(by_u)]
    return rows, target_u


def _parse_ppo_jsonl(path: Path) -> list[dict[str, Any]]:
    by_u: dict[int, dict[str, Any]] = {}
    try:
        for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
            line = line.strip()
            if not line:
                continue
            raw = json.loads(line)
            u = raw.get("update")
            if not isinstance(u, int):
                continue
            row: dict[str, Any] = {
                "u": u,
                "dec": int(raw.get("total_decisions") or 0),
                "dps": round(float(raw.get("dec_per_s") or raw.get("dec_per_sec") or raw.get("dps") or 0.0), 0),
                "col_s": round(float(raw.get("col_s") or raw.get("collect_s") or 0.0), 1),
                "opt_s": round(float(raw.get("opt_s") or 0.0), 1),
                "lr": float(raw.get("lr") or 0.0),
                "vf": round(float(raw.get("vf_loss") or 0.0), 4),
                "ent": round(float(raw.get("entropy") or 0.0), 3),
                "kl": round(float(raw.get("approx_kl") or 0.0), 4),
                "clip": round(float(raw.get("clip_frac") or 0.0), 3),
            }
            if raw.get("anchor_wr") is not None:
                row["anc"] = round(float(raw["anchor_wr"]), 4)
            by_u[u] = row
    except Exception:
        return []
    return [by_u[k] for k in sorted(by_u)]


def _read_json(path: Path) -> dict[str, Any]:
    try:
        if path.is_file():
            return json.loads(path.read_text(encoding="utf-8", errors="replace"))
    except Exception:
        pass
    return {}


def _downsample(rows: list[dict[str, Any]], max_pts: int = 120) -> list[dict[str, Any]]:
    if len(rows) <= max_pts:
        return rows
    step = (len(rows) - 1) / (max_pts - 1)
    idxs = sorted({min(len(rows) - 1, int(round(i * step))) for i in range(max_pts)} | {len(rows) - 1})
    return [rows[i] for i in idxs]


def _guess_hardware(run_id: str, prov: dict, status: dict, is_cache_3080: bool, cu_obj: dict | None) -> str:
    low = run_id.lower()
    exp = str(status.get("experiment") or "").lower()
    if is_cache_3080 or "3080" in low or "3080" in exp:
        return "rtx 3080"
    if "g4" in low or "g4" in exp:
        return "colab g4"
    if "l4" in low or "l4" in exp:
        return "colab l4"
    # Check active Colab GPU if this run looks like a synced Colab run
    if (RUNS_DIR / run_id / "stage2b.log").is_file():
        gpu = (cu_obj or {}).get("active_gpu")
        if gpu and (cu_obj or {}).get("active_assignments", 0) > 0:
            return f"colab {str(gpu).lower()}"
        return "colab"
    return "local"


def _discover_run_sources() -> dict[str, dict[str, Any]]:
    """Return mapping `run_id -> {log_paths, jsonl_path, run_dir, is_3080}` for recent runs."""
    sources: dict[str, dict[str, Any]] = {}
    if RUNS_DIR.is_dir():
        for d in RUNS_DIR.iterdir():
            if not d.is_dir():
                continue
            logs = [p for p in (d / "stage2b.log", d / "run.log") if p.is_file()]
            jsonl = d / "M50" / "ppo_log.jsonl"
            if not logs and not jsonl.is_file():
                continue
            sources[d.name] = {
                "run_dir": d,
                "logs": logs,
                "jsonl": jsonl if jsonl.is_file() else None,
                "is_3080": "3080" in d.name.lower(),
            }

    # Also scan `.cache/*.log` for local 3080 scheduled-task logs (e.g. `spec_d_med_3080.log`)
    if CACHE_DIR.is_dir():
        cutoff = time.time() - 7 * 86400
        for p in CACHE_DIR.glob("*.log"):
            try:
                st = p.stat()
            except OSError:
                continue
            if st.st_mtime < cutoff or st.st_size < 200 or st.st_size > 20 * 1024 * 1024:
                continue
            if "watchdog" in p.name.lower() or "publisher" in p.name.lower() or "acquire" in p.name.lower():
                continue
            try:
                txt = p.read_text(encoding="utf-8", errors="replace")
            except OSError:
                continue
            if "[ppo u" not in txt:
                continue
            stem = p.stem
            # Match to existing `runs/tick4_<stem>` or `runs/<stem>` if present
            matched_id = None
            for cand in (stem, f"tick4_{stem}", f"tick3_{stem}"):
                if cand in sources or (RUNS_DIR / cand).is_dir():
                    matched_id = cand
                    break
            if matched_id is None:
                m_out = _OUT_DIR_RE.search(txt)
                if m_out:
                    matched_id = m_out.group(1)
            rid = matched_id or stem
            entry = sources.setdefault(rid, {
                "run_dir": RUNS_DIR / rid if (RUNS_DIR / rid).is_dir() else None,
                "logs": [],
                "jsonl": (RUNS_DIR / rid / "M50" / "ppo_log.jsonl") if (RUNS_DIR / rid / "M50" / "ppo_log.jsonl").is_file() else None,
                "is_3080": "3080" in p.name.lower() or "3080" in rid.lower(),
            })
            if p not in entry["logs"]:
                entry["logs"].append(p)
            if "3080" in p.name.lower():
                entry["is_3080"] = True
    return sources


def build_nightly_state(
    cu_obj: dict[str, Any] | None = None,
    gpu_obj: dict[str, Any] | None = None,
    *,
    now: float | None = None,
) -> dict[str, Any]:
    now_ts = float(now if now is not None else time.time())
    sources = _discover_run_sources()
    runs: list[dict[str, Any]] = []

    for run_id, src in sources.items():
        run_dir: Path | None = src["run_dir"]
        prov = _read_json(run_dir / "run_provenance.json") if run_dir else {}
        status = _read_json(run_dir / "status.json") if run_dir else {}

        rows: list[dict[str, Any]] = []
        target_u: int | None = prov.get("target_updates") or status.get("target_updates") or status.get("update")
        best_mtime = 0.0

        for lp in src["logs"]:
            try:
                mt = lp.stat().st_mtime
                best_mtime = max(best_mtime, mt)
                parsed, t_u = _parse_ppo_log(lp.read_text(encoding="utf-8", errors="replace"))
                if len(parsed) > len(rows):
                    rows = parsed
                if t_u and not target_u:
                    target_u = t_u
            except OSError:
                continue

        if src["jsonl"] is not None:
            try:
                mt = src["jsonl"].stat().st_mtime
                best_mtime = max(best_mtime, mt)
                jrows = _parse_ppo_jsonl(src["jsonl"])
                if len(jrows) >= len(rows):
                    rows = jrows
            except OSError:
                pass

        if not rows:
            continue

        latest = rows[-1]
        first = rows[0]
        cur_u = int(latest["u"])
        tgt_u = int(target_u) if target_u else max(cur_u, 240)
        age_s = max(0.0, now_ts - best_mtime)

        is_done = (status.get("phase") == "done") or (cur_u >= tgt_u and tgt_u > 0)
        if is_done:
            state = "done"
        elif age_s <= 900.0:
            state = "live"
        else:
            state = "stale"

        # Rolling average sec/update over last 10 updates for clean ETA
        recent = rows[-10:]
        sec_per_u = None
        eta_epoch = None
        if recent and state == "live" and cur_u < tgt_u:
            spus = [r["col_s"] + r["opt_s"] for r in recent if (r.get("col_s", 0) + r.get("opt_s", 0)) > 0]
            if spus:
                sec_per_u = round(sum(spus) / len(spus), 1)
                eta_epoch = int(now_ts + sec_per_u * (tgt_u - cur_u))
            elif latest.get("dps", 0) > 0:
                dec_per_u = 262144
                sec_per_u = round(dec_per_u / latest["dps"], 1)
                eta_epoch = int(now_ts + sec_per_u * (tgt_u - cur_u))

        anc_delta = None
        if "anc" in latest and "anc" in first:
            anc_delta = round((latest["anc"] - first["anc"]) * 100.0, 2)

        hw = _guess_hardware(run_id, prov, status, bool(src["is_3080"]), cu_obj)
        ckpts = 0
        if run_dir and (run_dir / "M50").is_dir():
            ckpts = len(list((run_dir / "M50").glob("ditto_ppo_u*.pt")))

        series = [
            {k: r[k] for k in ("u", "anc", "vf", "ent", "dps") if k in r}
            for r in _downsample(rows, max_pts=100)
        ]

        runs.append({
            "id": run_id,
            "title": _human_title(run_id),
            "hardware": hw,
            "state": state,
            "update": cur_u,
            "target_updates": tgt_u,
            "pct": round(min(100.0, 100.0 * cur_u / max(tgt_u, 1)), 1),
            "decisions": latest["dec"],
            "dps": int(latest["dps"]),
            "col_s": latest["col_s"],
            "opt_s": latest["opt_s"],
            "sec_per_u": sec_per_u,
            "eta_epoch": eta_epoch,
            "anc": latest.get("anc"),
            "anc_delta_pp": anc_delta,
            "vf": latest["vf"],
            "ent": latest["ent"],
            "kl": latest["kl"],
            "lr": latest["lr"],
            "ckpts": ckpts,
            "age_sec": int(age_s),
            "mtime": int(best_mtime),
            "series": series,
        })

    live_runs = sorted([r for r in runs if r["state"] == "live"], key=lambda r: (-r["mtime"], r["id"]))
    done_runs = sorted([r for r in runs if r["state"] == "done"], key=lambda r: (-r["mtime"], r["id"]))[:5]
    stale_runs = sorted([r for r in runs if r["state"] == "stale" and r["age_sec"] < 48 * 3600], key=lambda r: (-r["mtime"], r["id"]))[:2]

    colab_strip = None
    if cu_obj is not None:
        colab_strip = {
            "active": int(cu_obj.get("active_assignments") or 0),
            "gpu": cu_obj.get("active_gpu"),
            "rate": cu_obj.get("rate_per_hour"),
            "balance": cu_obj.get("balance"),
            "run_used": cu_obj.get("active_run_used"),
            "runway_h": cu_obj.get("runway_hours"),
        }

    local_gpu = None
    if gpu_obj is not None:
        local_gpu = {
            "name": gpu_obj.get("name"),
            "util_pct": gpu_obj.get("util_pct"),
            "vram_used_mb": gpu_obj.get("vram_used_mb") or gpu_obj.get("mem_used_mib") or gpu_obj.get("vram_used_mib"),
            "vram_total_mb": gpu_obj.get("vram_total_mb") or gpu_obj.get("mem_total_mib") or gpu_obj.get("vram_total_mib"),
            "temp_c": gpu_obj.get("temp_c"),
            "power_w": gpu_obj.get("power_w"),
        }

    return {
        "schema": "ditto-nightly/1",
        "updated_utc": datetime.fromtimestamp(now_ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "updated_epoch": int(now_ts),
        "colab": colab_strip,
        "local_gpu": local_gpu,
        "live": live_runs,
        "stale": stale_runs,
        "recent_done": [
            {k: r[k] for k in ("id", "title", "hardware", "update", "target_updates", "decisions", "dps", "anc", "anc_delta_pp", "vf", "mtime")}
            for r in done_runs
        ],
    }


if __name__ == "__main__":
    print(json.dumps(build_nightly_state(), indent=2))
