"""Run 1 supervised Ranked test-flight game with Ditto 5 on pinned 'hammers'.

Must be run in the user's interactive Windows desktop session (where PTCGL is visible).
Temporarily lifts official-client-input.kill for this single game only and ALWAYS
re-arms it on exit (including Ctrl+C) so a second game can never auto-launch.
"""
from __future__ import annotations

import ctypes
import json
import subprocess
import sys
import uuid
from pathlib import Path

ROOT = Path(r"D:\Projects\ditto")
CACHE = ROOT / ".cache"
CFG_PATH = CACHE / "ditto-live-config.json"
KILL_FILE = CACHE / "official-client-input.kill"
PYTHON = Path(r"D:\86agent\private\mewtwo-env-20261120\Scripts\python.exe")


def find_ptcgl_pid_hwnd() -> tuple[int, int]:
    out = subprocess.check_output(
        [
            "powershell",
            "-NoProfile",
            "-Command",
            "Get-Process 'Pokemon TCG Live' -ErrorAction Stop | Select-Object -First 1 -ExpandProperty Id",
        ],
        text=True,
    ).strip()
    pid = int(out)

    user32 = ctypes.windll.user32
    WNDENUMPROC = ctypes.WINFUNCTYPE(ctypes.c_bool, ctypes.c_void_p, ctypes.c_void_p)
    found: list[int] = []

    def cb(hwnd, _lparam):
        if user32.IsWindowVisible(hwnd):
            lpdw = ctypes.c_ulong()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(lpdw))
            if lpdw.value == pid:
                found.append(int(hwnd))
        return True

    user32.EnumWindows(WNDENUMPROC(cb), 0)
    if not found:
        raise RuntimeError(
            f"PTCGL PID={pid} has no visible window in this session. "
            "Make sure PTCGL is open and not minimized, and run from your desktop PowerShell."
        )
    return pid, found[0]


def main() -> int:
    cfg = json.loads(CFG_PATH.read_text(encoding="utf-8"))
    assert cfg.get("model_label") == "Ditto 5", f"Expected Ditto 5, got {cfg.get('model_label')!r}"
    assert cfg.get("deck_name") == "hammers", f"Expected hammers, got {cfg.get('deck_name')!r}"
    assert sum((cfg.get("expected_deck_counts") or {}).values()) == 60, "expected_deck_counts must sum to 60!"
    assert not (cfg.get("search") or {}).get("enabled", False), "search.enabled must be false for baseline test flight!"

    pid, hwnd = find_ptcgl_pid_hwnd()
    cfg["process_id"] = pid
    cfg["window_id"] = hwnd
    CFG_PATH.write_text(json.dumps(cfg, indent=2), encoding="utf-8")

    run_id = uuid.uuid4().hex
    run_dir = CACHE / f"mew-live-{run_id}"
    print(f"[test-flight] Bound PTCGL PID={pid} HWND={hwnd}")
    print(f"[test-flight] Model={cfg['model_label']} (u{cfg.get('checkpoint_update')}) | Deck={cfg['deck_name']} (60/60 pinned) | Search=OFF")
    print(f"[test-flight] Run ID={run_id} -> {run_dir}")
    print("[test-flight] Lifting official-client-input.kill for THIS 1 Ranked game only (Ctrl+C aborts safely)...")

    if KILL_FILE.exists():
        KILL_FILE.unlink()

    rc = -1
    try:
        proc = subprocess.Popen(
            [
                str(PYTHON),
                "-X",
                "utf8",
                "-u",
                str(ROOT / "live" / "play.py"),
                "--config",
                str(CFG_PATH),
                "--run-id",
                run_id,
                "--one-ranked",
            ],
            cwd=str(ROOT),
        )
        rc = proc.wait()
    except KeyboardInterrupt:
        print("\n[test-flight] Ctrl+C received! Arming kill file immediately...")
        KILL_FILE.write_text("Test-flight aborted by user Ctrl+C.\n", encoding="utf-8")
        try:
            proc.wait(timeout=15)
        except Exception:
            proc.terminate()
        rc = 130
    finally:
        KILL_FILE.write_text("Test-flight finished; holding inputs stopped until user enables HUD.\n", encoding="utf-8")
        print("[test-flight] Re-armed official-client-input.kill.")

    receipt_path = run_dir / "receipt.json"
    print(f"\n[test-flight] live/play.py exit code: {rc}")
    if not receipt_path.exists():
        print(f"[test-flight] FAIL: no receipt found at {receipt_path}")
        return 1

    rec = json.loads(receipt_path.read_text(encoding="utf-8"))
    status = rec.get("status")
    winner = rec.get("winner")
    returned = rec.get("returned_to_lobby")
    decs = rec.get("model_decisions")
    fail = rec.get("failure")
    r_before = (rec.get("rating_before") or {}).get("rating")
    r_after = (rec.get("rating_after") or {}).get("rating")
    print("=" * 68)
    print(f"  Model            : {rec.get('model_label')} ({str(rec.get('checkpoint_sha256',''))[:12]}...)")
    print(f"  Deck             : {rec.get('deck_name')} | Launch={rec.get('game_launches')} | Mode={rec.get('mode')}")
    print(f"  Status / Winner  : {status} / {winner}")
    print(f"  Returned to Lobby: {returned}")
    print(f"  Model Decisions  : {decs}")
    print(f"  Arceus Rating    : {r_before} -> {r_after}")
    print(f"  Failure          : {fail}")
    print("=" * 68)

    if rc == 0 and status == "completed" and returned is True and fail is None:
        print("[TEST FLIGHT PASS] Clean game + verified lobby return! Ready for overnight HUD.")
        return 0
    print("[TEST FLIGHT NEEDS REVIEW] Do NOT leave unattended before inspecting receipt above.")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
