"""Lightweight visual Pokémon TCG Live tabletop client for Ditto 6 mirrors (localhost:8769).

Uses real local TCG Live textures (playmat, card art PNGs, card backs, energy orbs) from
D:\\tcg-autoresearch\\.game_data\\Textures when present on disk (strictly local, never committed)
with clean text fallbacks, exact LiveObservationMask inference, hover card zoom, RL policy/value
inspector, and live Ditto 6 checkpoint switching.
"""
from __future__ import annotations

import argparse
import json
import mimetypes
import random
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

import numpy as np
import torch

from tools import _ditto_root

ROOT = _ditto_root.ensure_import_paths()

from ptcg_rl.decks import DeckPool
from ptcg_rl.env import FastPtcgVecEnv
from ptcg_rl.mask import LiveMaskConfig, LiveObservationMask
from ptcg_rl.model import load_student
from ptcg_rl.paths import bootstrap_native, resolve_paths

DEFAULT_CKPT = ROOT / "runs" / "stage2e_g4_100m" / "M50" / "ditto_ppo_u0900.pt"
DEFAULT_POOL = ROOT / "runs" / "pools" / "opponent-pool-v3-hammers.json"
DEFAULT_TEXTURES = (
    ROOT / ".local_assets" / "Textures"
    if (ROOT / ".local_assets" / "Textures").is_dir()
    else Path(r"D:\tcg-autoresearch\.game_data\Textures")
)
DEFAULT_CARDS_STD = (
    ROOT / ".local_assets" / "cards_standard.json"
    if (ROOT / ".local_assets" / "cards_standard.json").is_file()
    else Path(r"D:\tcg-autoresearch\.game_data\colab_bundle\cards_standard.json")
)

FEATURED_DECKS = [
    ("nice-2026-tord-dragapult-30520", "Tord Dragapult"),
    ("nice-2026-rutowicz-dragapult-dusknoir-30539", "Dragapult Dusknoir"),
    ("worlds-2026-hedrick-hammerpult", "Hedrick Hammerpult"),
    ("dragapult-conventional-30163", "Dragapult Conventional"),
]

AREA_KEYS = {
    1: "deck",
    2: "hand",
    3: "discard",
    4: "active",
    5: "bench",
    6: "prize",
    7: "lostZone",
}

ENERGY_LETTER_MAP = {
    "G": "grass",
    "R": "fire",
    "W": "water",
    "L": "lightning",
    "P": "psychic",
    "F": "fighting",
    "D": "dark",
    "M": "metal",
    "N": "dragon",
    "C": "colorless",
    "Y": "fairy",
}


def norm_card_name(name: str | None) -> str:
    return re.sub(r"[’'`]", "'", name or "").strip().lower()


def energy_key_from_name(name: str) -> str:
    m = re.search(r"\{([A-Z])\}", name or "")
    if m and m.group(1) in ENERGY_LETTER_MAP:
        return ENERGY_LETTER_MAP[m.group(1)]
    low = (name or "").lower()
    for word, k in (
        ("fire", "fire"), ("psychic", "psychic"), ("dark", "dark"),
        ("grass", "grass"), ("water", "water"), ("lightning", "lightning"),
        ("fighting", "fighting"), ("metal", "metal"), ("dragon", "dragon"),
    ):
        if word in low:
            return k
    return "colorless"


class CardArtCatalog:
    """Maps fastenc card names to local extracted TCG Live PNG URLs + ability/attack names."""

    def __init__(self, textures_root: Path, cards_std_path: Path):
        self.textures_root = textures_root if textures_root.is_dir() else None
        self.name_to_rel: dict[str, str] = {}
        self.name_to_ability: dict[str, str] = {}
        self.name_to_attacks: dict[str, list[str]] = {}
        self.ui_paths: dict[str, str] = {}
        self.energy_paths: dict[str, str] = {}

        if not self.textures_root:
            return
        idx_path = self.textures_root / "index.json"
        if not idx_path.is_file():
            return
        idx = json.loads(idx_path.read_text(encoding="utf-8"))
        cards_idx = idx.get("cards") or {}
        aliases = idx.get("aliases") or {}
        ui_idx = idx.get("ui") or {}

        for key, rel in ui_idx.items():
            self.ui_paths[key] = f"/assets/{rel}"
        for letter, ek in ENERGY_LETTER_MAP.items():
            for cand in (f"energy_{ek}_sm", f"energy_{ek}"):
                if cand in ui_idx:
                    self.energy_paths[ek] = f"/assets/{ui_idx[cand]}"
                    break
        for board_name in ("board_learninglab_night.png", "board_night.png", "board_default.png"):
            if (self.textures_root / "boards" / board_name).is_file():
                self.ui_paths["board_bg"] = f"/assets/boards/{board_name}"
                break

        if cards_std_path.is_file():
            cards_std = json.loads(cards_std_path.read_text(encoding="utf-8"))
            # Prefer newer prints (sort by releaseDate descending when available)
            for c in sorted(cards_std, key=lambda x: str(x.get("releaseDate") or ""), reverse=True):
                nm = norm_card_name(c.get("cardName"))
                cid = (c.get("cardSourceID") or "").strip().lower()
                if not nm:
                    continue
                if nm not in self.name_to_rel and cid:
                    resolved = cid if cid in cards_idx else aliases.get(cid)
                    if resolved and resolved in cards_idx:
                        self.name_to_rel[nm] = f"/assets/{cards_idx[resolved]}"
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

    def art_url(self, card_name: str) -> str | None:
        return self.name_to_rel.get(norm_card_name(card_name))

    def ability_name(self, card_name: str) -> str | None:
        return self.name_to_ability.get(norm_card_name(card_name))

    def attack_names(self, card_name: str) -> list[str]:
        return self.name_to_attacks.get(norm_card_name(card_name), [])


def _card_label(current: dict, select: dict, player_idx: int, area: int, index: int) -> str:
    players = current.get("players") or []
    if area == 1 and isinstance(select.get("deck"), list) and 0 <= index < len(select["deck"]):
        c = select["deck"][index]
        if isinstance(c, dict) and c.get("name"):
            return f"{c['name']} (Deck)"
    if area in (8, 9, 12):
        look = current.get("looking") or []
        if isinstance(look, list) and 0 <= index < len(look) and isinstance(look[index], dict):
            return f"{look[index].get('name', 'Card')} (Revealed)"
    if 0 <= player_idx < len(players):
        pl = players[player_idx]
        zkey = AREA_KEYS.get(area)
        if zkey and isinstance(pl.get(zkey), list) and 0 <= index < len(pl[zkey]):
            c = pl[zkey][index]
            if isinstance(c, dict):
                nm = c.get("name") or f"Card#{c.get('id', '?')}"
                if zkey == "bench":
                    return f"{nm} (B{index + 1}, {c.get('hp', '?')}/{c.get('maxHp', '?')})"
                if zkey == "active":
                    return f"{nm} (Active, {c.get('hp', '?')}/{c.get('maxHp', '?')})"
                if zkey in ("hand", "discard", "deck", "prize"):
                    return f"{nm} ({zkey.capitalize()})"
                return nm
    return f"P{player_idx} area={area}[{index}]"


def describe_option(opt: dict, snap: dict, seat: int, catalog: CardArtCatalog, attack_slot: int = 0) -> str:
    cur = snap.get("current") or {}
    sel = snap.get("select") or {}
    players = cur.get("players") or []
    otype = opt.get("type", "?")
    if otype == "End":
        return "End Turn"
    if otype in ("Yes", "No"):
        ctx = sel.get("context") or ""
        return f"{otype}" + (f" ({ctx})" if ctx else "")
    if otype == "Retreat":
        act = players[seat].get("active") if seat < len(players) else []
        nm = act[0].get("name", "Active") if act else "Active"
        return f"Retreat {nm}"
    if otype == "Attack":
        act = players[seat].get("active") if seat < len(players) else []
        nm = act[0].get("name", "Active") if act else "Active"
        atks = catalog.attack_names(nm)
        if len(atks) == 1:
            return f"Attack: {atks[0]} ({nm})"
        if atks and 0 <= attack_slot < len(atks):
            # If only 1 attack option is legal on a 2-attack mon, label cleanly with card's attacks
            all_atk_opts = [o for o in (sel.get("option") or []) if o.get("type") == "Attack"]
            if len(all_atk_opts) == len(atks):
                return f"Attack: {atks[attack_slot]} ({nm})"
            return f"Attack: {nm} ({'/'.join(atks)})"
        return f"Attack: {nm} (#{opt.get('attackId', '?')})"
    if otype == "Play":
        idx = int(opt.get("index", -1))
        hand = players[seat].get("hand") if seat < len(players) else []
        nm = hand[idx].get("name", f"Hand[{idx}]") if 0 <= idx < len(hand) else f"Hand[{idx}]"
        return f"Play {nm}"
    if otype == "Attach":
        src = _card_label(cur, sel, seat, int(opt.get("area", 2)), int(opt.get("index", 0)))
        dst = _card_label(cur, sel, seat, int(opt.get("inPlayArea", 4)), int(opt.get("inPlayIndex", 0)))
        return f"Attach {src.replace(' (Hand)', '')} → {dst}"
    if otype == "Evolve":
        src = _card_label(cur, sel, seat, int(opt.get("area", 2)), int(opt.get("index", 0)))
        dst = _card_label(cur, sel, seat, int(opt.get("inPlayArea", 4)), int(opt.get("inPlayIndex", 0)))
        return f"Evolve {dst} → {src.replace(' (Hand)', '')}"
    if otype == "Skill":
        cid = opt.get("cardId")
        ser = opt.get("serial")
        nm = None
        for pl in players:
            for z in ("active", "bench", "hand", "discard"):
                for c in (pl.get(z) or []):
                    if isinstance(c, dict) and (c.get("serial") == ser or (nm is None and c.get("id") == cid)):
                        nm = c.get("name")
                        if c.get("serial") == ser:
                            break
        ab = catalog.ability_name(nm) if nm else None
        if ab and nm:
            return f"Ability: {ab} ({nm})"
        return f"Skill: {nm or f'Card#{cid}'}"
    if otype == "Ability":
        area = int(opt.get("area", 4))
        idx = int(opt.get("index", 0))
        who = _card_label(cur, sel, seat, area, idx)
        raw_nm = who.split(" (")[0]
        ab = catalog.ability_name(raw_nm)
        return f"Ability: {ab} ({who})" if ab else f"Ability: {who}"
    if otype == "Card":
        pidx = int(opt.get("playerIndex", seat))
        area = int(opt.get("area", 2))
        idx = int(opt.get("index", 0))
        ctx = sel.get("context") or "Select"
        lbl = _card_label(cur, sel, pidx, area, idx)
        side = "" if pidx == seat else " [Opp]"
        return f"{ctx}: {lbl}{side}"
    return json.dumps(opt, separators=(",", ":"))


def compact_card(c: dict, catalog: CardArtCatalog) -> dict:
    nm = c.get("name") or f"#{c.get('id', '?')}"
    return {"name": nm, "art": catalog.art_url(nm)}


def compact_pokemon(p: dict, catalog: CardArtCatalog) -> dict:
    nm = p.get("name") or f"#{p.get('id', '?')}"
    ens = []
    for e in (p.get("energyCards") or []):
        if isinstance(e, dict):
            enm = e.get("name", "?")
            ek = energy_key_from_name(enm)
            ens.append({"name": enm, "key": ek, "icon": catalog.energy_paths.get(ek)})
    tools = []
    for t in (p.get("tools") or []):
        if isinstance(t, dict):
            tnm = t.get("name", "?")
            tools.append({"name": tnm, "art": catalog.art_url(tnm)})
    return {
        "name": nm,
        "art": catalog.art_url(nm),
        "hp": int(p.get("hp", 0)),
        "maxHp": int(p.get("maxHp", 0)),
        "dmg": max(0, int(p.get("maxHp", 0)) - int(p.get("hp", 0))),
        "energies": ens,
        "tools": tools,
        "new": bool(p.get("appearThisTurn", False)),
    }


def compact_board(snap: dict, catalog: CardArtCatalog) -> dict:
    cur = snap.get("current") or {}
    players_out = []
    for pl in (cur.get("players") or []):
        disc = [compact_card(c, catalog) for c in (pl.get("discard") or []) if isinstance(c, dict)]
        players_out.append({
            "active": [compact_pokemon(p, catalog) for p in (pl.get("active") or [])],
            "bench": [compact_pokemon(p, catalog) for p in (pl.get("bench") or [])],
            "hand": [compact_card(c, catalog) for c in (pl.get("hand") or []) if isinstance(c, dict)],
            "prizes": len(pl.get("prize") or []),
            "deckCount": int(pl.get("deckCount", 0)),
            "discardCount": len(disc),
            "discardTop": disc[-1] if disc else None,
            "discardRecent": [c["name"] for c in disc[-5:]],
            "status": [s for s in ("poisoned", "burned", "asleep", "paralyzed", "confused") if pl.get(s)],
        })
    stad_list = [compact_card(c, catalog) for c in (cur.get("stadium") or []) if isinstance(c, dict)]
    return {
        "turn": int(cur.get("turn", 0)),
        "firstPlayer": int(cur.get("firstPlayer", -1)),
        "supporterPlayed": bool(cur.get("supporterPlayed", False)),
        "energyAttached": bool(cur.get("energyAttached", False)),
        "retreated": bool(cur.get("retreated", False)),
        "stadium": stad_list[0] if stad_list else None,
        "players": players_out,
    }


def discover_ditto6_checkpoints() -> list[dict]:
    """Find pure Ditto 6 checkpoints on local disk (Stage 2E, Stage 2D, Phase 2)."""
    cands: list[tuple[str, str, Path]] = [
        ("s2e_final", "Stage 2E M50 u1288 (100.0M)", ROOT / "runs" / "stage2e_g4_100m" / "M50" / "ditto_ppo_final.pt"),
        ("s2e_u1200", "Stage 2E M50 u1200 (88.5M)", ROOT / "runs" / "stage2e_g4_100m" / "M50" / "ditto_ppo_u1200.pt"),
        ("s2e_u1100", "Stage 2E M50 u1100 (75.4M)", ROOT / "runs" / "stage2e_g4_100m" / "M50" / "ditto_ppo_u1100.pt"),
        ("s2e_u1000", "Stage 2E M50 u1000 (62.3M)", ROOT / "runs" / "stage2e_g4_100m" / "M50" / "ditto_ppo_u1000.pt"),
        ("s2e_u0900", "Stage 2E M50 u900 (49.2M)", ROOT / "runs" / "stage2e_g4_100m" / "M50" / "ditto_ppo_u0900.pt"),
        ("s2e_u0800", "Stage 2E M50 u800 (36.0M)", ROOT / "runs" / "stage2e_g4_100m" / "M50" / "ditto_ppo_u0800.pt"),
        ("s2d_4x", "Stage 2D 4x u775 (32.8M)", ROOT / "runs" / "stage2d_replication_3080" / "drain_4x" / "ditto_ppo_final.pt"),
        ("s2d_1x", "Stage 2D 1x u1000 (32.8M)", ROOT / "runs" / "stage2d_replication_3080" / "drain" / "ditto_ppo_final.pt"),
        ("p2_M50", "Phase 2 M50 u700 (22.9M)", ROOT / "runs" / "phase2_factorial_2x2" / "M50" / "ditto_ppo_final.pt"),
    ]
    out = []
    for cid, label, p in cands:
        if p.is_file() and p.stat().st_size > 20_000_000:
            out.append({"id": cid, "label": label, "path": str(p)})
    return out


class MirrorEngine:
    def __init__(self, ckpt_path: Path, pool_path: Path, catalog: CardArtCatalog, device: str = "cuda"):
        self.lock = threading.Lock()
        self.pool_path = pool_path
        self.catalog = catalog
        paths = resolve_paths(pool_json=pool_path)
        bootstrap_native(paths)
        self.pool = DeckPool.from_json(pool_path)
        self.device = torch.device(device if (device == "cuda" and torch.cuda.is_available()) else "cpu")
        self.live_mask = LiveObservationMask(LiveMaskConfig(enabled=True))
        self.use_bf16 = self.device.type == "cuda"
        self.models: dict[str, tuple] = {}
        self.cache: dict[tuple[str, str, str, int, float], dict] = {}
        self.default_ckpt = str(ckpt_path)
        self._get_model(self.default_ckpt)

    def _get_model(self, ckpt_str: str):
        if ckpt_str not in self.models:
            p = Path(ckpt_str)
            m, meta = load_student(p, device=self.device, fast_model=True)
            m.eval()
            lbl = f"Ditto 6 {p.parent.name} u{meta.get('update', '?')} ({meta.get('total_decisions', 0) / 1e6:.1f}M)"
            if len(self.models) >= 3:
                non_default = [k for k in self.models if k != self.default_ckpt]
                if non_default:
                    del self.models[non_default[0]]
            self.models[ckpt_str] = (m, meta, lbl)
        return self.models[ckpt_str]

    @torch.inference_mode()
    def play_match(self, deck0: str, deck1: str, seed: int, ckpt_str: str | None = None, temperature: float = 0.0) -> dict:
        ckpt_use = ckpt_str or self.default_ckpt
        key = (ckpt_use, deck0, deck1, int(seed), round(float(temperature), 3))
        if key in self.cache:
            return self.cache[key]
        with self.lock:
            if key in self.cache:
                return self.cache[key]
            model, _meta, model_label = self._get_model(ckpt_use)
            t0 = time.perf_counter()
            pair = self.pool.pair_cards(deck0, deck1)
            env = FastPtcgVecEnv(1, self.pool, threads=1, defer_games=True, decision_limit=1200, max_turn_steps=120)
            steps = []
            winner = -1
            censored = False
            rng = np.random.default_rng(int(seed) ^ 0x5A5A)
            try:
                env.reset_all(lambda _slot: (deck0, deck1, pair, int(seed)))
                for dec_i in range(1200):
                    rec, batch, active, seats = env.encode(device=self.device)
                    if batch is None or active.size == 0:
                        if int(rec["terminal"][0]) == 1:
                            winner = int(rec["winner"][0])
                            censored = False
                        try:
                            fin_snap = env.games.snapshot(0)
                            if winner not in (0, 1):
                                r_val = int((fin_snap.get("current") or {}).get("result", -1))
                                if r_val in (0, 1):
                                    winner = r_val
                            steps.append({
                                "step": dec_i,
                                "seat": -1,
                                "nLegal": 0,
                                "promptType": "Terminal",
                                "promptContext": "GameOver",
                                "chosenLabel": f"Game Over — {'P0 wins!' if winner == 0 else 'P1 wins!' if winner == 1 else 'Draw/Censored'}",
                                "vSeat": 1.0 if winner == 0 else 0.0,
                                "vP0": 1.0 if winner == 0 else (0.0 if winner == 1 else 0.5),
                                "topActions": [],
                                "board": compact_board(fin_snap, self.catalog),
                            })
                        except Exception:
                            pass
                        break
                    seat = int(seats[0])
                    snap = env.games.snapshot(0)
                    sel = snap.get("select") or {}
                    opts = sel.get("option") or []
                    keys, s_arr, indices = env.active_keys(active, seats)
                    inp = self.live_mask.apply(batch, seeds=keys, seats=s_arr, dec_idx=indices, clone=True)
                    if self.use_bf16:
                        with torch.autocast("cuda", dtype=torch.bfloat16):
                            logits, value = model(inp, validate=False)
                    else:
                        logits, value = model(inp, validate=False)
                    lg = logits[0].float().cpu().numpy()
                    v_seat = float(value.float().sigmoid().flatten()[0].item())
                    v_p0 = v_seat if seat == 0 else (1.0 - v_seat)
                    legal = np.flatnonzero(batch["f4_int8"][0, :, env._f4_elig_slot].cpu().numpy())
                    leg_lg = lg[legal]
                    m = float(np.max(leg_lg))
                    probs = np.exp(leg_lg - m)
                    probs = probs / max(1e-12, float(probs.sum()))
                    order = np.argsort(-probs)
                    if temperature > 1e-4 and len(legal) > 1:
                        tp = np.exp((leg_lg - m) / float(temperature))
                        tp = tp / max(1e-12, float(tp.sum()))
                        chosen_idx = int(rng.choice(len(legal), p=tp))
                    else:
                        chosen_idx = int(order[0])
                    chosen_action = int(legal[chosen_idx])

                    # Map attack options in order of attackId for clean attack names
                    atk_ids = sorted({int(o.get("attackId", 0)) for o in opts if o.get("type") == "Attack"})
                    def _lbl(a_id: int) -> str:
                        if 0 <= a_id < len(opts):
                            o = opts[a_id]
                            aslot = atk_ids.index(int(o.get("attackId", 0))) if o.get("type") == "Attack" and int(o.get("attackId", 0)) in atk_ids else 0
                            return describe_option(o, snap, seat, self.catalog, attack_slot=aslot)
                        return f"Action#{a_id}"

                    top_actions = []
                    for j in order[:6]:
                        a_id = int(legal[int(j)])
                        top_actions.append({
                            "action": a_id,
                            "label": _lbl(a_id),
                            "prob": round(float(probs[int(j)]), 4),
                            "chosen": a_id == chosen_action,
                        })
                    steps.append({
                        "step": dec_i,
                        "seat": seat,
                        "nLegal": int(len(legal)),
                        "promptType": sel.get("type") or "",
                        "promptContext": sel.get("context") or "",
                        "chosenLabel": _lbl(chosen_action),
                        "vSeat": round(v_seat, 4),
                        "vP0": round(v_p0, 4),
                        "topActions": top_actions,
                        "board": compact_board(snap, self.catalog),
                    })
                    done = env.step(rec, active, np.array([chosen_action], dtype=np.int32), refill=False, allow_recreate=False)
                    if done:
                        fg = done[0]
                        winner = int(fg.winner)
                        censored = bool(fg.censored)
                        break
                else:
                    # Hit 1200-decision cap without terminal resolution
                    if winner not in (0, 1):
                        try:
                            fin_snap = env.games.snapshot(0)
                            r_val = int((fin_snap.get("current") or {}).get("result", -1))
                            if r_val in (0, 1):
                                winner = r_val
                            else:
                                censored = True
                        except Exception:
                            censored = True
            finally:
                env.close()

            wall = round(time.perf_counter() - t0, 2)
            res = {
                "model": model_label,
                "deck0": deck0,
                "deck1": deck1,
                "seed": int(seed),
                "winner": winner,
                "censored": censored,
                "decisions": len(steps),
                "wall_s": wall,
                "ui": {
                    "boardBg": self.catalog.ui_paths.get("board_bg"),
                    "cardBack": self.catalog.ui_paths.get("card_back"),
                },
                "steps": steps,
            }
            if len(self.cache) > 16:
                self.cache.pop(next(iter(self.cache)))
            self.cache[key] = res
            return res


HTML_PAGE = r"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ditto 6 · live tabletop client</title>
<style>
:root {
  --bg: #080b11; --panel: rgba(14,18,27,0.92); --panel2: rgba(22,28,40,0.92);
  --line: #232c3d; --line2: #35445e; --text: #eef2f8; --muted: #9aa7bc; --dim: #667388;
  --p0: #f5d04c; --p1: #38bdf8; --warn: #fb923c;
  --mono: ui-monospace, "SF Mono", "Cascadia Mono", Menlo, Consolas, monospace;
  --sans: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; background: var(--bg); color: var(--text); font: 13px/1.4 var(--sans); font-variant-numeric: tabular-nums; overflow: hidden; }
body { display: flex; flex-direction: column; }

/* top control bar */
header {
  flex: 0 0 auto; z-index: 30; background: #0b0f17; border-bottom: 1px solid var(--line);
  padding: 7px 14px; display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
}
.brand { font-weight: 750; font-size: 14px; letter-spacing: .01em; display: flex; align-items: center; gap: 7px; }
.pill { font: 600 11px var(--mono); padding: 2px 8px; border-radius: 999px; border: 1px solid var(--line2); color: var(--muted); }
.pill.p0 { border-color: var(--p0); color: var(--p0); }
.pill.p1 { border-color: var(--p1); color: var(--p1); }
.ctl { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-left: auto; }
button, select, input[type="number"] {
  background: #141a26; color: var(--text); border: 1px solid var(--line2); border-radius: 6px;
  padding: 4px 9px; font: 11.5px var(--mono); cursor: pointer;
}
button:hover { border-color: var(--text); }
button.primary { background: var(--p0); color: #090c12; border-color: var(--p0); font-weight: 700; }
button[aria-pressed="true"] { border-color: var(--p1); color: var(--p1); }

/* main split: full playmat + optional RL side drawer */
.main { flex: 1 1 auto; min-height: 0; display: flex; position: relative; overflow: hidden; }

.stage {
  flex: 1 1 auto; min-width: 0; position: relative; display: flex; flex-direction: column;
  justify-content: space-between; padding: 5px 14px;
  background-color: #131826; background-size: cover; background-position: center;
  overflow: hidden;
}
.stage::before {
  content: ""; position: absolute; inset: 0;
  background: radial-gradient(ellipse at center, rgba(11,15,24,0.40) 0%, rgba(8,11,17,0.78) 100%);
  pointer-events: none; z-index: 0;
}
.stage > * { position: relative; z-index: 1; }

/* player halves */
.half { display: flex; flex-direction: column; gap: 3px; flex: 1 1 0; min-height: 0; justify-content: center; }
.seat-bar {
  display: flex; align-items: center; gap: 9px; padding: 2px 9px; border-radius: 7px;
  background: rgba(9,12,20,0.78); border: 1px solid var(--line); width: fit-content; max-width: 100%;
}
.half.p0 .seat-bar { border-left: 4px solid var(--p0); }
.half.p1 .seat-bar { border-left: 4px solid var(--p1); }
.half.acting .seat-bar { border-color: rgba(255,255,255,0.35); box-shadow: 0 0 14px rgba(245,208,76,0.18); }
.seat-tag { font: 700 11px var(--mono); }
.half.p0 .seat-tag { color: var(--p0); }
.half.p1 .seat-tag { color: var(--p1); }
.seat-stat { font: 10.5px var(--mono); color: var(--muted); }
.seat-stat b { color: var(--text); }

/* board lanes: prizes | active + bench | deck + discard */
.arena {
  display: grid; grid-template-columns: 76px 1fr 126px; align-items: center; gap: 8px;
}

.prizes {
  display: grid; grid-template-columns: repeat(2, 28px); gap: 3px; justify-content: center;
  padding: 4px; border-radius: 7px; background: rgba(9,12,20,0.55); border: 1px solid rgba(255,255,255,0.08);
}
.prize-slot {
  width: 28px; height: 39px; border-radius: 3px; overflow: hidden;
  border: 1px dashed rgba(255,255,255,0.15); background: rgba(0,0,0,0.25);
}
.prize-slot img { width: 100%; height: 100%; object-fit: cover; display: block; }
.prize-slot.taken { opacity: 0.14; }

.play-zone {
  display: flex; flex-direction: column; align-items: center; gap: 4px;
}
.half.p1 .play-zone { flex-direction: column-reverse; }

.bench-row { display: flex; flex-wrap: nowrap; justify-content: center; gap: 7px; min-height: 82px; align-items: center; }

/* visual pokemon card tile */
.pcard {
  position: relative; width: clamp(54px, 7.6vh, 84px); cursor: pointer; transition: transform .12s ease;
  display: flex; flex-direction: column; align-items: center;
}
.pcard.active { width: clamp(66px, 9.6vh, 106px); }
.pcard:hover { transform: translateY(-4px) scale(1.05); z-index: 5; }
.pcard .art-wrap {
  position: relative; width: 100%; aspect-ratio: 63 / 88; border-radius: 6px; overflow: hidden;
  box-shadow: 0 6px 16px rgba(0,0,0,0.65); border: 2px solid rgba(255,255,255,0.18); background: #141a26;
}
.half.p0 .pcard.active .art-wrap { border-color: var(--p0); box-shadow: 0 0 18px rgba(245,208,76,0.32), 0 6px 16px rgba(0,0,0,0.7); }
.half.p1 .pcard.active .art-wrap { border-color: var(--p1); box-shadow: 0 0 18px rgba(56,189,248,0.32), 0 6px 16px rgba(0,0,0,0.7); }
.pcard img.art { width: 100%; height: 100%; object-fit: cover; display: block; }
.pcard .fallback {
  width: 100%; height: 100%; display: flex; align-items: center; justify-content: center;
  text-align: center; padding: 4px; font: 700 9.5px var(--sans); color: var(--text);
}

/* damage counter & hp strip */
.dmg-badge {
  position: absolute; top: 3px; right: 3px; padding: 0 5px; border-radius: 999px;
  background: #dc2626; color: #fff; font: 800 10px var(--mono);
  box-shadow: 0 2px 6px rgba(0,0,0,0.75); border: 1.5px solid #fef08a;
}
.hp-strip {
  width: 100%; margin-top: 2px; background: rgba(9,12,20,0.92); border: 1px solid var(--line2);
  border-radius: 4px; padding: 1px 4px;
}
.hp-mini { height: 3px; background: #070a0f; border-radius: 2px; overflow: hidden; margin-bottom: 1px; }
.hp-mini > i { display: block; height: 100%; background: #38bdf8; }
.hp-mini.low > i { background: #fb923c; }
.hp-lbl { font: 700 9px var(--mono); display: flex; justify-content: space-between; color: var(--text); }

/* attached energy orbs + tool */
.en-row {
  position: absolute; bottom: 4px; left: 2px; right: 2px; display: flex; flex-wrap: wrap;
  gap: 2px; justify-content: center; pointer-events: none;
}
.en-orb {
  width: 15px; height: 15px; border-radius: 50%; box-shadow: 0 1px 4px rgba(0,0,0,0.85);
  border: 1px solid rgba(255,255,255,0.7); background: #0b0e14;
}
.en-txt {
  font: 800 8.5px var(--mono); padding: 0 3px; border-radius: 999px;
  background: rgba(9,12,20,0.9); color: var(--p0); border: 1px solid var(--p0);
}
.tool-pill {
  margin-top: 1px; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font: 700 8.5px var(--mono); padding: 0 4px; border-radius: 3px;
  background: rgba(15,23,42,0.92); color: var(--p1); border: 1px solid var(--p1);
}

/* deck + discard right column */
.piles { display: flex; gap: 6px; justify-content: flex-end; }
.pile { width: 56px; text-align: center; cursor: pointer; }
.pile .art-wrap {
  position: relative; width: 56px; aspect-ratio: 63 / 88; border-radius: 5px; overflow: hidden;
  border: 1.5px solid var(--line2); background: rgba(9,12,20,0.65);
  box-shadow: 0 4px 12px rgba(0,0,0,0.55);
}
.pile img { width: 100%; height: 100%; object-fit: cover; display: block; }
.pile .cnt {
  position: absolute; bottom: 3px; left: 50%; transform: translateX(-50%);
  padding: 0 5px; border-radius: 999px; background: rgba(8,11,17,0.9);
  border: 1px solid rgba(255,255,255,0.3); font: 800 10px var(--mono); color: #fff;
}
.pile .plbl { font: 600 9px var(--mono); color: var(--muted); margin-top: 1px; }

/* hands */
.hand-strip {
  display: flex; justify-content: center; align-items: center; gap: 4px; flex-wrap: nowrap;
  overflow-x: auto; padding: 2px 4px; min-height: 54px;
}
.hcard {
  flex: 0 0 auto; width: clamp(36px, 5.2vh, 52px); aspect-ratio: 63 / 88; border-radius: 4px; overflow: hidden;
  border: 1.5px solid rgba(255,255,255,0.22); background: #141a26; cursor: pointer;
  box-shadow: 0 3px 10px rgba(0,0,0,0.6); transition: transform .12s ease;
}
.hcard:hover { transform: translateY(-6px) scale(1.14); z-index: 10; border-color: var(--p0); }
.hcard img { width: 100%; height: 100%; object-fit: cover; display: block; }
.hcard .fallback { font: 700 8px var(--sans); padding: 2px; text-align: center; height: 100%; display: flex; align-items: center; justify-content: center; }

/* center action banner + stadium */
.center-bar {
  flex: 0 0 auto; display: flex; align-items: center; justify-content: center; gap: 12px;
  padding: 4px 12px; border-radius: 9px; background: rgba(9,13,22,0.88);
  border: 1px solid var(--line2); margin: 2px auto; max-width: 900px; width: 100%;
  box-shadow: 0 4px 18px rgba(0,0,0,0.45);
}
.stadium-slot {
  width: 34px; aspect-ratio: 63 / 88; border-radius: 4px; overflow: hidden; flex: 0 0 auto;
  border: 1px dashed var(--line2); background: rgba(0,0,0,0.3); cursor: pointer;
  display: flex; align-items: center; justify-content: center; font: 700 7.5px var(--mono); color: var(--dim); text-align: center;
}
.stadium-slot img { width: 100%; height: 100%; object-fit: cover; display: block; }
.action-callout { flex: 1 1 auto; min-width: 0; }
.action-meta { font: 600 10.5px var(--mono); color: var(--muted); display: flex; flex-wrap: wrap; gap: 8px; }
.action-main { font: 750 13.5px var(--sans); color: #fff; margin-top: 1px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.action-main .who0 { color: var(--p0); }
.action-main .who1 { color: var(--p1); }
.v-pill {
  flex: 0 0 auto; text-align: right; font: 700 12px var(--mono);
  padding: 5px 10px; border-radius: 8px; background: rgba(20,27,40,0.9); border: 1px solid var(--line2);
}
.v-pill small { display: block; font-size: 9.5px; color: var(--muted); font-weight: 500; }

/* card hover zoom preview */
#zoom {
  position: fixed; left: 18px; top: 50%; transform: translateY(-50%); z-index: 40;
  width: 230px; pointer-events: none; opacity: 0; transition: opacity .1s ease;
  background: rgba(9,12,20,0.95); border: 2px solid var(--p0); border-radius: 11px;
  padding: 7px; box-shadow: 0 18px 48px rgba(0,0,0,0.85);
}
#zoom.show { opacity: 1; }
#zoom img { width: 100%; aspect-ratio: 63 / 88; object-fit: cover; border-radius: 7px; display: block; }
#zoom .zname { margin-top: 6px; font: 700 12px var(--mono); text-align: center; color: #fff; }

/* right RL drawer */
.drawer {
  width: 340px; flex: 0 0 340px; background: #0c1018; border-left: 1px solid var(--line);
  display: flex; flex-direction: column; gap: 10px; padding: 10px 12px; overflow-y: auto;
}
.drawer.hidden { display: none; }
.dcard { background: #111722; border: 1px solid var(--line); border-radius: 8px; padding: 9px 10px; }
.sec-t { font: 700 10.5px var(--mono); text-transform: uppercase; letter-spacing: .04em; color: var(--muted); margin: 0 0 7px; display: flex; justify-content: space-between; }
.act-row { margin-bottom: 5px; }
.act-top { display: flex; justify-content: space-between; gap: 6px; font: 11px var(--mono); }
.act-top .lbl { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.act-row.is-chosen .lbl { color: var(--p0); font-weight: 700; }
.pbar { height: 5px; background: #080b11; border-radius: 3px; margin-top: 2px; overflow: hidden; }
.pbar > i { display: block; height: 100%; background: var(--line2); }
.act-row.is-chosen .pbar > i { background: var(--p0); }
#vchart { width: 100%; height: 78px; display: block; cursor: crosshair; }
.logbox { max-height: 280px; overflow: auto; font: 11px/1.45 var(--mono); }
.lrow { padding: 2px 5px; border-radius: 4px; cursor: pointer; display: flex; gap: 5px; }
.lrow:hover { background: #192131; }
.lrow.cur { background: #1d283b; outline: 1px solid var(--line2); }
.lrow .st { color: var(--dim); min-width: 28px; }
.lrow .s0 { color: var(--p0); font-weight: 700; }
.lrow .s1 { color: var(--p1); font-weight: 700; }

/* bottom playback footer */
footer {
  flex: 0 0 auto; z-index: 30; background: #0b0f17; border-top: 1px solid var(--line);
  padding: 7px 14px; display: flex; flex-wrap: wrap; align-items: center; gap: 7px;
}
footer input[type="range"] { flex: 1 1 220px; accent-color: var(--p0); }
</style>
</head>
<body>
<header>
  <div class="brand">
    <span>ditto 6 · tabletop</span>
    <span class="pill" id="model-pill">loading…</span>
    <span class="pill" id="res-pill"></span>
  </div>
  <div class="ctl">
    <select id="ckpt-sel" title="Ditto 6 checkpoint"></select>
    <select id="deck-sel" title="Dragapult mirror deck">__DECK_OPTIONS__</select>
    <input type="number" id="seed-in" style="width:84px" value="424242" title="game seed">
    <button id="btn-roll" class="primary">new game</button>
    <button id="btn-load">load</button>
    <button id="btn-skip" aria-pressed="true" title="skip forced 1-option prompts">skip 1-choice</button>
    <button id="btn-hands" aria-pressed="true" title="show P1 hand face-up">open hands</button>
    <button id="btn-rl" aria-pressed="true" title="toggle RL policy/value drawer (D)">RL panel</button>
  </div>
</header>

<div class="main">
  <div class="stage" id="stage">
    <div class="half p1" id="half-1"></div>
    <div class="center-bar" id="center-bar"><span>rolling Dragapult mirror on RTX 3080…</span></div>
    <div class="half p0" id="half-0"></div>
  </div>

  <aside class="drawer" id="drawer">
    <div class="dcard">
      <div class="sec-t"><span id="prompt-hdr">policy top-6</span><span id="legal-hdr">—</span></div>
      <div id="probs-box"></div>
    </div>
    <div class="dcard">
      <div class="sec-t"><span>value head V(P0)</span><span style="color:var(--dim)">click to jump</span></div>
      <svg id="vchart" viewBox="0 0 320 78" preserveAspectRatio="none"></svg>
    </div>
    <div class="dcard" style="flex:1 1 auto;min-height:140px;display:flex;flex-direction:column;">
      <div class="sec-t"><span>play log</span><span style="color:var(--dim)">← / → / space / T</span></div>
      <div class="logbox" id="logbox" style="flex:1 1 auto;"></div>
    </div>
  </aside>
</div>

<div id="zoom"><img id="zoom-img" alt=""><div class="zname" id="zoom-name"></div></div>

<footer>
  <button id="b-first" title="Start">⏮</button>
  <button id="b-prev" title="Prev (←)">◀</button>
  <button id="b-play" class="primary" title="Play/Pause (Space)">▶ play</button>
  <button id="b-next" title="Next (→)">▶</button>
  <button id="b-turn" title="Next Turn (T)">next turn ⏭</button>
  <button id="b-end" title="End">end</button>
  <select id="speed-sel" title="watch speed">
    <option value="550">fast 0.55s</option>
    <option value="1350" selected>watch 1.35s</option>
    <option value="2400">slow 2.4s</option>
  </select>
  <input type="range" id="slider" min="0" max="0" value="0">
  <span class="pill" id="step-lbl">0 / 0</span>
</footer>

<script>
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let match = null, idx = 0, playing = false, timer = null;
let skipForced = true, openHands = true, showRl = true;

function showZoom(art, name) {
  if (!art) return;
  $('#zoom-img').src = art;
  $('#zoom-name').textContent = name || '';
  $('#zoom').classList.add('show');
}
function hideZoom() { $('#zoom').classList.remove('show'); }

function cardArtHtml(art, name) {
  return art ? `<img class="art" src="${esc(art)}" alt="${esc(name)}">` : `<div class="fallback">${esc(name)}</div>`;
}

function renderPoke(p, isActive) {
  const pct = p.maxHp > 0 ? Math.max(0, Math.min(100, (p.hp / p.maxHp) * 100)) : 0;
  const low = pct <= 40;
  const ens = (p.energies || []).map(e => e.icon
    ? `<img class="en-orb" src="${esc(e.icon)}" title="${esc(e.name)}" alt="${esc(e.key)}">`
    : `<span class="en-txt">${esc(e.key[0].toUpperCase())}</span>`).join('');
  const tool = (p.tools || []).map(t => `<div class="tool-pill" data-art="${esc(t.art || '')}" data-name="${esc(t.name)}">⚙ ${esc(t.name)}</div>`).join('');
  return `<div class="pcard${isActive ? ' active' : ''}" data-art="${esc(p.art || '')}" data-name="${esc(p.name)} (${p.hp}/${p.maxHp} HP)">
    <div class="art-wrap">
      ${cardArtHtml(p.art, p.name)}
      ${p.dmg > 0 ? `<span class="dmg-badge">${p.dmg}</span>` : ''}
      ${ens ? `<div class="en-row">${ens}</div>` : ''}
    </div>
    <div class="hp-strip">
      <div class="hp-mini${low ? ' low' : ''}"><i style="width:${pct.toFixed(1)}%"></i></div>
      <div class="hp-lbl"><span>${p.hp}/${p.maxHp}</span><span>${isActive ? 'ACT' : 'BCH'}</span></div>
    </div>
    ${tool}
  </div>`;
}

function renderHalf(seatIdx, step) {
  const el = $(`#half-${seatIdx}`);
  const pl = step.board.players[seatIdx];
  const acting = step.seat === seatIdx;
  el.classList.toggle('acting', acting);
  const back = (match.ui && match.ui.cardBack) || '';

  const prizesHtml = `<div class="prizes" title="${pl.prizes} prizes remaining">${Array.from({length: 6}, (_, i) => {
    const taken = i >= pl.prizes;
    return `<div class="prize-slot${taken ? ' taken' : ''}">${!taken && back ? `<img src="${esc(back)}" alt="prize">` : ''}</div>`;
  }).join('')}</div>`;

  const actHtml = pl.active.length
    ? renderPoke(pl.active[0], true)
    : `<div class="pcard active"><div class="art-wrap"><div class="fallback" style="color:var(--dim)">empty active</div></div></div>`;
  const benchHtml = pl.bench.map(p => renderPoke(p, false)).join('');

  const discArt = pl.discardTop && pl.discardTop.art;
  const discTitle = pl.discardTop ? `Discard (${pl.discardCount}): ${pl.discardTop.name}` : `Discard (0)`;
  const pilesHtml = `<div class="piles">
    <div class="pile" title="Deck: ${pl.deckCount} cards">
      <div class="art-wrap">${back ? `<img src="${esc(back)}" alt="deck">` : ''}<span class="cnt">${pl.deckCount}</span></div>
      <div class="plbl">deck</div>
    </div>
    <div class="pile" data-art="${esc(discArt || '')}" data-name="${esc(discTitle)}" title="${esc(pl.discardRecent.join(' · ') || 'empty discard')}">
      <div class="art-wrap">${discArt ? `<img src="${esc(discArt)}" alt="discard">` : '<div class="fallback" style="color:var(--dim)">—</div>'}<span class="cnt">${pl.discardCount}</span></div>
      <div class="plbl">discard</div>
    </div>
  </div>`;

  const faceUp = seatIdx === 0 || openHands;
  const handHtml = `<div class="hand-strip">${pl.hand.map(c => {
    if (!faceUp) return `<div class="hcard">${back ? `<img src="${esc(back)}" alt="card">` : '<div class="fallback">?</div>'}</div>`;
    return `<div class="hcard" data-art="${esc(c.art || '')}" data-name="${esc(c.name)}">${cardArtHtml(c.art, c.name)}</div>`;
  }).join('')}</div>`;

  const seatBar = `<div class="seat-bar">
    <span class="seat-tag">${seatIdx === 0 ? '● P0 (gold)' : '■ P1 (sky)'}${acting ? ' · ACTING' : ''}</span>
    <span class="seat-stat">prizes <b>${pl.prizes}</b></span>
    <span class="seat-stat">hand <b>${pl.hand.length}</b></span>
    <span class="seat-stat">deck <b>${pl.deckCount}</b></span>
    ${pl.status.length ? `<span class="pill">${esc(pl.status.join(', '))}</span>` : ''}
  </div>`;

  const arena = `<div class="arena">
    ${prizesHtml}
    <div class="play-zone">${actHtml}<div class="bench-row">${benchHtml}</div></div>
    ${pilesHtml}
  </div>`;

  el.innerHTML = seatIdx === 1
    ? `${handHtml}${seatBar}${arena}`
    : `${arena}${seatBar}${handHtml}`;
}

function renderVChart() {
  if (!match) return;
  const svg = $('#vchart');
  const steps = match.steps, n = Math.max(1, steps.length - 1);
  const pts = steps.map((s, i) => `${((i / n) * 320).toFixed(1)},${((1 - s.vP0) * 68 + 5).toFixed(1)}`).join(' ');
  const cx = ((idx / n) * 320).toFixed(1);
  const cy = ((1 - steps[idx].vP0) * 68 + 5).toFixed(1);
  svg.innerHTML = `
    <line x1="0" x2="320" y1="39" y2="39" stroke="#2c3648" stroke-dasharray="4 3"/>
    <polyline points="${pts}" fill="none" stroke="#f5d04c" stroke-width="2"/>
    <line x1="${cx}" x2="${cx}" y1="0" y2="78" stroke="#38bdf8" stroke-dasharray="2 2"/>
    <circle cx="${cx}" cy="${cy}" r="4" fill="#f5d04c" stroke="#080b11" stroke-width="1.5"/>`;
}

function renderStep() {
  if (!match || !match.steps.length) return;
  const s = match.steps[idx];
  const b = s.board;
  renderHalf(1, s);
  renderHalf(0, s);
  const stad = b.stadium;
  const stadHtml = stad && stad.art
    ? `<div class="stadium-slot" data-art="${esc(stad.art)}" data-name="Stadium: ${esc(stad.name)}"><img src="${esc(stad.art)}" alt="${esc(stad.name)}"></div>`
    : `<div class="stadium-slot">${stad ? esc(stad.name) : 'stadium'}</div>`;
  const whoCls = s.seat === 0 ? 'who0' : (s.seat === 1 ? 'who1' : '');
  const whoTxt = s.seat === 0 ? '● P0' : (s.seat === 1 ? '■ P1' : 'END');
  const flags = [
    b.supporterPlayed ? 'supporter ✓' : '',
    b.energyAttached ? 'energy ✓' : '',
    b.retreated ? 'retreat ✓' : '',
  ].filter(Boolean).join(' · ') || 'fresh turn';
  $('#center-bar').innerHTML = `
    ${stadHtml}
    <div class="action-callout">
      <div class="action-meta"><span>Turn <b>${b.turn}</b></span><span>${esc(s.promptType)}${s.promptContext ? ' · ' + esc(s.promptContext) : ''}</span><span>${flags}</span></div>
      <div class="action-main"><span class="${whoCls}">${whoTxt}</span> — ${esc(s.chosenLabel)}</div>
    </div>
    <div class="v-pill">${(s.vP0 * 100).toFixed(1)}%<small>V(P0 win)</small></div>`;

  $('#slider').value = idx;
  $('#step-lbl').textContent = `${idx + 1} / ${match.steps.length}`;
  $('#legal-hdr').textContent = `${s.nLegal} legal`;
  $('#probs-box').innerHTML = s.topActions.map(a => `
    <div class="act-row${a.chosen ? ' is-chosen' : ''}">
      <div class="act-top"><span class="lbl" title="${esc(a.label)}">${esc(a.label)}</span><span>${(a.prob * 100).toFixed(1)}%</span></div>
      <div class="pbar"><i style="width:${(a.prob * 100).toFixed(1)}%"></i></div>
    </div>`).join('') || '<div style="color:var(--dim);font:11.5px var(--mono)">terminal state</div>';
  renderVChart();
  document.querySelectorAll('.lrow.cur').forEach(el => el.classList.remove('cur'));
  const curRow = $(`#lrow-${idx}`);
  if (curRow) { curRow.classList.add('cur'); curRow.scrollIntoView({ block: 'nearest' }); }
}

function buildLog() {
  $('#logbox').innerHTML = match.steps.map((s, i) => {
    if (skipForced && s.nLegal === 1 && i < match.steps.length - 1) return '';
    const cls = s.seat === 0 ? 's0' : (s.seat === 1 ? 's1' : '');
    const who = s.seat >= 0 ? `P${s.seat}` : 'END';
    return `<div class="lrow" id="lrow-${i}" data-i="${i}"><span class="st">T${s.board.turn}</span><span class="${cls}">${who}</span><span>${esc(s.chosenLabel)}</span></div>`;
  }).join('');
}

function stepBy(delta) {
  if (!match) return;
  let j = idx + delta;
  while (skipForced && j > 0 && j < match.steps.length - 1 && match.steps[j].nLegal <= 1) j += delta;
  idx = Math.max(0, Math.min(match.steps.length - 1, j));
  renderStep();
}

function nextTurn() {
  if (!match) return;
  const curT = match.steps[idx].board.turn;
  for (let j = idx + 1; j < match.steps.length; j++) {
    if (match.steps[j].board.turn > curT) { idx = j; renderStep(); return; }
  }
  idx = match.steps.length - 1; renderStep();
}

function setPlaying(on) {
  playing = on;
  clearInterval(timer);
  $('#b-play').textContent = playing ? '⏸ pause' : '▶ play';
  if (playing) {
    timer = setInterval(() => {
      if (!match || idx >= match.steps.length - 1) { setPlaying(false); return; }
      stepBy(1);
    }, +$('#speed-sel').value);
  }
}

async function refreshCheckpoints() {
  const r = await fetch('/api/checkpoints');
  const list = await r.json();
  const sel = $('#ckpt-sel');
  const prev = sel.value;
  sel.innerHTML = list.map(c => `<option value="${esc(c.path)}">${esc(c.label)}</option>`).join('');
  if (prev && list.some(c => c.path === prev)) sel.value = prev;
  else if (list[0]) sel.value = list[0].path;
}

async function loadMatch(seed) {
  setPlaying(false);
  const deck = $('#deck-sel').value;
  const ckpt = $('#ckpt-sel').value;
  $('#seed-in').value = seed;
  $('#center-bar').innerHTML = `<span>rolling ${esc(deck)} mirror (seed ${seed})…</span>`;
  const r = await fetch(`/api/match?deck=${encodeURIComponent(deck)}&seed=${encodeURIComponent(seed)}&ckpt=${encodeURIComponent(ckpt)}`);
  match = await r.json();
  if (match.ui && match.ui.boardBg) $('#stage').style.backgroundImage = `url("${match.ui.boardBg}")`;
  $('#model-pill').textContent = match.model;
  const wTxt = match.winner === 0 ? '● P0 wins' : (match.winner === 1 ? '■ P1 wins' : 'draw/cens');
  const rp = $('#res-pill');
  rp.textContent = `${wTxt} · ${match.decisions} dec · ${match.wall_s}s`;
  rp.className = 'pill ' + (match.winner === 0 ? 'p0' : (match.winner === 1 ? 'p1' : ''));
  $('#slider').max = Math.max(0, match.steps.length - 1);
  idx = 0;
  buildLog();
  renderStep();
}

$('#stage').addEventListener('pointerover', (e) => {
  const el = e.target.closest('[data-art]');
  if (el && el.dataset.art) showZoom(el.dataset.art, el.dataset.name);
});
$('#stage').addEventListener('pointerout', (e) => {
  if (e.target.closest('[data-art]')) hideZoom();
});
$('#btn-roll').onclick = () => loadMatch(Math.floor(Math.random() * 900000) + 100000);
$('#btn-load').onclick = () => loadMatch(+$('#seed-in').value || 424242);
$('#deck-sel').onchange = () => loadMatch(+$('#seed-in').value || 424242);
$('#ckpt-sel').onchange = () => loadMatch(+$('#seed-in').value || 424242);
$('#btn-skip').onclick = () => { skipForced = !skipForced; $('#btn-skip').setAttribute('aria-pressed', skipForced); buildLog(); renderStep(); };
$('#btn-hands').onclick = () => { openHands = !openHands; $('#btn-hands').setAttribute('aria-pressed', openHands); renderStep(); };
$('#btn-rl').onclick = () => { showRl = !showRl; $('#btn-rl').setAttribute('aria-pressed', showRl); $('#drawer').classList.toggle('hidden', !showRl); };
$('#b-first').onclick = () => { setPlaying(false); idx = 0; renderStep(); };
$('#b-prev').onclick = () => { setPlaying(false); stepBy(-1); };
$('#b-next').onclick = () => { setPlaying(false); stepBy(1); };
$('#b-turn').onclick = () => { setPlaying(false); nextTurn(); };
$('#b-end').onclick = () => { setPlaying(false); if (match) { idx = match.steps.length - 1; renderStep(); } };
$('#b-play').onclick = () => setPlaying(!playing);
$('#speed-sel').onchange = () => { if (playing) setPlaying(true); };
$('#slider').oninput = (e) => { setPlaying(false); idx = +e.target.value; renderStep(); };
$('#logbox').onclick = (e) => { const r = e.target.closest('.lrow'); if (r) { setPlaying(false); idx = +r.dataset.i; renderStep(); } };
$('#vchart').onclick = (e) => {
  if (!match) return;
  const r = $('#vchart').getBoundingClientRect();
  const f = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
  setPlaying(false); idx = Math.round(f * (match.steps.length - 1)); renderStep();
};
document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  if (e.key === 'ArrowRight') { e.preventDefault(); setPlaying(false); stepBy(1); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); setPlaying(false); stepBy(-1); }
  else if (e.key === ' ') { e.preventDefault(); setPlaying(!playing); }
  else if (e.key === 't' || e.key === 'T') { e.preventDefault(); setPlaying(false); nextTurn(); }
  else if (e.key === 'd' || e.key === 'D') { $('#btn-rl').click(); }
});

(async () => { await refreshCheckpoints(); await loadMatch(424242); })();
</script>
</body>
</html>
"""


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ckpt", default=str(DEFAULT_CKPT))
    ap.add_argument("--pool", default=str(DEFAULT_POOL))
    ap.add_argument("--textures", default=str(DEFAULT_TEXTURES))
    ap.add_argument("--cards-std", default=str(DEFAULT_CARDS_STD))
    ap.add_argument("--port", type=int, default=8769)
    ap.add_argument("--device", default="cuda")
    args = ap.parse_args()

    catalog = CardArtCatalog(Path(args.textures), Path(args.cards_std))
    engine = MirrorEngine(Path(args.ckpt), Path(args.pool), catalog, device=args.device)
    warm = engine.play_match(FEATURED_DECKS[0][0], FEATURED_DECKS[0][0], 424242)
    print(
        f"[mirror] ready on http://127.0.0.1:{args.port} | {engine.models[engine.default_ckpt][2]} | "
        f"art_cards={len(catalog.name_to_rel)} | warm seed 424242: winner=P{warm['winner']} ({warm['decisions']} dec, {warm['wall_s']}s)",
        flush=True,
    )

    deck_opts = "".join(
        f'<option value="{k}">{lbl} mirror</option>' for k, lbl in FEATURED_DECKS if k in engine.pool.entries
    )
    html_bytes = HTML_PAGE.replace("__DECK_OPTIONS__", deck_opts).encode("utf-8")
    tex_root = catalog.textures_root.resolve() if catalog.textures_root else None

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *a):
            pass

        def do_GET(self):
            u = urlsplit(self.path)
            if u.path in ("/", "/index.html"):
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(html_bytes)
                return
            if u.path == "/api/checkpoints":
                body = json.dumps(discover_ditto6_checkpoints()).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)
                return
            if u.path == "/api/match":
                qs = parse_qs(u.query)
                deck = (qs.get("deck") or [FEATURED_DECKS[0][0]])[0]
                if deck not in engine.pool.entries:
                    deck = FEATURED_DECKS[0][0]
                seed = int((qs.get("seed") or [random.randint(100000, 999999)])[0])
                ckpt = (qs.get("ckpt") or [engine.default_ckpt])[0]
                allowed = {c["path"] for c in discover_ditto6_checkpoints()} | {engine.default_ckpt}
                if ckpt not in allowed:
                    ckpt = engine.default_ckpt
                data = engine.play_match(deck, deck, seed, ckpt_str=ckpt)
                body = json.dumps(data).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)
                return
            if u.path.startswith("/assets/") and tex_root is not None:
                rel = unquote(u.path[len("/assets/"):]).lstrip("/\\")
                root_res = tex_root.resolve()
                target = (root_res / rel).resolve()
                if target.is_relative_to(root_res) and target.is_file():
                    ctype, _ = mimetypes.guess_type(str(target))
                    self.send_response(200)
                    self.send_header("Content-Type", ctype or "application/octet-stream")
                    self.send_header("Cache-Control", "public, max-age=86400")
                    self.end_headers()
                    self.wfile.write(target.read_bytes())
                    return
            self.send_response(404)
            self.end_headers()

    srv = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    srv.serve_forever()


if __name__ == "__main__":
    main()
