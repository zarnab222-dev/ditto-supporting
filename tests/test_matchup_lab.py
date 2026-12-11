"""Matchup Lab: decklist parsing, preset round-trips, CPU replay/spread smoke tests, HTTP API.

    .venv\\Scripts\\python.exe -m unittest tests/test_matchup_lab.py -v
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import textwrap
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

import numpy as np

from matchup_lab._paths import SUPPORTING_ROOT, ensure_ditto_on_syspath, resolve_ditto_root

ROOT = resolve_ditto_root()
ensure_ditto_on_syspath()
# Optional: a side folder holding onnxruntime (kept out of .venv); appended, so .venv packages win.
_EXTRA_SITE = os.environ.get("MATCHUP_LAB_TEST_EXTRA_SITE", "").strip()
if _EXTRA_SITE and _EXTRA_SITE not in sys.path:
    sys.path.append(_EXTRA_SITE)

from matchup_lab.deck_parser import DEFAULT_POOL, DeckCatalog, load_presets, parse_and_validate_deck  # noqa: E402

REPLAY_KEYS = {"model", "deck0", "deck1", "deck0Name", "deck1Name", "seed", "winner", "censored", "decisions",
               "wall_s", "id", "title", "steps"}
STEP_KEYS = {"step", "seat", "nLegal", "promptType", "promptContext", "chosenLabel", "vSeat", "vP0", "topActions", "board"}
FORBIDDEN_SUBSTRINGS = ("D:\\", "C:\\", "D:/", "C:/", "/assets/", ".png", "Textures", "tcg-autoresearch",
                        ".local_assets", "86agent", ".pt\"", ".dll")

_CATALOG: DeckCatalog | None = None
_RUNNER = None


def catalog() -> DeckCatalog:
    global _CATALOG
    if _CATALOG is None:
        _CATALOG = DeckCatalog.load()
    return _CATALOG


def runner():
    global _RUNNER
    if _RUNNER is None:
        import torch

        from matchup_lab.runner import MatchupLabRunner

        torch.set_num_threads(4)
        _RUNNER = MatchupLabRunner(device="cpu", threads=2)
    return _RUNNER


def presets() -> dict[str, dict]:
    return {p["id"]: p for p in load_presets(DEFAULT_POOL, catalog())}


def deck_from(lines: list[str]) -> str:
    return "\n".join(lines)


def padded(lines: list[str], have: int, total: int = 60) -> list[str]:
    """Top a partial list up to `total` with Psychic Energy (basic Energy has no copy limit)."""
    return lines + [f"{total - have} Psychic Energy MEE 13"] if total > have else lines


class DeckParserTest(unittest.TestCase):
    def test_ptcgl_headers_suffixes_and_comments(self) -> None:
        text = deck_from([
            "Pokémon: 8",
            "4 Dreepy TWM 128",
            "4 Drakloak TWM 129",
            "",
            "Trainer: 12",
            "4 Buddy-Buddy Poffin TEF 144 PH",
            "4 Ultra Ball MEG 131 RH",
            "4 Lillie's Determination MEG 119 *",
            "# a comment line",
            "// another comment",
            "Energy: 40",
            "40 Psychic Energy MEE 13",
            "",
            "Total Cards: 60",
        ])
        r = parse_and_validate_deck(text, catalog())
        self.assertTrue(r["valid"], r["errors"])
        self.assertEqual(r["total_cards"], 60)
        self.assertEqual(r["counts"], {"pokemon": 8, "trainer": 12, "energy": 40})
        self.assertEqual(len(r["card_ids"]), 60)
        self.assertEqual([c["status"] for c in r["cards"]], ["ok"] * 6)
        self.assertEqual(r["warnings"], [])

    def test_limitless_and_case_accent_insensitive_headers(self) -> None:
        text = deck_from([
            "POKEMON (4)", "4 Dreepy TWM 128",
            "trainers - 4", "4 Boss's Orders MEG 114",
            "Energies: 52", "52 Basic Psychic Energy Energy 13",
        ])
        r = parse_and_validate_deck(text, catalog())
        self.assertTrue(r["valid"], r["errors"])
        self.assertEqual(r["counts"], {"pokemon": 4, "trainer": 4, "energy": 52})
        self.assertEqual(r["warnings"], [])

    def test_basic_energy_aliases_resolve_to_engine_printing(self) -> None:
        psychic = catalog().basic_energy["psychic"]
        lines = ["2 Basic {P} Energy SVE 5", "3 Basic Psychic Energy Energy 13", "2 Basic {P} Energy MEE 5",
                 "1 Psychic Energy", "1 Psychic Energy MEE 13"]
        r = parse_and_validate_deck(deck_from(lines), catalog())
        self.assertEqual([c["resolved_id"] for c in r["cards"]], [psychic] * 5)
        self.assertEqual([c["status"] for c in r["cards"]], ["reprint"] * 4 + ["ok"])
        self.assertTrue(all("Psychic Energy MEE 13" in c["note"] for c in r["cards"][:4]))
        self.assertFalse([w for w in r["warnings"] if "Energy" in w], "basic Energy aliases are not warnings")

    def test_reprint_maps_to_canonical_printing_with_warning(self) -> None:
        r = parse_and_validate_deck(deck_from(padded(["4 Boss's Orders PAL 172", "1 Fezandipiti ex SFA 38"], 5)), catalog())
        boss, fez = r["cards"][0], r["cards"][1]
        self.assertEqual(boss["status"], "reprint")
        self.assertEqual(boss["resolved_name"], "Boss's Orders")
        self.assertIn("MEG 114", boss["note"])
        self.assertEqual(fez["status"], "reprint")
        self.assertIn("ASC 142", fez["note"])
        self.assertTrue(any("PAL 172" in w for w in r["warnings"]))
        self.assertTrue(r["valid"], r["errors"])

    def test_pokemon_name_shared_by_different_mechanics_is_not_guessed(self) -> None:
        cat = catalog()
        dunsparce = cat.by_name["dunsparce"]
        self.assertGreater(len({cat.entries[i].mechanics for i in dunsparce}), 1, "fixture: two Dunsparce cards")
        r = parse_and_validate_deck(deck_from(padded(["2 Dunsparce"], 2)), cat)
        row = r["cards"][0]
        self.assertEqual(row["status"], "unsupported")
        self.assertIsNone(row["resolved_id"])
        self.assertIn("mechanically different", row["note"])
        self.assertTrue(any("Dunsparce TEF 128" in s for s in row["suggestions"]))
        self.assertFalse(r["valid"])
        exact = parse_and_validate_deck(deck_from(padded(["2 Dunsparce JTG 120"], 2)), cat)
        self.assertEqual(exact["cards"][0]["status"], "ok")
        self.assertTrue(exact["valid"], exact["errors"])

    def test_unique_pokemon_mapped_by_name_warns(self) -> None:
        r = parse_and_validate_deck(deck_from(padded(["3 Dragapult ex"], 3)), catalog())
        row = r["cards"][0]
        self.assertEqual(row["status"], "reprint")
        self.assertEqual(row["resolved_name"], "Dragapult ex")
        self.assertTrue(any("mapped by name" in w for w in r["warnings"]))
        self.assertTrue(r["valid"], r["errors"])

    def test_unsupported_card_gets_suggestions(self) -> None:
        r = parse_and_validate_deck(deck_from(padded(["2 Dragapult TWM 999", "1 Fakemon ex ZZZ 1"], 3)), catalog())
        drag, fake = r["cards"][0], r["cards"][1]
        self.assertEqual(drag["status"], "unsupported")
        self.assertIn("Dragapult ex TWM 130", drag["suggestions"])
        self.assertEqual(fake["status"], "unsupported")
        self.assertLessEqual(len(fake["suggestions"]), 3)
        self.assertFalse(r["valid"])
        self.assertEqual(r["card_ids"], [])
        self.assertTrue(any("unsupported card" in e for e in r["errors"]))

    def test_more_than_four_copies_is_an_error(self) -> None:
        r = parse_and_validate_deck(deck_from(padded(["3 Ultra Ball MEG 131", "2 Ultra Ball SVI 196"], 5)), catalog())
        self.assertFalse(r["valid"])
        self.assertTrue(any("5 copies of Ultra Ball" in e for e in r["errors"]), r["errors"])

    def test_basic_energy_is_exempt_from_copy_limit(self) -> None:
        r = parse_and_validate_deck("60 Basic {P} Energy SVE 5", catalog())
        self.assertTrue(r["valid"], r["errors"])

    def test_wrong_total_is_an_error(self) -> None:
        r = parse_and_validate_deck("4 Dreepy TWM 128\n50 Psychic Energy MEE 13", catalog())
        self.assertFalse(r["valid"])
        self.assertTrue(any("54 cards" in e for e in r["errors"]))
        r = parse_and_validate_deck("4 Dreepy TWM 128\n57 Psychic Energy MEE 13", catalog())
        self.assertTrue(any("61 cards" in e for e in r["errors"]))

    def test_empty_and_parse_errors(self) -> None:
        for text in ("", "   \n# only a comment\n"):
            r = parse_and_validate_deck(text, catalog())
            self.assertFalse(r["valid"])
            self.assertIn("deck is empty", r["errors"])
        r = parse_and_validate_deck(deck_from(padded(["Dreepy TWM 128 x4"], 0)), catalog())
        self.assertEqual(r["cards"][0]["status"], "parse_error")
        self.assertFalse(r["valid"])

    def test_ace_spec_and_section_count_warnings(self) -> None:
        text = deck_from(["Trainer: 9", "1 Unfair Stamp TWM 165", "1 Prime Catcher TEF 157", "58 Psychic Energy MEE 13"])
        r = parse_and_validate_deck(text, catalog())
        self.assertTrue(r["valid"], r["errors"])
        self.assertTrue(any("ACE SPEC" in w for w in r["warnings"]))
        self.assertTrue(any("Trainer header says 9" in w for w in r["warnings"]), r["warnings"])

    def test_presets_round_trip_exactly(self) -> None:
        ps = presets()
        self.assertGreaterEqual(len(ps), 6)
        for want in ("nice-2026-tord-dragapult-30520", "worlds-2026-hedrick-hammerpult", "lucario-cyrus-rcc47",
                     "rocket-mewtwo-ex", "grimmsnarl-froslass", "ns-zoroark", "mega-absol-box-30925"):
            self.assertIn(want, ps)
        pool = json.loads(DEFAULT_POOL.read_text(encoding="utf-8"))["pool"]
        for key, p in ps.items():
            r = parse_and_validate_deck(p["decklist"], catalog())
            self.assertTrue(r["valid"], (key, r["errors"]))
            self.assertEqual(r["total_cards"], 60)
            self.assertEqual(p["card_count"], 60)
            self.assertEqual(r["card_ids"], sorted(int(c) for c in pool[key]["cards"]), key)
            self.assertEqual({c["status"] for c in r["cards"]}, {"ok"}, key)
            self.assertEqual(r["warnings"], [], key)


class RunnerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.r = runner()
        ps = presets()
        cls.d0 = ps["nice-2026-tord-dragapult-30520"]["card_ids"]
        cls.d1 = ps["mega-absol-box-30925"]["card_ids"]

    def test_default_checkpoint_is_newest_promoted_and_verified(self) -> None:
        info = self.r.info()
        self.assertEqual(info["device"], "cpu")
        self.assertEqual(info["model"]["promotion"], "cycle5_spec_e_large_promote")
        self.assertEqual(info["model"]["sha16"], "1463a870b8301001")
        self.assertIn("Spec-E Large", info["model"]["label"])
        self.assertTrue(self.r.smoke["finite"])

    def test_auto_device_never_takes_a_busy_gpu(self) -> None:
        import torch

        from matchup_lab import runner as rmod

        with mock.patch.object(torch.cuda, "is_available", return_value=True), \
                mock.patch.object(rmod, "gpu_busy_reason", return_value="lock held by 'prizeline' pid 1"):
            self.assertEqual(rmod.choose_device("auto")[0], "cpu")
            with self.assertRaises(RuntimeError):
                rmod.choose_device("cuda")
        self.assertEqual(rmod.choose_device("cpu")[0], "cpu")

    def test_both_engines_serve_zero_f3_rows(self) -> None:
        from matchup_lab import prizeline_np as pn

        pair = np.concatenate([self.d0, self.d1]).astype(np.int32)[None, :]
        self.r._init_fastenc()
        fast = self.r._FastGames(pair, seed=3, threads=1, seeds=[3])
        try:
            enc = fast.encode()
            b = self.r._fast_tensors(enc.batch)
            enc.release()
            masked = self.r.live_mask.apply(b, seeds=np.array([3]), seats=np.array([int(enc.records["selectPlayer"][0])]),
                                            dec_idx=np.zeros(1, dtype=np.int64), clone=True)
            self.assertEqual(int(masked["family_count"][0, 5]), 0)
        finally:
            fast.destroy()
        if self.r.prizeline is None:
            self.skipTest("prizeline library not on disk")
        pl = pn.PrizelineNpGames(self.r.prizeline, pair, [3], seed=3, threads=1)
        try:
            _, batch = pl.encode()
            self.assertEqual(int(batch["family_count"][0, 5]), 0)
        finally:
            pl.destroy()

    def test_engines_and_inference_reported(self) -> None:
        info = self.r.info()
        self.assertEqual(info["inference"], "torch")
        self.assertEqual(info["engines"]["spread"], "prizeline" if self.r.prizeline is not None else "fastenc")
        self.assertIn(info["engines"]["replay"], ("prizeline", "fastenc"))
        self.assertTrue(info["replay_available"])

    def test_prizeline_replay_equals_spread_game0_on_same_seed(self) -> None:
        """A prizeline replay (snapshot mocked) is game 0 of the spread with the same seed."""
        from matchup_lab import prizeline_np as pn

        if self.r.prizeline is None:
            self.skipTest("prizeline library not on disk")
        snap = {"turn": 1, "firstPlayer": 0, "players": [{}, {}],
                "select": {"seat": 0, "promptType": "Main", "promptContext": "Main",
                           "options": [{"action": k, "label": f"Option {k}"} for k in range(96)]}}
        with mock.patch.object(pn.PrizelineNpRuntime, "has_snapshot", new_callable=mock.PropertyMock, return_value=True), \
                mock.patch.object(pn.PrizelineNpGames, "snapshot", lambda _self, _slot: snap), \
                mock.patch.object(self.r, "replay_backend", "prizeline"):
            rep = self.r.play_replay(self.d0, self.d1, seed=31337)
            sp = self.r.run_spread(self.d0, self.d1, n_games=2, base_seed=31337, backend="prizeline")
        g0 = sp["games"][0]
        self.assertEqual(g0["deck0_seat"], 0)
        decisions = sum(1 for s in rep["steps"] if s["seat"] in (0, 1))
        self.assertEqual((rep["winner"], decisions), (g0["winner_seat"], g0["decisions"]))
        self.assertEqual(set(rep["steps"][0]), STEP_KEYS)
        self.assertTrue(rep["steps"][0]["chosenLabel"].startswith("Option "))

    def test_replay_is_site_schema_and_sanitized(self) -> None:
        rep = self.r.play_replay(self.d0, self.d1, deck0_name="Tord Dragapult", deck1_name="Mega Absol Box", seed=424242)
        self.assertEqual(set(rep), REPLAY_KEYS)
        self.assertIn(rep["winner"], (-1, 0, 1))
        self.assertGreater(len(rep["steps"]), 20)
        self.assertEqual(rep["decisions"], len(rep["steps"]))
        blob = json.dumps(rep, ensure_ascii=False)
        for bad in FORBIDDEN_SUBSTRINGS:
            self.assertNotIn(bad, blob)
        self.assertNotIn('"art"', blob)
        self.assertNotIn('"icon"', blob)
        for st in rep["steps"]:
            self.assertEqual(set(st), STEP_KEYS)
            self.assertTrue(0.0 <= st["vP0"] <= 1.0)
            self.assertEqual(len(st["board"]["players"]), 2)
            for pl in st["board"]["players"]:
                self.assertTrue({"active", "bench", "hand", "prizes", "deckCount", "discardCount"} <= set(pl))
            if st["seat"] in (0, 1):
                self.assertGreaterEqual(st["nLegal"], 1)
                self.assertEqual(sum(a["chosen"] for a in st["topActions"]), 1)
                self.assertTrue(all(0.0 <= a["prob"] <= 1.0 for a in st["topActions"]))
        self.assertFalse(any(a["label"].startswith("Action#") for st in rep["steps"] for a in st["topActions"]))
        if not rep["censored"]:
            self.assertEqual(rep["steps"][-1]["promptType"], "Terminal")
        again = self.r.play_replay(self.d0, self.d1, deck0_name="Tord Dragapult", deck1_name="Mega Absol Box", seed=424242)
        self.assertEqual([s["chosenLabel"] for s in again["steps"]], [s["chosenLabel"] for s in rep["steps"]],
                         "greedy replays are deterministic per seed")

    def test_one_pair_spread_is_seat_swapped(self) -> None:
        sp = self.r.run_spread(self.d0, self.d1, n_games=2, base_seed=777)
        self.assertEqual(sp["tag"], "simulation")
        self.assertEqual((sp["n_games"], sp["n_pairs"]), (2, 1))
        self.assertEqual([g["deck0_seat"] for g in sp["games"]], [0, 1])
        self.assertEqual({g["seed"] for g in sp["games"]}, {777})
        outcomes = sp["seat0_wins"] + sp["seat1_wins"] + sp["draws"] + sp["censored"] + sp["aborts"]
        self.assertEqual(outcomes, 2)
        self.assertEqual(sp["deck0_wins"] + sp["deck1_wins"], sp["decided"])
        if sp["aborts"] == 0:
            self.assertEqual(sp["pairs_scored"], 1)
            lo, hi = sp["ci95"]
            self.assertTrue(0.0 <= lo <= sp["deck0_winrate"] <= hi <= 1.0)
            self.assertGreater(sp["mean_decisions"], 0)
            self.assertGreater(sp["mean_turns"], 0)
        with self.assertRaises(ValueError):
            self.r.run_spread(self.d0, self.d1, n_games=3)

    def test_bootstrap_matches_eval_harness(self) -> None:
        from matchup_lab.runner import paired_bootstrap_ci
        from ptcg_rl.eval import paired_bootstrap_ci as ref

        x = np.array([1.0, 0.5, 0.0, 1.0, 1.0, 0.5, 0.0, 1.0])
        self.assertEqual(paired_bootstrap_ci(x), ref(x))

    def test_sanitizer_rejects_paths(self) -> None:
        from matchup_lab.runner import assert_sanitized

        for bad in ({"art": None}, {"x": "D:\\tcg\\a.png"}, {"x": ["/assets/cards/a.png"]}, {"x": "C:/Users/me/w.pt"}):
            with self.assertRaises(ValueError):
                assert_sanitized(bad)
        assert_sanitized({"chosenLabel": "Attack: Phantom Dive (Dragapult ex)", "hp": "70/70"})


class ServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        from matchup_lab.server import LabApp, build_server

        cls.app = LabApp(runner, catalog=catalog(), max_games=8)
        cls.srv = build_server(cls.app, "127.0.0.1", 0)
        cls.base = f"http://127.0.0.1:{cls.srv.server_address[1]}"
        cls.thread = threading.Thread(target=cls.srv.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.srv.shutdown()
        cls.srv.server_close()
        cls.thread.join(timeout=10)

    def call(self, path: str, body: dict | bytes | None = None, method: str | None = None) -> tuple[int, dict, dict]:
        data = body if isinstance(body, bytes) else (None if body is None else json.dumps(body).encode())
        req = urllib.request.Request(self.base + path, data=data, method=method or ("POST" if data is not None else "GET"),
                                     headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=300) as resp:
                raw = resp.read()
                return resp.status, (json.loads(raw) if raw else {}), dict(resp.headers)
        except urllib.error.HTTPError as err:
            raw = err.read()
            return err.code, (json.loads(raw) if raw else {}), dict(err.headers)

    def test_health(self) -> None:
        code, js, hdr = self.call("/api/health")
        self.assertEqual(code, 200)
        self.assertEqual(hdr.get("Access-Control-Allow-Origin"), "*")
        for k in ("ok", "model", "device", "backend", "supported_cards", "modes", "busy", "queue_depth"):
            self.assertIn(k, js)
        self.assertEqual(set(js["model"]) >= {"label", "checkpoint", "params_m"}, True)
        self.assertNotIn(":\\", js["model"]["checkpoint"])
        self.assertEqual(js["supported_cards"], len(catalog()))

    def test_preflight(self) -> None:
        code, _, hdr = self.call("/api/simulate", method="OPTIONS")
        self.assertEqual(code, 204)
        self.assertEqual(hdr.get("Access-Control-Allow-Origin"), "*")
        self.assertIn("POST", hdr.get("Access-Control-Allow-Methods", ""))

    def test_presets_and_cards(self) -> None:
        code, js, _ = self.call("/api/presets")
        self.assertEqual(code, 200)
        self.assertTrue(js["presets"])
        self.assertEqual(set(js["presets"][0]), {"id", "name", "family", "decklist", "card_count"})
        code, js, _ = self.call("/api/cards")
        self.assertEqual(code, 200)
        self.assertEqual(js["count"], len(js["cards"]))
        self.assertEqual(set(js["cards"][0]), {"id", "name", "set", "number", "supertype"})

    def test_validate_deck(self) -> None:
        deck = presets()["ns-zoroark"]["decklist"]
        code, js, _ = self.call("/api/validate-deck", {"decklist": deck})
        self.assertEqual(code, 200)
        self.assertTrue(js["validation"]["valid"])
        code, js, _ = self.call("/api/validate-deck", {"deck0": deck, "deck1": "4 Dreepy TWM 128"})
        self.assertEqual(code, 200)
        self.assertTrue(js["deck0"]["valid"])
        self.assertFalse(js["deck1"]["valid"])
        self.assertFalse(js["valid"])
        code, js, _ = self.call("/api/validate-deck", {"nope": 1})
        self.assertEqual(code, 400)

    def test_bad_requests(self) -> None:
        code, js, _ = self.call("/api/simulate", {"deck0": "4 Dreepy TWM 128", "deck1": "1 Fakemon ZZZ 1"})
        self.assertEqual(code, 400)
        self.assertFalse(js["deck0_validation"]["valid"])
        self.assertTrue(js["deck1_validation"]["cards"][0]["status"] in ("unsupported", "parse_error"))
        code, _, _ = self.call("/api/validate-deck", b"{not json")
        self.assertEqual(code, 400)
        code, _, _ = self.call("/api/validate-deck", b"{" + b" " * (70 * 1024) + b"}")
        self.assertEqual(code, 413)
        code, _, _ = self.call("/api/nowhere")
        self.assertEqual(code, 404)
        deck = presets()["ns-zoroark"]["decklist"]
        code, js, _ = self.call("/api/simulate", {"deck0": deck, "deck1": deck, "n_games": 3})
        self.assertEqual(code, 400)

    def test_simulate_spread_only(self) -> None:
        ps = presets()
        code, js, _ = self.call("/api/simulate", {
            "deck0": ps["ns-zoroark"]["decklist"], "deck1": ps["rocket-mewtwo-ex"]["decklist"],
            "deck0Name": "N's Zoroark", "deck1Name": "Rocket's Mewtwo ex", "seed": 31337, "n_games": 2,
            "include_replay": False})
        self.assertEqual(code, 200, js)
        self.assertEqual(js["tag"], "simulation")
        self.assertIsNone(js["replay"])
        self.assertEqual(js["spread"]["n_games"], 2)
        self.assertEqual(js["seed"], 31337)
        self.assertNotIn("D:\\", json.dumps(js))


# ====================================================================== container mode
PRIZELINE_FILES_PRESENT = all(p.is_file() for p in (
    ROOT / ".cache" / ("prizeline_ffi_cb5160f.dll" if os.name == "nt" else "libprizeline_ffi_cb5160f.so"),
    ROOT / ".cache" / "prizeline_card_map_cb5160f.json",
    ROOT / ".cache" / "prizeline_schema_descriptor.json",
))
SNAPSHOT_DLL = ROOT / ".cache" / ("prizeline_ffi_snapshot.dll" if os.name == "nt" else "libprizeline_ffi_snapshot.so")
PLAYER_KEYS = {"active", "bench", "hand", "prizes", "deckCount", "discardCount", "discardTop", "discardRecent", "status"}
BOARD_KEYS = {"turn", "firstPlayer", "supporterPlayed", "energyAttached", "retreated", "stadium", "players"}


class _FakeRunner:
    """Just enough runner for the HTTP layer: no model, no engine."""

    def __init__(self, replay: bool = True) -> None:
        self.lock = threading.Lock()
        self.replay_backend = "prizeline" if replay else None
        self.replay_reason = None if replay else "no replay engine (test)"
        self.calls: list[str] = []

    def info(self) -> dict:
        return {"model": {"label": "fake", "checkpoint": "fake.onnx", "params_m": 0.0}, "device": "cpu",
                "device_reason": "test", "backend": "fake", "modes": ["greedy", "sample"],
                "engines": {"replay": self.replay_backend, "spread": "prizeline"}}

    def _seed(self, seed):
        return 12345 if seed is None else int(seed)

    def unsupported_for_spread(self, ids):
        return None

    def unsupported_for_replay(self, ids):
        return None

    def play_replay(self, d0, d1, **kw):
        self.calls.append("replay")
        return {"steps": [], "seed": kw["seed"]}

    def run_spread(self, d0, d1, **kw):
        self.calls.append("spread")
        return {"tag": "simulation", "n_games": kw["n_games"]}


class ServerAuthTest(unittest.TestCase):
    PASS = "open sesame"

    @classmethod
    def setUpClass(cls) -> None:
        from matchup_lab.server import LabApp, build_server

        cls.fake = _FakeRunner()
        cls.app = LabApp(lambda: cls.fake, catalog=catalog(), passphrase=f"  {cls.PASS}\n", rate_limit=3)
        cls.srv = build_server(cls.app, "127.0.0.1", 0)
        cls.base = f"http://127.0.0.1:{cls.srv.server_address[1]}"
        cls.thread = threading.Thread(target=cls.srv.serve_forever, daemon=True)
        cls.thread.start()
        cls.deck = presets()["ns-zoroark"]["decklist"]

    @classmethod
    def tearDownClass(cls) -> None:
        cls.srv.shutdown()
        cls.srv.server_close()
        cls.thread.join(timeout=10)

    def setUp(self) -> None:
        self.app.limiter._hits.clear()

    def call(self, path: str, body: dict | None = None, *, method: str | None = None,
             headers: dict | None = None) -> tuple[int, dict, dict, bytes]:
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(self.base + path, data=data, method=method or ("POST" if data is not None else "GET"),
                                     headers={"Content-Type": "application/json", **(headers or {})})
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                raw = resp.read()
                return resp.status, (json.loads(raw) if raw else {}), dict(resp.headers), raw
        except urllib.error.HTTPError as err:
            raw = err.read()
            return err.code, (json.loads(raw) if raw else {}), dict(err.headers), raw

    def auth(self, ip: str = "198.51.100.1") -> dict:
        return {"X-Lab-Passphrase": self.PASS, "X-Forwarded-For": f"{ip}, 10.0.0.1"}

    def sim_body(self, n_games: int = 2) -> dict:
        return {"deck0": self.deck, "deck1": self.deck, "n_games": n_games, "seed": 99}

    def test_health_is_public_and_never_leaks_the_passphrase(self) -> None:
        code, js, hdr, raw = self.call("/api/health")
        self.assertEqual(code, 200)
        self.assertTrue(js["ok"])
        self.assertIs(js["auth_required"], True)
        self.assertEqual(js["max_games"], 16)
        self.assertNotIn(self.PASS.encode(), raw)
        self.assertNotIn(b"sesame", raw)

    def test_protected_routes_need_the_passphrase(self) -> None:
        routes = [("/api/presets", None), ("/api/cards", None), ("/api/validate-deck", {"decklist": self.deck}),
                  ("/api/simulate", self.sim_body())]
        for path, body in routes:
            for hdr in ({}, {"X-Lab-Passphrase": "open sesam"}, {"X-Lab-Passphrase": ""}):
                code, js, _, _ = self.call(path, body, headers=hdr)
                self.assertEqual(code, 401, (path, hdr))
                self.assertEqual(js, {"ok": False, "error": "invalid or missing passphrase", "auth_required": True})
            code, js, _, _ = self.call(path, body, headers={"X-Lab-Passphrase": f"  {self.PASS} "})
            self.assertEqual(code, 200, (path, js))
            self.assertTrue(js.get("ok", True))

    def test_preflight_advertises_the_passphrase_header(self) -> None:
        code, _, hdr, _ = self.call("/api/simulate", method="OPTIONS")
        self.assertEqual(code, 204)
        allowed = [h.strip().lower() for h in hdr.get("Access-Control-Allow-Headers", "").split(",")]
        self.assertIn("x-lab-passphrase", allowed)
        self.assertIn("content-type", allowed)

    def test_simulate_is_rate_limited_per_client_ip(self) -> None:
        for _ in range(3):
            code, js, _, _ = self.call("/api/simulate", self.sim_body(), headers=self.auth())
            self.assertEqual(code, 200, js)
        code, js, hdr, _ = self.call("/api/simulate", self.sim_body(), headers=self.auth())
        self.assertEqual(code, 429)
        self.assertFalse(js["ok"])
        self.assertIsInstance(js["retry_after_s"], int)
        self.assertGreater(js["retry_after_s"], 0)
        self.assertEqual(hdr.get("Retry-After"), str(js["retry_after_s"]))
        self.assertEqual(js["error"], f"rate limit exceeded; retry in {js['retry_after_s']}s")
        code, _, _, _ = self.call("/api/simulate", self.sim_body(), headers=self.auth("198.51.100.2"))
        self.assertEqual(code, 200, "another client ip has its own window")
        code, _, _, _ = self.call("/api/validate-deck", {"decklist": self.deck}, headers=self.auth())
        self.assertEqual(code, 200, "only /api/simulate is rate limited")

    def test_unauthorized_calls_do_not_spend_the_rate_budget(self) -> None:
        for _ in range(5):
            self.assertEqual(self.call("/api/simulate", self.sim_body(), headers={"X-Forwarded-For": "203.0.113.9"})[0], 401)
        for _ in range(3):
            self.assertEqual(self.call("/api/simulate", self.sim_body(), headers=self.auth("203.0.113.9"))[0], 200)

    def test_max_games_defaults_follow_the_passphrase(self) -> None:
        from matchup_lab.server import MAX_GAMES, LabApp

        self.assertEqual(LabApp(_FakeRunner, catalog=catalog(), passphrase="x").max_games, 16)
        self.assertEqual(LabApp(_FakeRunner, catalog=catalog()).max_games, MAX_GAMES)
        self.assertEqual(LabApp(_FakeRunner, catalog=catalog(), passphrase="x", max_games=4).max_games, 4)
        code, js, _, _ = self.call("/api/simulate", self.sim_body(18), headers=self.auth())
        self.assertEqual(code, 400)
        self.assertIn("[2, 16]", js["error"])

    def test_missing_replay_engine_degrades_to_spread_only(self) -> None:
        from matchup_lab.server import HttpError, LabApp

        fake = _FakeRunner(replay=False)
        app = LabApp(lambda: fake, catalog=catalog())
        out = app.simulate(self.sim_body(2))
        self.assertIsNone(out["replay"])
        self.assertEqual(out["replay_unavailable"], "no replay engine (test)")
        self.assertEqual(fake.calls, ["spread"])
        with self.assertRaises(HttpError) as ctx:
            app.simulate(self.sim_body(0))
        self.assertEqual(ctx.exception.status, 400)
        self.assertIn("replays are unavailable", ctx.exception.payload["error"])
        self.assertNotIn("replay_unavailable", app.simulate({**self.sim_body(2), "include_replay": False}))

    def test_rate_limiter_window_slides(self) -> None:
        from matchup_lab.server import RateLimiter

        now = [1000.0]
        rl = RateLimiter(2, 600, clock=lambda: now[0], max_keys=3)
        self.assertIsNone(rl.hit("a"))
        now[0] += 100
        self.assertIsNone(rl.hit("a"))
        self.assertEqual(rl.hit("a"), 500)
        now[0] += 500.5
        self.assertIsNone(rl.hit("a"), "the first hit left the window")
        self.assertIsNotNone(rl.hit("a"))
        for k in "bcdef":
            rl.hit(k)
        self.assertLessEqual(len(rl._hits), 3)
        self.assertIsNone(RateLimiter(0).hit("a"))

    def test_client_ip_and_cli_env_defaults(self) -> None:
        from matchup_lab.server import build_arg_parser, client_ip

        self.assertEqual(client_ip({"X-Forwarded-For": " 203.0.113.5 , 10.1.1.1"}, "127.0.0.1"), "203.0.113.5")
        self.assertEqual(client_ip({}, "127.0.0.1"), "127.0.0.1")
        env = {"MATCHUP_LAB_PASSPHRASE": "pw", "MATCHUP_LAB_RATE_LIMIT": "0", "MATCHUP_LAB_MAX_GAMES": "6",
               "MATCHUP_LAB_ONNX": "/m/model.onnx", "MATCHUP_LAB_PRIZELINE_DLL": "/l/lib.so",
               "MATCHUP_LAB_PRIZELINE_CARD_MAP": "/d/map.json", "PORT": "7860"}
        with mock.patch.dict(os.environ, env):
            a = build_arg_parser().parse_args(["--replay-backend", "prizeline"])
        self.assertEqual((a.passphrase, a.rate_limit, a.max_games, a.onnx, a.prizeline_lib, a.prizeline_card_map, a.port),
                         ("pw", 0, 6, "/m/model.onnx", "/l/lib.so", "/d/map.json", 7860))
        self.assertEqual(a.replay_backend, "prizeline")
        with mock.patch.dict(os.environ, {k: "" for k in env}):
            a = build_arg_parser().parse_args([])
        self.assertEqual((a.passphrase, a.rate_limit, a.max_games, a.onnx), (None, 12, None, None))


class StandaloneCatalogTest(unittest.TestCase):
    def test_catalog_loads_without_local_engine(self) -> None:
        full = catalog()
        for live in (None, ROOT / ".local_engine_absent" / "live-card-map.json"):
            bare = DeckCatalog.load(live_card_map=live)
            self.assertEqual(set(bare.entries), set(full.entries))
            self.assertLessEqual(len(bare.alias_printings), len(full.alias_printings))
        bare = DeckCatalog.load(live_card_map=None)
        for p in load_presets(DEFAULT_POOL, bare):
            self.assertTrue(parse_and_validate_deck(p["decklist"], bare)["valid"], p["id"])

    def test_card_map_falls_back_to_the_prizeline_env(self) -> None:
        from matchup_lab import deck_parser as dp

        src = next(p for p in dp.CARD_MAP_CANDIDATES if p.is_file())
        with mock.patch.object(dp, "CARD_MAP_CANDIDATES", (ROOT / "no-such-card-map.json",)), \
                mock.patch.dict(os.environ, {"MATCHUP_LAB_CARD_MAP": "", "MATCHUP_LAB_PRIZELINE_CARD_MAP": str(src)}):
            cat = DeckCatalog.load(live_card_map=None, pool=None)
        self.assertEqual(len(cat), len(catalog()))
        with mock.patch.object(dp, "CARD_MAP_CANDIDATES", (ROOT / "no-such-card-map.json",)), \
                mock.patch.dict(os.environ, {"MATCHUP_LAB_CARD_MAP": "", "MATCHUP_LAB_PRIZELINE_CARD_MAP": ""}):
            with self.assertRaises(FileNotFoundError):
                DeckCatalog.load(live_card_map=None)


SNAPSHOT_PAYLOAD = {
    "turn": 3, "firstPlayer": 1, "supporterPlayed": True, "energyAttached": False, "retreated": False,
    "stadium": {"name": "Artazon", "id": 77},
    "players": [
        {"active": [{"name": "Dragapult ex", "hp": 200, "maxHp": 320,
                     "energyCards": [{"name": "Basic {R} Energy"}, {"name": "Psychic Energy"}],
                     "tools": [{"name": "Rescue Board"}], "appearThisTurn": False}],
         "bench": [{"name": "Drakloak", "hp": 90, "maxHp": 90, "energies": [], "tools": [], "new": True}],
         "hand": [{"name": "Ultra Ball"}, {"name": "Boss's Orders"}], "prize": [{}, {}, {}, {}], "deckCount": 31,
         "discard": [{"name": "Rare Candy"}, {"name": "Night Stretcher"}], "poisoned": True},
        {"active": {"name": "Mega Absol ex", "hp": 280, "maxHp": 280}, "bench": [], "hand": 5, "prizes": 6,
         "deckCount": 40, "discardCount": 3, "discardTop": {"name": "Iono"}, "discardRecent": ["Iono"], "status": ["asleep"]},
    ],
    "select": {"seat": 1, "promptType": "Main", "promptContext": "MainPhase",
               "options": [{"action": 0, "label": "End Turn"}, {"action": 1, "label": "Attack: Phantom Dive (Dragapult ex)"},
                           {"action": 2, "label": "Play: Ultra Ball"}]},
}


class PrizelineSnapshotReplayTest(unittest.TestCase):
    def test_board_matches_the_site_schema(self) -> None:
        from matchup_lab.runner import assert_sanitized, board_from_snapshot

        b = board_from_snapshot(SNAPSHOT_PAYLOAD)
        self.assertEqual(set(b), BOARD_KEYS)
        self.assertEqual((b["turn"], b["firstPlayer"], b["supporterPlayed"]), (3, 1, True))
        self.assertEqual(b["stadium"], {"name": "Artazon"})
        p0, p1 = b["players"]
        self.assertEqual(set(p0), PLAYER_KEYS)
        self.assertEqual(set(p1), PLAYER_KEYS)
        drag = p0["active"][0]
        self.assertEqual(set(drag), {"name", "hp", "maxHp", "dmg", "energies", "tools", "new"})
        self.assertEqual((drag["dmg"], drag["new"]), (120, False))
        self.assertEqual(drag["energies"], [{"name": "Basic {R} Energy", "key": "fire"}, {"name": "Psychic Energy", "key": "psychic"}])
        self.assertEqual(drag["tools"], [{"name": "Rescue Board"}])
        self.assertTrue(p0["bench"][0]["new"])
        self.assertEqual((p0["prizes"], p0["deckCount"], p0["discardCount"]), (4, 31, 2))
        self.assertEqual((p0["discardTop"], p0["discardRecent"], p0["status"]),
                         ({"name": "Night Stretcher"}, ["Rare Candy", "Night Stretcher"], ["poisoned"]))
        self.assertEqual((len(p1["hand"]), p1["prizes"], p1["discardCount"], p1["status"]), (5, 6, 3, ["asleep"]))
        self.assertEqual(p1["active"][0]["name"], "Mega Absol ex")
        assert_sanitized(b)

    def test_decision_and_terminal_steps(self) -> None:
        from matchup_lab.runner import assert_sanitized, prizeline_decision_step, terminal_step

        st = prizeline_decision_step(SNAPSHOT_PAYLOAD, seat=1, legal=np.array([0, 1, 2, 3]),
                                     probs=np.array([0.1, 0.6, 0.2, 0.1]), chosen=1, v_seat=0.7, dec_i=5)
        self.assertEqual(set(st), STEP_KEYS)
        self.assertEqual((st["step"], st["seat"], st["nLegal"], st["promptType"], st["promptContext"]),
                         (5, 1, 4, "Main", "MainPhase"))
        self.assertEqual(st["chosenLabel"], "Attack: Phantom Dive (Dragapult ex)")
        self.assertEqual((st["vSeat"], st["vP0"]), (0.7, 0.3))
        self.assertEqual(sum(a["chosen"] for a in st["topActions"]), 1)
        self.assertEqual(st["topActions"][0]["label"], "Attack: Phantom Dive (Dragapult ex)")
        self.assertIn("Done (MainPhase)", [a["label"] for a in st["topActions"]], "the row after the options is SUBMIT")
        assert_sanitized(st)
        t = terminal_step(st["board"], 9, 1)
        self.assertEqual(set(t), STEP_KEYS)
        self.assertEqual((t["seat"], t["promptType"], t["vP0"]), (-1, "Terminal", 0.0))

    def test_snapshot_json_two_step_buffer_sizing(self) -> None:
        import ctypes
        import types

        from matchup_lab import prizeline_np as pn

        payload = json.dumps({**SNAPSHOT_PAYLOAD, "pad": "x" * 50_000}).encode()
        proto = ctypes.CFUNCTYPE(ctypes.c_int32, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_uint32,
                                 ctypes.POINTER(ctypes.c_uint32))

        def make(report_size: bool, rc_override: int | None = None):
            caps: list[int] = []

            def impl(handle, slot, buf, cap, out_len):
                caps.append(int(cap))
                if rc_override is not None:
                    return rc_override
                if cap < len(payload):
                    out_len[0] = len(payload) if report_size else 0
                    return -2
                ctypes.memmove(buf, payload, len(payload))
                out_len[0] = len(payload)
                return 0

            fn = proto(impl)
            return types.SimpleNamespace(prizeline_pool_snapshot_json=fn), caps, fn

        lib, caps, _keep = make(report_size=True)
        snap = pn.snapshot_json(lib, None, 3)
        self.assertEqual(snap["turn"], 3)
        self.assertEqual(caps, [pn.SNAPSHOT_INITIAL_BYTES, len(payload)])
        lib, caps, _keep2 = make(report_size=False)
        self.assertEqual(pn.snapshot_json(lib, None, 0)["players"][1]["hand"], 5)
        self.assertEqual(caps, [32 * 1024, 64 * 1024])
        lib, caps, _keep3 = make(report_size=True)
        with self.assertRaises(pn.PrizelineError):
            pn.snapshot_json(lib, None, 0, max_bytes=40_000)
        lib, caps, _keep4 = make(report_size=True, rc_override=-1)
        with self.assertRaises(pn.PrizelineError):
            pn.snapshot_json(lib, None, 0)
        with self.assertRaises(pn.PrizelineError):
            pn.snapshot_json(types.SimpleNamespace(), None, 0)

    @unittest.skipUnless(SNAPSHOT_DLL.is_file() and PRIZELINE_FILES_PRESENT, f"{SNAPSHOT_DLL.name} not built")
    def test_real_snapshot_library(self) -> None:
        from matchup_lab import prizeline_np as pn
        from matchup_lab.runner import DEFAULT_PRIZELINE_CARD_MAP, DEFAULT_PRIZELINE_SCHEMA, assert_sanitized, prizeline_decision_step

        rt = pn.PrizelineNpRuntime(SNAPSHOT_DLL, DEFAULT_PRIZELINE_CARD_MAP, DEFAULT_PRIZELINE_SCHEMA)
        self.assertTrue(rt.has_snapshot)
        p = presets()
        pair = np.concatenate([p["nice-2026-tord-dragapult-30520"]["card_ids"], p["mega-absol-box-30925"]["card_ids"]])
        g = pn.PrizelineNpGames(rt, pair[None, :].astype(np.int32), [5], seed=6)
        try:
            for _ in range(40):
                rec, batch = g.encode()
                if batch is None:
                    break
                legal = np.flatnonzero(batch["f4_int8"][0, :, rt.f4_eligible_col] != 0)
                snap = g.snapshot(0)
                self.assertTrue({"turn", "players", "select"} <= set(snap))
                st = prizeline_decision_step(snap, seat=int(rec["selectPlayer"][0]), legal=legal,
                                             probs=np.full(legal.size, 1.0 / legal.size), chosen=int(legal[0]),
                                             v_seat=0.5, dec_i=0)
                self.assertEqual(set(st), STEP_KEYS)
                self.assertEqual(len(st["board"]["players"]), 2)
                self.assertFalse(any(a["label"].startswith("Action#") for a in st["topActions"]))
                assert_sanitized(st)
                sel = np.array([int(legal[0])], dtype=np.int32)
                g.step(sel)
        finally:
            g.destroy()


@unittest.skipUnless(PRIZELINE_FILES_PRESENT, "prizeline cb5160f library/card map/schema not on disk")
class PrizelineNumpyDriverTest(unittest.TestCase):
    def test_numpy_driver_matches_ptcg_rl_prizeline_env_bit_for_bit(self) -> None:
        from matchup_lab import prizeline_np as pn
        from matchup_lab.runner import DEFAULT_PRIZELINE_CARD_MAP, DEFAULT_PRIZELINE_DLL, DEFAULT_PRIZELINE_SCHEMA
        from ptcg_rl import prizeline_env as pe
        from ptcg_rl.mask import LiveMaskConfig

        cfg = LiveMaskConfig(enabled=True)
        self.assertEqual(pn.LIVE_MASK_FLAGS, pe.mask_flags_from_config(cfg))
        self.assertAlmostEqual(pn.LIVE_UNKNOWN_OPPONENT_RATE, cfg.unknown_opponent_rate)
        rt = pe.PrizelineRuntime(dll_path=DEFAULT_PRIZELINE_DLL, card_map=DEFAULT_PRIZELINE_CARD_MAP,
                                 schema_desc=DEFAULT_PRIZELINE_SCHEMA)
        nrt = pn.PrizelineNpRuntime(DEFAULT_PRIZELINE_DLL, DEFAULT_PRIZELINE_CARD_MAP, DEFAULT_PRIZELINE_SCHEMA)
        self.assertEqual(rt.ext_to_def, nrt.ext_to_def)
        self.assertEqual(rt.f4_eligible_col, nrt.f4_eligible_col)
        p = presets()
        keys = ["nice-2026-tord-dragapult-30520", "mega-absol-box-30925", "ns-zoroark", "rocket-mewtwo-ex"]
        pairs = np.stack([np.concatenate([p[keys[i]]["card_ids"], p[keys[(i + 1) % 4]]["card_ids"]]) for i in range(4)]).astype(np.int32)
        seeds = [501, 502, 503, 504]
        a = pe.PrizelineGames(pairs, seed=seeds[0] + 1, threads=2, seeds=seeds, runtime=rt, pin_memory=False,
                              obs_mode="served_live_masked", live_mask_config=cfg)
        b = pn.PrizelineNpGames(nrt, pairs, seeds, seed=seeds[0] + 1, threads=2)
        rng = np.random.default_rng(0)
        steps = 0
        try:
            while steps < 5000:
                ea = a.encode()
                rb, bb = b.encode()
                self.assertTrue(np.array_equal(ea.records, rb))
                if ea.batch is None:
                    self.assertIsNone(bb)
                    if (rb["terminal"] == 1).all():
                        break
                    a.step(np.full(4, -1, np.int32))
                    b.step(np.full(4, -1, np.int32))
                    continue
                ta = ea.batch.tensors("cpu")
                self.assertEqual(set(ta), set(bb))
                for k, v in ta.items():
                    x = v.numpy()
                    self.assertEqual((x.dtype, x.shape), (bb[k].dtype, bb[k].shape), k)
                    self.assertTrue(np.array_equal(x, bb[k]), k)
                sel = np.full(4, -1, np.int32)
                for s in range(4):
                    r = int(rb["batchRow"][s])
                    if r >= 0 and int(rb["terminal"][s]) == 0:
                        sel[s] = int(rng.choice(np.flatnonzero(bb["f4_int8"][r, :, nrt.f4_eligible_col] != 0)))
                a.step(sel)
                b.step(sel)
                steps += 1
            self.assertTrue((rb["terminal"] == 1).all(), "every game finished")
        finally:
            a.destroy()
            b.destroy()


def _np_batch(counts: list[list[int]], rows: list[int] | None = None) -> dict[str, np.ndarray]:
    from matchup_lab import prizeline_np as pn

    c = np.asarray(counts, dtype=np.int64)
    rows = rows or [max(1, int(c[:, f].max())) for f in range(6)]
    out = {"family_count": c}
    for name in pn.BATCH_ARRAY_NAMES:
        f = pn.family_of(name)
        is_float = np.dtype(pn.wire_dtype(name)).kind == "f"
        out[name] = np.ones((c.shape[0], rows[f], pn.ARRAY_WIDTHS[name]), dtype=np.float32 if is_float else np.int64)
    out["seq_len"] = np.asarray(64, dtype=np.int64)
    return out


class _IO:
    def __init__(self, name: str, typ: str) -> None:
        self.name, self.type = name, typ


class _FakeSession:
    def __init__(self, names, out_cols=None) -> None:
        self.names, self.out_cols, self.fed = list(names), out_cols, None

    def get_inputs(self):
        return [_IO(n, "tensor(float)" if n == "f5_num" or n.endswith("float16") else "tensor(int64)") for n in self.names]

    def get_outputs(self):
        return [_IO("logits", "tensor(float)"), _IO("value", "tensor(float)")]

    def run(self, names, feeds):
        self.fed = feeds
        b, c = feeds["family_count"].shape[0], feeds["f4_int8"].shape[1]
        c = self.out_cols or c
        return [np.arange(b * c, dtype=np.float32).reshape(b, c), np.linspace(-1, 1, b, dtype=np.float32)[:, None]]


class OrtModelTest(unittest.TestCase):
    META = {"model_label": "Ditto 6 · test", "checkpoint": "runs/x/M50/final.pt", "ckpt_sha16": "abc", "promotion": None,
            "total_params": 20_686_674, "body_params": 10_650_000, "shape_mode": "dynamic", "row_caps": [9, 16, 16, 64, 48, 16]}

    def test_dynamic_feeds_only_declared_inputs_in_wide_dtypes(self) -> None:
        from matchup_lab.ort_model import INPUT_ORDER, OrtPolicyValueModel

        names = [n for n in INPUT_ORDER if not n.startswith("f3_")]  # exporters drop unused inputs
        sess = _FakeSession(names)
        m = OrtPolicyValueModel("model.onnx", meta=self.META, session=sess)
        self.assertEqual(m.meta, {"label": "Ditto 6 · test", "checkpoint": "runs/x/M50/final.pt", "sha16": "abc",
                                  "promotion": None, "params_m": 20.69, "body_params_m": 10.65})
        batch = _np_batch([[9, 10, 5, 40, 3, 0], [9, 12, 4, 45, 7, 0]])
        batch["f2_int8"] = batch["f2_int8"].astype(np.int8)
        batch["f5_num"] = batch["f5_num"].astype(np.float16)
        logits, value = m.forward(batch)
        self.assertEqual(set(sess.fed), set(names))
        self.assertEqual(sess.fed["f2_int8"].dtype, np.int64)
        self.assertEqual(sess.fed["f5_num"].dtype, np.float32)
        self.assertEqual(sess.fed["f1b_int8"].shape, (2, 45, 25))
        self.assertEqual((logits.shape, logits.dtype, value.shape, value.dtype), ((2, 7), np.float32, (2,), np.float32))

    def test_static_caps_pad_trim_and_refuse_overflow(self) -> None:
        from matchup_lab.ort_model import INPUT_ORDER, OrtPolicyValueModel

        sess = _FakeSession(INPUT_ORDER)
        m = OrtPolicyValueModel("model.onnx", meta={**self.META, "shape_mode": "static"}, session=sess)
        batch = _np_batch([[9, 10, 5, 40, 3, 0]], rows=[9, 20, 5, 40, 3, 1])  # f2 has 10 padding rows past its count
        logits, _ = m.forward(batch)
        self.assertEqual(sess.fed["f1b_int16"].shape, (1, 64, 1))
        self.assertEqual(sess.fed["f2_int32"].shape, (1, 16, 8))
        self.assertEqual(sess.fed["f4_int8"].shape, (1, 48, 7))
        self.assertEqual(logits.shape, (1, 3), "logit columns line up with the caller's F4 rows")
        with self.assertRaises(ValueError):
            m.forward(_np_batch([[9, 10, 5, 70, 3, 0]]))

    def test_narrow_output_is_padded_with_neg_inf_and_bad_contracts_rejected(self) -> None:
        from matchup_lab.ort_model import INPUT_ORDER, OrtPolicyValueModel

        m = OrtPolicyValueModel("model.onnx", meta=self.META, session=_FakeSession(INPUT_ORDER, out_cols=2))
        logits, _ = m.forward(_np_batch([[9, 10, 5, 40, 4, 0]]))
        self.assertEqual(logits.shape, (1, 4))
        self.assertTrue(np.isneginf(logits[0, 2:]).all())
        with self.assertRaises(ValueError):
            OrtPolicyValueModel("model.onnx", meta=self.META, session=_FakeSession([*INPUT_ORDER, "mystery"]))
        with self.assertRaises(ValueError):
            OrtPolicyValueModel("model.onnx", meta={**self.META, "shape_mode": "static", "row_caps": []},
                                session=_FakeSession(INPUT_ORDER))
        with self.assertRaises(ValueError):
            m.forward(_np_batch([[9, 10, 5, 40, 4, 0]], rows=[9, 10, 5, 30, 4, 1]))  # fewer rows than counted

    @unittest.skipUnless(os.environ.get("MATCHUP_LAB_TEST_ONNX") and PRIZELINE_FILES_PRESENT,
                         "set MATCHUP_LAB_TEST_ONNX (+ MATCHUP_LAB_TEST_EXTRA_SITE for onnxruntime) to check a real export")
    def test_real_export_matches_the_torch_runner(self) -> None:
        from matchup_lab import prizeline_np as pn
        from matchup_lab.ort_model import OrtPolicyValueModel

        r = runner()
        m = OrtPolicyValueModel(os.environ["MATCHUP_LAB_TEST_ONNX"], intra_op_threads=2)
        self.assertEqual(m.meta["sha16"], r.ckpt_info["sha16"])
        p = presets()
        pair = np.concatenate([p["ns-zoroark"]["card_ids"], p["rocket-mewtwo-ex"]["card_ids"]]).astype(np.int32)
        g = pn.PrizelineNpGames(r.prizeline, np.stack([pair, pair[::-1].copy()]), [11, 12], seed=12)
        try:
            for _ in range(30):
                rec, batch = g.encode()
                if batch is None:
                    break
                lo, vo = m.forward(batch)
                lt, vt = r._infer(batch)
                fin = np.isfinite(lt)
                self.assertTrue(np.array_equal(fin, np.isfinite(lo)))
                self.assertLess(float(np.abs(lt[fin] - lo[fin]).max()), 1e-3)
                self.assertLess(float(np.abs(vt - vo).max()), 1e-3)
                sel = np.array([int(np.flatnonzero(np.isfinite(lt[int(rec["batchRow"][s])]))[0]) if rec["batchRow"][s] >= 0 else -1
                                for s in range(2)], dtype=np.int32)
                g.step(sel)
        finally:
            g.destroy()


STANDALONE_SCRIPT = r'''
import importlib.abc, json, sys, types
import numpy as np
BLOCK = ("torch", "fastenc", "ptcg_rl", "imitation", "scripts", "cardrows")

class Blocker(importlib.abc.MetaPathFinder):
    def find_spec(self, name, path=None, target=None):
        if name.split(".")[0] in BLOCK:
            raise ImportError("blocked in container mode: " + name)
        return None

sys.meta_path.insert(0, Blocker())
ort = types.ModuleType("onnxruntime")

class SessionOptions:
    pass

class GraphOptimizationLevel:
    ORT_ENABLE_ALL = 99

class _IO:
    def __init__(self, name, typ):
        self.name, self.type = name, typ

class InferenceSession:
    def __init__(self, path, so=None, providers=None):
        from matchup_lab.ort_model import INPUT_ORDER
        self.names = INPUT_ORDER
        self.calls = 0
    def get_inputs(self):
        return [_IO(n, "tensor(float)" if n == "f5_num" or n.endswith("float16") else "tensor(int64)") for n in self.names]
    def get_outputs(self):
        return [_IO("logits", "tensor(float)"), _IO("value", "tensor(float)")]
    def run(self, names, feeds):
        self.calls += 1
        rng = np.random.default_rng(self.calls)
        b, c = feeds["family_count"].shape[0], feeds["f4_int8"].shape[1]
        return [rng.normal(size=(b, c)).astype(np.float32), rng.normal(size=(b,)).astype(np.float32)]

ort.SessionOptions, ort.GraphOptimizationLevel, ort.InferenceSession = SessionOptions, GraphOptimizationLevel, InferenceSession
sys.modules["onnxruntime"] = ort
sys.path.insert(0, sys.argv[1])
from matchup_lab.deck_parser import DEFAULT_POOL, DeckCatalog, load_presets
from matchup_lab.runner import MatchupLabRunner
from matchup_lab.server import LabApp
r = MatchupLabRunner(onnx_path=sys.argv[2], spread_backend="prizeline", replay_backend="auto", threads=1)
cat = DeckCatalog.load(live_card_map=None)
ps = {p["id"]: p for p in load_presets(DEFAULT_POOL, cat)}
sp = r.run_spread(ps["ns-zoroark"]["card_ids"], ps["rocket-mewtwo-ex"]["card_ids"], n_games=2, base_seed=99)
health = LabApp(lambda: r, catalog=cat, passphrase="pw").health()
print(json.dumps({"info": r.info(), "smoke": r.smoke, "spread_games": sp["n_games"], "aborts": sp["aborts"],
                  "outcomes": sp["seat0_wins"] + sp["seat1_wins"] + sp["draws"] + sp["censored"],
                  "auth_required": health["auth_required"], "cards": len(cat),
                  "blocked_loaded": sorted(m for m in sys.modules if m.split(".")[0] in BLOCK)}))
'''


@unittest.skipUnless(PRIZELINE_FILES_PRESENT, "prizeline cb5160f library/card map/schema not on disk")
class ContainerModeTest(unittest.TestCase):
    def test_runner_needs_no_torch_fastenc_agent_lab_or_scripts(self) -> None:
        """ORT + prizeline in a subprocess where importing torch/fastenc/ptcg_rl/imitation/scripts raises."""
        with tempfile.TemporaryDirectory() as tmp:
            model = Path(tmp) / "model.onnx"
            model.write_bytes(b"stub")
            (Path(tmp) / "meta.json").write_text(json.dumps({**OrtModelTest.META, "model_label": "Ditto 6 · stub"}))
            script = Path(tmp) / "standalone.py"
            script.write_text(textwrap.dedent(STANDALONE_SCRIPT), encoding="utf-8")
            env = {k: v for k, v in os.environ.items() if not k.startswith("MATCHUP_LAB_")}
            env["PYTHONIOENCODING"] = "utf-8"
            proc = subprocess.run([sys.executable, "-I", str(script), str(SUPPORTING_ROOT), str(model)], capture_output=True,
                                  text=True, timeout=600, env=env, cwd=tmp)
        self.assertEqual(proc.returncode, 0, proc.stderr[-3000:])
        out = json.loads(proc.stdout.strip().splitlines()[-1])
        self.assertEqual(out["blocked_loaded"], [])
        self.assertEqual(out["info"]["inference"], "onnxruntime")
        self.assertEqual(out["info"]["engines"]["spread"], "prizeline")
        self.assertEqual(out["info"]["device"], "cpu")
        self.assertEqual(out["smoke"], {"engine": "prizeline", "finite": True})
        if out["info"]["replay_available"]:
            self.assertEqual(out["info"]["engines"]["replay"], "prizeline")
        else:
            self.assertIn("prizeline_pool_snapshot_json", out["info"]["replay_unavailable"])
        self.assertEqual((out["spread_games"], out["aborts"], out["outcomes"]), (2, 0, 2))
        self.assertTrue(out["auth_required"])
        self.assertEqual(out["cards"], len(catalog()))


class DeployBundleTest(unittest.TestCase):
    def test_entrypoint_model_resolution_and_argv(self) -> None:
        from matchup_lab.deploy import entrypoint as ep

        with tempfile.TemporaryDirectory() as tmp:
            model = Path(tmp) / "model.onnx"
            model.write_bytes(b"x")
            self.assertEqual(ep.resolve_model({"MATCHUP_LAB_ONNX": str(model)}), model)
            with self.assertRaises(SystemExit):
                ep.resolve_model({"MATCHUP_LAB_ONNX": str(Path(tmp) / "absent.onnx")})
            with self.assertRaises(SystemExit):
                ep.resolve_model({})
        env = {"PORT": "8080", "MATCHUP_LAB_PASSPHRASE": "pw", "HF_TOKEN": "hf_secret", "HUGGING_FACE_HUB_TOKEN": "hf2"}
        argv = ep.server_argv(Path("/tmp/models/model.onnx"), env)
        self.assertEqual(argv[1:3], ["-m", "matchup_lab.server"])
        self.assertEqual(argv[argv.index("--port") + 1], "8080")
        self.assertEqual(argv[argv.index("--onnx") + 1], str(Path("/tmp/models/model.onnx")))
        self.assertEqual(argv[argv.index("--replay-backend") + 1], "auto")
        self.assertEqual(argv[argv.index("--spread-backend") + 1], "prizeline")
        self.assertEqual(argv[argv.index("--device") + 1], "cpu")
        self.assertNotIn("pw", " ".join(argv))
        self.assertNotIn("hf_secret", " ".join(argv))
        senv = ep.server_env(env)
        self.assertNotIn("HF_TOKEN", senv)
        self.assertNotIn("HUGGING_FACE_HUB_TOKEN", senv)
        self.assertEqual(senv["MATCHUP_LAB_PASSPHRASE"], "pw")
        self.assertIn(str(ep.APP_ROOT), senv["PYTHONPATH"])

    def test_entrypoint_downloads_from_a_private_hub_repo(self) -> None:
        import types

        from matchup_lab.deploy import entrypoint as ep

        seen: dict = {}

        def snapshot_download(**kw):
            seen.update(kw)
            root = Path(kw["local_dir"])
            (root / "v1").mkdir(parents=True, exist_ok=True)
            (root / "v1" / "model.onnx").write_bytes(b"x")
            if with_meta:
                (root / "v1" / "meta.json").write_text("{}")
            return str(root)

        fake = types.ModuleType("huggingface_hub")
        fake.snapshot_download = snapshot_download
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(sys.modules, {"huggingface_hub": fake}):
            env = {"MODEL_HF_REPO": "me/weights", "HF_TOKEN": "hf_x", "MATCHUP_LAB_MODEL_DIR": tmp,
                   "MODEL_HF_SUBDIR": "v1", "MODEL_HF_REVISION": "abc123"}
            with_meta = True
            got = ep.resolve_model(env)
            self.assertEqual(got, Path(tmp) / "v1" / "model.onnx")
            self.assertEqual((seen["repo_id"], seen["repo_type"], seen["token"], seen["revision"]),
                             ("me/weights", "model", "hf_x", "abc123"))
            self.assertIn("v1/*.onnx.data", seen["allow_patterns"])
            self.assertIn("v1/meta.json", seen["allow_patterns"])
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(sys.modules, {"huggingface_hub": fake}):
            with_meta = False
            with self.assertRaises(SystemExit):
                ep.resolve_model({"MODEL_HF_REPO": "me/weights", "MATCHUP_LAB_MODEL_DIR": tmp})

    def test_stage_context_has_every_dockerfile_input_and_no_weights(self) -> None:
        from matchup_lab.deploy.stage_context import stage

        with tempfile.TemporaryDirectory() as tmp:
            lib = Path(tmp) / "libprizeline_ffi_cb5160f.so"
            lib.write_bytes(b"\x7fELF")
            out = stage(Path(tmp) / "ctx", prizeline_lib=lib)
            for rel in ("Dockerfile", "requirements.txt", "README.md", ".dockerignore", "data/prizeline_card_map.json",
                        "data/prizeline_schema_descriptor.json", "data/opponent-pool.json", "data/prizeline_rev.txt",
                        "matchup_lab/runner.py", "matchup_lab/prizeline_np.py", "matchup_lab/ort_model.py",
                        "matchup_lab/deploy/entrypoint.py", "prizeline/prebuilt/libprizeline_ffi.so"):
                self.assertTrue((out / rel).is_file(), rel)
            self.assertEqual((out / "data" / "prizeline_rev.txt").read_text().strip(), "cb5160f")
            pool = json.loads((out / "data" / "opponent-pool.json").read_text(encoding="utf-8"))
            self.assertEqual(set(pool), {"schema", "target", "pool"})
            self.assertTrue(all(set(v) == {"cards", "family"} and len(v["cards"]) == 60 for v in pool["pool"].values()))
            self.assertFalse([p for p in out.rglob("*") if p.suffix in (".onnx", ".pt", ".data")])
            readme = (out / "README.md").read_text(encoding="utf-8")
            self.assertIn("sdk: docker", readme)
            self.assertIn("app_port: 7860", readme)
            dockerfile = (out / "Dockerfile").read_text(encoding="utf-8")
            for src in ("requirements.txt", "data/", "matchup_lab/", "prizeline/"):
                self.assertIn(f"COPY {src}", dockerfile)
            reqs = [ln.split("==")[0].strip().lower() for ln in (out / "requirements.txt").read_text().splitlines()
                    if ln.strip() and not ln.lstrip().startswith("#")]
            self.assertEqual(sorted(reqs), ["huggingface-hub", "numpy", "onnxruntime"])
            with self.assertRaises(SystemExit):
                stage(out, prizeline_lib=lib)
            with self.assertRaises(SystemExit):
                stage(Path(tmp) / "ctx2", prizeline_lib=lib, prizeline_src=Path(tmp))


class ExportHelpersTest(unittest.TestCase):
    def test_example_inputs_pad_rows_and_batch(self) -> None:
        from matchup_lab.export_onnx import example_inputs
        from matchup_lab.ort_model import INPUT_ORDER

        ex = example_inputs([_np_batch([[9, 10, 5, 40, 3, 0]])], [9, 16, 16, 64, 48, 16])
        self.assertEqual(len(ex), len(INPUT_ORDER))
        named = dict(zip(INPUT_ORDER, ex))
        self.assertEqual(named["family_count"].shape, (2, 6))
        self.assertEqual(named["f1b_int8"].shape, (2, 64, 25))
        self.assertEqual(named["f4_float16"].shape, (2, 48, 3))
        self.assertEqual(named["f3_int8"].shape, (2, 16, 1))
        self.assertEqual(float(named["f2_float16"][0, 10:].sum()), 0.0, "padding rows are zero")

    def test_symbolic_seq_len_shim_is_scoped(self) -> None:
        import builtins
        import types

        import torch

        from matchup_lab.export_onnx import symbolic_seq_len

        mod = types.ModuleType("fake_model_mod")
        exec("class M:\n    def seq(self, x):\n        return int(x)\n", mod.__dict__)
        sys.modules["fake_model_mod"] = mod
        try:
            m = mod.M()
            with symbolic_seq_len(m):
                self.assertIn("int", vars(mod))
                self.assertEqual(m.seq(torch.tensor(5)), 5)
                self.assertEqual(m.seq("7"), 7)
            self.assertNotIn("int", vars(mod))
            self.assertIs(eval("int", mod.__dict__), builtins.int)
        finally:
            sys.modules.pop("fake_model_mod", None)


if __name__ == "__main__":
    unittest.main()
