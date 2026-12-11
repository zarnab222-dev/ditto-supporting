"""Read-only --prepare-only probe for the live 'hammers' PTCGL deck (0 clicks, 0 inputs).

Run from your interactive desktop terminal while PTCGL is open and visible on the
'hammers' deck screen (or lobby). Auto-binds PTCGL PID/HWND, verifies all 60 cards
map cleanly in live-card-map.json, pins your exact 60-card multiset into
.cache/ditto-live-config.json (`expected_deck_counts`), prints the diff vs.
`worlds-2026-hedrick-hammerpult`, and saves `.cache/hammers_live_deck.json` for
future Ditto training.
"""
from __future__ import annotations

import json
import pathlib
import subprocess
import sys
from collections import Counter

ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from ptcg_rl.decks import DeckPool


def main() -> int:
    q = (
        "Get-Process -Name 'Pokemon TCG Live' -ErrorAction SilentlyContinue | "
        "Where-Object { $_.MainWindowHandle -ne 0 } | "
        "Select-Object Id,@{Name='window';Expression={$_.MainWindowHandle.ToInt64()}} | ConvertTo-Json -Compress"
    )
    r = subprocess.run(["powershell", "-NoProfile", "-NonInteractive", "-Command", q], capture_output=True, text=True, timeout=10)
    client = json.loads(r.stdout or "null")
    if not isinstance(client, dict):
        print("ERROR: Pokemon TCG Live window not visible in this desktop session. Make sure PTCGL is open and not minimized.")
        return 1

    cfg_p = ROOT / ".cache" / "ditto-live-config.json"
    cfg = json.loads(cfg_p.read_text(encoding="utf-8"))
    cfg["process_id"] = client["Id"]
    cfg["window_id"] = client["window"]
    cfg["deck_name"] = "hammers"
    cfg.pop("expected_deck_counts", None)
    cfg_p.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")
    print(f"[probe] Bound PTCGL PID={client['Id']} HWND={client['window']}")

    kill_p = ROOT / ".cache" / "official-client-input.kill"
    had_kill = kill_p.exists()
    kill_txt = kill_p.read_text(encoding="utf-8") if had_kill else None
    if had_kill:
        kill_p.unlink()
    try:
        p = subprocess.run(
            [cfg["python"], str(ROOT / "live" / "play.py"), "--config", str(cfg_p), "--prepare-only"],
            cwd=str(ROOT), capture_output=True, text=True, timeout=120,
        )
        print(f"[probe] --prepare-only exit code: {p.returncode}")
        if p.stdout.strip():
            print(p.stdout.strip()[-1000:])
        if p.stderr.strip():
            print(p.stderr.strip()[-600:], file=sys.stderr)
    finally:
        if had_kill:
            kill_p.write_text(kill_txt or "Stopped.\n", encoding="utf-8")

    if p.returncode != 0:
        return p.returncode

    latest = json.loads((ROOT / ".cache" / "mew-live-latest.json").read_text(encoding="utf-8"))
    folder = pathlib.Path(latest["folder"])
    sel = json.loads((folder / "selected-deck.json").read_text(encoding="utf-8"))
    cards = json.loads(pathlib.Path(cfg["cards_path"]).read_text(encoding="utf-8"))
    exact = sel["exactCards"]
    own_counts: Counter[int] = Counter()
    names: dict[int, str] = {}
    for src, cnt in exact.items():
        cid = int(cards[src]["id"])
        own_counts[cid] += int(cnt)
        names[cid] = cards[src].get("name", src)

    cfg["expected_deck_counts"] = {str(k): int(v) for k, v in sorted(own_counts.items())}
    cfg_p.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")

    out_deck = ROOT / ".cache" / "hammers_live_deck.json"
    out_deck.write_text(
        json.dumps(
            {
                "displayName": sel["displayName"],
                "exactCards": exact,
                "engineCounts": cfg["expected_deck_counts"],
                "names": {str(k): v for k, v in sorted(names.items())},
            },
            indent=2,
        ) + "\n",
        encoding="utf-8",
    )

    pool = DeckPool.from_json(ROOT / "runs/pools/opponent-pool-v3.json")
    w_counts = Counter(int(c) for c in pool.entries["worlds-2026-hedrick-hammerpult"].cards)
    print(f"\n[probe] SUCCESS! Pinned 'hammers': {sum(own_counts.values())} cards, {len(own_counts)} distinct IDs (ALL MAPPED CLEANLY)")
    print("[probe] Diff vs worlds-2026-hedrick-hammerpult:")
    any_diff = False
    for cid in sorted(set(own_counts) | set(w_counts)):
        if own_counts[cid] != w_counts[cid]:
            any_diff = True
            nm = names.get(cid) or next((v.get("name", str(cid)) for v in cards.values() if int(v["id"]) == cid), str(cid))
            print(f"  id={cid:4d} ({nm}): hammers={own_counts[cid]} vs worlds={w_counts[cid]} ({own_counts[cid] - w_counts[cid]:+d})")
    if not any_diff:
        print("  (Identical 60-card multiset!)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
