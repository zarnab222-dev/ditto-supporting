"""Invariants for the standalone ditto-supporting repo.

Run via:
    .venv/Scripts/python.exe -m unittest discover -s tests -v
"""
from __future__ import annotations

import importlib
import sys
import unittest
from pathlib import Path

SUPPORTING_ROOT = Path(__file__).resolve().parents[1]
if str(SUPPORTING_ROOT) not in sys.path:
    sys.path.insert(0, str(SUPPORTING_ROOT))

from tools import _ditto_root  # noqa: E402

MOVED_TOOLS = (
    "tools/publish_ditto6.py",
    "tools/publish_all.py",
    "tools/publish_nightly.py",
    "tools/ranked_autorepair_watcher.py",
    "tools/watch_mirror.py",
    "tools/export_static_replays.py",
)


class SupportingInvariantsTest(unittest.TestCase):
    def test_resolve_ditto_root_contains_ptcg_rl(self) -> None:
        root = _ditto_root.resolve_ditto_root()
        self.assertTrue((root / "ptcg_rl").is_dir(), f"resolve_ditto_root() -> {root} lacks ptcg_rl/")
        self.assertTrue((root / "live").is_dir(), f"resolve_ditto_root() -> {root} lacks live/")

    def test_moved_tools_have_no_86agent_refs_and_import_cleanly(self) -> None:
        for rel in MOVED_TOOLS:
            path = SUPPORTING_ROOT / rel
            self.assertTrue(path.is_file(), f"missing moved tool {rel}")
            self.assertNotIn(r"D:\86agent", path.read_text(encoding="utf-8"), f"{rel} still references the deleted 86agent path")

        _ditto_root.ensure_import_paths()
        for module in (
            "tools.publish_ditto6", "tools.publish_all", "tools.publish_nightly",
            "tools.ranked_autorepair_watcher", "tools.watch_mirror", "tools.export_static_replays",
            "matchup_lab.server", "matchup_lab.ort_model", "matchup_lab.prizeline_np",
            "matchup_lab.deck_parser", "matchup_lab.deploy.entrypoint",
        ):
            importlib.import_module(module)

    def test_launch_live_hud_resolves_repo_root_via_double_parent(self) -> None:
        text = (SUPPORTING_ROOT / "tools" / "launch_live_hud.ps1").read_text(encoding="utf-8")
        self.assertIn('Join-Path $PSScriptRoot "..\\..")', text, "$RepoRoot must resolve via ..\\.. from tools/")
        self.assertIn('"..\\..\\runs\\', text, "default runs/ path must use ..\\..")
        self.assertIn('"..\\..\\.venv\\', text, "default .venv/ path must use ..\\..")
        self.assertIn('"..\\..\\.local_engine\\', text, "default .local_engine/ path must use ..\\..")
        self.assertNotIn('"..\\runs', text, "stale single-parent runs/ default path")
        self.assertNotIn('"..\\.venv', text, "stale single-parent .venv/ default path")
        self.assertNotIn('"..\\.local_engine', text, "stale single-parent .local_engine/ default path")

    def test_no_private_or_binary_artifacts_tracked(self) -> None:
        import subprocess

        tracked = subprocess.check_output(["git", "ls-files"], cwd=str(SUPPORTING_ROOT), text=True).splitlines()
        forbidden_suffixes = (
            ".log", ".env", ".onnx", ".onnx.data", ".pt", ".pth", ".dll", ".so", ".dylib", ".npz",
        )
        forbidden = [
            p for p in tracked
            if p.startswith((".vercel/", "dashboard-v6/public/", ".cache/")) or p.endswith(forbidden_suffixes)
        ]
        self.assertEqual(forbidden, [], f"private/generated files must stay untracked: {forbidden}")


if __name__ == "__main__":
    unittest.main()
