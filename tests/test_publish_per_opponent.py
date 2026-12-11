"""CPU-only tests for per-opponent WR publishing telemetry (moved out of tests/test_cycle2_deltas.py).

Run via (never on the GPU):
    CUDA_VISIBLE_DEVICES=-1 python -m unittest discover -s tests -v
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

SUPPORTING_ROOT = Path(__file__).resolve().parents[1]
if str(SUPPORTING_ROOT) not in sys.path:
    sys.path.insert(0, str(SUPPORTING_ROOT))

from tools import publish_ditto6 as d6  # noqa: E402

LEAKS = ("alice", r"C:\Users", "D:\\Projects", "deadbeefcafef00d", "/content/ditto")


class PublishPerOpponentTest(unittest.TestCase):
    ROW = {
        "update": 4, "total_decisions": 100, "entropy": 0.5, "anchor_wr": 0.4,
        "frozen_pool_stats": {
            "e1_colab": {"starts": 10, "games": 9, "decided_games": 8, "censored_games": 1, "wins": 3.5,
                         "wr": 0.3889, "harvested_learner_decisions": 400, "stratum": "canonical_field",
                         "greedy": True, "path": r"C:\Users\alice\e1.pt", "sha": "deadbeefcafef00d"},
            r"C:\Users\alice\u80.pt": {"starts": 2, "games": 0, "wr": None, "decided_games": True},
        },
    }

    def _write(self, run: Path) -> None:
        (run / "M50").mkdir(parents=True)
        rows = [dict(self.ROW, update=u) for u in (1, 2)] + [{"update": 3, "total_decisions": 120, "entropy": 0.5}]
        (run / "M50" / "ppo_log.jsonl").write_text(
            "\n".join(json.dumps(r) for r in rows) + "\n{truncated", encoding="utf-8")

    def test_jsonl_per_opponent_allowlist_and_sanitized_names(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            run = Path(td)
            self._write(run)
            rows = d6._tick2_jsonl_rows(run / "M50" / "ppo_log.jsonl")
        self.assertEqual([r["update"] for r in rows], [1, 2, 3])
        per = rows[0]["per_opp"]
        self.assertEqual(per["e1_colab"], {"starts": 10, "games": 9, "decided": 8, "censored": 1, "wins": 3.5,
                                           "wr": 0.3889, "harvested_dec": 400})
        other = [k for k in per if k != "e1_colab"]
        self.assertEqual(len(other), 1)
        self.assertTrue(other[0].startswith("opp_"))
        self.assertEqual(per[other[0]], {"starts": 2, "games": 0, "wr": None}, "bools/strings dropped")
        self.assertNotIn("per_opp", rows[2])
        blob = json.dumps(rows)
        for leak in LEAKS:
            self.assertNotIn(leak, blob)

    def test_private_dict_keys_hex_sha_and_posix_paths_never_leak(self) -> None:
        sha_key = "a" * 64
        posix_key = "/mnt/research/alice.pt"
        embedded_hex = "u80_abcdef1234567890"
        raw = {
            posix_key: {"starts": 3, "games": 2, "wr": 0.25},
            "opp_1": {"starts": 4, "games": 4, "wr": 0.6},
            sha_key: {"starts": 5, "games": 4, "wr": 0.5},
            embedded_hex: {"starts": 2, "games": 2, "wr": 0.4},
            "valid_opp-1": {"starts": 2, "games": 2, "wr": 0.75},
        }
        san = d6._sanitize_frozen_pool_stats(raw)
        self.assertIsNotNone(san)
        self.assertEqual(len(san), 5, "unsafe first name must NOT collide with legitimate opp_1")
        self.assertEqual(san["opp_1"]["wr"], 0.6)
        self.assertIn("valid_opp-1", san)
        for bad in (sha_key, posix_key, embedded_hex):
            self.assertNotIn(bad, san)
        blob = json.dumps(san)
        for leak in (sha_key, "/mnt/research", "alice", "abcdef1234567890"):
            self.assertNotIn(leak, blob)
        # `_scrub` also scrubs arbitrary POSIX paths, bracketed paths with spaces, quotes with apostrophes, arbitrary Windows drives, and `digest_<64hex>`.
        scrubbed = d6._scrub({
            posix_key: f"digest_{sha_key}",
            f"digest_{sha_key}": posix_key,
            "bracket": "loading [/lab/a/private.pt]",
            "bracket_space": "loading [/lab/My Run/private.pt]",
            "bracket_win": r"loading [D:\Research\Vault\private.pt]",
            "quoted_posix": 'loading "/lab/My Run/private.pt"',
            "quoted_apostrophe": 'loading "/lab/O\'Brien/private.pt"',
            "quoted_win": r"loading 'C:\Users\alice\My Run\private.pt'",
        })
        sblob = json.dumps(scrubbed)
        for leak in ("/mnt/research", "alice", sha_key, "/lab/a/private.pt", "My Run", "private.pt", "O'Brien", "Research", "Vault"):
            self.assertNotIn(leak, sblob)

    def test_per_opponent_wr_logged_survives_ahead_text_log_and_rejects_null_wr(self) -> None:
        starts_only = [{"u": 1, "ent": 0.5, "anc": 0.4, "per_opp": {"e1": {"starts": 5, "games": 0, "wr": None}}}]
        g = d6.compute_pfsp_diagnostics(starts_only, None, {"league": [{"name": "e1", "weight": 1.0}]})["pool_guard"]
        self.assertFalse(g["per_opponent_wr_logged"])

        # Real numeric WR in u1 JSONL + text log through u2 must retain u1 per_opp WR.
        with tempfile.TemporaryDirectory() as td:
            run = Path(td) / "tick2_specialist_b"
            (run / "M50").mkdir(parents=True)
            (run / "M50" / "ppo_log.jsonl").write_text(
                json.dumps({
                    "update": 1, "total_decisions": 262144, "entropy": 0.5, "anchor_wr": 0.4,
                    "frozen_pool_stats": {"e2": {"starts": 10, "games": 8, "decided_games": 8, "wins": 2, "wr": 0.25}},
                }) + "\n",
                encoding="utf-8",
            )
            (run / "stage2b_sess.log").write_text(
                "[ppo u0001] dec=  262,144 | 1400 dec/s (col=100.0s opt=70.0s) | lr=1.0e-05 vf=0.100 ent=0.500 kl=0.0020 clip=0.010 pfsp=asym(None) anc=0.400\n"
                "[ppo u0002] dec=  524,288 | 1420 dec/s (col=100.0s opt=70.0s) | lr=1.0e-05 vf=0.095 ent=0.495 kl=0.0020 clip=0.010 pfsp=asym(None) anc=0.420\n",
                encoding="utf-8",
            )
            spec = d6.load_tick2_specialist_a(run, "sess", now=time.time())
        self.assertEqual([p["u"] for p in spec["series"]], [1, 2])
        diag = d6.compute_pfsp_diagnostics(spec["series"], None, {"league": [{"name": "e2", "weight": 1.0}]})
        self.assertTrue(diag["pool_guard"]["per_opponent_wr_logged"])
        self.assertEqual(diag["pool_guard"]["per_opponent_latest_u"], 1)
        self.assertEqual(diag["pool_guard"]["per_opponent_latest"]["e2"]["wr"], 0.25)

    def test_discover_active_specialist_scopes_status_and_ignores_older_session_telemetry(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            runs = Path(td)
            b_dir = runs / "tick3_specialist_b"
            (b_dir / "M50").mkdir(parents=True)
            t_old = 1700000100
            t_new = 1700000900
            # Older session in the SAME dir finished at u80
            (b_dir / "launch_meta_old-sess.json").write_text(
                json.dumps({"session": "old-sess", "gpu": "L4", "run_name": "old_u80",
                            "target_updates": 80, "alloc_start_epoch": t_old}), encoding="utf-8")
            (b_dir / "status_old-sess.json").write_text(
                json.dumps({"phase": "done", "current_update": 80, "target_updates": 80}), encoding="utf-8")
            old_jsonl = b_dir / "M50" / "ppo_log.jsonl"
            old_jsonl.write_text(
                json.dumps({"update": 80, "total_decisions": 20971520, "entropy": 0.4, "anchor_wr": 0.8}) + "\n",
                encoding="utf-8",
            )
            # Even if dated only 2s before launch OR written after launch by a delayed old watchdog!
            os.utime(old_jsonl, (t_new + 20, t_new + 20))
            # Newer session launched in the same dir with zero updates yet
            (b_dir / "launch_meta_new-sess.json").write_text(
                json.dumps({"session": "new-sess", "gpu": "L4", "run_name": "new_u240",
                            "target_updates": 240, "alloc_start_epoch": t_new}), encoding="utf-8")
            disc_dir, disc_sess = d6.discover_active_specialist_run(runs)
            self.assertEqual((disc_dir, disc_sess), (b_dir, "new-sess"))
            spec = d6.load_tick2_specialist_a(b_dir, disc_sess, now=t_new + 30)
            self.assertEqual(spec["session"], "new-sess")
            self.assertEqual(spec["status"], "launching")
            self.assertEqual(spec["update"], 0)
            self.assertEqual(spec["series"], [])

            # Single-session dir with unscoped JSONL dated 2s BEFORE launch must also be ignored.
            c_dir = runs / "tick3_specialist_c"
            (c_dir / "M50").mkdir(parents=True)
            c_jsonl = c_dir / "M50" / "ppo_log.jsonl"
            c_jsonl.write_text(
                json.dumps({"update": 80, "total_decisions": 20971520, "entropy": 0.4, "anchor_wr": 0.8}) + "\n",
                encoding="utf-8",
            )
            os.utime(c_jsonl, (t_new - 2, t_new - 2))
            (c_dir / "launch_meta_c-sess.json").write_text(
                json.dumps({"session": "c-sess", "gpu": "L4", "run_name": "c_u240",
                            "target_updates": 240, "alloc_start_epoch": t_new}), encoding="utf-8")
            spec_c = d6.load_tick2_specialist_a(c_dir, "c-sess", now=t_new + 30)
            self.assertEqual(spec_c["status"], "launching")
            self.assertEqual(spec_c["series"], [])

            # Missing session in a multi-session dir must NOT expose unscoped M50/ppo_log.jsonl.
            self.assertIsNone(d6.load_tick2_specialist_a(b_dir, "missing-sess", now=t_new + 30))

            # Reusing session name `c-sess` with stale `ppo_log_c-sess.jsonl` older than new launch must show launching.
            stale_scoped = c_dir / "ppo_log_c-sess.jsonl"
            stale_scoped.write_text(
                json.dumps({"update": 80, "total_decisions": 20971520, "entropy": 0.4, "anchor_wr": 0.8}) + "\n",
                encoding="utf-8",
            )
            os.utime(stale_scoped, (t_new - 10, t_new - 10))
            spec_c2 = d6.load_tick2_specialist_a(c_dir, "c-sess", now=t_new + 30)
            self.assertEqual(spec_c2["status"], "launching")
            self.assertEqual(spec_c2["series"], [])

            # Launch-scoped `ppo_log_new-sess_<epoch>.jsonl` IS picked up cleanly.
            (b_dir / f"ppo_log_new-sess_{t_new}.jsonl").write_text(
                json.dumps({"update": 1, "total_decisions": 262144, "entropy": 0.5, "anchor_wr": 0.55}) + "\n",
                encoding="utf-8",
            )
            spec_b2 = d6.load_tick2_specialist_a(b_dir, "new-sess", now=t_new + 30)
        self.assertEqual(spec_b2["status"], "training")
        self.assertEqual(spec_b2["update"], 1)

    def test_trace_redacts_entire_absolute_paths(self) -> None:
        cases = (
            ('"/private.pt"', '"<local>"'),
            (r'"\\vault\secret dir\private.pt"', '"<local>"'),
            (r"'\\vault\secret dir\private.pt'", "'<local>'"),
            (r"[\\vault\secret dir\private.pt]", "[<local>]"),
            (r"\\vault\secret dir\private.pt", "<local>"),
            ('"/lab/My Run/private/"', '"<local>"'),
            (r'"/lab/My Run/private\"', '"<local>"'),
            ("[/lab/My Run/private/]", "[<local>]"),
            ("/lab/private/", "<local>"),
            ("D:\\Projects\\ditto\\", ""),
            (r"D:\86agent\private\session.json", "<private-runtime>"),
            (r"C:\Users\alice\private.pt", "<local-bin>"),
            ("70/30", "70/30"),
        )
        for raw, expected in cases:
            with self.subTest(raw=raw):
                self.assertEqual(d6.sanitize_trace_line(raw), expected)
        self.assertEqual(d6.sanitize_trace_line(r'load=\\vault\secret dir\private file.pt, ratio=70/30'),
                         "load=<local>, ratio=70/30")

    def test_absent_session_cannot_use_unscoped_launch_meta_in_multi_session_dir(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            run_dir = Path(td)
            for suffix in ("", "_older", "_active"):
                (run_dir / f"launch_meta{suffix}.json").write_text(
                    json.dumps({"session": suffix.lstrip("_"), "target_updates": 12}), encoding="utf-8",
                )
            self.assertIsNotNone(d6.load_tick2_specialist_a(run_dir, "active"))
            self.assertIsNone(d6.load_tick2_specialist_a(run_dir, "absent"))

    def test_pfsp_diagnostics_per_opponent_latest(self) -> None:
        series = [{"u": 1, "ent": 0.5, "anc": 0.4, "per_opp": {"e1": {"wr": 0.3, "games": 5}}},
                  {"u": 2, "ent": 0.5, "anc": 0.41,
                   "per_opp": {"e1": {"wr": 0.35, "decided": 9, "games": 10, "censored": 1, "starts": 11, "wins": 3.5}}},
                  {"u": 3, "ent": 0.49, "anc": 0.42}]
        g = d6.compute_pfsp_diagnostics(series, None, {"league": [{"name": "e1", "weight": 1.0}]})["pool_guard"]
        self.assertTrue(g["per_opponent_wr_logged"])
        self.assertEqual(g["per_opponent_latest_u"], 2)
        self.assertEqual(g["per_opponent_latest"], {"e1": {"wr": 0.35, "decided": 9, "games": 10, "censored": 1, "starts": 11}})
        g0 = d6.compute_pfsp_diagnostics([{"u": 1, "ent": 0.5, "anc": 0.4}], None, None)["pool_guard"]
        self.assertFalse(g0["per_opponent_wr_logged"])
        self.assertNotIn("per_opponent_latest", g0)

    def test_specialist_series_carries_per_opp_without_leaks(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            run = Path(td) / "run"
            self._write(run)
            spec = d6.load_tick2_specialist_a(run, "sess", now=time.time())
        pts = [p for p in spec["series"] if "per_opp" in p]
        self.assertEqual([p["u"] for p in pts], [1, 2])
        diag = d6.compute_pfsp_diagnostics(spec["series"], None, {"league": spec["league"]})
        self.assertTrue(diag["pool_guard"]["per_opponent_wr_logged"])
        self.assertEqual(diag["pool_guard"]["per_opponent_latest"]["e1_colab"]["wr"], 0.3889)
        blob = json.dumps({"spec": spec, "diag": diag})
        for leak in LEAKS:
            self.assertNotIn(leak, blob)

