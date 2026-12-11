"""Matchup Lab HTTP API (stdlib only).

    .venv\\Scripts\\python.exe -m matchup_lab.server --port 8771 --device cpu
    python -m matchup_lab.server --host 0.0.0.0 --port 7860 --onnx /tmp/models/model.onnx \\
        --replay-backend auto --spread-backend prizeline --passphrase "$MATCHUP_LAB_PASSPHRASE"

GET  /api/health          model, device, engines, catalog size, queue state, auth_required (always public)
GET  /api/presets         featured pool decks as editable PTCGL text
GET  /api/cards           every simulator-supported card
POST /api/validate-deck   {decklist} or {deck0, deck1}
POST /api/simulate        {deck0, deck1, deck0Name?, deck1Name?, seed?, mode?, n_games?, include_replay?}

Friend passphrase (`--passphrase` / `$MATCHUP_LAB_PASSPHRASE`): when non-empty, every route but
`/api/health` and CORS preflights needs header `X-Lab-Passphrase` (compared trimmed, UTF-8, with
`hmac.compare_digest`); otherwise HTTP 401. `/api/simulate` is also rate limited per client IP
(`--rate-limit N` per `--rate-window` seconds; first `X-Forwarded-For` hop, else the socket peer;
0 disables) with HTTP 429 + `Retry-After`. The first XFF hop is client-supplied, so the limit is
a politeness guard for friends behind the passphrase, not an abuse control.

`--device` defaults to cpu: a server holding a CUDA context counts as a busy python.exe to
`scripts/gpu_lock.py`, so `acquire_gpu_lock` callers (training runs) would wait on it.
"""
from __future__ import annotations

import argparse
import collections
import hmac
import json
import math
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urlsplit

from .deck_parser import DEFAULT_POOL, DeckCatalog, load_presets, parse_and_validate_deck

MAX_BODY_BYTES = 64 * 1024
MAX_INFLIGHT = 2  # simulations running + waiting; more get HTTP 503
DEFAULT_GAMES = 8
MAX_GAMES = 64
MAX_GAMES_WITH_PASSPHRASE = 16
DEFAULT_RATE_LIMIT = 12
DEFAULT_RATE_WINDOW_S = 600.0
MAX_TRACKED_CLIENTS = 10_000
PASSPHRASE_HEADER = "X-Lab-Passphrase"
PUBLIC_ROUTES = frozenset({"/api/health"})


class HttpError(Exception):
    def __init__(self, status: int, payload: dict[str, Any], headers: dict[str, str] | None = None) -> None:
        super().__init__(payload.get("error", ""))
        self.status = status
        self.payload = payload
        self.headers = headers or {}


class RateLimiter:
    """Sliding window: at most `limit` events per `window_s` seconds per key (`limit <= 0` disables)."""

    def __init__(self, limit: int, window_s: float = DEFAULT_RATE_WINDOW_S, *, clock: Callable[[], float] = time.monotonic,
                 max_keys: int = MAX_TRACKED_CLIENTS) -> None:
        self.limit = int(limit)
        self.window_s = float(window_s)
        self._clock = clock
        self._max_keys = int(max_keys)
        self._hits: dict[str, collections.deque[float]] = {}
        self._lock = threading.Lock()

    @property
    def enabled(self) -> bool:
        return self.limit > 0 and self.window_s > 0

    def hit(self, key: str) -> int | None:
        """Record one event for `key`; None when allowed, else whole seconds until a slot frees."""
        if not self.enabled:
            return None
        now = self._clock()
        with self._lock:
            q = self._hits.get(key)
            if q is None:
                if len(self._hits) >= self._max_keys:
                    self._prune(now)
                q = self._hits[key] = collections.deque()
            while q and q[0] <= now - self.window_s:
                q.popleft()
            if len(q) >= self.limit:
                return max(1, math.ceil(q[0] + self.window_s - now))
            q.append(now)
            return None

    def _prune(self, now: float) -> None:
        for k in [k for k, q in self._hits.items() if not q or q[-1] <= now - self.window_s]:
            del self._hits[k]
        while len(self._hits) >= self._max_keys:  # still full: forget the stalest client
            del self._hits[min(self._hits, key=lambda k: self._hits[k][-1])]


def _norm_pass(value: str | bytes | None) -> bytes:
    if value is None:
        return b""
    if isinstance(value, bytes):
        value = value.decode("utf-8", errors="replace")
    return value.strip().encode("utf-8")


class LabApp:
    """Request logic, independent of the socket layer (the runner loads lazily on first use)."""

    def __init__(self, runner_factory: Callable[[], Any], *, pool_path: str | Path = DEFAULT_POOL,
                 catalog: DeckCatalog | None = None, max_inflight: int = MAX_INFLIGHT, max_games: int | None = None,
                 passphrase: str | None = None, rate_limit: int = DEFAULT_RATE_LIMIT,
                 rate_window_s: float = DEFAULT_RATE_WINDOW_S) -> None:
        self.catalog = catalog or DeckCatalog.load()
        self.presets = load_presets(pool_path, self.catalog)
        self._factory = runner_factory
        self._runner = None
        self._runner_lock = threading.Lock()
        self._slots = threading.BoundedSemaphore(max_inflight)
        self._state = threading.Lock()
        self.inflight = 0
        self._passphrase = _norm_pass(passphrase)
        self.max_games = int(max_games if max_games is not None else (MAX_GAMES_WITH_PASSPHRASE if self._passphrase else MAX_GAMES))
        self.limiter = RateLimiter(rate_limit, rate_window_s)

    @property
    def auth_required(self) -> bool:
        return bool(self._passphrase)

    @property
    def runner(self) -> Any:
        if self._runner is None:
            with self._runner_lock:
                if self._runner is None:
                    self._runner = self._factory()
        return self._runner

    # ------------------------------------------------------------------ guards
    def check_auth(self, header_value: str | None) -> None:
        if not self._passphrase:
            return
        if not hmac.compare_digest(_norm_pass(header_value), self._passphrase):
            raise HttpError(401, {"ok": False, "error": "invalid or missing passphrase", "auth_required": True})

    def check_rate(self, client: str) -> None:
        wait = self.limiter.hit(client)
        if wait is not None:
            raise HttpError(429, {"ok": False, "error": f"rate limit exceeded; retry in {wait}s",
                                  "retry_after_s": wait, "retry_after": wait},
                            headers={"Retry-After": str(wait)})

    # ------------------------------------------------------------------ routes
    def health(self, passphrase_header: str | None = None) -> dict[str, Any]:
        runner = self.runner
        info = runner.info()
        busy = runner.lock.locked()
        authed = (not self._passphrase) or hmac.compare_digest(_norm_pass(passphrase_header), self._passphrase)
        return {"ok": True, **info, "supported_cards": len(self.catalog), "busy": busy,
                "queue_depth": max(0, self.inflight - int(busy)), "max_inflight": MAX_INFLIGHT,
                "max_games": self.max_games, "auth_required": self.auth_required, "authenticated": authed,
                "rate_limit": ({"max": self.limiter.limit, "window_s": self.limiter.window_s}
                               if self.limiter.enabled else None)}

    def presets_payload(self) -> dict[str, Any]:
        return {"presets": [{k: p[k] for k in ("id", "name", "family", "decklist", "card_count")} for p in self.presets]}

    def cards_payload(self) -> dict[str, Any]:
        cards = self.catalog.cards()
        return {"count": len(cards), "cards": cards}

    def validate(self, body: dict[str, Any]) -> dict[str, Any]:
        if "decklist" in body:
            v = self._validate_text(body["decklist"], "decklist")
            return {"ok": True, **v, "validation": v}
        if "deck0" in body or "deck1" in body:
            v0 = self._validate_text(body.get("deck0"), "deck0")
            v1 = self._validate_text(body.get("deck1"), "deck1")
            return {"ok": True, "deck0": v0, "deck1": v1, "valid": v0["valid"] and v1["valid"]}
        raise HttpError(400, {"ok": False, "error": "send {decklist} or {deck0, deck1}"})

    def _validate_text(self, text: Any, field: str) -> dict[str, Any]:
        if not isinstance(text, str):
            raise HttpError(400, {"ok": False, "error": f"{field} must be a decklist string"})
        v = parse_and_validate_deck(text, self.catalog)
        return {k: v[k] for k in ("valid", "total_cards", "counts", "card_ids", "cards", "errors", "warnings")}

    def simulate(self, body: dict[str, Any]) -> dict[str, Any]:
        v0 = self._validate_text(body.get("deck0"), "deck0")
        v1 = self._validate_text(body.get("deck1"), "deck1")
        if not (v0["valid"] and v1["valid"]):
            raise HttpError(400, {"ok": False, "error": "invalid deck", "deck0_validation": v0, "deck1_validation": v1})
        mode = str(body.get("mode") or "greedy")
        if mode not in ("greedy", "sample"):
            raise HttpError(400, {"ok": False, "error": "mode must be 'greedy' or 'sample'"})
        try:
            n_games = int(body.get("n_games", min(DEFAULT_GAMES, self.max_games)))
            seed = None if body.get("seed") in (None, "") else int(body["seed"])
        except (TypeError, ValueError):
            raise HttpError(400, {"ok": False, "error": "n_games and seed must be integers"}) from None
        if n_games not in (0, 1) and (n_games < 2 or n_games % 2 or n_games > self.max_games):
            raise HttpError(400, {"ok": False, "error": f"n_games must be 0, 1, or even in [2, {self.max_games}]"})
        run_spread = n_games >= 2
        runner = self.runner
        want_replay = bool(body.get("include_replay", True))
        replay_engine = getattr(runner, "replay_backend", "fastenc")
        include_replay = want_replay and replay_engine is not None
        replay_note = None if include_replay or not want_replay else (getattr(runner, "replay_reason", None) or "replays unavailable")
        if not run_spread and not include_replay:
            msg = (f"replays are unavailable on this engine ({replay_note}); ask for n_games >= 2" if replay_note
                   else "nothing to do: n_games<2 and include_replay=false")
            raise HttpError(400, {"ok": False, "error": msg})
        name0 = str(body.get("deck0Name") or "Deck A")[:80]
        name1 = str(body.get("deck1Name") or "Deck B")[:80]

        for field, v in (("deck0", v0), ("deck1", v1)):
            for engine, needed, check in (("spread", run_spread, getattr(runner, "unsupported_for_spread", None)),
                                          ("replay", include_replay, getattr(runner, "unsupported_for_replay", None))):
                bad = check(v["card_ids"]) if needed and check is not None else None
                if bad is not None:
                    raise HttpError(400, {"ok": False, "error": f"{field}: card id {bad} is not loadable by the {engine} engine",
                                          "deck0_validation": v0, "deck1_validation": v1})

        if not self._slots.acquire(blocking=False):
            raise HttpError(503, {"ok": False, "error": "simulator busy; retry shortly", "max_inflight": MAX_INFLIGHT},
                            headers={"Retry-After": "10"})
        with self._state:
            self.inflight += 1
        try:
            t0 = time.perf_counter()
            if seed is None:
                seed = runner._seed(None)
            replay = (runner.play_replay(v0["card_ids"], v1["card_ids"], deck0_name=name0, deck1_name=name1,
                                         seed=seed, mode=mode) if include_replay else None)
            spread = (runner.run_spread(v0["card_ids"], v1["card_ids"], n_games=n_games, base_seed=seed, mode=mode)
                      if run_spread else None)
            info = runner.info()
            out = {"ok": True, "tag": "simulation", "model": info["model"], "device": info["device"],
                   "engines": info["engines"], "mode": mode, "seed": seed, "wall_s": round(time.perf_counter() - t0, 2),
                   "deck0_validation": v0, "deck1_validation": v1, "replay": replay, "spread": spread}
            if replay_note:
                out["replay_unavailable"] = replay_note
            return out
        except ValueError as exc:
            raise HttpError(400, {"ok": False, "error": str(exc)}) from None
        finally:
            with self._state:
                self.inflight -= 1
            self._slots.release()


def client_ip(headers: Any, peer: str) -> str:
    """First `X-Forwarded-For` hop (the site proxy sets it), else the socket peer."""
    xff = headers.get("X-Forwarded-For") if headers is not None else None
    if xff:
        first = str(xff).split(",")[0].strip()
        if first:
            return first[:64]
    return str(peer)


def make_handler(app: LabApp) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        server_version = "MatchupLab/1"

        def log_message(self, fmt: str, *args: Any) -> None:  # quiet; errors go in responses
            pass

        def _cors(self) -> None:
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", f"Content-Type, {PASSPHRASE_HEADER}")
            self.send_header("Access-Control-Expose-Headers", "Retry-After")
            self.send_header("Access-Control-Allow-Private-Network", "true")
            self.send_header("Access-Control-Max-Age", "600")

        def _send(self, status: int, payload: dict[str, Any], headers: dict[str, str] | None = None) -> None:
            body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            for k, v in (headers or {}).items():
                self.send_header(k, v)
            self._cors()
            self.end_headers()
            self.wfile.write(body)

        def _body(self) -> dict[str, Any]:
            try:
                n = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                raise HttpError(400, {"ok": False, "error": "bad Content-Length"}) from None
            if n > MAX_BODY_BYTES:
                if n <= 16 * MAX_BODY_BYTES:  # drain so the client reads the 413 instead of a reset
                    self.rfile.read(n)
                self.close_connection = True
                raise HttpError(413, {"ok": False, "error": f"request body over {MAX_BODY_BYTES} bytes"})
            raw = self.rfile.read(n) if n > 0 else b""
            try:
                data = json.loads(raw.decode("utf-8") or "{}")
            except (UnicodeDecodeError, json.JSONDecodeError):
                raise HttpError(400, {"ok": False, "error": "body must be JSON"}) from None
            if not isinstance(data, dict):
                raise HttpError(400, {"ok": False, "error": "body must be a JSON object"})
            return data

        def _drain(self) -> None:
            """Read (and drop) a small rejected body so keep-alive clients see the error, not a reset."""
            try:
                n = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                n = 0
            if 0 < n <= 16 * MAX_BODY_BYTES:
                self.rfile.read(n)
            elif n:
                self.close_connection = True

        def _dispatch(self, routes: dict[str, Callable[[], dict[str, Any]]]) -> None:
            path = urlsplit(self.path).path.rstrip("/") or "/"
            fn = routes.get(path)
            try:
                if fn is None:
                    raise HttpError(404, {"ok": False, "error": f"no route {path}"})
                if path not in PUBLIC_ROUTES:
                    try:
                        app.check_auth(self.headers.get(PASSPHRASE_HEADER))
                        if path == "/api/simulate":
                            app.check_rate(client_ip(self.headers, self.client_address[0]))
                    except HttpError:
                        if self.command == "POST":
                            self._drain()
                        raise
                self._send(200, fn())
            except HttpError as exc:
                self._send(exc.status, exc.payload, exc.headers)
            except Exception as exc:  # noqa: BLE001 - report, never crash the server thread
                self._send(500, {"ok": False, "error": f"{type(exc).__name__}: {exc}"[:400]})

        def do_OPTIONS(self) -> None:
            self.send_response(204)
            self._cors()
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self) -> None:
            self._dispatch({"/api/health": lambda: app.health(self.headers.get(PASSPHRASE_HEADER)),
                            "/api/presets": app.presets_payload, "/api/cards": app.cards_payload})

        def do_POST(self) -> None:
            self._dispatch({"/api/validate-deck": lambda: app.validate(self._body()),
                            "/api/simulate": lambda: app.simulate(self._body())})

    return Handler


def build_server(app: LabApp, host: str = "127.0.0.1", port: int = 8771) -> ThreadingHTTPServer:
    srv = ThreadingHTTPServer((host, port), make_handler(app))
    srv.daemon_threads = True
    return srv


def _env_int(name: str, default: int | None) -> int | None:
    raw = os.environ.get(name, "").strip()
    return int(raw) if raw else default


def build_arg_parser() -> argparse.ArgumentParser:
    env = os.environ.get
    ap = argparse.ArgumentParser(description="Ditto 6 Matchup Lab API")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=_env_int("PORT", 8771))
    ap.add_argument("--device", choices=("auto", "cpu", "cuda"), default="cpu")
    ap.add_argument("--ckpt", default=None, help="checkpoint (default: $MATCHUP_LAB_CKPT, else newest promoted)")
    ap.add_argument("--onnx", default=env("MATCHUP_LAB_ONNX") or None,
                    help="ONNX model from matchup_lab.export_onnx (default $MATCHUP_LAB_ONNX); replaces --ckpt and PyTorch")
    ap.add_argument("--pool", default=str(DEFAULT_POOL))
    ap.add_argument("--spread-backend", choices=("auto", "fastenc", "prizeline"), default="auto")
    ap.add_argument("--replay-backend", choices=("auto", "fastenc", "prizeline", "none"),
                    default=env("MATCHUP_LAB_REPLAY_BACKEND") or "auto")
    ap.add_argument("--prizeline-lib", "--prizeline-dll", dest="prizeline_lib", default=env("MATCHUP_LAB_PRIZELINE_DLL") or None)
    ap.add_argument("--prizeline-card-map", default=env("MATCHUP_LAB_PRIZELINE_CARD_MAP") or None)
    ap.add_argument("--prizeline-schema", default=env("MATCHUP_LAB_PRIZELINE_SCHEMA") or None)
    ap.add_argument("--threads", type=int, default=_env_int("MATCHUP_LAB_THREADS", None), help="engine threads per game pool")
    ap.add_argument("--torch-threads", type=int, default=None)
    ap.add_argument("--ort-threads", type=int, default=_env_int("MATCHUP_LAB_ORT_THREADS", None))
    ap.add_argument("--max-games", type=int, default=_env_int("MATCHUP_LAB_MAX_GAMES", None),
                    help=f"largest n_games (default {MAX_GAMES_WITH_PASSPHRASE} with a passphrase, else {MAX_GAMES})")
    ap.add_argument("--passphrase", default=env("MATCHUP_LAB_PASSPHRASE") or None,
                    help="friend passphrase for X-Lab-Passphrase (default $MATCHUP_LAB_PASSPHRASE; empty = open)")
    ap.add_argument("--rate-limit", type=int, default=_env_int("MATCHUP_LAB_RATE_LIMIT", DEFAULT_RATE_LIMIT),
                    help="simulate calls per client IP per window (0 disables)")
    ap.add_argument("--rate-window", type=float, default=float(env("MATCHUP_LAB_RATE_WINDOW") or DEFAULT_RATE_WINDOW_S))
    return ap


def main(argv: list[str] | None = None) -> None:
    args = build_arg_parser().parse_args(argv)
    from .runner import MatchupLabRunner

    def factory() -> Any:
        return MatchupLabRunner(args.ckpt, device=args.device, pool_path=args.pool, spread_backend=args.spread_backend,
                                replay_backend=args.replay_backend, onnx_path=args.onnx, prizeline_dll=args.prizeline_lib,
                                prizeline_card_map=args.prizeline_card_map, prizeline_schema=args.prizeline_schema,
                                threads=args.threads, torch_threads=args.torch_threads, ort_threads=args.ort_threads)

    app = LabApp(factory, pool_path=args.pool, max_games=args.max_games, passphrase=args.passphrase,
                 rate_limit=args.rate_limit, rate_window_s=args.rate_window)
    info = app.health()  # load the model before accepting traffic
    srv = build_server(app, args.host, args.port)
    print(f"[matchup-lab] http://{args.host}:{args.port} | {info['model']['label']} | {info['device']} "
          f"({info['device_reason']}) | {info['backend']} | {info['supported_cards']} cards | "
          f"auth {'on' if app.auth_required else 'off'} | max_games {app.max_games} | "
          f"rate {args.rate_limit}/{args.rate_window:g}s", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()


if __name__ == "__main__":
    main()
