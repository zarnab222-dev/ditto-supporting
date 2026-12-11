"""Export Ditto's matchup spread card as a PNG.

Renders https://ditto.zarnab.dev/spread in a headless browser and saves the page's own
<canvas> bytes, so the file is pixel-identical to the web exporter's "Download PNG".

Uses Playwright when it is importable; otherwise drives a local Chrome / Edge in
headless mode (no extra dependencies).

    python tools/export_matchup_card.py --model "Ditto 5" --theme dark --out matchup_spread.png
    python tools/export_matchup_card.py --model all --aspect 16:9 --theme light
    python tools/export_matchup_card.py --all-archetypes --out spread_full.png
"""
from __future__ import annotations

import argparse
import base64
import html
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import urllib.parse
from pathlib import Path

DEFAULT_URL = "https://ditto.zarnab.dev/spread"
PNG_PREFIX = "data:image/png;base64,"


def build_url(base: str, model: str | None, theme: str, group: bool, aspect: str) -> str:
    q = {"export": "1", "theme": theme, "group": "1" if group else "0", "aspect": "16x9" if aspect == "16:9" else "auto"}
    if model:
        q["model"] = model
    return base + ("&" if "?" in base else "?") + urllib.parse.urlencode(q)


def via_playwright(url: str, timeout_s: int) -> tuple[str, str | None]:
    from playwright.sync_api import sync_playwright  # type: ignore

    with sync_playwright() as p:
        browser = p.chromium.launch()
        try:
            page = browser.new_page()
            page.goto(url, wait_until="domcontentloaded", timeout=timeout_s * 1000)
            page.wait_for_selector("html[data-export]", state="attached", timeout=timeout_s * 1000)
            out = page.eval_on_selector("#export-out", "e => e.textContent")
            model = page.eval_on_selector("html", "e => e.getAttribute('data-model')")
            return out, model
        finally:
            browser.close()


def find_browser() -> str | None:
    env = os.environ.get("CHROME_PATH")
    if env and Path(env).exists():
        return env
    candidates = [
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ]
    for c in candidates:
        if Path(c).exists():
            return c
    for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "chrome", "msedge"):
        found = shutil.which(name)
        if found:
            return found
    return None


def via_headless_browser(url: str, timeout_s: int) -> tuple[str, str | None]:
    exe = find_browser()
    if not exe:
        raise RuntimeError("No Playwright and no Chrome/Edge found. Install Chrome or `pip install playwright`, or set CHROME_PATH.")
    with tempfile.TemporaryDirectory(prefix="ditto-spread-") as prof:
        cmd = [
            exe, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run",
            "--no-default-browser-check", f"--user-data-dir={prof}",
            f"--virtual-time-budget={timeout_s * 1000}", "--dump-dom", url,
        ]
        r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout_s + 60)
    dom = r.stdout
    m = re.search(r'<div id="export-out"[^>]*>([^<]*)</div>', dom)
    if not m:
        raise RuntimeError("Page did not produce an export (no #export-out). stderr:\n" + r.stderr[-800:])
    model = re.search(r'<html[^>]*\sdata-model="([^"]*)"', dom)
    return html.unescape(m.group(1)).strip(), html.unescape(model.group(1)) if model else None


def png_size(b: bytes) -> tuple[int, int]:
    return struct.unpack(">II", b[16:24])


def main() -> int:
    ap = argparse.ArgumentParser(description="Export Ditto's matchup spread card (PNG).")
    ap.add_argument("--model", default=None, help='Model label, e.g. "Ditto 5", or "all" for All Arceus. Default: the live model.')
    ap.add_argument("--theme", choices=["dark", "light"], default="dark")
    ap.add_argument("--all-archetypes", action="store_true", help="Show every archetype instead of grouping 1-game decks into 'Other'.")
    ap.add_argument("--aspect", choices=["auto", "16:9"], default="auto", help="auto = height fits content; 16:9 = 1600x900 card.")
    ap.add_argument("--out", default="matchup_spread.png", help="Output PNG path.")
    ap.add_argument("--url", default=DEFAULT_URL, help="Spread page URL (override for a local preview server).")
    ap.add_argument("--timeout", type=int, default=45, help="Seconds to wait for data, fonts and sprites.")
    a = ap.parse_args()

    url = build_url(a.url, a.model, a.theme, not a.all_archetypes, a.aspect)
    try:
        import playwright  # noqa: F401  # type: ignore
        engine = "playwright"
    except ImportError:
        engine = "headless-browser"

    try:
        data, model = (via_playwright if engine == "playwright" else via_headless_browser)(url, a.timeout)
    except Exception as e:  # noqa: BLE001
        print(f"export failed ({engine}): {e}", file=sys.stderr)
        return 1
    if not data.startswith(PNG_PREFIX):
        print(f"export failed: page reported {data[:200]!r}", file=sys.stderr)
        return 1

    want = a.model.lower() if a.model else None
    if want and model and want not in ("all", "all arceus") and model.lower() != want:
        print(f"model {a.model!r} has no clean Arceus games (page fell back to {model!r}); nothing written", file=sys.stderr)
        return 2

    png = base64.b64decode(data[len(PNG_PREFIX):])
    out = Path(a.out).expanduser().resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(png)
    w, h = png_size(png)
    print(f"wrote {out} ({w}x{h}, {len(png):,} bytes) model={model} theme={a.theme} via {engine}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
