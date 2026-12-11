"""PTCGL / Limitless decklist parsing against the simulator's supported-card catalog.

The catalog is the prizeline card map (`.cache/prizeline_card_map_cb5160f.json`): every entry
is a fastenc ext ID (the deck integer both engines consume) with its PTCGL set code, collector
number and card-table metadata, plus the registry's printing -> definition table. A pasted line
resolves in this order:

  1. exact `(set, number)` of an engine entry                       -> "ok"
  2. another printing of the same card, known to the engine registry
     or to the TCG Live client (`live-card-map.json`)                 -> "reprint"
  3. basic Energy of a known type (any printing / alias spelling)    -> "reprint" (or "ok")
  4. name match onto exactly one mechanical card (one registry
     definition among the engine entries carrying that name)         -> "reprint" + warning
  5. anything else, including a name shared by mechanically
     different engine cards                                          -> "unsupported" + suggestions
"""
from __future__ import annotations

import difflib
import json
import os
import re
import unicodedata
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable, Mapping

from ._paths import SUPPORTING_ROOT, ensure_ditto_on_syspath, resolve_ditto_root

ROOT = resolve_ditto_root()
SUPPORTING_ROOT = SUPPORTING_ROOT
ensure_ditto_on_syspath()
# Every default can be moved by env (the Linux container keeps its data under /app/data and has
# no `.local_engine`): `$MATCHUP_LAB_POOL`, `$MATCHUP_LAB_LIVE_CARD_MAP`, `$MATCHUP_LAB_CARD_MAP`
# (else `$MATCHUP_LAB_PRIZELINE_CARD_MAP`). A missing live card map only drops alias printings.
DEFAULT_POOL = Path(os.environ.get("MATCHUP_LAB_POOL", "").strip() or ROOT / "runs" / "pools" / "opponent-pool-v3-hammers.json")
DEFAULT_LIVE_CARD_MAP = Path(os.environ.get("MATCHUP_LAB_LIVE_CARD_MAP", "").strip()
                             or ROOT / ".local_engine" / "ditto-me6-v3" / "live-card-map.json")
CARD_MAP_CANDIDATES = (
    ROOT / ".cache" / "prizeline_card_map_cb5160f.json",
    ROOT / ".cache" / "prizeline_card_map.json",
)

MAX_DECK_TEXT_CHARS = 20_000
MAX_DECK_LINES = 200
DECK_SIZE = 60
MAX_COPIES = 4

SUPERTYPES = {0: "pokemon", 1: "trainer", 2: "energy"}
TRAINER_KINDS = {1: "item", 2: "supporter", 3: "tool", 4: "stadium"}
SECTION_SUPERTYPE = {"pokemon": "pokemon", "trainer": "trainer", "energy": "energy"}

BASIC_ENERGY_TYPES = ("grass", "fire", "water", "lightning", "psychic", "fighting", "darkness", "metal")
ENERGY_LETTERS = {"g": "grass", "r": "fire", "w": "water", "l": "lightning", "p": "psychic",
                  "f": "fighting", "d": "darkness", "m": "metal"}
ENERGY_WORDS = {**{t: t for t in BASIC_ENERGY_TYPES}, "dark": "darkness", "electric": "lightning"}

# PTCGL promo spellings -> the set codes the engine registry uses.
SET_ALIASES = {"PR-SV": "SVP", "PR-SW": "SWSHP", "PR-ME": "MEP", "SVPEN": "SVP", "SVPR": "SVP"}

FEATURED_PRESETS = (
    ("nice-2026-tord-dragapult-30520", "Tord Dragapult"),
    ("worlds-2026-hedrick-hammerpult", "Hedrick Hammerpult"),
    ("live-2026-hammers", "Dragapult Hammers (live)"),
    ("nice-2026-rutowicz-dragapult-dusknoir-30539", "Dragapult Dusknoir"),
    ("lucario-cyrus-rcc47", "Mega Lucario Hariyama"),
    ("rocket-mewtwo-ex", "Rocket's Mewtwo ex"),
    ("grimmsnarl-froslass", "Grimmsnarl Froslass"),
    ("ns-zoroark", "N's Zoroark"),
    ("mega-absol-box-30925", "Mega Absol Box"),
)

_HEADER = re.compile(
    r"^(?P<sec>pokemon|trainers?|energy|energies|total cards?|total)\b\s*[:\-(]?\s*(?P<n>\d+)?\s*\)?\s*$"
)
_QTY = re.compile(r"^(?P<qty>\d{1,3})\s*[xX]?\s+(?P<body>\S.*)$")
_SUFFIX = re.compile(r"\s+(?:\(?(?:PH|RH|ph|rh|Ph|Rh)\)?|\*+)$")
_PRINTING = re.compile(
    r"^(?P<name>.+?)\s+(?P<set>[A-Z0-9]{2,6}(?:-[A-Z0-9]{1,4})?|Energy)\s+(?P<num>[A-Za-z]{0,4}\d{1,4}[A-Za-z]?)$"
)
_BASIC_ENERGY = re.compile(r"^(?:basic\s+)?(?:\{(?P<letter>[a-z])\}|(?P<word>[a-z]+))\s+energy$")


def norm_name(name: str | None) -> str:
    """Case, accent, apostrophe and whitespace insensitive card-name key."""
    s = unicodedata.normalize("NFKD", name or "")
    s = "".join(c for c in s if not unicodedata.combining(c))
    s = re.sub(r"[‘’ʼ`´]", "'", s)
    s = re.sub(r"[‐-―]", "-", s)
    return re.sub(r"\s+", " ", s).strip().lower()


def norm_number(num: str | None) -> str | None:
    if num is None:
        return None
    s = str(num).strip()
    m = re.match(r"^([A-Za-z]*)0*(\d+)([A-Za-z]?)$", s)
    return f"{m.group(1).upper()}{m.group(2)}{m.group(3).lower()}" if m else s.upper()


def norm_set(code: str | None) -> str | None:
    if code is None:
        return None
    c = code.strip().upper()
    return SET_ALIASES.get(c, c)


def basic_energy_type(name: str) -> str | None:
    """`'psychic'` for `Basic {P} Energy`, `Basic Psychic Energy`, `Psychic Energy`, ... else None."""
    m = _BASIC_ENERGY.match(norm_name(name))
    if not m:
        return None
    if m.group("letter"):
        return ENERGY_LETTERS.get(m.group("letter"))
    return ENERGY_WORDS.get(m.group("word"))


@dataclass(frozen=True)
class CardEntry:
    id: int
    name: str
    set: str | None
    number: str | None
    supertype: str
    trainer_kind: str | None
    ace_spec: bool
    basic_energy: str | None
    mechanics: Any  # registry definition (or metadata fingerprint) shared by identical cards

    @property
    def printing(self) -> str:
        return f"{self.set} {self.number}" if self.set and self.number else "(no printing)"

    @property
    def display(self) -> str:
        return f"{self.name} {self.printing}" if self.set and self.number else self.name

    def public(self) -> dict[str, Any]:
        return {"id": self.id, "name": self.name, "set": self.set, "number": self.number,
                "supertype": self.supertype}


@dataclass
class DeckCatalog:
    """Every simulator-supported card plus the printing/name indexes used for resolution."""

    entries: dict[int, CardEntry]
    alias_printings: dict[tuple[str, str], tuple[int, str]] = field(default_factory=dict)
    source: str = ""

    def __post_init__(self) -> None:
        self.by_printing: dict[tuple[str, str], int] = {}
        self.by_name: dict[str, list[int]] = defaultdict(list)
        self.basic_energy: dict[str, int] = {}
        for e in sorted(self.entries.values(), key=lambda c: c.id):
            if e.set and e.number:
                self.by_printing.setdefault((e.set, e.number), e.id)
            self.by_name[norm_name(e.name)].append(e.id)
            if e.basic_energy and e.basic_energy not in self.basic_energy:
                self.basic_energy[e.basic_energy] = e.id
        self._suggest_keys = sorted(self.by_name)

    def __len__(self) -> int:
        return len(self.entries)

    # ------------------------------------------------------------------ loading
    @classmethod
    def load(
        cls,
        card_map: str | Path | Mapping[str, Any] | None = None,
        *,
        live_card_map: str | Path | Mapping[str, Any] | None = DEFAULT_LIVE_CARD_MAP,
        pool: str | Path | Mapping[str, Any] | None = DEFAULT_POOL,
    ) -> "DeckCatalog":
        """Catalog from a prizeline card map (`$MATCHUP_LAB_CARD_MAP`, else `.cache/`)."""
        cm_path: Path | None = None
        if card_map is None:
            env = (os.environ.get("MATCHUP_LAB_CARD_MAP", "").strip()
                   or os.environ.get("MATCHUP_LAB_PRIZELINE_CARD_MAP", "").strip())
            cands = [Path(env)] if env else list(CARD_MAP_CANDIDATES)
            cm_path = next((p for p in cands if p.is_file()), None)
            if cm_path is None:
                raise FileNotFoundError(f"No prizeline card map found (tried {[str(p) for p in cands]})")
            card_map = cm_path
        cm = _read_json(card_map)
        pool_obj = _read_json(pool) if pool is not None and (not isinstance(pool, (str, Path)) or Path(pool).is_file()) else None
        live = (_read_json(live_card_map)
                if live_card_map is not None and (not isinstance(live_card_map, (str, Path)) or Path(live_card_map).is_file())
                else None)

        entries: dict[int, CardEntry] = {}
        for key, raw in cm["cards"].items():
            if raw.get("status", "mapped") != "mapped":
                continue
            meta = raw.get("meta") or {}
            ext = int(raw.get("ext_id", key))
            sup = SUPERTYPES.get(int(meta.get("supertype", -1)), "unknown")
            name = str(raw.get("name") or f"#{ext}")
            mech = ("def", int(raw["registry_def"])) if raw.get("registry_def") is not None else (
                "meta", json.dumps(meta, sort_keys=True), json.dumps(raw.get("attack_ids")))
            entries[ext] = CardEntry(
                id=ext, name=name, set=norm_set(raw.get("set_code")), number=norm_number(raw.get("collector_number")),
                supertype=sup,
                trainer_kind=TRAINER_KINDS.get(int(meta.get("trainer_kind", 0))) if sup == "trainer" else None,
                ace_spec=bool(meta.get("ace_spec", 0)),
                basic_energy=basic_energy_type(name) if sup == "energy" else None,
                mechanics=mech,
            )

        aliases: dict[tuple[str, str], tuple[int, str]] = {}
        exact = {(e.set, e.number) for e in entries.values() if e.set and e.number}

        def add_alias(set_code: str | None, number: str | None, ext: int, why: str) -> None:
            key = (norm_set(set_code), norm_number(number))
            if key[0] and key[1] and key not in exact and key not in aliases and ext in entries:
                aliases[key] = (ext, why)

        # (a) registry: printing -> definition held by an engine entry (mechanically identical).
        by_def: dict[int, list[int]] = defaultdict(list)
        for e in entries.values():
            if e.mechanics[0] == "def":
                by_def[e.mechanics[1]].append(e.id)
        for printing, definition in (cm.get("registry_def_by_printing") or {}).items():
            holders = sorted(by_def.get(int(definition), []))
            if holders and "-" in printing:
                s, n = printing.rsplit("-", 1)
                add_alias(s, n, holders[0], "engine registry resolves it to the same card definition")
        for key, raw in cm["cards"].items():
            for printing in raw.get("registry_printings") or []:
                if "-" in printing:
                    s, n = printing.rsplit("-", 1)
                    add_alias(s, n, int(raw.get("ext_id", key)), "engine registry lists it as a printing of this card")

        # (b) TCG Live client: printings it assigns to the same ext ID.
        if live is not None:
            for (s, n), ext in _live_printings(live, cm, pool_obj).items():
                add_alias(s, n, ext, "TCG Live assigns this printing the same card ID")

        return cls(entries=entries, alias_printings=aliases, source=str(cm_path or "card_map"))

    # ------------------------------------------------------------------ queries
    def cards(self) -> list[dict[str, Any]]:
        return [e.public() for e in sorted(self.entries.values(), key=lambda c: (c.supertype, c.name, c.id))]

    def suggestions(self, name: str, n: int = 3) -> list[str]:
        key = norm_name(name)
        hits = difflib.get_close_matches(key, self._suggest_keys, n=n, cutoff=0.55)
        if len(hits) < n:
            hits += [k for k in self._suggest_keys if key and key in k and k not in hits][: n - len(hits)]
        out = []
        for h in hits[:n]:
            out.append(self.entries[min(self.by_name[h])].display)
        return out

    def printings_for(self, name: str) -> list[str]:
        return [self.entries[i].display for i in sorted(self.by_name.get(norm_name(name), []))]

    def deck_text(self, card_ids: Iterable[int]) -> str:
        """PTCGL-style decklist for engine card IDs (exact printings, so it re-parses as `ok`)."""
        counts = Counter(int(c) for c in card_ids)
        sections: dict[str, list[tuple[int, CardEntry]]] = {"pokemon": [], "trainer": [], "energy": []}
        for cid, q in counts.items():
            e = self.entries.get(cid)
            if e is None:
                raise KeyError(f"card id {cid} is not in the catalog")
            sections.setdefault(e.supertype, []).append((q, e))
        order = {"supporter": 0, "item": 1, "tool": 2, "stadium": 3}
        lines: list[str] = []
        for sec, header in (("pokemon", "Pokémon"), ("trainer", "Trainer"), ("energy", "Energy")):
            rows = sections.get(sec, [])
            if not rows:
                continue
            rows.sort(key=lambda r: (order.get(r[1].trainer_kind or "", 9), -r[0], r[1].name, r[1].id)
                      if sec == "trainer" else (-r[0], r[1].name, r[1].id))
            if lines:
                lines.append("")
            lines.append(f"{header}: {sum(q for q, _ in rows)}")
            lines += [f"{q} {e.name} {e.set} {e.number}" if e.set and e.number else f"{q} {e.name}" for q, e in rows]
        lines += ["", f"Total Cards: {sum(counts.values())}"]
        return "\n".join(lines)


def _read_json(src: str | Path | Mapping[str, Any]) -> Any:
    if isinstance(src, Mapping):
        return src
    return json.loads(Path(src).read_text(encoding="utf-8"))


def _live_set_codes(cm: Mapping[str, Any], pool: Mapping[str, Any] | None) -> dict[str, str]:
    """TCG Live set id (`sv6`) -> PTCGL set code (`TWM`), learned from rows that record both."""
    seen: dict[str, set[str]] = defaultdict(set)

    def note(live_source: str | None, set_code: str | None) -> None:
        if not live_source or not set_code:
            return
        base = re.sub(r"_ph\d*$", "", live_source)
        if "_" in base:
            seen[base.rsplit("_", 1)[0]].add(str(set_code).upper())

    for raw in cm["cards"].values():
        if int((raw.get("meta") or {}).get("supertype", -1)) != 2:  # basic Energy IDs span sets
            note(raw.get("live_source"), raw.get("set_code"))
    if pool is not None:
        for deck in [*pool.get("pool", {}).values(), *pool.get("unsupported", [])]:
            for pc in deck.get("printed_cards") or []:
                printing = pc.get("printing") or ""
                if "-" in printing:
                    note(pc.get("live_source"), printing.rsplit("-", 1)[0])
    return {k: next(iter(v)) for k, v in seen.items() if len(v) == 1}


def _live_printings(live: Mapping[str, Any], cm: Mapping[str, Any], pool: Mapping[str, Any] | None) -> dict[tuple[str, str], int]:
    codes = _live_set_codes(cm, pool)
    out: dict[tuple[str, str], int] = {}
    conflicts: set[tuple[str, str]] = set()
    for source, entry in live.items():
        if not isinstance(entry, Mapping) or type(entry.get("id")) is not int:
            continue
        base = re.sub(r"_ph\d*$", "", source)
        if "_" not in base:
            continue
        live_set, number = base.rsplit("_", 1)
        code = codes.get(live_set)
        if not code:
            continue
        key = (code, norm_number(number))
        if key in out and out[key] != entry["id"]:
            conflicts.add(key)
        out.setdefault(key, int(entry["id"]))
    for k in conflicts:
        out.pop(k, None)
    return out


# ---------------------------------------------------------------------- parsing
def _parse_line(raw: str) -> tuple[str, Any]:
    """('blank'|'header'|'card'|'error', payload) for one decklist line."""
    line = raw.replace(" ", " ").strip()
    line = re.sub(r"\s+(#|//).*$", "", line).strip()
    if not line or line.startswith("#") or line.startswith("//"):
        return "blank", None
    line = re.sub(r"^[*\-•]\s+", "", line)
    hm = _HEADER.match(norm_name(line))
    if hm:
        sec = hm.group("sec")
        key = "total" if sec.startswith("total") else ("trainer" if sec.startswith("trainer") else
                                                       "energy" if sec.startswith("energ") else "pokemon")
        return "header", (key, int(hm.group("n")) if hm.group("n") else None)
    qm = _QTY.match(line)
    if not qm:
        return "error", "expected '<count> <card name> [SET NUMBER]'"
    qty = int(qm.group("qty"))
    body = qm.group("body").strip()
    while True:
        stripped = _SUFFIX.sub("", body)
        if stripped == body:
            break
        body = stripped.strip()
    pm = _PRINTING.match(body)
    if pm:
        name, set_code, num = pm.group("name").strip(), pm.group("set"), pm.group("num")
        if set_code.lower() == "energy":
            set_code = "Energy"
        return "card", (qty, name, set_code, num)
    return "card", (qty, body, None, None)


def _resolve(catalog: DeckCatalog, name: str, set_code: str | None, number: str | None) -> dict[str, Any]:
    """Resolution result: status, resolved_id, note, warning, suggestions."""
    s, n = norm_set(set_code) if set_code and set_code != "Energy" else None, norm_number(number)
    energy = basic_energy_type(name)

    if s and n and (s, n) in catalog.by_printing:
        ext = catalog.by_printing[(s, n)]
        e = catalog.entries[ext]
        warn = None
        if norm_name(e.name) != norm_name(name) and not (energy and energy == e.basic_energy):
            warn = f"line names '{name}' but {s} {n} is '{e.name}' in the engine; using the printing"
        return {"status": "ok", "resolved_id": ext, "note": None, "warning": warn}

    if s and n and (s, n) in catalog.alias_printings:
        ext, why = catalog.alias_printings[(s, n)]
        e = catalog.entries[ext]
        if norm_name(e.name) == norm_name(name) or (energy and energy == e.basic_energy):
            note = f"{s} {n} mapped to engine printing {e.display} ({why})"
            return {"status": "reprint", "resolved_id": ext, "note": note,
                    "warning": None if e.basic_energy else note}

    if energy:
        ext = catalog.basic_energy.get(energy)
        if ext is not None:
            e = catalog.entries[ext]
            given = f"{set_code} {number}" if set_code and number else "no printing"
            return {"status": "reprint", "resolved_id": ext,
                    "note": f"basic {energy} Energy ({given}) mapped to engine printing {e.display}",
                    "warning": None}

    ids = catalog.by_name.get(norm_name(name), [])
    groups: dict[Any, list[int]] = defaultdict(list)
    for i in ids:
        groups[catalog.entries[i].mechanics].append(i)
    if len(groups) == 1:
        ext = min(next(iter(groups.values())))
        e = catalog.entries[ext]
        given = f"{s} {n}" if s and n else "no set/number"
        note = f"'{name}' ({given}) is not an engine printing; mapped by name to {e.display}, the only engine card with that name"
        return {"status": "reprint", "resolved_id": ext, "note": note, "warning": note}
    if len(groups) > 1:
        options = catalog.printings_for(name)
        note = (f"'{name}' matches {len(groups)} mechanically different engine cards "
                f"({', '.join(options[:6])}); give the exact set code and number")
        return {"status": "unsupported", "resolved_id": None, "note": note, "warning": None,
                "suggestions": options[:3]}

    return {"status": "unsupported", "resolved_id": None,
            "note": f"'{name}'{f' {s} {n}' if s and n else ''} is not supported by the simulator",
            "warning": None, "suggestions": catalog.suggestions(name)}


def parse_and_validate_deck(text: str, catalog: DeckCatalog) -> dict[str, Any]:
    """Parse a PTCGL / Limitless decklist and validate it as a 60-card simulator deck."""
    errors: list[str] = []
    warnings: list[str] = []
    cards: list[dict[str, Any]] = []
    out = {"valid": False, "total_cards": 0, "counts": {"pokemon": 0, "trainer": 0, "energy": 0},
           "card_ids": [], "cards": cards, "errors": errors, "warnings": warnings}

    if not isinstance(text, str):
        errors.append("decklist must be a string")
        return out
    if len(text) > MAX_DECK_TEXT_CHARS:
        errors.append(f"decklist is longer than {MAX_DECK_TEXT_CHARS} characters")
        return out
    lines = text.splitlines()
    if len(lines) > MAX_DECK_LINES:
        errors.append(f"decklist has more than {MAX_DECK_LINES} lines")
        return out

    section: str | None = None
    declared: dict[str, int] = {}
    by_section: Counter[str] = Counter()
    for lineno, raw in enumerate(lines, start=1):
        kind, payload = _parse_line(raw)
        if kind == "blank":
            continue
        if kind == "header":
            key, n = payload
            if key != "total":
                section = key
            if n is not None:
                declared[key] = n
            continue
        if kind == "error":
            cards.append({"line": lineno, "raw": raw.strip(), "qty": 0, "name": raw.strip(), "set": None,
                          "number": None, "status": "parse_error", "resolved_id": None, "resolved_name": None,
                          "note": payload, "suggestions": []})
            errors.append(f"line {lineno}: could not parse '{raw.strip()}' ({payload})")
            continue
        qty, name, set_code, number = payload
        row = {"line": lineno, "raw": raw.strip(), "qty": qty, "name": name, "set": set_code,
               "number": number, "status": "unsupported", "resolved_id": None, "resolved_name": None,
               "note": None, "suggestions": []}
        if qty <= 0:
            row.update(status="parse_error", note="count must be at least 1")
            errors.append(f"line {lineno}: count must be at least 1")
            cards.append(row)
            continue
        res = _resolve(catalog, name, set_code, number)
        row.update(status=res["status"], resolved_id=res["resolved_id"], note=res["note"],
                   suggestions=res.get("suggestions", []))
        if res["resolved_id"] is not None:
            e = catalog.entries[res["resolved_id"]]
            row["resolved_name"] = e.name
            row["supertype"] = e.supertype
            out["counts"][e.supertype] = out["counts"].get(e.supertype, 0) + qty
            if section and SECTION_SUPERTYPE.get(section) != e.supertype:
                warnings.append(f"line {lineno}: {e.name} is a {e.supertype} card listed under the {section} section")
        else:
            hint = f" (did you mean: {', '.join(row['suggestions'])})" if row["suggestions"] else ""
            errors.append(f"line {lineno}: unsupported card '{row['raw']}'{hint}"
                          if "mechanically different" not in (res["note"] or "")
                          else f"line {lineno}: {res['note']}")
        if res.get("warning"):
            warnings.append(f"line {lineno}: {res['warning']}")
        if section:
            by_section[section] += qty
        out["total_cards"] += qty
        cards.append(row)

    if not cards:
        errors.append("deck is empty")
        return out

    for key, n in declared.items():
        got = out["total_cards"] if key == "total" else by_section.get(key, 0)
        if key != "total" and not by_section:
            continue
        if got != n:
            warnings.append(f"{'Total Cards' if key == 'total' else key.capitalize()} header says {n} but the lines add up to {got}")

    if out["total_cards"] != DECK_SIZE:
        errors.append(f"deck has {out['total_cards']} cards; it must have exactly {DECK_SIZE}")

    by_card: Counter[str] = Counter()
    label: dict[str, str] = {}
    ace = 0
    for row in cards:
        if row["status"] == "parse_error":
            continue
        rid = row["resolved_id"]
        e = catalog.entries.get(rid) if rid is not None else None
        if e is not None and e.basic_energy:
            continue
        if e is None and basic_energy_type(row["name"]):
            continue
        key = norm_name(e.name if e is not None else row["name"])
        by_card[key] += row["qty"]
        label[key] = e.name if e is not None else row["name"]
        if e is not None and e.ace_spec:
            ace += row["qty"]
    for key, n in sorted(by_card.items()):
        if n > MAX_COPIES:
            errors.append(f"{n} copies of {label[key]}; at most {MAX_COPIES} copies of a card other than basic Energy")
    if ace > 1:
        warnings.append(f"{ace} ACE SPEC cards; a legal deck has at most 1")

    mapped_names: dict[str, set[int]] = defaultdict(set)
    for row in cards:
        if row["status"] == "reprint" and row["resolved_id"] is not None and catalog.entries[row["resolved_id"]].supertype == "pokemon":
            mapped_names[norm_name(row["resolved_name"])].add(row["line"])
    for row in cards:
        if row.get("supertype") == "pokemon" and row["status"] == "ok":
            key = norm_name(row["resolved_name"])
            if key in mapped_names:
                warnings.append(f"{row['resolved_name']} appears both by exact printing (line {row['line']}) and "
                                f"mapped by name (line(s) {sorted(mapped_names[key])}); check they are the same card")
                mapped_names.pop(key)

    if not errors:
        ids: list[int] = []
        for row in cards:
            ids += [int(row["resolved_id"])] * int(row["qty"])
        out["card_ids"] = sorted(ids)
        out["valid"] = len(out["card_ids"]) == DECK_SIZE
    return out


def load_presets(pool_path: str | Path | Mapping[str, Any], catalog: DeckCatalog,
                 *, featured: Iterable[tuple[str, str]] = FEATURED_PRESETS, include_all: bool = False) -> list[dict[str, Any]]:
    """Pool decks as editable PTCGL text: `[{id, name, family, decklist, card_count, card_ids}]`."""
    pool = _read_json(pool_path)
    decks = pool["pool"]
    chosen = [(k, label) for k, label in featured if k in decks]
    if include_all:
        seen = {k for k, _ in chosen}
        chosen += [(k, k) for k in decks if k not in seen]
    out = []
    for key, label in chosen:
        ids = [int(c) for c in decks[key]["cards"]]
        if any(c not in catalog.entries for c in ids):
            continue
        out.append({"id": key, "name": label, "family": str(decks[key].get("family", key)),
                    "decklist": catalog.deck_text(ids), "card_count": len(ids), "card_ids": sorted(ids)})
    return out
