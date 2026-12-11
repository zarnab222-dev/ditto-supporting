"""Export sanitized static Ditto 6 mirror/matchup replays for ditto.zarnab.dev/replays.

Strips all local card-art/texture URLs and private file paths so output JSON is
100% pure public game state + policy/value telemetry (zero weights, zero engine,
zero extracted client textures).
"""
from __future__ import annotations

import json
from pathlib import Path

from tools import _ditto_root

ROOT = _ditto_root.ensure_import_paths()

from tools.watch_mirror import CardArtCatalog, DEFAULT_CARDS_STD, DEFAULT_POOL, DEFAULT_TEXTURES, MirrorEngine

CKPT_U900 = ROOT / "runs" / "stage2e_g4_100m" / "M50" / "ditto_ppo_u0900.pt"
OUT_DIR = Path(r"D:\Projects\ditto-site\replays")

SHOWCASE = [
    ("tord-dragapult-mirror", "Tord Dragapult mirror", "nice-2026-tord-dragapult-30520", "nice-2026-tord-dragapult-30520", "Tord Dragapult", "Tord Dragapult", 424242),
    ("hammerpult-mirror", "Hedrick Hammerpult mirror", "worlds-2026-hedrick-hammerpult", "worlds-2026-hedrick-hammerpult", "Hedrick Hammerpult", "Hedrick Hammerpult", 424245),
    ("dragapult-dusknoir-mirror", "Dragapult Dusknoir mirror", "nice-2026-rutowicz-dragapult-dusknoir-30539", "nice-2026-rutowicz-dragapult-dusknoir-30539", "Dragapult Dusknoir", "Dragapult Dusknoir", 424251),
    ("dragapult-vs-mega-lucario", "Tord Dragapult vs Mega Lucario", "nice-2026-tord-dragapult-30520", "lucario-cyrus-rcc47", "Tord Dragapult", "Mega Lucario Hariyama", 424261),
    ("mewtwo-vs-grimmsnarl", "Rocket's Mewtwo ex vs Grimmsnarl", "rocket-mewtwo-ex", "grimmsnarl-froslass", "Rocket's Mewtwo ex", "Grimmsnarl Froslass", 424271),
    ("zoroark-vs-mega-absol", "N's Zoroark vs Mega Absol Box", "ns-zoroark", "mega-absol-box-30925", "N's Zoroark", "Mega Absol Box", 424281),
]


def strip_assets(obj):
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            if k in ("art", "icon", "boardBg", "cardBack", "ui"):
                continue
            out[k] = strip_assets(v)
        return out
    if isinstance(obj, list):
        return [strip_assets(x) for x in obj]
    return obj


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    catalog = CardArtCatalog(DEFAULT_TEXTURES, DEFAULT_CARDS_STD)
    engine = MirrorEngine(CKPT_U900, DEFAULT_POOL, catalog, device="cuda")

    manifest = {
        "schema": "ditto6.static_replays.v1",
        "model": "Ditto 6 · Stage 2E Med (3.2M) · u900 · 49.2M decisions",
        "note": "pure from-scratch self-play · greedy served-mask evaluation · zero legacy weights",
        "matches": [],
    }

    for slug, title, d0, d1, d0_name, d1_name, base_seed in SHOWCASE:
        chosen = None
        for offset in range(12):
            seed = base_seed + offset
            res = engine.play_match(d0, d1, seed)
            if not res["censored"] and res["winner"] in (0, 1) and 40 <= res["decisions"] <= 280:
                chosen = res
                break
        if chosen is None:
            chosen = engine.play_match(d0, d1, base_seed)

        clean = strip_assets(chosen)
        clean["id"] = slug
        clean["title"] = title
        clean["deck0Name"] = d0_name
        clean["deck1Name"] = d1_name
        clean["model"] = "Ditto 6 · Stage 2E u900 (49.2M)"
        # Compute peak turn for summary
        turns = [int((s.get("board") or {}).get("turn", 0)) for s in clean["steps"]]
        max_turn = max(turns) if turns else 0
        final_p = ((clean["steps"][-1].get("board") or {}).get("players") or [{}, {}])
        p0_prizes = final_p[0].get("prizes", "?") if len(final_p) > 0 else "?"
        p1_prizes = final_p[1].get("prizes", "?") if len(final_p) > 1 else "?"

        out_path = OUT_DIR / f"{slug}.json"
        out_path.write_text(json.dumps(clean, separators=(",", ":")), encoding="utf-8")
        kb = round(out_path.stat().st_size / 1024, 1)
        print(f"[export] {slug}: seed={clean['seed']} winner=P{clean['winner']} dec={clean['decisions']} turns={max_turn} prizes={p0_prizes}-{p1_prizes} size={kb}KB", flush=True)

        manifest["matches"].append({
            "id": slug,
            "file": f"/replays/{slug}.json",
            "title": title,
            "deck0Name": d0_name,
            "deck1Name": d1_name,
            "mirror": d0 == d1,
            "seed": clean["seed"],
            "winner": clean["winner"],
            "decisions": clean["decisions"],
            "turns": max_turn,
            "finalPrizes": [p0_prizes, p1_prizes],
            "sizeKb": kb,
        })

    (OUT_DIR / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    print(f"[export] wrote {len(manifest['matches'])} replays + manifest.json -> {OUT_DIR}", flush=True)


if __name__ == "__main__":
    main()
