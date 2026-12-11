"""5-second Ranked fault classifier & bounded auto-recovery daemon (0 GPU, 0 tokens).

Runs as Windows Scheduled Task `DittoRankedAutorepair`:
  .venv\\Scripts\\python.exe -u ditto-supporting\\tools\\ranked_autorepair_watcher.py

  - Polls the local HUD (/api/status) every 5s; quiet while healthy or in a HUD safety-pause.
  - On a stuck/errored Ranked run it appends one structured record per incident to
    .cache/ranked_bridge_incidents.jsonl (receipt + last-observation + RPC-frame diagnostics),
    verifies the run is `dirty` via live.hud.bridge_quality (read-only; receipts are never
    rewritten), and, for transient bridge faults, restarts the loop via /api/start-ranked-loop.
  - Circuit breaker: 3 identical faults within 5 min, or > MAX_RECOVERIES_PER_HOUR recoveries,
    halts and exits 2. Backoff between identical faults is 20s, 60s.
  - Never stops or restarts while the HUD controller is active and error-free.
  - Code bugs (non-empty model-stderr), fingerprint mismatch, PTCGL crash/leak, and UI-modal
    stalls escalate (alert file + exit 2) so the parent agent can inspect.
"""
from __future__ import annotations

import json
import pathlib
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request
from contextlib import closing
from datetime import datetime, timezone

import psutil

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
from tools import _ditto_root  # noqa: E402

ROOT = _ditto_root.ensure_import_paths()
from live.hud import bridge_quality  # noqa: E402

HUD_URL = "http://127.0.0.1:8768"
CACHE_DIR = ROOT / ".cache"
LIVE_CONFIG = CACHE_DIR / "ditto-live-config.json"
KILL_FILE = CACHE_DIR / "official-client-input.kill"
ALERT_FILE = CACHE_DIR / "ranked_autorepair_alert.json"
WEBHOOK_FILE = CACHE_DIR / "ranked_alert_webhook.txt"
DB_PATH = ROOT / ".local_live" / "ditto-live" / "ditto.sqlite3"
LOG_FILE = CACHE_DIR / "ranked_autorepair.log"
INCIDENT_FILE = CACHE_DIR / "ranked_incidents.jsonl"
BRIDGE_INCIDENT_FILE = CACHE_DIR / "ranked_bridge_incidents.jsonl"
PTCGL_NAME = "pokemon tcg live.exe"
PTCGL_DEFAULT_EXE = (pathlib.Path.home() / "The Pokémon Company International"
                     / "Pokémon Trading Card Game Live" / "Pokemon TCG Live.exe")

POLL_SEC = 5.0
MAX_RECOVERIES_PER_HOUR = 6
IDENTICAL_FAULT_WINDOW_SEC = 300.0
IDENTICAL_FAULT_TRIP = 3
BACKOFF_BASE_SEC = 20.0
STALE_OBS_MIDMATCH_SEC = 240.0
STUCK_LOBBY_SEC = 360.0
MAX_PTCGL_RSS_GIB = 6.5
MATCH_PRESERVED_MAX_WAIT_SEC = 600.0
PTCGL_RELAUNCH_COOLDOWN_SEC = 1800.0
RESTART_ACCEPT_SEC = 60.0
ADMISSION_CPU_PERCENT = 85.0  # play.py's ranked resource gate; restarting above it cannot queue
MAX_RESOURCE_WAIT_SEC = 3600.0
FRESH_STARTUP_FAULT_SEC = 1800.0
SAFETY_PAUSE_REASONS = {"waiting-for-ranked-resources", "client-window-hidden", "client-window-minimized"}

TRANSIENT_CODES = {
    "service-rejected:RPCException",
    "service-rejected:runtime-main-thread-timeout",
    "service-rejected:runtime-action-not-admitted",
    "service-rejected:managed-call-rejected",
    "service-rejected:PermissionError",
    "service-timeout-no-automatic-input-retry",
    "service-observe-timeout",
    "observe-ui-transition-timeout",
    "opponent-thinking-timeout",
    "postgame-lobby-return-timeout",
    "waiting-for-lobby-return-timeout",
    "waiting-for-ranked-resources-timeout",
    "existing-client-match-preserved",
}

# Keyed by fault class; the remedy that removes the class at its source (not a retry).
FIX_PROPOSALS = {
    "observe-rpc-during-teardown": (
        "runtime-agent.js observe(): wrap the legal-action enumeration (matchObservation -> sdk('Can*')) "
        "so a native/managed throw while the BattleOutro/result overlay is tearing the board down returns "
        "{match:null, terminalReason} instead of throwing; runtime.py: add a 'match-teardown' deferral "
        "(ok:true, deferred:'ui-transition', inputSent:false) for observe RPCExceptions whose frames are in "
        "sdk()/run(); play.py: on any observe failure after acknowledged actions, re-observe up to 15s and, "
        "if results.visible or terminalReason.terminalObserved, finalize the receipt as completed (winner from "
        "localWon, bridge_quality dirty with reason 'terminal-via-recovery') before raising."
    ),
    "status-write-lock-race": (
        "play.py write(): back off between os.replace retries (e.g. 25ms * 2**attempt, ~3s total) instead of 8 "
        "zero-delay attempts; hud.py read_json(): open with retry-on-PermissionError so concurrent HUD polls "
        "cannot hold status.json while play.py replaces it."
    ),
    "resource-admission-timeout": (
        "Treat ranked resource admission as a HUD-level wait (no child exit) and surface the top CPU consumer "
        "in /api/status so foreign load (e.g. headless swiftshader QA) is visible instead of a 10-min timeout."
    ),
    "existing-match": (
        "Resume the owned interrupted game with --resume-owned-ranked <folder> (dirty via interruption "
        "artifact) instead of halting on existing-client-match-preserved."
    ),
}


def log(msg: str) -> None:
    line = f"[{datetime.now().strftime('%H:%M:%S')}] {msg}"
    print(line, flush=True)
    try:
        with LOG_FILE.open("a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def read_json(path: pathlib.Path, default=None):
    for _ in range(5):
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return default
        except (PermissionError, json.JSONDecodeError):
            time.sleep(0.2)
    return default


def expected_ckpt() -> str | None:
    return (read_json(LIVE_CONFIG, {}) or {}).get("checkpoint_sha256")


def get_status() -> dict:
    with urllib.request.urlopen(f"{HUD_URL}/api/status", timeout=10) as r:
        return json.loads(r.read().decode("utf-8"))


def post_hud(path: str, payload: dict | None = None) -> dict:
    req = urllib.request.Request(
        f"{HUD_URL}{path}", data=json.dumps(payload or {}).encode("utf-8"),
        headers={"Content-Type": "application/json"}, method="POST",
    )
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.loads(r.read().decode("utf-8"))


def controller_busy(st: dict) -> bool:
    """True when the HUD owns a live, error-free Ranked controller (never interrupt it)."""
    return bool(st.get("enabled") and not st.get("error")) or bool(st.get("controller_active"))


def restart_accepted(st: dict) -> bool:
    return bool(st.get("enabled")) and not st.get("error") and st.get("state") in ("starting", "playing", "between-games")


def start_ranked_and_confirm() -> dict:
    """POST the HUD Auto-play loop (max_games: null) and wait until the HUD reports it running."""
    try:
        post_hud("/api/start-ranked-loop", {"max_games": None})
    except urllib.error.HTTPError as exc:
        if exc.code != 409:  # 409 'already playing' is confirmed below via status
            raise
    deadline = time.monotonic() + RESTART_ACCEPT_SEC
    while True:
        st = get_status()
        if restart_accepted(st) or (st.get("error") and not st.get("enabled")) or time.monotonic() >= deadline:
            return st
        time.sleep(2)


def wait_for_cpu_headroom() -> float:
    """Block while CPU is above the ranked admission gate; returns seconds waited (escalation is the caller's)."""
    started = time.monotonic()
    last_note = 0.0
    while (cpu := psutil.cpu_percent(interval=2)) > ADMISSION_CPU_PERCENT:
        waited = time.monotonic() - started
        if waited >= MAX_RESOURCE_WAIT_SEC:
            break
        if waited - last_note >= 60:
            log(f"CPU {cpu:.0f}% > {ADMISSION_CPU_PERCENT:.0f}% admission gate; holding restart ({waited:.0f}s)")
            last_note = waited
        time.sleep(15)
    return time.monotonic() - started


def hard_stop(reason: str) -> None:
    try:
        KILL_FILE.write_text(f"Halted by ranked_autorepair_watcher: {reason}\n", encoding="utf-8")
    except OSError:
        pass
    try:
        post_hud("/api/stop", {})
    except Exception:
        pass


# ---------------------------------------------------------------- run forensics

def tail_json_line(path: pathlib.Path, max_bytes: int = 4 << 20) -> dict | None:
    try:
        with path.open("rb") as f:
            f.seek(0, 2)
            size = f.tell()
            f.seek(max(0, size - max_bytes))
            lines = f.read().rstrip(b"\n").split(b"\n")
    except OSError:
        return None
    for raw in reversed(lines):
        try:
            return json.loads(raw)
        except ValueError:
            continue
    return None


def run_receipt(run_id: str) -> tuple[dict | None, bool, str]:
    """Receipt as the HUD sees it (sqlite row preferred) + whether an interruption artifact exists."""
    if DB_PATH.exists():
        try:
            uri = DB_PATH.resolve().as_uri() + "?mode=ro"
            with closing(sqlite3.connect(uri, uri=True, timeout=5.0)) as db:
                row = db.execute("SELECT receipt FROM runs WHERE id = ?", (run_id,)).fetchone()
                interrupted = db.execute(
                    "SELECT 1 FROM artifacts WHERE run_id = ? AND name LIKE 'interruption-%.json' LIMIT 1", (run_id,)
                ).fetchone() is not None
            if row:
                return json.loads(row[0]), interrupted, "sqlite runs row"
        except sqlite3.Error:
            pass
    folder = CACHE_DIR / f"mew-live-{run_id}"
    interrupted = any(folder.glob("interruption-*.json"))
    return read_json(folder / "receipt.json"), interrupted, "receipt.json"


def verify_dirty(run_id: str) -> dict:
    receipt, interrupted, source = run_receipt(run_id)
    if not receipt:
        return {"marked_dirty": False, "how": f"no receipt found for {run_id}"}
    quality = bridge_quality(receipt, interrupted)
    counts_in_wl = receipt.get("status") == "completed"
    return {
        "marked_dirty": quality["status"] == "dirty",
        "bridge_quality": quality,
        "counts_in_any_wl": counts_in_wl,
        "how": f"live.hud.bridge_quality over {source} (status={receipt.get('status')}, "
               f"failure={'yes' if receipt.get('failure') else 'no'}, interruption_artifact={interrupted})",
    }


def rpc_frames(run_id: str, receipt: dict | None) -> dict | None:
    folder = CACHE_DIR / f"mew-live-{run_id}"
    last = None
    try:
        for line in (folder / "runtime-stderr.txt").read_text(encoding="utf-8", errors="replace").splitlines():
            if line.strip().startswith("{"):
                try:
                    last = json.loads(line)
                except ValueError:
                    pass
    except OSError:
        return None
    if not last:
        return None
    diag = {k: last.get(k) for k in ("stage", "error", "clientOutcome")}
    rpc = last.get("rpc_failure") or {}
    diag["rpc_failure"] = rpc or None
    agent_sha = ((receipt or {}).get("bridge_sources") or {}).get("integrations\\official-client\\runtime-agent.js")
    src = folder / "sources" / str(agent_sha)
    if rpc.get("frames") and src.is_file():
        lines = src.read_text(encoding="utf-8", errors="replace").splitlines()
        diag["frame_context"] = [
            {"line": fr["line"], "code": lines[fr["line"] - 1].strip()[:200]}
            for fr in rpc["frames"] if 0 < fr.get("line", 0) <= len(lines)
        ]
    return diag


def classify(code: str, diag: dict | None, receipt: dict | None) -> str:
    if code.startswith("[WinError 5]") or code.startswith("[WinError 32]") or code == "service-rejected:PermissionError":
        return "status-write-lock-race"
    if code == "waiting-for-ranked-resources-timeout":
        return "resource-admission-timeout"
    if code == "existing-client-match-preserved":
        return "existing-match"
    if (diag or {}).get("stage") == "observe" and (receipt or {}).get("acknowledged_actions"):
        return "observe-rpc-during-teardown"
    return "unclassified"


def bridge_incident(run_id: str, code: str) -> dict:
    receipt, _, _ = run_receipt(run_id)
    receipt = receipt or {}
    obs = tail_json_line(CACHE_DIR / f"mew-live-{run_id}" / "observations.jsonl") or {}
    ui = obs.get("result") or {}
    match = ui.get("match") or {}
    side = lambda s: {k: (match.get(s) or {}).get(k) for k in ("prizes", "deckCount", "handCount")}  # noqa: E731
    diag = rpc_frames(run_id, receipt)
    klass = classify(code, diag, receipt)
    sha = receipt.get("checkpoint_sha256") or ""
    return {
        "ts_utc": utc_now(),
        "source": "ranked_autorepair_watcher",
        "run_id": run_id,
        "model_label": receipt.get("model_label"),
        "checkpoint_sha16": sha[:16] or None,
        "error_code": code,
        "status": receipt.get("status"),
        "turn": match.get("turnNumber"),
        "model_decisions": receipt.get("model_decisions"),
        "game_launches": receipt.get("game_launches"),
        "last_observation_id": obs.get("observation_id"),
        "last_screen": ui.get("screen"),
        "last_match_summary": {
            "matchIdentity": match.get("matchIdentity"), "isMyTurn": match.get("isMyTurn"),
            "operationProcessing": match.get("operationProcessing"), "gameOver": match.get("gameOver"),
            "winner": match.get("winner"), "you": side("you"), "opponent": side("opponent"),
        } if match else None,
        "terminal_reason": ui.get("terminalReason"),
        "results_ui": ui.get("results"),
        "runtime_failure": diag,
        "fault_class": klass,
        "root_cause": None,
        "marked_dirty": verify_dirty(run_id),
        "recovery_action": None,
        "recovery_succeeded": None,
        "architectural_fix_proposal": FIX_PROPOSALS.get(klass),
    }


def append_bridge_incident(record: dict) -> None:
    try:
        with BRIDGE_INCIDENT_FILE.open("a", encoding="utf-8") as f:
            f.write(json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n")
    except OSError as exc:
        log(f"Bridge incident write failed: {type(exc).__name__}")


# ---------------------------------------------------------------- client helpers

def read_stderrs(run_id: str) -> tuple[str, str]:
    if not run_id:
        return "", ""
    gdir = CACHE_DIR / f"mew-live-{run_id}"
    def rd(name):
        p = gdir / name
        return p.read_text(encoding="utf-8", errors="replace").strip() if p.exists() else ""
    return rd("model-stderr.txt"), rd("runtime-stderr.txt")


def ptcgl_process():
    for p in psutil.process_iter(["name", "memory_info"]):
        if (p.info.get("name") or "").lower() == PTCGL_NAME:
            return p
    return None


def ptcgl_mem_gib() -> float | None:
    p = ptcgl_process()
    if p is None:
        return None
    mi = p.info.get("memory_info")
    return (mi.rss / (1024**3)) if mi else 0.0


def restart_ptcgl_interactive(reason: str, exe: pathlib.Path) -> bool:
    """Cleanly restart Pokemon TCG Live.exe in the user's interactive session via Task Scheduler."""
    log(f"PTCGL_RESTART: restarting Pokemon TCG Live.exe ({reason})...")
    for p in psutil.process_iter(["name"]):
        if (p.info.get("name") or "").lower() == PTCGL_NAME:
            try:
                p.kill()
            except psutil.Error:
                pass
    time.sleep(3.0)
    if not exe.exists():
        log(f"PTCGL_RESTART failed: executable not found at {exe}")
        return False
    ps_cmd = (
        f"$a = New-ScheduledTaskAction -Execute '{exe}' -WorkingDirectory '{exe.parent}'; "
        "$p = New-ScheduledTaskPrincipal -UserId \"$env:USERDOMAIN\\$env:USERNAME\" -LogonType Interactive -RunLevel Limited; "
        "$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries; "
        "Register-ScheduledTask -TaskName 'DittoPtcglLaunch' -Action $a -Principal $p -Settings $s -Force | Out-Null; "
        "Start-ScheduledTask -TaskName 'DittoPtcglLaunch'"
    )
    res = subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_cmd],
        capture_output=True, text=True, timeout=20, creationflags=subprocess.CREATE_NO_WINDOW,
    )
    if res.returncode != 0:
        log(f"PTCGL_RESTART task launch failed (rc={res.returncode}): {res.stderr.strip()[:240]}")
        return False
    time.sleep(35.0)
    alive = ptcgl_mem_gib() is not None
    log(f"PTCGL_RESTART complete: alive={alive}")
    return alive


def notify_webhook(event: dict) -> bool:
    try:
        url = WEBHOOK_FILE.read_text(encoding="utf-8").strip()
        if not url.startswith("https://"):
            return False
        req = urllib.request.Request(
            url, data=json.dumps(event).encode("utf-8"),
            headers={"Content-Type": "application/json", "User-Agent": "DittoRankedAutorepair/1.0"}, method="POST",
        )
        with urllib.request.urlopen(req, timeout=8) as response:
            return 200 <= response.status < 300
    except FileNotFoundError:
        return False
    except Exception as exc:
        log(f"Webhook notify failed: {type(exc).__name__} (HTTP {getattr(exc, 'code', 'unavailable')})")
        return False


def report_incident(event: str, run_id: str | None, reason: str) -> None:
    record = {"event": event, "run_id": run_id, "reason": reason,
              "at": datetime.now().astimezone().isoformat(timespec="microseconds")}
    try:
        with INCIDENT_FILE.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(record, separators=(",", ":")) + "\n")
    except OSError as exc:
        log(f"Incident journal write failed: {type(exc).__name__}")
    notify_webhook({"alert": event, "run_id": run_id, "time": record["at"]})


def escalate(kind: str, reason: str, st: dict | None, m_err: str = "", r_err: str = "",
             do_stop: bool = True, incident: dict | None = None) -> None:
    if do_stop:
        hard_stop(f"{kind}: {reason}")
    if incident is not None:
        incident.update(recovery_action=f"escalated {kind}" + (" + HUD stop" if do_stop else ""),
                        recovery_succeeded=False)
        append_bridge_incident(incident)
    report = {
        "alert": kind, "reason": reason, "time": datetime.now().isoformat(timespec="seconds"),
        **{k: (st or {}).get(k) for k in ("state", "enabled", "error", "run_id", "phase", "observation_age", "ratings")},
        "ptcgl_rss_gib": round(ptcgl_mem_gib() or -1.0, 2),
        "free_ram_gib": round(psutil.virtual_memory().available / (1024**3), 2),
        "model_stderr": m_err[-800:], "runtime_stderr": r_err[-800:],
        "feed_tail": ((st or {}).get("feed") or [])[:5],
    }
    log(f"ESCALATE [{kind}]: {reason}")
    try:
        ALERT_FILE.write_text(json.dumps(report, indent=2), encoding="utf-8")
    except OSError:
        pass
    report_incident("escalation", report["run_id"], f"{kind}: {reason}")
    print("\n=== RANKED_AUTOREPAIR_ESCALATION ===", flush=True)
    print(json.dumps(report, indent=2), flush=True)
    sys.exit(2)


# ---------------------------------------------------------------- main loop

def main() -> None:
    proc = ptcgl_process()
    ptcgl_exe = PTCGL_DEFAULT_EXE
    if proc is not None:
        try:
            ptcgl_exe = pathlib.Path(proc.exe())
        except psutil.Error:
            pass
    log(f"Started Ranked auto-repair watcher (identical-fault breaker {IDENTICAL_FAULT_TRIP}/"
        f"{int(IDENTICAL_FAULT_WINDOW_SEC)}s, max {MAX_RECOVERIES_PER_HOUR} recoveries/hr, "
        f"ckpt={str(expected_ckpt())[:16]}, incidents -> {BRIDGE_INCIDENT_FILE.name}).")
    recovery_timestamps: list[float] = []
    fault_history: list[tuple[float, str]] = []
    last_ptcgl_restart = 0.0
    handled_fault_keys: set[str] = set()
    last_heartbeat = 0.0
    non_playing_since: float | None = None
    hud_fail_streak = 0
    was_enabled = False

    try:  # do not react to an already-handled historical error present at startup
        st0 = get_status()
        was_enabled = bool(st0.get("enabled") and st0.get("mode") == "ranked")
        fault_at = (st0.get("phase") or {}).get("at") or 0
        if st0.get("error") and not st0.get("enabled"):
            if time.time() - fault_at > FRESH_STARTUP_FAULT_SEC:
                handled_fault_keys.add(f"{st0.get('run_id')}:{st0.get('error')}")
                log(f"Startup: ignoring stale HUD error on {str(st0.get('run_id'))[:8]}: {st0.get('error')}")
            else:
                log(f"Startup: fresh HUD fault on {str(st0.get('run_id'))[:8]} -> handling it")
    except Exception:
        pass

    while True:
        time.sleep(POLL_SEC)
        now = time.time()
        try:
            st = get_status()
            if hud_fail_streak >= 6:
                log(f"HUD reachable again after {hud_fail_streak} failed polls.")
                report_incident("hud-restored", st.get("run_id"), "Ranked HUD is reachable again")
            hud_fail_streak = 0
        except Exception as exc:
            hud_fail_streak += 1
            if hud_fail_streak == 6 or (hud_fail_streak > 6 and hud_fail_streak % 36 == 0):
                log(f"WARN [HUD_UNREACHABLE]: HUD unreachable ({hud_fail_streak * int(POLL_SEC)}s): {exc}")
            if hud_fail_streak == 6:
                report_incident("hud-unreachable", None, "Ranked HUD unreachable for 30s. Controller state is unverified.")
            continue

        state = str(st.get("state") or "off")
        enabled = bool(st.get("enabled"))
        err = st.get("error")
        run_id = str(st.get("run_id") or "")
        phase = st.get("phase") or {}
        reason = str(phase.get("reason") or "")
        safety_pause = phase.get("classification") == "safety-pause" or reason in SAFETY_PAUSE_REASONS
        obs_age = st.get("observation_age")
        if was_enabled and not enabled and not err and state != "stuck":
            report_incident("idle", run_id, "Ranked controller stopped without an error")
        was_enabled = enabled and st.get("mode") == "ranked"

        # 1. Fingerprint integrity: the active/queued model must be the HUD-configured checkpoint.
        want = expected_ckpt()
        for mkey in ("active_model", "queued_model"):
            sha = (st.get(mkey) or {}).get("checkpoint_sha256")
            if want and sha and sha != want:
                escalate("FINGERPRINT_MISMATCH", f"{mkey} sha={sha} != configured {want}", st, do_stop=True)

        # 2. PTCGL liveness & memory guard
        rss = ptcgl_mem_gib()
        if enabled and rss is None:
            if (now - last_ptcgl_restart) >= PTCGL_RELAUNCH_COOLDOWN_SEC:
                hard_stop("Pokemon TCG Live.exe exited while Ranked enabled")
                report_incident("stop", run_id, "Pokémon TCG Live exited while Ranked was enabled")
                if restart_ptcgl_interactive("PTCGL exited mid-loop", ptcgl_exe):
                    last_ptcgl_restart = time.time()
                    KILL_FILE.unlink(missing_ok=True)
                    try:
                        if restart_accepted(start_ranked_and_confirm()):
                            non_playing_since, was_enabled = None, True
                            log("AUTO-RECOVERED after PTCGL exit -> resumed Ranked loop.")
                            report_incident("restart-requested", run_id, "Relaunched the client and started a replacement Ranked run")
                            continue
                    except Exception as exc:
                        log(f"Resume after PTCGL relaunch failed: {exc}")
            escalate("PTCGL_EXITED", "Pokemon TCG Live.exe missing while Ranked enabled", st, do_stop=True)
        if rss is not None and rss > MAX_PTCGL_RSS_GIB:
            escalate("PTCGL_MEM_LEAK", f"Pokemon TCG Live RSS {rss:.2f} GiB > {MAX_PTCGL_RSS_GIB} GiB", st, do_stop=True)

        # 3. Clean user stop: stay quiet until the user starts again
        if not enabled and not err:
            non_playing_since = None
            if now - last_heartbeat >= 600:
                log(f"IDLE (off) | ptcgl_rss={rss:.2f}GiB" if rss else "IDLE (off)")
                last_heartbeat = now
            continue

        # 4. Fault: HUD error or stuck controller
        if err or state == "stuck":
            fault_code = str(err or reason or "unknown-stuck")
            fkey = f"{run_id}:{fault_code}"
            if fkey in handled_fault_keys:
                continue
            handled_fault_keys.add(fkey)

            m_err, r_err = read_stderrs(run_id)
            incident = bridge_incident(run_id, fault_code)
            dirty = incident["marked_dirty"]
            log(f"FAULT [{fault_code}] on {run_id[:8]} class={incident['fault_class']} "
                f"dirty={dirty.get('marked_dirty')} ({dirty.get('how')})")

            if m_err or any(s in fault_code for s in ("ProducerError", "SelectionError", "LiveMappingError")):
                escalate("CODE_BUG_REPAIR_NEEDED", f"{fault_code} on run {run_id[:8]}", st, m_err, r_err, True, incident)
            if "verified-test-deck-not-ready" in fault_code or "verified-deck-changed" in fault_code:
                escalate("UI_MODAL_STALL", f"{fault_code} (deck/modal needs a human)", st, m_err, r_err, False, incident)
            is_transient = (fault_code in TRANSIENT_CODES or fault_code.startswith("service-rejected:RPC")
                            or incident["fault_class"] == "status-write-lock-race")
            if not is_transient:
                escalate("UNKNOWN_FAULT", f"Unclassified fault: {fault_code}", st, m_err, r_err, True, incident)
            if incident["status"] == "completed" and not dirty.get("marked_dirty"):
                escalate("DIRTY_VERIFICATION_FAILED", f"{run_id[:8]} completed with failure but not dirty",
                         st, m_err, r_err, True, incident)

            # Circuit breaker: identical-fault storm or hourly recovery budget
            fault_history = [(t, c) for t, c in fault_history if now - t < IDENTICAL_FAULT_WINDOW_SEC]
            fault_history.append((now, fault_code))
            identical = sum(c == fault_code for _, c in fault_history)
            recovery_timestamps = [t for t in recovery_timestamps if now - t < 3600.0]
            if identical >= IDENTICAL_FAULT_TRIP:
                escalate("CIRCUIT_BREAKER_TRIPPED",
                         f"{identical}x {fault_code} within {int(IDENTICAL_FAULT_WINDOW_SEC)}s",
                         st, m_err, r_err, True, incident)
            if len(recovery_timestamps) >= MAX_RECOVERIES_PER_HOUR:
                escalate("CIRCUIT_BREAKER_TRIPPED", f"{MAX_RECOVERIES_PER_HOUR} auto-recoveries in the last hour "
                         f"(latest: {fault_code})", st, m_err, r_err, True, incident)

            report_incident("stop", run_id, fault_code)
            backoff = BACKOFF_BASE_SEC * (3 ** (identical - 1))
            log(f"TRANSIENT [{fault_code}] on {run_id[:8]} -> backoff {int(backoff)}s, then /api/start-ranked-loop")
            time.sleep(backoff)

            recovered, attempt, st_post = False, 0, {}
            resource_waited = 0.0
            wait_start = time.time()
            while (time.time() - wait_start - resource_waited) <= MATCH_PRESERVED_MAX_WAIT_SEC:
                attempt += 1
                try:
                    held = wait_for_cpu_headroom()
                    resource_waited += held
                    if held >= MAX_RESOURCE_WAIT_SEC:
                        escalate("RESOURCE_STARVED", f"CPU above {ADMISSION_CPU_PERCENT:.0f}% for "
                                 f"{int(held)}s; ranked cannot be admitted", st, m_err, r_err, False, incident)
                    st_pre = get_status()
                    if controller_busy(st_pre):  # HUD (or the user) already restarted; never interrupt it
                        recovered, st_post = True, st_pre
                        break
                    sha = (st_pre.get("queued_model") or st_pre.get("active_model") or {}).get("checkpoint_sha256")
                    want = expected_ckpt()
                    if want and sha and sha != want:
                        escalate("FINGERPRINT_MISMATCH", f"Pre-recovery ckpt {sha} != {want}", st_pre, do_stop=True,
                                 incident=incident)
                    KILL_FILE.unlink(missing_ok=True)
                    st_post = start_ranked_and_confirm()
                    if restart_accepted(st_post):
                        recovered = True
                        break
                    log(f"Recovery attempt {attempt} not accepted ({st_post.get('error') or st_post.get('state')}); retry in 30s")
                except SystemExit:
                    raise
                except Exception as rec_exc:
                    log(f"Recovery attempt {attempt} error: {rec_exc}")
                time.sleep(30.0)

            if recovered:
                recovery_timestamps.append(time.time())
                non_playing_since, was_enabled = None, True
                incident.update(recovery_action=f"backoff {int(backoff)}s + POST /api/start-ranked-loop (attempt {attempt})",
                                recovery_succeeded=True, recovery_run_id=st_post.get("run_id"),
                                recovery_state=st_post.get("state"))
                append_bridge_incident(incident)
                log(f"AUTO-RECOVERED (attempt {attempt}; {len(recovery_timestamps)}/{MAX_RECOVERIES_PER_HOUR} this hour) "
                    f"-> state={st_post.get('state')} run={str(st_post.get('run_id'))[:8]}")
                report_incident("restart-requested", run_id, f"Ranked accepted the restart after {fault_code}")
                continue

            # Relaunch the client only when it is plausibly wedged in a match, not for HUD/resource failures.
            if (incident["fault_class"] in ("existing-match", "observe-rpc-during-teardown")
                    and (time.time() - last_ptcgl_restart) >= PTCGL_RELAUNCH_COOLDOWN_SEC):
                hard_stop(f"PTCGL wedged past {int(MATCH_PRESERVED_MAX_WAIT_SEC)}s after {fault_code}")
                if restart_ptcgl_interactive(f"wedged after {fault_code}", ptcgl_exe):
                    last_ptcgl_restart = time.time()
                    try:
                        KILL_FILE.unlink(missing_ok=True)
                        st_post = start_ranked_and_confirm()
                        if restart_accepted(st_post):
                            recovery_timestamps.append(time.time())
                            non_playing_since, was_enabled = None, True
                            incident.update(recovery_action="PTCGL relaunch + POST /api/start-ranked-loop",
                                            recovery_succeeded=True, recovery_run_id=st_post.get("run_id"))
                            append_bridge_incident(incident)
                            report_incident("restart-requested", run_id, f"Relaunched the client and resumed Ranked after {fault_code}")
                            continue
                    except Exception as exc:
                        log(f"Resume after PTCGL restart error: {exc}")
            try:
                st_fin = get_status()
            except Exception:
                st_fin = None
            escalate("AUTO_RECOVERY_FAILED", f"Could not resume after {fault_code} ({attempt} attempts)",
                     st_fin, m_err, r_err, True, incident)

        # 5. Mid-match freeze: stale observations while a match is live (never during safety pauses)
        if (state == "playing" and not safety_pause and isinstance(obs_age, (int, float))
                and obs_age > STALE_OBS_MIDMATCH_SEC and (st.get("match") or {}).get("turn") is not None):
            m_err, r_err = read_stderrs(run_id)
            incident = bridge_incident(run_id, f"midmatch-stale-observations:{obs_age:.0f}s")
            if not m_err and (now - last_ptcgl_restart) >= PTCGL_RELAUNCH_COOLDOWN_SEC:
                hard_stop(f"Mid-match stale observations ({obs_age:.0f}s)")
                report_incident("stop", run_id, f"Mid-match observations stale for {obs_age:.0f}s")
                if restart_ptcgl_interactive(f"stale obs {obs_age:.0f}s on {run_id[:8]}", ptcgl_exe):
                    last_ptcgl_restart = time.time()
                    KILL_FILE.unlink(missing_ok=True)
                    try:
                        st_post = start_ranked_and_confirm()
                        if restart_accepted(st_post):
                            recovery_timestamps.append(time.time())
                            non_playing_since, was_enabled = None, True
                            incident.update(recovery_action="HUD stop + PTCGL relaunch + POST /api/start-ranked-loop",
                                            recovery_succeeded=True, recovery_run_id=st_post.get("run_id"),
                                            marked_dirty=verify_dirty(run_id))
                            append_bridge_incident(incident)
                            log("AUTO-RECOVERED after mid-match freeze via clean PTCGL restart.")
                            report_incident("restart-requested", run_id, "Relaunched the client after stale observations")
                            continue
                    except Exception as exc:
                        log(f"Resume after mid-match freeze failed: {exc}")
            escalate("MIDMATCH_STALE_OBS", f"Observations stale for {obs_age:.0f}s in run {run_id[:8]}",
                     st, m_err, r_err, False, incident)

        # 6. Lobby / modal stall (ignoring intentional safety-pauses)
        if enabled and state != "playing" and not safety_pause:
            if non_playing_since is None:
                non_playing_since = now
            elif (now - non_playing_since) >= STUCK_LOBBY_SEC:
                escalate("UI_MODAL_STALL", f"Stuck in state={state} reason={reason} for "
                         f"{(now - non_playing_since) / 60:.1f}m (likely popup/modal)", st, do_stop=False)
        else:
            non_playing_since = None

        if now - last_heartbeat >= 600:
            elo = ((st.get("ratings") or {}).get("you") or {}).get("ladder2_elo")
            log(f"HEALTHY | state={state} run={run_id[:8]} dec={phase.get('model_decisions')} obs_age={obs_age} "
                f"elo={elo} rss={rss if rss is None else round(rss, 2)}GiB "
                f"recoveries_1h={len([t for t in recovery_timestamps if now - t < 3600])}")
            last_heartbeat = now


if __name__ == "__main__":
    main()
