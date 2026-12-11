"""Pure-CPU tests for Tick 2 dashboard telemetry (`tools/publish_ditto6.py`, `tools/publish_all.py`).

Run via:
    python -m unittest tests/test_publish_tick2.py -v
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

SUPPORTING_ROOT = Path(__file__).resolve().parents[1]
if str(SUPPORTING_ROOT) not in sys.path:
    sys.path.insert(0, str(SUPPORTING_ROOT))

from tools import publish_all as pa
from tools import publish_ditto6 as d6

SESSION = "ditto-tick2-spec-a"
LINES = [
    "[tick2] LAUNCH role=target_specialist attempt=0 cur_u=0/128 parent_sha=2949e846a79a9158",
    r"[ppo] initialized from C:\Users\alice\secret\parent.pt token=ghp_AAAAAAAAAAAAAAAAAAAA",
    "[ppo u0001] dec=  262,144 |   1389 dec/s (col=114.7s opt=74.1s) | lr=6.3e-06 vf=0.108 ent=0.577 kl=0.0013 clip=0.013 pfsp=asym(None) anc=0.315",
    r"[ppo] save D:\Projects\ditto\runs\tick2_specialist_a\M50\ditto_ppo_u0001.pt nbh=abc123SESSIONHASH",
    "[ppo u0002] dec=  524,288 |   1432 dec/s (col=109.1s opt=74.0s) | lr=1.3e-05 vf=0.102 ent=0.575 kl=0.0024 clip=0.027 pfsp=asym(0.412) anc=0.32",
    "Authorization: Bearer abc.DEF-123_xyz github_pat_11ABCDEFG_secret",
]
LEAKS = ("Users\\alice", "alice", "ghp_", "github_pat_", "abc123SESSIONHASH", "abc.DEF-123", "D:\\Projects\\ditto\\", "secret")


def _write_run(root: Path, *, log_lines: list[str] | None = LINES, meta: bool = True, status: str | None = "training") -> Path:
    run = root / "tick2_specialist_a"
    run.mkdir(parents=True, exist_ok=True)
    if log_lines is not None:
        (run / f"stage2b_{SESSION}.log").write_text("\n".join(log_lines) + "\n", encoding="utf-8")
    if meta:
        (run / f"launch_meta_{SESSION}.json").write_text(json.dumps({
            "session": SESSION,
            "gpu": "L4",
            "gpu_info": r"see C:\Users\alice\.config\colab-cli\settings.json",
            "run_name": "tick2_specialist_a_u128",
            "role": "target_specialist",
            "issue": 43,
            "target_deck": "live-2026-hammers",
            "parent_ckpt": r"D:\Projects\ditto\runs\stage2e_g4_100m\M50\ditto_ppo_u1100.pt",
            "frozen_pool": {"e1_colab": {"weight": "1.0", "sha16": "3e09db6c43bef424", "path": r"C:\Users\alice\x.pt"}},
            "target_updates": 128,
            "rollout_decisions": 262144,
            "alloc_start_epoch": 1796491074,
            "max_minutes": 600,
        }), encoding="utf-8")
    if status is not None:
        (run / f"status_{SESSION}.json").write_text(json.dumps({
            "updated_at": "2026-12-06 01:00:00", "phase": status, "experiment": "tick2_specialist_a_u128",
            "current_update": 1, "target_updates": 128, "retries": 0,
            "error_path": r"C:\Users\alice\private\trace.txt",
        }), encoding="utf-8")
    return run


class ParseTick2LineTest(unittest.TestCase):
    def test_parses_ppo_line_with_anchor_and_pfsp(self) -> None:
        r = d6.parse_tick2_ppo_line(LINES[2])
        self.assertEqual(r["update"], 1)
        self.assertEqual(r["total_decisions"], 262_144)
        self.assertAlmostEqual(r["dec_per_s"], 1389.0)
        self.assertAlmostEqual(r["col_s"], 114.7)
        self.assertAlmostEqual(r["opt_s"], 74.1)
        self.assertAlmostEqual(r["lr"], 6.3e-06)
        self.assertAlmostEqual(r["vf_loss"], 0.108)
        self.assertAlmostEqual(r["entropy"], 0.577)
        self.assertAlmostEqual(r["approx_kl"], 0.0013)
        self.assertAlmostEqual(r["clip_frac"], 0.013)
        self.assertEqual(r["pfsp_opp"], "asym")
        self.assertIsNone(r["pfsp_wr"])
        self.assertAlmostEqual(r["anchor_wr"], 0.315)
        r2 = d6.parse_tick2_ppo_line(LINES[4])
        self.assertAlmostEqual(r2["pfsp_wr"], 0.412)

    def test_optional_anchor_and_non_ppo_lines(self) -> None:
        no_anc = LINES[2].rsplit(" anc=", 1)[0]
        r = d6.parse_tick2_ppo_line(no_anc)
        self.assertIsNotNone(r)
        self.assertIsNone(r["anchor_wr"])
        self.assertIsNone(d6.parse_tick2_ppo_line(LINES[0]))
        self.assertIsNone(d6.parse_tick2_ppo_line(""))


class SanitizeTest(unittest.TestCase):
    def test_sanitize_strips_paths_tokens_and_session_hashes(self) -> None:
        for ln in LINES:
            clean = d6.sanitize_trace_line(ln)
            for leak in LEAKS:
                self.assertNotIn(leak, clean, f"{leak!r} leaked from {ln!r} -> {clean!r}")


class SpecialistATest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_ditto6_block_from_log(self) -> None:
        run = _write_run(self.root)
        s = d6.load_tick2_specialist_a(run, SESSION)
        self.assertEqual(s["status"], "training")
        self.assertEqual(s["source"], "stage2b log")
        self.assertEqual(s["update"], 2)
        self.assertEqual(s["total_decisions"], 524_288)
        self.assertEqual(s["target_updates"], 128)
        self.assertEqual(s["target_decisions"], 128 * 262_144)
        self.assertAlmostEqual(s["dec_per_s"], 1432.0)
        self.assertAlmostEqual(s["anchor_wr"], 0.32)
        self.assertAlmostEqual(s["lr"], 1.3e-05)
        self.assertAlmostEqual(s["vf_loss"], 0.102)
        self.assertAlmostEqual(s["entropy"], 0.575)
        self.assertAlmostEqual(s["approx_kl"], 0.0024)
        self.assertAlmostEqual(s["clip_frac"], 0.027)
        self.assertEqual([p["u"] for p in s["series"]], [1, 2])
        self.assertEqual(s["latest"]["anc"], 0.32)
        self.assertEqual(s["host"], "Colab L4")
        self.assertEqual(s["meta"]["frozen_pool"], {"e1_colab": "1.0"})
        self.assertNotIn("parent_ckpt", s["meta"])
        self.assertNotIn("gpu_info", s["meta"])
        self.assertNotIn("error_path", s["status_doc"])
        blob = json.dumps(s)
        for leak in LEAKS:
            self.assertNotIn(leak, blob)

    def test_jsonl_preferred_when_further_along_and_deduped(self) -> None:
        run = _write_run(self.root)
        (run / "M50").mkdir()
        rows = [
            {"update": 1, "total_decisions": 262144, "dec_per_s": 1.0, "attempt_id": "deadbeef", "parent_ckpt": "/content/x.pt"},
            {"update": 3, "total_decisions": 786432, "dec_per_s": 2.0, "anchor_wr": 0.5},
            {"update": 3, "total_decisions": 786432, "dec_per_s": 3.0, "anchor_wr": 0.6},
        ]
        (run / "M50" / "ppo_log.jsonl").write_text("\n".join(json.dumps(r) for r in rows) + "\nnot json\n", encoding="utf-8")
        s = d6.load_tick2_specialist_a(run, SESSION)
        self.assertEqual(s["source"], "ppo_log.jsonl")
        self.assertEqual([p["u"] for p in s["series"]], [1, 3])
        self.assertEqual(s["dec_per_s"], 3.0)
        self.assertEqual(s["anchor_wr"], 0.6)
        self.assertNotIn("deadbeef", json.dumps(s))

    def test_stale_and_done_status(self) -> None:
        run = _write_run(self.root)
        s = d6.load_tick2_specialist_a(run, SESSION, now=time.time() + 10_000)
        self.assertEqual(s["status"], "stale")
        self.assertTrue(s["stale"])
        run2 = _write_run(self.root / "b", status="done")
        self.assertEqual(d6.load_tick2_specialist_a(run2, SESSION)["status"], "done")

    def test_metrics_json_ditto_tracker_schema(self) -> None:
        run = _write_run(self.root)
        m = pa.fetch_tick2_spec_a_metrics(run, SESSION)
        self.assertEqual(m["schema"], "ditto-tracker/1")
        self.assertEqual(m["run_name"], "tick2_specialist_a_u128")
        for k in ("phase", "preset", "started_at", "elapsed_min", "budget_min", "error"):
            self.assertIn(k, m["status"])
        self.assertRegex(m["status"]["phase"], r"phase\s*2")
        self.assertRegex(m["status"]["preset"], r"\b128u\b")
        self.assertRegex(m["status"]["preset"], r"Ditto\s+6")
        self.assertEqual(m["gpu"]["name"], "L4")
        latest = m["ppo"]["latest"]
        for k in ("update", "total_decisions", "dec_per_s", "entropy", "approx_kl", "clip_frac", "anchor_wr", "lr"):
            self.assertIn(k, latest)
        self.assertEqual(latest["update"], 2)
        self.assertEqual(latest["total_decisions"], 524_288)
        self.assertEqual(m["ppo"]["count"], 2)
        self.assertEqual(m["ppo"]["evals"], [])
        for k in ("distill", "phase2_eval", "phase4_eval", "log_tail", "updated_utc"):
            self.assertIn(k, m)
        blob = json.dumps(m)
        for leak in LEAKS:
            self.assertNotIn(leak, blob)

    def test_missing_and_empty_files_are_graceful(self) -> None:
        self.assertIsNone(d6.load_tick2_specialist_a(self.root / "absent", SESSION))
        self.assertIsNone(pa.fetch_tick2_spec_a_metrics(self.root / "absent", SESSION))
        empty_dir = self.root / "empty"
        empty_dir.mkdir()
        self.assertIsNone(d6.load_tick2_specialist_a(empty_dir, SESSION))
        run = _write_run(self.root / "e", log_lines=[], meta=False, status=None)
        (run / f"status_{SESSION}.json").write_text("", encoding="utf-8")
        (run / "M50").mkdir()
        (run / "M50" / "ppo_log.jsonl").write_text("", encoding="utf-8")
        s = d6.load_tick2_specialist_a(run, SESSION)
        self.assertEqual(s["status"], "launching")
        self.assertEqual(s["update"], 0)
        self.assertEqual(s["series"], [])
        m = pa.fetch_tick2_spec_a_metrics(run, SESSION)
        self.assertEqual(m["ppo"]["count"], 0)
        self.assertIsNone(m["ppo"]["latest"])
        self.assertIsNone(d6.load_tick2_e1_gate(self.root / "nope", gate_id="E1", label="x", host="y"))
        self.assertIsNone(d6.load_unsealed_ditto52_yardstick(self.root / "nope.json"))
        bad = self.root / "bad.json"
        bad.write_text("{not json", encoding="utf-8")
        self.assertIsNone(d6.load_unsealed_ditto52_yardstick(bad))

    def test_local_metrics_yield_to_fresher_legacy_source(self) -> None:
        run = _write_run(self.root)
        legacy = self.root / "exp15_live_snapshot.json"
        legacy.write_text("{}", encoding="utf-8")
        old = time.time() - 3600
        for p in run.iterdir():
            os.utime(p, (old, old))
        with mock.patch.object(d6, "TICK2_SPEC_A_DIR", run), mock.patch.object(pa, "LEGACY_METRICS_SOURCES", (legacy,)):
            self.assertIsNone(pa.select_local_tick2_metrics())
            os.utime(legacy, (old - 60, old - 60))
            self.assertEqual(pa.select_local_tick2_metrics()["schema"], "ditto-tracker/1")


class GatesAndYardstickTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_e1_gate_and_yardstick_are_compact_and_scrubbed(self) -> None:
        run = self.root / "tick2_e1_colab"
        (run / "e1_gate_1024c").mkdir(parents=True)
        (run / "e1_gate_1024c" / "e1_gate_summary.json").write_text(json.dumps({
            "completed_utc": "2026-12-06T00:50:02Z", "gate_pass": True, "paired_parent_gate_pass": True,
            "futility_stop": False, "min_parent_gain_pp": 3.0,
            "e1_field_gain": 0.0811, "e1_field_gain_95_ci": [0.0587, 0.1033],
            "worst_case_e1_field_gain": 0.0733, "worst_case_e1_field_gain_95_ci": [0.0509, 0.0957],
            "u80_field_wr": 0.5801, "parent_u80_field_wr": 0.6612,
            "u80_field_censored_games": 13, "u80_field_aborts": 0,
            "checkpoints": {"e1": {"path": r"D:\Projects\ditto\runs\tick2_e1_colab\M50\ditto_ppo_final.pt"}},
        }), encoding="utf-8")
        (run / "status_ditto-tick2-e1-colab.json").write_text(json.dumps({"phase": "done", "update": 80, "total_decisions": 20971520}), encoding="utf-8")
        g = d6.load_tick2_e1_gate(run, gate_id="E1_colab", label="E1", host="Colab L4")
        self.assertEqual(g["status"], "gated")
        self.assertEqual(g["gate"]["e1_field_gain_pp"], 8.11)
        self.assertEqual(g["gate"]["e1_field_gain_ci95_pp"], [5.87, 10.33])
        self.assertTrue(g["gate"]["gate_pass"])
        self.assertEqual(g["gate"]["censored"]["u80_field"], 13)
        self.assertEqual(g["train"]["update"], 80)
        self.assertIsNone(g["gate"]["e1_mirror_wr"])  # no mirror panel in this receipt
        self.assertNotIn("Projects", json.dumps(g))

        summ_path = run / "e1_gate_1024c" / "e1_gate_summary.json"
        summ = json.loads(summ_path.read_text(encoding="utf-8"))
        summ.update({
            "u80_mirror_wr": 0.4336, "u80_mirror_wr_95_ci": [0.3965, 0.4727],
            "direct_mirror": {"opp_winrate": 0.5664},
            "paired_parent_contrast": {"direct_mirror": {"e1_mirror_gain": 0.0938, "e1_mirror_gain_95_ci": [0.0391, 0.1445]}},
        })
        summ_path.write_text(json.dumps(summ), encoding="utf-8")
        g2 = d6.load_tick2_e1_gate(run, gate_id="E1_colab", label="E1", host="Colab L4")
        self.assertEqual(g2["gate"]["e1_mirror_wr"], 0.5664)
        self.assertEqual(g2["gate"]["e1_mirror_wr_ci95"], [0.5273, 0.6035])
        self.assertEqual(g2["gate"]["e1_mirror_gain_pp"], 9.38)

        y_path = self.root / "summary.json"
        y_path.write_text(json.dumps({
            "evaluation_only_zero_training_contamination": True, "ditto52_unsealed_by_user": True,
            "checkpoints": {"ditto52": {"path": r"C:\Users\alice\d52.pt"}},
            "direct_mirror_512c": {"u80_winrate": 0.0537, "u80_winrate_95_ci": [0.04, 0.0674], "sim_elo_u80_minus_ditto52": -498.4},
            "field_70_30_vs_ditto52_512c": {"opponent": "ditto52_field", "primary_delta_u80_minus_ditto52": -0.3931,
                                            "primary_95_ci": [-0.4219, -0.3642], "per_family": {"x": {}}},
            "energy_probe_u80_collector_160g": {"games": 160, "by_kind": {"duplicate_type": {
                "n_obs": 102, "n_games": 38,
                "models": {"ditto52": {"greedy_cond_err": 0.0, "mean_greedy_inf": 0.0},
                           "tick1_u80": {"greedy_cond_err": 0.4359, "mean_greedy_inf": 0.205}},
                "paired_delta_greedy_inf": {"mean": 0.205, "ci95": [0.1162, 0.307]}}}},
        }), encoding="utf-8")
        y = d6.load_unsealed_ditto52_yardstick(y_path)
        e = y["panels"]["energy_probe_dup"]["u80"]
        self.assertEqual((e["u80_greedy_cond_err"], e["ditto52_greedy_cond_err"]), (0.4359, 0.0))
        self.assertEqual(e["delta_greedy_inferior_ci95_pp"], [11.62, 30.7])
        self.assertTrue(y["eval_only"])
        self.assertEqual(y["panels"]["direct_mirror_512c"]["u80_wr"], 0.0537)
        self.assertEqual(y["panels"]["field_70_30_vs_ditto52_512c"]["delta_pp"], -39.31)
        self.assertNotIn("per_family", json.dumps(y))
        self.assertNotIn("alice", json.dumps(y))

    def test_comparison_curves_are_compact_and_report_rollout_size(self) -> None:
        t1 = self.root / "tick1"
        (t1 / "M50").mkdir(parents=True)
        rows = [{"update": u, "total_decisions": 131072 * u, "entropy": 0.57, "anchor_wr": 0.6,
                 "parent_ckpt": r"C:\Users\alice\p.pt", "attempt_id": "deadbeef"} for u in (1, 2, 3)]
        (t1 / "M50" / "ppo_log.jsonl").write_text("\n".join(json.dumps(r) for r in rows), encoding="utf-8")
        nowhere = self.root / "nowhere"
        with mock.patch.multiple(d6, TICK1_DIR=t1, TICK2_E1_COLAB_DIR=nowhere, TICK2_E1_LOCAL_DIR=nowhere):
            cmp = d6.load_tick2_comparisons()
        self.assertEqual([c["id"] for c in cmp], ["tick1_u80"])
        self.assertEqual(cmp[0]["rollout_decisions"], 131072)
        self.assertEqual(set(cmp[0]["series"][0]), set(d6._CMP_KEYS))
        self.assertNotIn("alice", json.dumps(cmp))
        self.assertNotIn("deadbeef", json.dumps(cmp))

    def test_fetch_ditto6_state_exposes_tick2_keys(self) -> None:
        run = _write_run(self.root / "runs")
        nowhere = self.root / "nowhere"
        patches = {
            name: nowhere / name
            for name in (
                "PHASE2_DIR", "STAGE2E_DIR", "TICK1_DIR",
                "PHASE1_DIR", "CACHE_DIR", "TICK2_E1_COLAB_DIR", "TICK2_E1_LOCAL_DIR",
            )
        }
        patches["DITTO52_BASELINE_PATH"] = nowhere / "summary.json"
        patches["TICK2_SPEC_A_DIR"] = run
        with mock.patch.multiple(d6, **patches), \
                mock.patch.object(d6, "_query_tasks", return_value=[]), \
                mock.patch.object(d6, "_query_gpu", return_value=None):
            out = d6.fetch_ditto6_state(None)
        self.assertEqual(out["tick2_specialist_a"]["update"], 2)
        self.assertEqual(out["tick2_e1_gates"], {"colab": None, "local": None})
        self.assertIsNone(out["unsealed_ditto52_yardstick"])
        self.assertEqual(out["stage2b"]["stage_label"], "tick 2 · specialist-a")
        self.assertEqual(out["stage2b"]["kind"], "tick2_specialist_a")
        self.assertEqual(out["stage2b"]["arms"][0]["cell"]["latest"]["u"], 2)
        self.assertEqual([p["anc"] for p in out["stage2b"]["arms"][0]["cell"]["series"]], [0.315, 0.32])
        rc = out["stage2b"]["recipe"]
        self.assertEqual(rc["league"], [{"name": "e1_colab", "weight": 1.0}])
        self.assertEqual(rc["legacy_weights"], 0)
        self.assertEqual(rc["max_minutes"], 600)
        self.assertEqual(out["stage2b"]["comparisons"], [])
        self.assertEqual(set(out["traces"]), {"tick2_specialist_a", "tick2_specialist_a_watchdog", "publisher"})
        self.assertIn("specialist-a", out["traces"]["tick2_specialist_a"]["label"])
        self.assertTrue(out["traces"]["tick2_specialist_a"]["lines"])
        blob = json.dumps(out)
        for leak in LEAKS:
            self.assertNotIn(leak, blob)


class Cycle2TelemetryTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.runs = self.root / "runs"
        self.cache = self.root / "cache"
        self.cache.mkdir()
        self.now = int(time.time())

    def write_doc(self, path: Path, value: dict) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(value), encoding="utf-8")

    def colab(self, name: str, session: str, *, epoch: int, phase: str = "training") -> Path:
        path = self.runs / name
        self.write_doc(path / f"launch_meta_{session}.json", {
            "session": session, "alloc_start_epoch": epoch, "role": "field_exploiter",
            "learner_stratum": "dragapult_variants", "backend": "fastenc", "compile_fast": False,
            "gpu": "L4", "issue": 44, "target_deck": "live-2026-hammers", "target_updates": 120,
            "rollout_decisions": 262144, "max_minutes": 540, "cu_cap": 26,
        })
        self.write_doc(path / f"status_{session}.json", {"phase": phase})
        self.write_doc(path / f"ppo_log_{session}_{epoch}.jsonl", {"update": 3, "total_decisions": 786432})
        (path / f"stage2b_{session}.log").write_text(f"training {name}\n", encoding="utf-8")
        return path

    def local(self) -> Path:
        path = self.runs / "tick2_e2_field"
        self.write_doc(path / "run_provenance.json", {
            "schema": "tick2_run_provenance/3", "role": "field_exploiter", "target_updates": 80,
            "target_deck": "live-2026-hammers", "rollout_decisions": 262144, "games": 256,
            "ppo_epochs": 2, "microbatch": 256, "grad_accum": 4, "lr": 2.5e-5, "lr_min": 2e-6,
            "ent_coef": 0.00025, "frozen_opponent_greedy": True,
            "frozen_pool": [["spec_a_u280", 1.0, "a" * 64]],
            "frozen_pool_strata": [["spec_a_u280", "canonical_field"]], "frozen_pool_stochastic": [],
        })
        self.write_doc(path / "status.json", {"phase": "training", "issue": 43})
        self.write_doc(path / "M50" / "ppo_log.jsonl", {"update": 9, "total_decisions": 2359296})
        (path / "run.log").write_text("training field\n", encoding="utf-8")
        return path

    def fetch(self, tasks: list[dict[str, str]]) -> dict:
        patches = {
            name: self.root / name for name in (
                "PHASE0_DIR", "PHASE1_DIR", "PHASE2_DIR", "TICK1_DIR", "STAGE2E_DIR",
                "TICK2_E1_COLAB_DIR", "TICK2_E1_LOCAL_DIR", "DITTO52_BASELINE_PATH",
            )
        }
        patches.update(TICK2_SPEC_A_DIR=self.runs / "tick2_specialist_a", CACHE_DIR=self.cache)
        with mock.patch.multiple(d6, **patches), \
                mock.patch.object(d6, "_query_tasks", return_value=tasks), \
                mock.patch.object(d6, "_query_gpu", return_value=None), \
                mock.patch.object(d6, "_read_ppo_cell", return_value={"raw_recent": [{"u": 999}]}):
            return d6.fetch_ditto6_state()

    def test_concurrent_live_arms_logs_tasks_and_rows(self) -> None:
        field = self.local()
        session = "ditto-tick2-e2-mirror"
        mirror = self.colab("tick2_e2_mirror_clean", session, epoch=self.now - 1800)
        for directory in (field, mirror):
            for path in directory.rglob("*"):
                if path.is_file():
                    os.utime(path, (self.now - 1200, self.now - 1200))
        wd = f"DittoStage2BWatchdog_{session}"
        (self.cache / f"{wd}.log").write_text("watchdog ok\n", encoding="utf-8")
        (self.cache / "unified-publisher.log").write_text("publisher ok\n", encoding="utf-8")
        self.colab("tick2_e2_mirror", "quarantined", epoch=self.now)
        self.colab("tick2_specialist_a", SESSION, epoch=self.now, phase="done")
        tasks = [
            {"name": wd, "state": "Running"}, {"name": "DittoTick2E2Field", "state": "Running"},
            {"name": "DittoTick2E2MirrorLaunch", "state": "Ready"}, {"name": "DittoUnifiedPublisher", "state": "Running"},
            {"name": "DittoTick2E2EarlyProbe", "state": "Running"},
        ]
        out = self.fetch(tasks)
        a, b = out["stage2b"]["arms"]
        self.assertEqual([a["id"], b["id"]], [mirror.name, field.name])
        self.assertEqual([a["status"], b["status"]], ["training", "training"])
        self.assertEqual([a["cell"]["updates"], b["cell"]["updates"]], [3, 9])
        self.assertEqual((a["issue"], b["issue"]), (44, 43))
        self.assertEqual([a["host"], b["host"]], ["Colab L4", "Local RTX 3080"])
        self.assertEqual((a["watchdog_task"], a["task_name"]), (wd, "DittoTick2E2MirrorLaunch"))
        self.assertEqual(a["recipe"]["learner_stratum"], "dragapult_variants")
        self.assertEqual(b["recipe"]["frozen_pool_strata"], [["spec_a_u280", "canonical_field"]])
        self.assertEqual(b["recipe"]["league"], [{"name": "spec_a_u280", "weight": 1.0}])
        self.assertEqual(out["stage2b"]["cell"], a["cell"])
        self.assertEqual(out["tasks"], tasks[:-1])
        self.assertEqual(set(out["traces"]), {mirror.name, field.name, f"{mirror.name}_watchdog", "publisher"})
        self.assertEqual(out["traces"][f"{mirror.name}_watchdog"]["lines"], ["watchdog ok"])
        self.assertEqual([(r["cell"], r["u"]) for r in out["phase2"]["recent_ppo_rows"]], [(mirror.name, 3), (field.name, 9)])

    def test_single_live_then_newest_terminal_fallback(self) -> None:
        a = self.colab("tick2_specialist_a", SESSION, epoch=self.now - 10, phase="done")
        b = self.colab("tick2_specialist_b", "spec-b", epoch=self.now)
        for suffix in ("eval", "promote", "vet", "probe", "baseline", "gate", "scaling"):
            self.colab("tick2_specialist_" + suffix, "ignored", epoch=self.now + 5)
        self.colab("tick2_e2_mirror", "ignored", epoch=self.now + 5)
        self.colab("tick2_e2_mirror_u040", "ignored", epoch=self.now + 5)
        out = self.fetch([])
        self.assertEqual([r["id"] for r in out["stage2b"]["arms"]], [b.name])
        self.assertEqual(set(out["traces"]), {b.name, f"{b.name}_watchdog", "publisher"})
        self.write_doc(b / "status_spec-b.json", {"phase": "failed"})
        out = self.fetch([])
        self.assertEqual([(r["id"], r["status"]) for r in out["stage2b"]["arms"]], [(b.name, "failed")])
        self.assertEqual(set(out["traces"]), {"publisher"})
        self.assertEqual(out["phase2"]["recent_ppo_rows"], [])
        self.assertEqual(d6.load_tick2_run(a)["status"], "done")

    def test_cycle1_archive_reads_only_public_receipt_fields(self) -> None:
        self.colab("tick2_specialist_a", SESSION, epoch=self.now, phase="done")
        promote = self.runs / "tick2_promote_u280_vs_u240"
        private = r"C:\Users\alice\secret"
        sha = "f" * 64
        token = "ghp_" + "a" * 24
        checkpoint = {"path": private + r"\ditto_ppo_u0280.pt", "sha256": sha}
        self.write_doc(promote / "promote_summary.json", {
            "spec_a_star": {**checkpoint, "selected": "candidate"},
            "checkpoints": {"candidate": checkpoint, "baseline": {"path": private + r"\ditto_ppo_u0240.pt"}},
            "operator": "alice", "api_token": token,
            "step_a": {"mirror": {"winrate": 0.5137}, "heldout": {"diff": -0.0136}},
            "step_b": {"native_aborts": 0, "heldout_families": 23, "contrast": {
                "diff": 0.1592, "diff_95_ci": [0.1268, 0.1916], "censored_games_a": 0, "censored_games_b": 0,
                "per_family_diff": {str(i): 0.1 if i < 22 else -0.1 for i in range(23)},
            }},
        })
        self.write_doc(promote / "energy_probe_u240_u280.json", {"games": 160, "by_kind": {"duplicate_type": {
            "n_obs": 97, "n_games": 37, "models": {
                "spec_a_u240": {"greedy_cond_err": 0.2105, "private": private},
                "spec_a_u280": {"greedy_cond_err": 0.0938, "sha": sha},
                "e2_mirror_u480": {"greedy_cond_err": 0.7},
            },
            "paired_delta_p_inf": {"mean": -0.0774, "ci95": [-0.1233, -0.0406], "token": token},
            "paired_delta_greedy_inf": {"mean": -0.0946, "ci95": [-0.1892, -0.0135]},
        }}})
        def milestone(label: str) -> dict:
            return {
                "label": label, "path": private, "sha256": sha, "token": token,
                "field_70_30_vs_ditto52": {"winrate": 0.5674, "native_aborts": 0, "seed_hash": sha},
                "direct_mirror_vs_ditto52": {"winrate": 0.1348, "native_aborts": 0},
            }
        for suffix, labels in (
            ("", ("tick1_u80", "spec_a_u160", "spec_a_u240", "e2_mirror_u040", "tick2_e2_mirror")),
            ("_u280", ("spec_a_u280", "e2_mirror_u480")),
        ):
            self.write_doc(self.runs / f"tick2_scaling_eval{suffix}" / "scaling_summary.json", {
                "milestones": [milestone(label) for label in labels],
            })
        self.write_doc(self.runs / "tick2_e2_mirror_clean" / "mirror_gate_summary.json", {"gate_pass": True, "secret": token})
        self.write_doc(self.runs / "tick2_e2_mirror" / "e1_gate_summary.json", {"gate_pass": False})
        self.write_doc(self.runs / "tick2_e2_field" / "bad_gate_summary.json", {"gate_pass": False, "parent_label": "e2_mirror_u040"})
        archive = self.fetch([])["tick2_archive"]
        confirm = archive["spec_a_promote"]["step_b"]
        self.assertEqual(confirm["contrast"]["diff_95_ci"], [0.1268, 0.1916])
        self.assertEqual((confirm["family_wins"], confirm["heldout_families"]), (22, 23))
        energy = archive["spec_a_energy_probe"]
        self.assertEqual((energy["games"], energy["n_obs"], energy["n_games"]), (160, 97, 37))
        self.assertEqual(energy["models"]["spec_a_u280"]["greedy_cond_err"], 0.0938)
        self.assertEqual(energy["paired_delta_greedy_inf"]["ci95"], [-0.1892, -0.0135])
        milestones = archive["spec_a_scaling_52"]["milestones"]
        self.assertEqual([r["label"] for r in milestones], ["tick1_u80", "spec_a_u160", "spec_a_u240", "spec_a_u280"])
        self.assertEqual(milestones[-1]["field_70_30_vs_ditto52"]["winrate"], 0.5674)
        self.assertEqual(archive["spec_a_train"]["promoted_checkpoint"], "spec_a_u280")
        self.assertEqual(list(archive["e2_gates"]), ["tick2_e2_mirror_clean"])
        blob = json.dumps(archive)
        for leak in (*LEAKS, sha, token, "e2_mirror_u040", "e2_mirror_u480"):
            self.assertNotIn(leak, blob)


def _series(n: int, *, ent=lambda u: 0.558, anc=lambda u: 0.6, kl=lambda u: 0.0045, vf=lambda u: 0.07) -> list[dict]:
    return [
        {"u": u, "dec": 262_144 * u, "ent": round(ent(u), 4), "anc": round(anc(u), 4), "kl": kl(u), "vf": vf(u), "clip": 0.046}
        for u in range(1, n + 1)
    ]


GATES = {
    "colab": {"id": "E1_colab", "gate": {"gate_pass": True, "min_parent_gain_pp": 3.0, "e1_field_gain_pp": 8.11,
                                         "e1_field_gain_ci95_pp": [5.87, 10.33], "e1_mirror_wr": 0.5664,
                                         "e1_mirror_wr_ci95": [0.5273, 0.6035]}},
    "local": {"id": "E1_local", "gate": {"gate_pass": True, "min_parent_gain_pp": 3.0, "e1_field_gain_pp": 7.97,
                                         "e1_field_gain_ci95_pp": [5.72, 10.3], "e1_mirror_wr": 0.582}},
}
RECIPE = {
    "frozen_opponent_greedy": True,
    "legacy_weights": 0,
    "league": [{"name": "e1_colab", "weight": 0.3}, {"name": "e1_local", "weight": 0.3},
               {"name": "tick1_u80", "weight": 0.2}, {"name": "stage2e_u1100", "weight": 0.2}],
}


class PfspDiagnosticsTest(unittest.TestCase):
    def test_healthy_sharpening_in_productive_band(self) -> None:
        ser = _series(36, ent=lambda u: 0.558 - 0.0019 * (u - 1), anc=lambda u: 0.593 + 0.0016 * (u - 1))
        d = d6.compute_pfsp_diagnostics(ser, GATES, RECIPE)
        p, s = d["pressure"], d["sharpening"]
        self.assertEqual(p["band_status"], "productive")
        self.assertEqual(p["band_basis"], "anc_ema5")
        self.assertEqual((p["anc_start"], p["anc_start_u"], p["anc_latest_u"]), (0.593, 1, 36))
        self.assertAlmostEqual(p["anc_delta_pp"], 5.6, places=2)
        self.assertAlmostEqual(p["anc_max"], p["anc_latest"])
        self.assertLess(p["anc_ema5"], p["anc_latest"])  # lagging smoother on a rising series
        self.assertEqual(s["status"], "sharpening")
        self.assertAlmostEqual(s["ent_delta"], -0.0665, places=4)
        self.assertEqual(s["ent_tick1_ref"], 0.571)
        self.assertEqual((s["kl_latest"], s["kl_max_recent"], s["vf_start"], s["vf_latest"]), (0.0045, 0.0045, 0.07, 0.07))
        self.assertEqual(len(d["phase_points"]), 36)
        self.assertEqual(set(d["phase_points"][0]), {"u", "dec", "ent", "anc", "kl", "vf"})

    def test_entropy_collapse_and_kl_spike(self) -> None:
        d = d6.compute_pfsp_diagnostics(_series(30, ent=lambda u: 0.55 - 0.011 * u), None, None)
        self.assertLess(d["sharpening"]["ent_latest"], 0.25)
        self.assertEqual(d["sharpening"]["status"], "collapse_risk")
        spike = _series(20, ent=lambda u: 0.55 - 0.003 * u, kl=lambda u: 0.03 if u == 15 else 0.004)
        self.assertEqual(d6.compute_pfsp_diagnostics(spike, None, None)["sharpening"]["status"], "collapse_risk")
        old_spike = _series(30, ent=lambda u: 0.55 - 0.002 * u, kl=lambda u: 0.03 if u == 5 else 0.004)
        self.assertEqual(d6.compute_pfsp_diagnostics(old_spike, None, None)["sharpening"]["status"], "sharpening")  # outside the 10-point kl window
        mid_kl = _series(20, ent=lambda u: 0.55 - 0.003 * u, kl=lambda u: 0.02)
        self.assertEqual(d6.compute_pfsp_diagnostics(mid_kl, None, None)["sharpening"]["status"], "warming")

    def test_static_saturation_and_overfit_bands(self) -> None:
        sat = d6.compute_pfsp_diagnostics(_series(20, anc=lambda u: 0.78 + 0.001 * u), None, None)["pressure"]
        self.assertEqual(sat["band_status"], "saturation_watch")
        self.assertGreaterEqual(sat["anc_ema5"], 0.78)
        self.assertEqual(d6.compute_pfsp_diagnostics(_series(10, anc=lambda u: 0.9), None, None)["pressure"]["band_status"], "overfit_risk")
        self.assertEqual(d6.compute_pfsp_diagnostics(_series(10, anc=lambda u: 0.85), None, None)["pressure"]["band_status"], "overfit_risk")
        self.assertEqual(d6.compute_pfsp_diagnostics(_series(10, anc=lambda u: 0.75), None, None)["pressure"]["band_status"], "saturation_watch")
        self.assertEqual(d6.compute_pfsp_diagnostics(_series(10, anc=lambda u: 0.45), None, None)["pressure"]["band_status"], "productive")
        self.assertEqual(d6.compute_pfsp_diagnostics(_series(10, anc=lambda u: 0.3), None, None)["pressure"]["band_status"], "low")
        self.assertEqual(d6.compute_pfsp_diagnostics(_series(10, anc=lambda u: 0.2), None, None)["pressure"]["band_status"], "starved")

    def test_tick1_pinned_entropy_only_after_u10(self) -> None:
        pinned = d6.compute_pfsp_diagnostics(_series(12, ent=lambda u: 0.571), None, None)["sharpening"]
        self.assertEqual(pinned["status"], "flat_pinned")
        self.assertEqual(pinned["ent_delta"], 0.0)
        early = d6.compute_pfsp_diagnostics(_series(9, ent=lambda u: 0.575), None, None)["sharpening"]
        self.assertEqual(early["status"], "warming")

    def test_empty_and_missing_inputs_report_waiting_not_values(self) -> None:
        for ser in ([], None, [{"u": 1, "ent": None, "anc": None}], [{"dec": 5}]):
            d = d6.compute_pfsp_diagnostics(ser, None, None)
            self.assertEqual(d["pressure"]["band_status"], "waiting")
            self.assertEqual(d["sharpening"]["status"], "waiting")
            for k in ("anc_start", "anc_latest", "anc_ema5", "anc_delta_pp", "anc_max"):
                self.assertIsNone(d["pressure"][k])
            for k in ("ent_start", "ent_latest", "ent_delta", "kl_latest", "kl_max_recent", "vf_start", "vf_latest"):
                self.assertIsNone(d["sharpening"][k])
            self.assertEqual(d["phase_points"], [])
            e = d["exploiter_signal"]
            self.assertIsNone(e["cycle1_e1_colab_pp"])
            self.assertIsNone(e["cycle1_e1_local_mirror"])
            self.assertFalse(e["both_pass"])
            self.assertEqual((e["gate_threshold_pp"], e["legacy_weights"]), (3.0, 0))
            g = d["pool_guard"]
            self.assertEqual((g["pool_size"], g["weights_label"], g["frozen_opponent_greedy"]), (0, None, None))
        one = d6.compute_pfsp_diagnostics([{"u": 1, "ent": 0.55, "anc": 0.6}], None, None)
        self.assertIsNone(one["pressure"]["anc_delta_pp"])
        self.assertIsNone(one["sharpening"]["ent_delta"])

    def test_phase_points_need_both_ent_and_anc_and_are_sorted(self) -> None:
        ser = [{"u": 3, "ent": 0.5, "anc": 0.62, "dec": 3}, {"u": 1, "ent": 0.55, "anc": 0.6, "dec": 1},
               {"u": 2, "ent": 0.54, "anc": None}, {"u": 4, "ent": None, "anc": 0.63}, {"u": 5, "ent": True, "anc": 0.6}]
        d = d6.compute_pfsp_diagnostics(ser, None, None)
        self.assertEqual([p["u"] for p in d["phase_points"]], [1, 3])
        self.assertEqual(d["pressure"]["anc_latest_u"], 5)
        self.assertEqual(d["sharpening"]["ent_latest"], 0.5)

    def test_exploiter_signal_and_pool_guard_from_receipts(self) -> None:
        d = d6.compute_pfsp_diagnostics(_series(3), GATES, RECIPE)
        e, g = d["exploiter_signal"], d["pool_guard"]
        self.assertEqual((e["cycle1_e1_colab_pp"], e["cycle1_e1_local_pp"]), (8.11, 7.97))
        self.assertEqual((e["cycle1_e1_colab_mirror"], e["cycle1_e1_local_mirror"]), (0.5664, 0.582))
        self.assertEqual(e["cycle1_e1_colab_ci95_pp"], [5.87, 10.33])
        self.assertIsNone(e["cycle1_e1_local_mirror_ci95"])
        self.assertTrue(e["both_pass"])
        self.assertEqual((e["gate_threshold_pp"], e["legacy_weights"]), (3.0, 0))
        self.assertEqual(g, {
            "mode": "static_greedy_mixture", "dynamic_pfsp": False, "frozen_opponent_greedy": True, "pool_size": 4,
            "weights_label": "30/30/20/20", "per_opponent_wr_logged": False,
            "heldout_scaling_status": "pending_3080_eval", "next_cycle_label": "E2 headroom (pending)",
        })
        one_fail = {"colab": GATES["colab"], "local": {"gate": dict(GATES["local"]["gate"], gate_pass=False)}}
        self.assertFalse(d6.compute_pfsp_diagnostics([], one_fail, RECIPE)["exploiter_signal"]["both_pass"])
        self.assertFalse(d6.compute_pfsp_diagnostics([], {"colab": GATES["colab"], "local": None}, RECIPE)["exploiter_signal"]["both_pass"])
        legacy = d6.compute_pfsp_diagnostics([], GATES, dict(RECIPE, legacy_weights=2))["exploiter_signal"]
        self.assertEqual(legacy["legacy_weights"], 2)

    def test_fetch_state_carries_diagnostics_without_leaks(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        run = _write_run(root / "runs")
        e1 = root / "runs" / "tick2_e1_colab"
        (e1 / "e1_gate_1024c").mkdir(parents=True)
        (e1 / "e1_gate_1024c" / "e1_gate_summary.json").write_text(json.dumps({
            "gate_pass": True, "min_parent_gain_pp": 3.0, "e1_field_gain": 0.0811, "e1_field_gain_95_ci": [0.0587, 0.1033],
            "u80_mirror_wr": 0.4336, "u80_mirror_wr_95_ci": [0.3965, 0.4727], "direct_mirror": {"opp_winrate": 0.5664},
            "checkpoints": {"e1": {"path": r"C:\Users\alice\secret\e1.pt"}},
        }), encoding="utf-8")
        nowhere = root / "nowhere"
        patches = {
            name: nowhere / name
            for name in (
                "PHASE2_DIR", "STAGE2E_DIR", "TICK1_DIR",
                "PHASE1_DIR", "CACHE_DIR", "TICK2_E1_LOCAL_DIR",
            )
        }
        patches.update(DITTO52_BASELINE_PATH=nowhere / "summary.json", TICK2_SPEC_A_DIR=run, TICK2_E1_COLAB_DIR=e1)
        with mock.patch.multiple(d6, **patches), \
                mock.patch.object(d6, "_query_tasks", return_value=[]), \
                mock.patch.object(d6, "_query_gpu", return_value=None):
            out = d6.fetch_ditto6_state(None)
        blk = out["stage2b"]
        for k in ("kind", "stage_label", "issue", "title", "status", "recipe", "comparisons", "cell", "arms", "meta", "status_doc"):
            self.assertIn(k, blk)  # existing schema preserved
        pd = blk["pfsp_diagnostics"]
        self.assertEqual(set(pd), {"pressure", "sharpening", "exploiter_signal", "pool_guard", "phase_points"})
        self.assertEqual([p["u"] for p in pd["phase_points"]], [1, 2])
        self.assertEqual(pd["pressure"]["band_status"], "low")  # fixture anc 0.315 / 0.32
        self.assertEqual(pd["sharpening"]["status"], "warming")  # u2 only
        self.assertEqual(pd["exploiter_signal"]["cycle1_e1_colab_pp"], 8.11)
        self.assertEqual(pd["exploiter_signal"]["cycle1_e1_colab_mirror"], 0.5664)
        self.assertIsNone(pd["exploiter_signal"]["cycle1_e1_local_pp"])
        self.assertFalse(pd["exploiter_signal"]["both_pass"])
        self.assertEqual((pd["pool_guard"]["pool_size"], pd["pool_guard"]["weights_label"]), (1, "100"))
        self.assertIs(out["tick2_e1_gates"]["colab"]["gate"]["gate_pass"], True)
        blob = json.dumps(out)
        for leak in LEAKS:
            self.assertNotIn(leak, blob)


if __name__ == "__main__":
    unittest.main()
