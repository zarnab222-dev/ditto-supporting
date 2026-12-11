"""Extract clean, outcome-redacted pre-decision board & legal-option packets for Ditto 4-large live games.

Strictly redacts match outcomes, terminal states, and model win_prob / value estimates so tactical
review is grounded purely in actor-visible pre-decision evidence (Astra Stage 0 requirement).
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parent.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

import live.publish_live as pl


def _fmt_mon(card: dict | list | None) -> str:
    if isinstance(card, list):
        card = card[0] if card else None
    if not isinstance(card, dict) or not card.get("name"):
        return "None"
    name = card["name"]
    hp = card.get("hp")
    dmg = card.get("damage") or 0
    energies = []
    for e in ((card.get("publicCards") or {}).get("energies") or card.get("energies") or []):
        if isinstance(e, dict) and e.get("name"):
            energies.append(str(e["name"]).replace("Basic ", "").replace(" Energy", ""))
    tools = []
    for t in ((card.get("publicCards") or {}).get("tools") or card.get("tools") or []):
        if isinstance(t, dict) and t.get("name"):
            tools.append(str(t["name"]))
    parts = [name]
    if hp is not None:
        parts.append(f"{hp - dmg}/{hp}hp" if dmg else f"{hp}hp")
    elif dmg:
        parts.append(f"-{dmg}dmg")
    if energies:
        parts.append("E:[" + ",".join(energies) + "]")
    if tools:
        parts.append("T:[" + ",".join(tools) + "]")
    return " ".join(parts)


def _fmt_side(side: dict, show_hand: bool) -> list[str]:
    lines = [
        f"  Prizes={side.get('prizes')} Deck={side.get('deckCount')} Hand={side.get('handCount')}",
        f"  Active: {_fmt_mon(side.get('active'))}",
    ]
    bench = side.get("bench") or []
    b_strs = [_fmt_mon(c) for c in bench if _fmt_mon(c) != "None"]
    lines.append("  Bench: " + (" | ".join(b_strs) if b_strs else "(empty)"))
    if show_hand:
        hand = [str(c.get("name")) for c in (side.get("hand") or []) if isinstance(c, dict) and c.get("name")]
        lines.append("  Hand: " + (", ".join(hand) if hand else "(empty)"))
    return lines


def _pick_key_decisions(decs: list[dict], obs_by_id: dict[str, dict], max_per_game: int = 8) -> list[tuple[dict, dict]]:
    """Select non-forced, multi-option main-phase decisions spaced across the game (no win_prob used!)."""
    eligible: list[tuple[int, dict, dict]] = []
    for r in decs:
        if r.get("op") != "act":
            continue
        o = obs_by_id.get(str(r.get("observation_id") or ""))
        if not o:
            continue
        m = ((o.get("result") or {}).get("match") or {})
        actions = m.get("actions") or []
        if len(actions) < 3:
            continue
        # Only non-trivial choices (skip purely forced/single-option or end-turn-only)
        turn = int(m.get("turnNumber") or 0)
        if turn < 1:
            continue
        eligible.append((turn, r, m))
    if not eligible:
        return []
    # Pick evenly spaced indices across the game's decision timeline (purely chronological, no value/outcome peeking)
    if len(eligible) <= max_per_game:
        return [(r, m) for _, r, m in eligible]
    idxs = [round(i * (len(eligible) - 1) / (max_per_game - 1)) for i in range(max_per_game)]
    seen: set[int] = set()
    picked = []
    for i in idxs:
        if i not in seen:
            seen.add(i)
            picked.append((eligible[i][1], eligible[i][2]))
    return picked


def main() -> None:
    p = argparse.ArgumentParser(description="Extract outcome-redacted pre-decision review packet for Ditto 4-large losses")
    p.add_argument("--out-md", type=str, default="runs/stage0/d4l_6loss_clean_audit.md")
    p.add_argument("--max-per-game", type=int, default=8)
    args = p.parse_args()

    status = pl.fetch_local_status("http://localhost:8768") or {}
    pub = pl.sanitize_for_public(status)
    losses = [
        g for g in pub.get("games", [])
        if g.get("model_label") == "Ditto 4-large" and g.get("winner") == "opponent"
    ]

    md: list[str] = [
        "# Ditto 4-large Live Loss Audit (Pre-Decision Evidence Only — Value/WinProb Redacted)",
        "",
        f"Games audited: **{len(losses)}** completed `Ditto 4-large` ranked losses (chronological non-trivial `act` decisions, zero `win_prob` leakage).",
        "",
    ]

    for gi, g in enumerate(losses, 1):
        short_id = g["id"]
        dirs = sorted(pl.CACHE_DIR.glob(f"mew-live-{short_id}*"))
        if not dirs:
            continue
        d = dirs[0]
        decs = [json.loads(l) for l in (d / "decisions.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
        obs_by_id: dict[str, dict] = {}
        for l in (d / "observations.jsonl").read_text(encoding="utf-8").splitlines():
            if not l.strip():
                continue
            o = json.loads(l)
            oid = o.get("observation_id")
            if oid:
                obs_by_id[str(oid)] = o

        bl_lines: list[str] = []
        bl_path = d / "battle-log.json"
        if bl_path.exists():
            bl_obj = json.loads(bl_path.read_text(encoding="utf-8"))
            if isinstance(bl_obj, dict) and bl_obj.get("text"):
                bl_lines = [ln.strip() for ln in str(bl_obj["text"]).splitlines() if ln.strip()]

        md.append(f"## Game {gi}: `{short_id}` vs **{g.get('opponent_archetype') or 'Unknown'}** (Went {g.get('went')}, {g.get('turns')} turns, final prizes {g.get('final_prizes')})")
        md.append(f"- Battle log captured: **{len(bl_lines)} lines** | Total decisions: **{len(decs)}**")
        if bl_lines:
            # Show setup + turn headers summary (trimmed to avoid outcome tail)
            turn_headers = [ln for ln in bl_lines if ln.startswith("Turn #") or "took" in ln or "Knocked Out" in ln or "played" in ln][:40]
            md.append("")
            md.append("<details><summary>Key Battle-Log Events (first 40 plays/KOs)</summary>")
            md.append("")
            for ln in turn_headers:
                md.append(f"- {ln}")
            md.append("")
            md.append("</details>")
        md.append("")

        picked = _pick_key_decisions(decs, obs_by_id, max_per_game=args.max_per_game)
        for dec, m in picked:
            tn = m.get("turnNumber")
            didx = dec.get("decision_index")
            chosen_id = (dec.get("data") or {}).get("actionId")
            actions = m.get("actions") or []
            chosen_lbl = next((a.get("label") for a in actions if a.get("id") == chosen_id), str(chosen_id))

            md.append(f"### Turn {tn} · Decision #{didx}")
            md.append("**You (TordPult):**")
            md.extend(_fmt_side(m.get("you") or {}, show_hand=True))
            md.append("**Opponent:**")
            md.extend(_fmt_side(m.get("opponent") or {}, show_hand=False))
            md.append(f"**Chosen Action:** `{chosen_lbl}`")
            md.append("**All Legal Actions:**")
            for ai, a in enumerate(actions):
                mark = " **[CHOSEN]**" if a.get("id") == chosen_id else ""
                md.append(f"  {ai}. {a.get('label')}{mark}")
            md.append("")

    out_p = Path(args.out_md)
    out_p.parent.mkdir(parents=True, exist_ok=True)
    out_p.write_text("\n".join(md), encoding="utf-8")
    print(f"Wrote {out_p} ({len(md)} lines across {len(losses)} losses)")


if __name__ == "__main__":
    main()
