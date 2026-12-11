"""Single unified, rate-limit-safe telemetry publisher for Ditto (Training + Ranked Live).

Batches `live.json` (local HUD) and `metrics.json` (active Colab or local training run)
into a SINGLE GitHub Gist PATCH per cycle (<= 40 PATCHes/hour) so it never trips
GitHub's Gist secondary write rate limit. Designed to run silently under pythonw.exe.
"""
from __future__ import annotations

import argparse
import json
import os
import sqlite3
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from tools import _ditto_root  # noqa: E402

ROOT = _ditto_root.ensure_import_paths()

from live.publish_live import DEFAULT_JOURNAL, archive_battle_logs, fetch_local_status, sanitize_for_public  # noqa: E402
from tools import publish_ditto6 as d6  # noqa: E402
from tools.publish_ditto6 import fetch_ditto6_state  # noqa: E402
from tools.publish_nightly import build_nightly_state  # noqa: E402

GIST_ID = "5ed601b0816b7f3a5fa5ff536b476f75"
COLAB_EXE = str(Path.home() / ".local" / "bin" / "colab.exe")
COLAB_CFG = str(ROOT / ".cache" / "colab-sessions.json")
LEDGER_PATH = ROOT / ".cache" / "colab_ledger.jsonl"
PLAN_PATH = ROOT / ".cache" / "colab_plan.json"
CHECK_SCRIPT = str(ROOT / ".cache" / "colab_check_active.py")
LOG_PATH = ROOT / ".cache" / "unified-publisher.log"
_CU_CACHE: tuple[float, dict | None] = (0.0, None)


def fetch_compute_units(ttl_sec: float = 90.0) -> dict | None:
    """Read live Colab CU balance/burn rate + project ledger totals (0 CU, cached)."""
    global _CU_CACHE
    now = time.time()
    if _CU_CACHE[1] is not None and (now - _CU_CACHE[0]) < ttl_sec:
        return _CU_CACHE[1]
    if not Path(COLAB_EXE).exists() or not Path(COLAB_CFG).exists():
        return _CU_CACHE[1]
    try:
        r = subprocess.run(
            [COLAB_EXE, "--auth=oauth2", "--config", COLAB_CFG, "usage"],
            capture_output=True, text=True, timeout=20,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        txt = (r.stdout or "") + "\n" + (r.stderr or "")
        bal = rate = None
        active = 0
        for ln in txt.splitlines():
            low = ln.strip().lower()
            if low.startswith("current balance:"):
                bal = float(ln.split(":", 1)[1].strip().split()[0])
            elif low.startswith("usage rate:"):
                rate = float(ln.split(":", 1)[1].strip().split("/")[0])
            elif low.startswith("active assignments:"):
                active = int(ln.split(":", 1)[1].strip().split()[0])
        if bal is None:
            return _CU_CACHE[1]

        pool_start = bal
        active_run_start = None
        active_run_name = None
        active_gpu = None
        if LEDGER_PATH.exists():
            rows = []
            for raw in LEDGER_PATH.read_text(encoding="utf-8", errors="replace").splitlines():
                raw = raw.strip()
                if not raw:
                    continue
                try:
                    rows.append(json.loads(raw))
                except Exception:
                    continue
            starts = [float(x["cu_before"]) for x in rows if x.get("event") == "start" and x.get("cu_before") is not None]
            if starts:
                pool_start = max(starts[0], bal)
            open_sessions: dict[str, dict] = {}
            for x in rows:
                s = x.get("session")
                if not s:
                    continue
                if x.get("event") == "start":
                    open_sessions[s] = x
                elif x.get("event") == "stop":
                    open_sessions.pop(s, None)
            if open_sessions:
                latest_open = list(open_sessions.values())[-1]
                active_run_start = float(latest_open["cu_before"]) if latest_open.get("cu_before") is not None else None
                active_run_name = latest_open.get("run_name")
                active_gpu = latest_open.get("gpu")

        project_used = round(max(0.0, pool_start - bal), 2)
        active_run_used = round(max(0.0, active_run_start - bal), 2) if (active_run_start is not None and active > 0) else 0.0
        rate_val = round(float(rate or 0.0), 2)
        runway_h = round(bal / rate_val, 1) if rate_val > 0.01 else None

        plan_refresh = None
        if PLAN_PATH.exists():
            try:
                plan_refresh = json.loads(PLAN_PATH.read_text(encoding="utf-8-sig"))
            except Exception:
                plan_refresh = None

        obj = {
            "balance": round(bal, 2),
            "pool_total": round(pool_start, 2),
            "project_used": project_used,
            "rate_per_hour": rate_val,
            "active_assignments": active,
            "active_run_used": active_run_used,
            "active_run_name": active_run_name if active > 0 else None,
            "active_gpu": active_gpu if active > 0 else None,
            "runway_hours": runway_h,
            "refresh": plan_refresh,
            "updated_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        }
        _CU_CACHE = (now, obj)
        return obj
    except Exception as exc:
        log(f"cu usage skip: {exc}")
        return _CU_CACHE[1]


def log(msg: str) -> None:
    line = f"[{datetime.now().strftime('%H:%M:%S')}] {msg}\n"
    try:
        LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
        with LOG_PATH.open("a", encoding="utf-8") as f:
            f.write(line)
    except Exception:
        pass


def fetch_colab_metrics(session: str, run_label: str) -> dict | None:
    snap = None
    # For Exp #15, read the watchdog's piggybacked local snapshot instead of firing a competing
    # `colab exec` on the same Jupyter kernel & colab-sessions.json lock!
    if session == "ditto-exp15":
        snap_path = ROOT / ".cache" / "exp15_live_snapshot.json"
        if snap_path.is_file() and (time.time() - snap_path.stat().st_mtime) < 420.0:
            try:
                snap = json.loads(snap_path.read_text(encoding="utf-8"))
            except Exception:
                snap = None
        if snap is None:
            return None
    else:
        check_script = ROOT / "colab/check_hammers_active.py" if session in ("ditto-exp13", "ditto-exp15") else Path(CHECK_SCRIPT)
        if not check_script.exists() or not Path(COLAB_CFG).exists():
            return None
        r = subprocess.run(
            [COLAB_EXE, "--auth=oauth2", "--config", COLAB_CFG, "exec", "-s", session, "--timeout", "60", "-f", str(check_script)],
            capture_output=True, text=True, timeout=90, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        out = (r.stdout or "") + "\n" + (r.stderr or "")
        s_idx = out.find("__EXP_JSON_START__")
        e_idx = out.find("__EXP_JSON_END__")
        if s_idx < 0 or e_idx < 0:
            return None
        snap = json.loads(out[s_idx + len("__EXP_JSON_START__") : e_idx].strip())
    st = snap.get("status") or {}
    if session == "ditto-exp15" and not st.get("phase"):
        return None
    el_min = 0.0
    if st.get("started_at"):
        try:
            from datetime import timezone
            dt0 = datetime.strptime(st["started_at"], "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)
            el_min = round(max(0.0, (datetime.now(timezone.utc) - dt0).total_seconds() / 60.0), 1)
        except Exception:
            pass
    dist_rows = snap.get("distill_rows") or []
    ppo_rows = snap.get("ppo_rows") or []
    exit_rows = snap.get("exit_rows") or []
    ppo_evals = [
        {
            "update": row["update"],
            "decisions": row["total_decisions"],
            "elapsed_s": row.get("elapsed_s"),
            "eval_vs_live": row.get("eval_vs_live"),
            "eval_vs_native": row.get("eval_vs_native"),
            "eval_vs_anchor_mirror": row.get("eval_vs_anchor_mirror"),
        }
        for row in ppo_rows
        if "eval_vs_live" in row or "eval_vs_native" in row
    ]
    return {
        "schema": "ditto-tracker/1",
        "updated_utc": snap["updated_utc"],
        "run_name": snap.get("run_label") or run_label,
        "status": {
            "phase": st.get("phase", "phase1_distill"),
            "preset": st.get("preset", "large (10.65M body · 6L×384d)"),
            "started_at": st.get("started_at"),
            "elapsed_min": el_min,
            "budget_min": st.get("budget_min", 60.0),
            "error": st.get("error"),
        },
        "gpu": snap.get("gpu"),
        "distill": {
            "count": len(dist_rows),
            "latest": dist_rows[-1] if dist_rows else None,
            "series": dist_rows[-200:],
        },
        "phase2_eval": snap.get("phase2_eval") or {},
        "ppo": {
            "count": len(ppo_rows),
            "latest": ppo_rows[-1] if ppo_rows else None,
            "series": [{k: v for k, v in row.items() if not k.startswith("eval_")} for row in ppo_rows],
            "evals": ppo_evals,
        },
        "exit": {
            "count": len(exit_rows),
            "latest": exit_rows[-1] if exit_rows else None,
            "series": exit_rows,
        },
        "phase4_eval": snap.get("phase4_eval") or {},
        "log_tail": (snap.get("log_tail") or [])[-18:],
    }


LEGACY_METRICS_SOURCES = (
    ROOT / ".cache" / "exp15_live_snapshot.json",
    ROOT / ".cache" / "exp15_launcher.log",
)


def _legacy_metrics_mtime() -> float | None:
    best = None
    for p in LEGACY_METRICS_SOURCES:
        try:
            if p.is_file():
                best = p.stat().st_mtime if best is None else max(best, p.stat().st_mtime)
        except OSError:
            continue
    return best


def fetch_tick2_spec_a_metrics(
    run_dir: Path | None = None,
    session: str | None = None,
    *,
    now: float | None = None,
) -> dict | None:
    """`ditto-tracker/1` metrics.json for Tick 2 Specialist-A from watchdog-synced local files only.

    Zero `colab exec` calls (no kernel/session-lock contention with the detached watchdog).
    `updated_utc` is the newest sync mtime, so a dead watchdog reads as stale on the dashboard.
    """
    st = d6.load_tick2_specialist_a(run_dir, session, now=now)
    if st is None:
        return None
    run_dir = run_dir if run_dir is not None else d6.TICK2_SPEC_A_DIR
    session = session if session is not None else d6.TICK2_SPEC_A_SESSION
    rows, _src = d6.load_tick2_ppo_rows(run_dir, session)
    rows = [d6._scrub(r) for r in rows]
    meta = st.get("meta") or {}
    phase = {
        "training": "phase2_tick2_training",
        "launching": "phase2_tick2_launching",
        "stale": "phase2_tick2_stale",
        "done": "phase2_tick2_done",
        "failed": "phase2_tick2_failed",
    }.get(st["status"], "phase2_tick2_" + str(st["status"]))
    started_at = None
    elapsed_min = 0.0
    epoch = meta.get("alloc_start_epoch")
    synced_ts = None
    if st.get("synced_utc"):
        synced_ts = datetime.strptime(st["synced_utc"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).timestamp()
    if isinstance(epoch, (int, float)) and epoch > 0:
        started_at = datetime.fromtimestamp(float(epoch), tz=timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
        ref = synced_ts if synced_ts is not None else (time.time() if now is None else now)
        elapsed_min = round(max(0.0, (ref - float(epoch)) / 60.0), 1)
    gpu = meta.get("gpu")
    return {
        "schema": "ditto-tracker/1",
        "updated_utc": st.get("synced_utc") or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "run_name": st["run_name"],
        "status": {
            "phase": phase,
            "preset": f"Ditto 6 · Tick 2 Specialist-A · {st['target_updates']}u · {st['host']}",
            "started_at": started_at,
            "elapsed_min": elapsed_min,
            "budget_min": float(meta.get("max_minutes") or 0.0) or None,
            "error": None if st["status"] != "failed" else "tick2 runner reported failed",
            "sync_age_s": st.get("sync_age_s"),
        },
        "gpu": {"name": str(gpu), "util_pct": None} if gpu else None,
        "distill": {"count": 0, "latest": None, "series": []},
        "phase2_eval": {},
        "ppo": {
            "count": len(rows),
            "latest": rows[-1] if rows else None,
            "series": _downsample_series(rows, 220),
            "evals": [],
        },
        "exit": {"count": 0, "latest": None, "series": []},
        "phase4_eval": {},
        "log_tail": (st.get("log_tail") or [])[-18:],
    }


def select_local_tick2_metrics(now: float | None = None) -> dict | None:
    """Return Tick 2 metrics when its synced files exist and are at least as fresh as legacy local sources."""
    t2_mtime = d6.tick2_sync_mtime(d6.TICK2_SPEC_A_DIR, d6.TICK2_SPEC_A_SESSION)
    if t2_mtime is None:
        return None
    legacy = _legacy_metrics_mtime()
    if legacy is not None and legacy > t2_mtime:
        return None
    return fetch_tick2_spec_a_metrics(now=now)


GIST_REPO = ROOT / ".cache" / "gist_repo"


def patch_gist_files(gist_id: str, files_map: dict[str, dict]) -> None:
    """Update Gist files via git push --force (avoids GitHub REST Gist PATCH secondary rate limits)."""
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    if not (GIST_REPO / ".git").exists():
        GIST_REPO.parent.mkdir(parents=True, exist_ok=True)
        r = subprocess.run(
            ["git", "clone", f"https://gist.github.com/{gist_id}.git", str(GIST_REPO)],
            capture_output=True, text=True, timeout=30, creationflags=flags,
        )
        if r.returncode != 0:
            raise RuntimeError(f"git clone gist failed: {r.stderr.strip()}")
    for fname, obj in files_map.items():
        (GIST_REPO / fname).write_text(json.dumps(obj, separators=(",", ":")), encoding="utf-8")
    subprocess.run(["git", "add", *list(files_map.keys())], cwd=str(GIST_REPO), check=True, capture_output=True, creationflags=flags)
    r_c = subprocess.run(
        ["git", "commit", "--amend", "-m", "telemetry", "--allow-empty"],
        cwd=str(GIST_REPO), capture_output=True, text=True, creationflags=flags,
    )
    if r_c.returncode != 0:
        subprocess.run(
            ["git", "commit", "-m", "telemetry", "--allow-empty"],
            cwd=str(GIST_REPO), check=True, capture_output=True, text=True, creationflags=flags,
        )
    r_p = subprocess.run(
        ["git", "push", "--force", "origin", "HEAD"],
        cwd=str(GIST_REPO), capture_output=True, text=True, timeout=30, creationflags=flags,
    )
    if r_p.returncode != 0:
        raise RuntimeError(f"git push gist failed: {r_p.stderr.strip()}")


def _exp15_launcher_is_running() -> bool:
    try:
        r = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command",
             "(Get-ScheduledTask -TaskName DittoExp15Launcher -ErrorAction SilentlyContinue).State"],
            capture_output=True, text=True, timeout=6,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return r.stdout.strip().lower() == "running"
    except Exception:
        return False


def fetch_exp15_launcher_fallback(cu_obj: dict | None) -> dict | None:
    """Publish live Exp #15 GPU queue / chunk-upload / compile telemetry, or latest release status when idle."""
    log_path = ROOT / ".cache" / "exp15_launcher.log"
    lines = (
        [ln.strip() for ln in log_path.read_text(encoding="utf-8", errors="replace").splitlines() if ln.strip()]
        if log_path.exists() else []
    )
    tail = lines[-14:]
    latest = tail[-1] if tail else ""
    active_cnt = int((cu_obj or {}).get("active_assignments") or 0)
    launcher_running = _exp15_launcher_is_running()

    if active_cnt > 0 or (launcher_running and any(
        tok in latest for tok in ("ALLOCATED", "Uploading", "uploaded", "Extracting", "Bootstrap", "Launching")
    )):
        phase, err = "startup", None
    elif launcher_running:
        phase, err = "waiting_gpu", None
    else:
        # Launcher is idle & no active GPU: report the real latest Exp #15 release.json instead of fake WAITING GPU.
        rec_root = ROOT / "runs" / "exp15_colab_receipts"
        rel = None
        if rec_root.is_dir():
            dirs = sorted([d for d in rec_root.iterdir() if d.is_dir() and (d / "release.json").is_file()], reverse=True)
            if dirs:
                try:
                    rel = json.loads((dirs[0] / "release.json").read_text(encoding="utf-8"))
                except Exception:
                    rel = None
        if rel:
            rtxt = str(rel.get("reason") or "incomplete")
            phase = rtxt if rtxt in ("done", "fail", "incomplete") else "incomplete"
            err = None if phase == "done" else rtxt
            tail = [f"[exp15] Idle (0 active GPUs). Latest release: {rtxt}"]
        else:
            return None

    return {
        "schema": "ditto-tracker/1",
        "updated_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "run_name": "exp15_pfsp_ab (Colab G4/A100/H100 · Issue #22)",
        "status": {
            "phase": phase,
            "preset": "Exp #15 bounded deck-family PFSP (E4 -> A45 vs B45)",
            "started_at": None,
            "elapsed_min": 0.0,
            "budget_min": 270.0,
            "error": err,
        },
        "gpu": None,
        "distill": {"count": 0, "latest": None, "series": []},
        "phase2_eval": {},
        "ppo": {"count": 0, "latest": None, "series": [], "evals": []},
        "exit": {"count": 0, "latest": None, "series": []},
        "phase4_eval": {},
        "log_tail": tail,
    }


def _read_text_smart(path: Path) -> str:
    """Read UTF-8 or PowerShell UTF-16LE log files cleanly."""
    raw = path.read_bytes()
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")) or b"\x00" in raw[:256]:
        return raw.decode("utf-16", errors="replace").replace("\x00", "")
    return raw.decode("utf-8", errors="replace")


def _sanitize_line(line: str) -> str:
    """Strip local paths/usernames before publishing log tails to the Gist."""
    import re
    s = line.replace("\x00", "").strip()
    s = re.sub(r"[A-Za-z]:[\\/][^\s'\"`,;)]+", lambda m: Path(m.group(0)).name, s)
    s = re.sub(r"/(?:Users|home)/[^\s'\"`,;)]+", lambda m: Path(m.group(0)).name, s)
    return s[:220]


def fetch_local_gpu() -> dict | None:
    try:
        r = subprocess.run(
            [
                "nvidia-smi",
                "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True, text=True, timeout=5,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if r.returncode != 0 or not r.stdout.strip():
            return None
        parts = [x.strip() for x in r.stdout.strip().splitlines()[0].split(",")]
        return {
            "name": parts[0],
            "util_pct": float(parts[1]),
            "vram_used_mb": float(parts[2]),
            "vram_total_mb": float(parts[3]),
            "temp_c": float(parts[4]),
            "power_w": float(parts[5]),
        }
    except Exception:
        return None


_TASK_STATE_MAP = {"0": "Unknown", "1": "Disabled", "2": "Queued", "3": "Ready", "4": "Running"}


def _autoresearch_tasks(pattern: str = "DittoAutoresearch*") -> list[dict]:
    try:
        r = subprocess.run(
            [
                "powershell", "-NoProfile", "-NonInteractive", "-Command",
                f"Get-ScheduledTask -TaskName '{pattern}' -ErrorAction SilentlyContinue | ForEach-Object {{ [pscustomobject]@{{ TaskName=$_.TaskName; State=$_.State.ToString() }} }} | ConvertTo-Json -Compress",
            ],
            capture_output=True, text=True, timeout=6,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        raw = (r.stdout or "").strip()
        if not raw:
            return []
        val = json.loads(raw)
        rows = val if isinstance(val, list) else [val]
        out = []
        for x in rows:
            st = str(x.get("State", ""))
            st = _TASK_STATE_MAP.get(st, st)
            out.append({"name": str(x.get("TaskName", "")), "state": st})
        return out
    except Exception:
        return []


def _downsample_series(series: list[dict], max_points: int = 120) -> list[dict]:
    if len(series) <= max_points:
        return series
    step = (len(series) - 1) / float(max_points - 1)
    idxs = sorted({int(round(i * step)) for i in range(max_points)})
    return [series[i] for i in idxs]


def fetch_scratch_state() -> dict | None:
    """Collect Stage 2 Pure-From-Scratch live training progress, arm curves, and ledger (zero local paths)."""
    import csv
    import re
    ar_dir = ROOT / "autoresearch"
    ledger_path = ar_dir / "scratch_results.tsv"
    runs_root = ROOT / "runs"

    ledger_rows: list[dict] = []
    if ledger_path.is_file():
        try:
            with ledger_path.open("r", encoding="utf-8", errors="replace", newline="") as f:
                for row in csv.DictReader(f, delimiter="\t"):
                    st = (row.get("status") or "").strip()
                    if st == "smoke":
                        continue
                    def _f(key: str, nd: int = 4):
                        v = (row.get(key) or "").strip()
                        if not v:
                            return None
                        try:
                            return round(float(v), nd)
                        except ValueError:
                            return None
                    def _i(key: str):
                        v = (row.get(key) or "").strip()
                        if not v:
                            return None
                        try:
                            return int(float(v))
                        except ValueError:
                            return None
                    notes_raw = (row.get("notes") or "").strip()
                    notes_clean = _sanitize_line(notes_raw) if notes_raw else ""
                    ledger_rows.append({
                        "ts_utc": (row.get("timestamp_utc") or "").strip(),
                        "commit": ((row.get("commit") or "").strip())[:8],
                        "preset": (row.get("preset") or "").strip(),
                        "experiment": (row.get("experiment") or "").strip(),
                        "arm": (row.get("arm") or "").strip(),
                        "updates": _i("updates"),
                        "total_decisions": _i("total_decisions"),
                        "h2h_vs_base_pp": _f("h2h_vs_base_pp", 2),
                        "h2h_ci95_lo": _f("h2h_ci95_lo", 2),
                        "h2h_ci95_hi": _f("h2h_ci95_hi", 2),
                        "vs_anchor_wr": _f("vs_anchor_wr", 4),
                        "self_prog": "self_prog_censor_bounds" in notes_raw,
                        "censored_rate": _f("censored_rate", 4),
                        "final_entropy": _f("final_entropy", 4),
                        "dec_per_s": _f("dec_per_s", 1),
                        "status": st,
                        "notes": notes_clean,
                    })
        except Exception as exc:
            log(f"scratch ledger skip: {exc}")

    tasks = _autoresearch_tasks("DittoScratch*")
    running_task = next((t for t in tasks if t["state"].lower() == "running"), None)

    scratch_dirs = []
    if runs_root.is_dir():
        scratch_dirs = sorted(
            [d for d in runs_root.iterdir() if d.is_dir() and d.name.startswith("scratch_")],
            key=lambda d: max(
                [d.stat().st_mtime]
                + [p.stat().st_mtime for p in d.glob("*") if p.exists()]
                + [p.stat().st_mtime for p in d.glob("*/*") if p.exists()]
            ),
            reverse=True,
        )

    out: dict = {
        "schema": "ditto-scratch/1",
        "task_name": running_task["name"] if running_task else (tasks[0]["name"] if tasks else None),
        "task_state": running_task["state"] if running_task else ("Idle" if not tasks else "Ready"),
        "run_slug": None,
        "preset": "small",
        "phase": "idle",
        "active_arm": None,
        "target_updates": None,
        "planned_arms": [],
        "arms": [],
        "ledger": ledger_rows,
        "log_tail": [],
    }

    if scratch_dirs:
        latest_dir = scratch_dirs[0]
        out["run_slug"] = latest_dir.name

        # Parse planned arms, preset, and target updates from _run_task.ps1 if present
        runner = latest_dir / "_run_task.ps1"
        if runner.is_file():
            try:
                rtxt = _read_text_smart(runner)
                m_u = re.search(r"--updates\s+(\d+)", rtxt)
                if m_u:
                    out["target_updates"] = int(m_u.group(1))
                m_p = re.search(r"--preset\s+(small|med|large)", rtxt)
                if m_p:
                    out["preset"] = m_p.group(1)
                m_a = re.search(r"--arm\s+([A-Za-z0-9_ ]+?)(?:\s+--|\s*>|\s*\")", rtxt)
                if m_a:
                    out["planned_arms"] = [tok for tok in m_a.group(1).strip().split() if tok]
            except Exception:
                pass

        arm_dirs = sorted(
            [d for d in latest_dir.iterdir() if d.is_dir()],
            key=lambda d: d.stat().st_ctime,
        )
        for ad in arm_dirs:
            ppo_jsonl = ad / "ppo_log.jsonl"
            scratch_json = ad / "scratch.json"
            series = []
            if ppo_jsonl.is_file():
                for ln in ppo_jsonl.read_text(encoding="utf-8", errors="replace").splitlines():
                    ln = ln.strip()
                    if not ln:
                        continue
                    try:
                        r = json.loads(ln)
                        series.append({
                            "u": r.get("update"),
                            "dec": r.get("total_decisions"),
                            "dec_s": round(float(r["dec_per_s"]), 1) if r.get("dec_per_s") is not None else None,
                            "vf": round(float(r["vf_loss"]), 4) if r.get("vf_loss") is not None else None,
                            "ent": round(float(r["entropy"]), 4) if r.get("entropy") is not None else None,
                            "kl": round(float(r["approx_kl"]), 5) if r.get("approx_kl") is not None else None,
                            "clip": round(float(r["clip_frac"]), 4) if r.get("clip_frac") is not None else None,
                            "es": bool(r.get("early_stop", False)),
                        })
                    except Exception:
                        continue
            # Deduplicate by update keeping latest attempt row if native retry occurred
            by_u: dict[int, dict] = {}
            for pt in series:
                u = pt.get("u")
                if u is not None:
                    by_u[int(u)] = pt
            ordered_series = [by_u[k] for k in sorted(by_u)]

            rec = None
            if scratch_json.is_file():
                try:
                    rec = json.loads(scratch_json.read_text(encoding="utf-8"))
                except Exception:
                    rec = None

            target_u = out["target_updates"] or (rec.get("contract", {}).get("updates") if rec else None)
            if rec is not None:
                arm_status = "done"
            elif target_u and ordered_series and ordered_series[-1]["u"] >= target_u:
                arm_status = "evaluating"
            elif ordered_series:
                arm_status = "training"
            else:
                arm_status = "starting"

            arm_entry: dict = {
                "arm": ad.name,
                "status": arm_status,
                "updates": ordered_series[-1]["u"] if ordered_series else 0,
                "target_updates": target_u,
                "latest": ordered_series[-1] if ordered_series else None,
                "series": _downsample_series(ordered_series, 120),
            }
            if rec is not None:
                h2h = rec.get("h2h") or {}
                anc = rec.get("self_prog") or rec.get("anchor") or {}
                h_sc = h2h.get("half_credit_score")
                h_ci = h2h.get("paired_95_ci") or []
                a_sc = anc.get("half_credit_score")
                a_ci = anc.get("paired_95_ci") or []
                arm_entry.update({
                    "h2h_vs_base_pp": round(100.0 * (float(h_sc) - 0.5), 2) if h_sc is not None else None,
                    "h2h_ci95_pp": [round(100.0 * (float(h_ci[0]) - 0.5), 2), round(100.0 * (float(h_ci[1]) - 0.5), 2)] if len(h_ci) == 2 else None,
                    "self_prog": "self_prog" in rec,
                    "vs_anchor_wr": round(float(a_sc), 4) if a_sc is not None else None,
                    "anchor_ci95": [round(float(a_ci[0]), 4), round(float(a_ci[1]), 4)] if len(a_ci) == 2 else None,
                    "censored_rate": round(float(h2h.get("censored", 0)) / max(1, int(h2h.get("games", 1))), 4),
                    "native_retries": int(rec.get("native_retries", 0) or 0),
                })
            out["arms"].append(arm_entry)

        if out["arms"]:
            cur = out["arms"][-1]
            out["active_arm"] = cur["arm"]
            if running_task:
                out["phase"] = cur["status"] if cur["status"] in ("training", "evaluating", "starting") else "transitioning"
            else:
                out["phase"] = "done" if all(a["status"] == "done" for a in out["arms"]) else "idle"

        stdout_p = latest_dir / "stdout.log"
        if stdout_p.is_file():
            try:
                raw_lines = [ln.strip() for ln in _read_text_smart(stdout_p).splitlines() if ln.strip()]
                out["log_tail"] = [_sanitize_line(ln) for ln in raw_lines[-12:]]
            except Exception:
                pass

    return out


def fetch_autoresearch_state(cu_obj: dict | None) -> dict | None:
    """Collect local RTX 3080 autoresearch ledger, active run progress, GPU stats, and queue."""
    import csv
    ar_dir = ROOT / "autoresearch"
    ledger_path = ar_dir / "results.tsv"
    runs_dir = ROOT / "runs" / "autoresearch"
    if not ar_dir.is_dir():
        return None

    ledger_rows: list[dict] = []
    if ledger_path.is_file():
        try:
            with ledger_path.open("r", encoding="utf-8", errors="replace", newline="") as f:
                for row in csv.DictReader(f, delimiter="\t"):
                    clean = {}
                    for k, v in row.items():
                        if k is None:
                            continue
                        s = (v or "").strip()
                        if k in ("updates",):
                            clean[k] = int(s) if s else None
                        elif k in ("dev_delta_pp", "ci95_lo", "ci95_hi", "mirror_delta_pp", "live_dev_brier", "dec_per_s"):
                            try:
                                clean[k] = round(float(s), 4) if s else None
                            except ValueError:
                                clean[k] = None
                        elif k == "commit":
                            clean[k] = s[:8]
                        elif k == "timestamp_utc":
                            clean["ts_utc"] = s
                        elif k == "experiment":
                            clean["exp_id"] = s
                        else:
                            clean[k] = s
                    ledger_rows.append(clean)
        except Exception as exc:
            log(f"autoresearch ledger skip: {exc}")

    tasks = _autoresearch_tasks()
    running_task = next((t for t in tasks if t["state"].lower() == "running"), None)

    active_run: dict = {
        "task_name": running_task["name"] if running_task else (tasks[0]["name"] if tasks else None),
        "task_state": running_task["state"] if running_task else ("Idle" if not tasks else tasks[0]["state"]),
        "run_slug": None,
        "arm": None,
        "phase": "idle",
        "ppo": {"count": 0, "target_updates": None, "latest": None, "series": []},
        "arms_in_run": [],
        "log_tail": [],
    }

    if runs_dir.is_dir():
        ts_dirs = sorted(
            [d for d in runs_dir.iterdir() if d.is_dir() and d.name[:4].isdigit()],
            key=lambda d: d.stat().st_mtime,
            reverse=True,
        )
        if ts_dirs:
            latest_run = ts_dirs[0]
            active_run["run_slug"] = latest_run.name
            arm_dirs = sorted([d for d in latest_run.iterdir() if d.is_dir()], key=lambda d: d.stat().st_mtime)
            for ad in arm_dirs:
                dev_json = ad / "dev.json"
                fast_json = ad / "stage1_fast.json"
                res_json = dev_json if dev_json.is_file() else (fast_json if fast_json.is_file() else None)
                ppo_jsonl = ad / "ppo_log.jsonl"
                cmd_f = ad / "commands.json"
                arm_target_u = None
                if cmd_f.is_file():
                    try:
                        c0 = (json.loads(cmd_f.read_text(encoding="utf-8")) or [[]])[0]
                        if "--updates" in c0:
                            arm_target_u = int(c0[c0.index("--updates") + 1])
                    except Exception:
                        pass
                ppo_cnt = 0
                if ppo_jsonl.is_file():
                    try:
                        ppo_cnt = sum(1 for ln in ppo_jsonl.read_text(encoding="utf-8", errors="replace").splitlines() if ln.strip())
                    except Exception:
                        pass
                if res_json is not None:
                    arm_status = "done"
                elif arm_target_u and ppo_cnt >= arm_target_u:
                    arm_status = "evaluating"
                elif ppo_jsonl.is_file():
                    arm_status = "training"
                else:
                    arm_status = "starting"
                arm_entry = {"arm": ad.name, "status": arm_status, "updates": ppo_cnt, "target_updates": arm_target_u}
                if res_json is not None:
                    try:
                        dj = json.loads(res_json.read_text(encoding="utf-8"))
                        fld = (dj.get("panels") or {}).get("field") or {}
                        raw_d = fld.get("paired_delta_live_weighted_raw")
                        if raw_d is None:
                            raw_d = fld.get("paired_delta", 0.0)
                        arm_entry["dev_delta_pp"] = round(100.0 * float(raw_d), 2)
                        arm_entry["verdict"] = dj.get("status") or ("screen" if res_json == fast_json else None)
                    except Exception:
                        pass
                active_run["arms_in_run"].append(arm_entry)

            if arm_dirs:
                cur_arm = arm_dirs[-1]
                active_run["arm"] = cur_arm.name
                cmd_file = cur_arm / "commands.json"
                target_u = None
                if cmd_file.is_file():
                    try:
                        cmds = json.loads(cmd_file.read_text(encoding="utf-8"))
                        tcmd = cmds[0] if cmds else []
                        if "--updates" in tcmd:
                            target_u = int(tcmd[tcmd.index("--updates") + 1])
                    except Exception:
                        pass
                ppo_jsonl = cur_arm / "ppo_log.jsonl"
                series = []
                if ppo_jsonl.is_file():
                    for ln in ppo_jsonl.read_text(encoding="utf-8", errors="replace").splitlines():
                        ln = ln.strip()
                        if not ln:
                            continue
                        try:
                            r = json.loads(ln)
                            series.append({
                                "u": r.get("update"),
                                "dec": r.get("total_decisions"),
                                "dec_s": round(float(r["total_decisions"]) / max(0.1, float(r["elapsed_s"])), 1)
                                if r.get("total_decisions") and r.get("elapsed_s") else None,
                                "vf": round(float(r["vf_loss"]), 4) if r.get("vf_loss") is not None else None,
                                "ent": round(float(r["entropy"]), 4) if r.get("entropy") is not None else None,
                                "kl": round(float(r["approx_kl"]), 5) if r.get("approx_kl") is not None else None,
                                "anc": round(float(r["anchor_wr"]), 4) if r.get("anchor_wr") is not None else None,
                            })
                        except Exception:
                            continue
                active_run["ppo"] = {
                    "count": len(series),
                    "target_updates": target_u,
                    "latest": series[-1] if series else None,
                    "series": series[-60:],
                }
                cur_done = (cur_arm / "dev.json").is_file() or (cur_arm / "stage1_fast.json").is_file()
                if running_task:
                    if cur_done:
                        active_run["phase"] = "transitioning"
                    elif target_u and len(series) >= target_u:
                        active_run["phase"] = "evaluating"
                    else:
                        active_run["phase"] = "training"
                else:
                    active_run["phase"] = "done" if cur_done else "idle"

        stdout_logs = sorted(runs_dir.glob("*_stdout.log"), key=lambda p: p.stat().st_mtime, reverse=True)
        if stdout_logs:
            try:
                _noise_prefixes = ("At ", "+ ", "CategoryInfo", "FullyQualifiedErrorId", "~~~~")
                raw_lines = [
                    ln.strip() for ln in _read_text_smart(stdout_logs[0]).splitlines()
                    if ln.strip()
                    and not any(ln.strip().startswith(p) for p in _noise_prefixes)
                    and "NativeCommandError" not in ln
                    and "RemoteException" not in ln
                ]
                active_run["log_tail"] = [_sanitize_line(ln) for ln in raw_lines[-14:]]
            except Exception:
                pass

    queue = [
        {"id": "A1", "title": "Turn-Indexed GAE + MC Critic (+4.59 pp over ctrl)", "issue": 25, "stage": "Stage 1", "status": "done", "branch": "main", "priority": "HIGH"},
        {"id": "A6", "title": "Stabilized PPO (+7.03 pp) & BCE Value Loss (discarded: -5.96 pp)", "issue": 27, "stage": "Stage 1", "status": "done", "branch": "main", "priority": "TEST"},
        {"id": "A3", "title": "ReBeL Factored PBS (discarded: -2.83 pp vs matched-shuffle)", "issue": 30, "stage": "Stage 1", "status": "done", "branch": "main", "priority": "TEST"},
        {"id": "A9", "title": "Shallow Search (Same-Turn Lethal + Calibrated 1-Ply)", "issue": 29, "stage": "Gate", "status": "running" if running_task and "A9" in (running_task.get("name") or "") else "ready", "branch": "main", "priority": "GATE"},
        {"id": "A8", "title": "65-70% Legal Hard-Matchup Specialists", "issue": 28, "stage": "Stage 1", "status": "running" if running_task and "A8" in (running_task.get("name") or "") else "ready", "branch": "main", "priority": "HIGH"},
        {"id": "Cert", "title": "Exploitability Probe + Population B + Nash Matrix", "issue": 26, "stage": "Stage 2/3", "status": "ready", "branch": "main", "priority": "GATE"},
    ]

    gates = {
        "target_elo": 1700,
        "items": [
            {"id": "pop_b", "label": "Unseen lists x Population B", "target": ">= +10 pp (LB > +5 pp)", "status": "pending"},
            {"id": "exploitability", "label": "Fresh-adversary Exploitability drop", "target": ">= 5.0 pp drop (LB > 0)", "status": "pending"},
            {"id": "shallow_search", "label": "Non-NULL Shallow Search gain", "target": "Paired LB > 0", "status": "pending"},
            {"id": "sealed_live", "label": "Sealed 30% live calibration", "target": "Brier & Log-Loss <= D5.2", "status": "pending"},
        ],
    }

    return {
        "schema": "ditto-autoresearch/1",
        "updated_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "scratch": fetch_scratch_state(),
        "active_run": active_run,
        "gpu": fetch_local_gpu(),
        "ledger": ledger_rows,
        "queue": queue,
        "gates": gates,
        "compute_units": cu_obj,
    }


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--gist-id", default=GIST_ID)
    p.add_argument("--hud-url", default="http://127.0.0.1:8768")
    p.add_argument("--colab-session", default="")
    p.add_argument("--run-label", default="")
    p.add_argument("--interval", type=float, default=120.0)
    p.add_argument("--once", action="store_true")
    args = p.parse_args()

    last_live_sig = None
    last_train_sig = None
    last_ar_sig = None
    last_d6_sig = None
    last_nightly_sig = None
    while True:
        files_to_push: dict[str, dict] = {}
        cu_obj = fetch_compute_units()
        try:
            raw_live = fetch_local_status(args.hud_url)
            try:
                archived = archive_battle_logs(Path(raw_live.get("database") or DEFAULT_JOURNAL))
                if archived:
                    log(f"archived {archived} battle logs")
            except (OSError, ValueError, sqlite3.Error) as exc:
                log(f"battle log archive skip: {exc}")
            pub_live = sanitize_for_public(raw_live)
            if cu_obj is not None:
                pub_live["compute_units"] = cu_obj
            sig_obj = {k: v for k, v in pub_live.items() if k not in ("updated_utc", "phase", "compute_units")}
            sig_obj["phase_reason"] = (pub_live.get("phase") or {}).get("reason")
            sig_obj["phase_dec"] = (pub_live.get("phase") or {}).get("model_decisions")
            if cu_obj is not None:
                sig_obj["cu_bal_1"] = round(float(cu_obj["balance"]), 1)
                sig_obj["cu_rate"] = cu_obj["rate_per_hour"]
            live_sig = json.dumps(sig_obj, sort_keys=True)
            if args.once or live_sig != last_live_sig:
                files_to_push["live.json"] = pub_live
        except Exception as exc:
            log(f"live read skip: {exc}")
            live_sig = last_live_sig

        train_sig = last_train_sig
        tick2_obj = None
        try:
            tick2_obj = select_local_tick2_metrics()
        except Exception as exc:
            log(f"tick2 local metrics skip: {exc}")
        if tick2_obj is not None or args.colab_session:
            try:
                train_obj = tick2_obj
                if train_obj is None:
                    has_active_gpu = cu_obj is None or int(cu_obj.get("active_assignments") or 0) > 0
                    if has_active_gpu:
                        train_obj = fetch_colab_metrics(args.colab_session, args.run_label)
                    if train_obj is None and args.colab_session == "ditto-exp15":
                        train_obj = fetch_exp15_launcher_fallback(cu_obj)
                if train_obj is not None:
                    if cu_obj is not None:
                        train_obj["compute_units"] = cu_obj
                    phase_val = (train_obj.get("status") or {}).get("phase")
                    tsig = json.dumps({
                        "run_name": train_obj.get("run_name"),
                        "phase": phase_val,
                        "distill_count": (train_obj.get("distill") or {}).get("count"),
                        "p2": {k: bool(v) for k, v in (train_obj.get("phase2_eval") or {}).items()},
                        "ppo_count": (train_obj.get("ppo") or {}).get("count"),
                        "ppo_u": ((train_obj.get("ppo") or {}).get("latest") or {}).get("update"),
                        "p4": {k: bool(v) for k, v in (train_obj.get("phase4_eval") or {}).items()},
                        "cu_bal_1": round(float(cu_obj["balance"]), 1) if cu_obj else None,
                        "last_log": (train_obj.get("log_tail") or [""])[-1] if phase_val in ("waiting_gpu", "startup") else None,
                    }, sort_keys=True)
                    if args.once or tsig != last_train_sig:
                        files_to_push["metrics.json"] = train_obj
                        train_sig = tsig
            except Exception as exc:
                log(f"colab read skip: {exc}")

        ar_sig = last_ar_sig
        try:
            ar_obj = fetch_autoresearch_state(cu_obj)
            if ar_obj is not None:
                sc = ar_obj.get("scratch") or {}
                asig = json.dumps({
                    "state": (ar_obj.get("active_run") or {}).get("task_state"),
                    "phase": (ar_obj.get("active_run") or {}).get("phase"),
                    "arm": (ar_obj.get("active_run") or {}).get("arm"),
                    "ppo_n": ((ar_obj.get("active_run") or {}).get("ppo") or {}).get("count"),
                    "arms": (ar_obj.get("active_run") or {}).get("arms_in_run"),
                    "ledger_n": len(ar_obj.get("ledger") or []),
                    "last_log": ((ar_obj.get("active_run") or {}).get("log_tail") or [""])[-1],
                    "gpu_u": round(float((ar_obj.get("gpu") or {}).get("util_pct") or 0.0), -1),
                    "sc_state": sc.get("task_state"),
                    "sc_phase": sc.get("phase"),
                    "sc_arm": sc.get("active_arm"),
                    "sc_arms": [(a.get("arm"), a.get("status"), a.get("updates")) for a in (sc.get("arms") or [])],
                    "sc_ledger_n": len(sc.get("ledger") or []),
                }, sort_keys=True)
                if args.once or asig != last_ar_sig:
                    files_to_push["autoresearch.json"] = ar_obj
                    ar_sig = asig
        except Exception as exc:
            log(f"autoresearch read skip: {exc}")

        d6_sig = last_d6_sig
        try:
            d6_obj = fetch_ditto6_state(cu_obj)
            if d6_obj is not None:
                p2c = (d6_obj.get("phase2") or {}).get("cells") or {}
                tr = d6_obj.get("traces") or {}
                ds = json.dumps({
                    "cells": {k: (v.get("status"), v.get("updates")) for k, v in p2c.items()},
                    "tasks": d6_obj.get("tasks"),
                    "cu": round(float(cu_obj["balance"]), 2) if cu_obj else None,
                    "cu_active": cu_obj.get("active_assignments") if cu_obj else None,
                    "tr_last": {k: (v.get("lines") or [""])[-1] for k, v in tr.items() if k != "publisher"},
                    "p2_done": bool((d6_obj.get("phase2") or {}).get("summary")),
                    "t2a": (
                        ((d6_obj.get("tick2_specialist_a") or {}).get("status"), (d6_obj.get("tick2_specialist_a") or {}).get("update"))
                    ),
                    "t2_gates": {k: bool(v and v.get("gate")) for k, v in (d6_obj.get("tick2_e1_gates") or {}).items()},
                }, sort_keys=True)
                if args.once or ds != last_d6_sig:
                    files_to_push["ditto6.json"] = d6_obj
                    d6_sig = ds
        except Exception as exc:
            log(f"ditto6 read skip: {exc}")

        nightly_sig = last_nightly_sig
        try:
            gpu_obj = fetch_local_gpu()
            n_obj = build_nightly_state(cu_obj, gpu_obj)
            ns = json.dumps({
                "live": [(r["id"], r["update"], r["state"], r["ckpts"]) for r in n_obj.get("live") or []],
                "done": [(r["id"], r["update"]) for r in n_obj.get("recent_done") or []],
                "cu": round(float((n_obj.get("colab") or {}).get("balance") or 0.0), 1),
                "cu_a": (n_obj.get("colab") or {}).get("active"),
                "gpu_t": round(float((n_obj.get("local_gpu") or {}).get("temp_c") or 0.0) / 5.0),
            }, sort_keys=True)
            if args.once or ns != last_nightly_sig:
                files_to_push["nightly.json"] = n_obj
                nightly_sig = ns
        except Exception as exc:
            log(f"nightly read skip: {exc}")

        if files_to_push:
            try:
                patch_gist_files(args.gist_id, files_to_push)
                if "live.json" in files_to_push:
                    last_live_sig = live_sig
                if "metrics.json" in files_to_push:
                    last_train_sig = train_sig
                if "autoresearch.json" in files_to_push:
                    last_ar_sig = ar_sig
                if "ditto6.json" in files_to_push:
                    last_d6_sig = d6_sig
                if "nightly.json" in files_to_push:
                    last_nightly_sig = nightly_sig
                log(f"PATCH OK: {sorted(files_to_push.keys())}")
            except Exception as exc:
                msg = str(exc)
                log(f"PATCH err: {msg[:240]}")
                if args.once:
                    raise
                if "rate limit" in msg.lower() or "403" in msg:
                    time.sleep(300.0)
                    continue

        if args.once:
            break
        time.sleep(args.interval)


if __name__ == "__main__":
    main()
