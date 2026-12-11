# ditto-supporting

non-training supporting tooling split out of the main `ditto` (`ptcg_rl`) repo so the training repo stays pure from-scratch self-play. nested here as `D:\Projects\ditto\ditto-supporting` and gitignored in the parent.

## scope

dashboards, publishing/telemetry tools, matchup simulation, and the ranked auto-repair watcher. nothing in here trains a model or touches gpu compute directly.

it tracks the same `D:\Projects\ditto` working tree (`runs/`, `.cache/`, `live/`) read-only for telemetry, and reuses the parent repo's `.venv` for its interpreter.

## layout

```
tools/                     publishing + launch helpers
  _ditto_root.py           locates the parent ditto root and wires sys.path
  publish_ditto6.py        builds ditto6.json telemetry
  publish_all.py           unified gist publisher
  publish_nightly.py       nightly.json feed
  ranked_autorepair_watcher.py
  watch_mirror.py          local mirror viewer + replay formatting helpers
  export_static_replays.py sanitized static replay exporter
  export_matchup_card.py   headless-browser spread-card png
  launch_live_hud.ps1      local live hud launcher
  Launch-Ditto-Companion.cmd
tests/                     cpu-only tests
  test_matchup_lab.py      matchup lab, container, and prizeline parity tests
  test_publish_tick2.py
  test_publish_per_opponent.py
  test_supporting_invariants.py
dashboard/                 legacy tracker + ditto6-3d visuals
dashboard-ranked/          ranked live dashboard
dashboard-v6/              v6 dashboard (built `public/` is gitignored)
matchup_lab/               standalone deck parsing, ORT inference, API, and Docker deployment
archive/                   retired legacy scripts moved out of ditto
```

## ditto_root

the tools need the parent ditto repo (for `runs/`, `.cache/`, `live/`, `ptcg_rl/`).

`tools/_ditto_root.py` resolves it:

- `resolve_ditto_root()` returns `$DITTO_ROOT` when set, else `parents[2]` (the default nested layout `ditto/ditto-supporting/tools`).
- `ensure_import_paths()` puts both this repo and the ditto root on `sys.path` and returns the ditto root. every moved tool calls it at import time.

if you move this repo out of `ditto/`, set `DITTO_ROOT` to the ditto checkout.

## tests

cpu only. never point them at the gpu.

```
# from this repo, using the parent venv
D:\Projects\ditto\.venv\Scripts\python.exe -m unittest discover -s tests -v
```

pass `CUDA_VISIBLE_DEVICES=-1` to be explicit:

```
$env:CUDA_VISIBLE_DEVICES=-1; D:\Projects\ditto\.venv\Scripts\python.exe -m unittest discover -s tests -v
```

## notes

- `dashboard-v6/public/`, `.vercel/`, `node_modules/`, and `*.log` are gitignored; the local `.vercel/project.json` stays on disk only.
- no github remote is configured here in phase 1.
