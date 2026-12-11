"""numpy-only ctypes driver for the prizeline FFI pool: no torch, no fastenc, no agent-lab.

It mirrors `ptcg_rl.prizeline_env` (`PrizelineRuntime` + `_NativePool` + `PrizelineGames` +
`unpack_tensors`) for the one configuration the Matchup Lab uses: a single lane group, the
`ditto_compat` action adapter and the live mask served in Rust (`served_live_masked`). The
batch dict it returns has the same keys, shapes and values as `unpack_tensors(...)` on CPU,
as numpy (`int64` / `float32` wide dtypes); `tests/test_matchup_lab.py` checks that equality
against `ptcg_rl.prizeline_env` over a whole game.

What it needs on disk: the FFI library, the prizeline card map and the cached schema
descriptor (`.cache/prizeline_schema_descriptor.json`). It cannot rebuild a missing descriptor:
that needs `ptcg_rl.obs_contract` and the fastenc runtime.

The optional `prizeline_pool_snapshot_json` symbol (see `PrizelineNpGames.snapshot`) serves the
JSON game view a replay's `board` and option labels are built from.
"""
from __future__ import annotations

import ctypes
import json
import os
from pathlib import Path
from typing import Any, Mapping, Sequence

import numpy as np

PRIZELINE_OK = 0
PRIZELINE_ERR_BUFFER_TOO_SMALL = -2
PRIZELINE_ERR_UNSUPPORTED_CARD = -5
ERROR_NAMES = {0: "OK", -1: "INVALID_ARG", -2: "BUFFER_TOO_SMALL", -3: "BUSY", -4: "INVALID_ACTION",
               -5: "UNSUPPORTED_CARD", -6: "INVARIANT_ERR", -7: "PANIC"}

SCHEMA_VERSION = "prizeline/schema-descriptor/3"
PAIR_CARDS = 120
N_FAMILIES = 6
TOKEN_FAMILIES = 5  # F5, F2, F1a, F1b, F4 count toward seq_len; F3 does not
FAMILY_PREFIXES = ("f5", "f2", "f1a", "f1b", "f4", "f3")
DEFAULT_ROW_CAPS = (9, 16, 16, 64, 48, 16)
MAX_GROW_RETRIES = 4
PRIV_MAX_HAND = 60
PRIV_MAX_PRIZES = 6
OBS_MODES = {"native": 0, "served_live_masked": 1}
ACTION_ADAPTER_DITTO_COMPAT = 1
SNAPSHOT_SYMBOL = "prizeline_pool_snapshot_json"
SNAPSHOT_INITIAL_BYTES = 32 * 1024
SNAPSHOT_MAX_BYTES = 16 * 1024 * 1024

RECORD_FIELDS = ("live", "terminal", "winner", "selectPlayer", "optionCount", "selectMin", "selectMax",
                 "batchRow", "turn", "decisionIndex", "prefixLen", "canSubmit", "visibleCount", "ordered")
RECORD_DTYPE = np.dtype([(name, "<i4") for name in RECORD_FIELDS])

# Model batch order (`fastenc.lib.ARRAYS`) and wire order (`prizeline-env::schema::ArrayId`).
BATCH_ARRAY_NAMES: tuple[str, ...] = (
    "f5_header", "f5_num", "f5_num_valid", "f5_id", "f5_id_valid",
    "f2_int32", "f2_int16", "f2_int8", "f2_float16",
    "f1a_int32", "f1a_int16", "f1a_int8", "f1a_float16",
    "f1b_int32", "f1b_int16", "f1b_int8", "f1b_float16",
    "f4_int32", "f4_int16", "f4_int8", "f4_float16",
    "f3_int32", "f3_int16", "f3_int8",
)
ARRAY_NAMES: tuple[str, ...] = ("f5_header", "f5_id", "f5_id_valid", "f5_num", "f5_num_valid", *BATCH_ARRAY_NAMES[5:])
ARRAY_WIDTHS: dict[str, int] = {
    "f5_header": 2, "f5_num": 32, "f5_num_valid": 32, "f5_id": 4, "f5_id_valid": 4,
    "f2_int32": 8, "f2_int16": 1, "f2_int8": 98, "f2_float16": 58,
    "f1a_int32": 1, "f1a_int16": 1, "f1a_int8": 9, "f1a_float16": 4,
    "f1b_int32": 1, "f1b_int16": 1, "f1b_int8": 25, "f1b_float16": 1,
    "f4_int32": 1, "f4_int16": 2, "f4_int8": 7, "f4_float16": 3,
    "f3_int32": 2, "f3_int16": 1, "f3_int8": 1,
}
_F5_WIRE = {"f5_header": np.int8, "f5_num": np.float32, "f5_num_valid": np.int8, "f5_id": np.int32, "f5_id_valid": np.int8}
_SUFFIX_WIRE = {"int32": np.int32, "int16": np.int16, "int8": np.int8, "float16": np.float16}

# `ptcg_rl.mask.LiveMaskConfig()` (served-repaired-v5) as `PrizelinePoolConfigC` fields, i.e.
# `prizeline_env.mask_flags_from_config(LiveMaskConfig())`: mask bits 0..4 plus bit 8
# (selection_context) and bit 9 (damage_budget). Pinned by a test against ptcg_rl.
LIVE_MASK_FLAGS = 0x1F | (1 << 8) | (1 << 9)
LIVE_UNKNOWN_OPPONENT_RATE = 79 / 1659

# Card-table type ordinal of each `prizeline_core::Element` code (`prizeline_schema.ELEMENT_TYPE_ORD`).
ELEMENT_TYPE_ORD: tuple[int, ...] = (9, 1, 2, 3, 4, 5, 6, 7, 8, 10)
TYPE_ORD_ELEMENT: dict[int, int] = {ord_: code for code, ord_ in enumerate(ELEMENT_TYPE_ORD)}
_WIRE_STAGE = {0: 255, 1: 0, 2: 1, 3: 2}
_WIRE_TRAINER_KIND = {0: 255, 1: 0, 2: 1, 3: 3, 4: 2}
_F4_ORDER = ("OPT_NUMBER", "OPT_YES", "OPT_NO", "OPT_CARD", "OPT_TOOL_CARD", "OPT_ENERGY_CARD", "OPT_ENERGY",
             "OPT_PLAY", "OPT_ATTACH", "OPT_EVOLVE", "OPT_ABILITY", "OPT_DISCARD", "OPT_RETREAT", "OPT_ATTACK",
             "OPT_END", "OPT_SKILL", "OPT_SPECIAL_CONDITION", "OPT_SUBMIT")


def wire_dtype(name: str) -> type:
    prefix, _, suffix = name.partition("_")
    return _F5_WIRE[name] if prefix == "f5" else _SUFFIX_WIRE[suffix]


def family_of(name: str) -> int:
    return FAMILY_PREFIXES.index(name.partition("_")[0])


class PrizelineError(RuntimeError):
    def __init__(self, message: str, *, code: int | None = None) -> None:
        super().__init__(message)
        self.code = code


def check_rc(symbol: str, rc: int) -> None:
    rc = int(rc)
    if rc != PRIZELINE_OK:
        raise PrizelineError(f"{symbol} failed: {ERROR_NAMES.get(rc, 'UNKNOWN')} ({rc})", code=rc)


# ---------------------------------------------------------------------- #[repr(C)] structs
class FieldSlotSpecC(ctypes.Structure):
    _fields_ = [("semantic_field", ctypes.c_uint16), ("array_id", ctypes.c_uint8), ("_pad", ctypes.c_uint8),
                ("col_idx", ctypes.c_uint16), ("valid_col_idx", ctypes.c_int16)]


class StaticZeroGroupC(ctypes.Structure):
    _fields_ = [("mask_flag", ctypes.c_uint8), ("array_id", ctypes.c_uint8), ("token_filter", ctypes.c_int16),
                ("cols_ptr", ctypes.POINTER(ctypes.c_uint16)), ("cols_len", ctypes.c_uint32)]


class SchemaDescriptorC(ctypes.Structure):
    _fields_ = [
        ("zone_codes", ctypes.c_int32 * 9), ("area_codes", ctypes.c_int32 * 12), ("f5_tokens", ctypes.c_int32 * 8),
        ("selection_contexts", ctypes.c_int32 * 8), ("recon_context", ctypes.c_int32),
        ("text_prompt_types", ctypes.c_int32 * 2), ("f4_types", ctypes.c_int32 * 18),
        ("token_family_order", ctypes.c_int32 * 5), ("f4_eligible_col", ctypes.c_int32),
        ("recon_directive_ext_id", ctypes.c_int32), ("crispin_ext_id", ctypes.c_int32),
        ("card_only_reparent_ext_id", ctypes.c_int32),
        ("field_slots_ptr", ctypes.POINTER(FieldSlotSpecC)), ("field_slots_len", ctypes.c_uint32),
        ("static_zero_groups_ptr", ctypes.POINTER(StaticZeroGroupC)), ("static_zero_groups_len", ctypes.c_uint32),
    ]


class CardObsMetaC(ctypes.Structure):
    _fields_ = [("supertype", ctypes.c_uint8), ("stage", ctypes.c_uint8), ("element", ctypes.c_uint8),
                ("base_retreat", ctypes.c_uint8), ("max_hp", ctypes.c_uint16), ("prize_value", ctypes.c_uint8),
                ("rule_box", ctypes.c_uint8), ("tera", ctypes.c_uint8), ("ace_spec", ctypes.c_uint8),
                ("energy_provides", ctypes.c_uint16), ("energy_amount", ctypes.c_uint8),
                ("trainer_kind", ctypes.c_uint8), ("_pad", ctypes.c_uint8 * 2)]


class VocabMapC(ctypes.Structure):
    _fields_ = [("card_def_to_ext_ptr", ctypes.POINTER(ctypes.c_int32)), ("n_defs", ctypes.c_uint32),
                ("attack_by_ext_keys_ptr", ctypes.POINTER(ctypes.c_int32)),
                ("attack_by_ext_vals_ptr", ctypes.POINTER(ctypes.c_int32)), ("n_ext_attacks", ctypes.c_uint32),
                ("card_meta_ptr", ctypes.POINTER(CardObsMetaC)), ("n_card_meta", ctypes.c_uint32)]


class OutMetaC(ctypes.Structure):
    _fields_ = [("active_count", ctypes.c_uint32), ("seq_len", ctypes.c_uint32),
                ("req_cap", ctypes.c_uint32 * 6), ("actual_cap", ctypes.c_uint32 * 6)]


class OutViewC(ctypes.Structure):
    _fields_ = [("meta", ctypes.POINTER(OutMetaC)), ("records_ptr", ctypes.POINTER(ctypes.c_int32)),
                ("active_slots_ptr", ctypes.POINTER(ctypes.c_int64)), ("acting_seats_ptr", ctypes.POINTER(ctypes.c_int64)),
                ("family_count_ptr", ctypes.POINTER(ctypes.c_int32)), ("arrays", ctypes.c_void_p * 24),
                ("array_row_caps", ctypes.c_uint32 * 6), ("priv_opp_hand_ptr", ctypes.POINTER(ctypes.c_int32)),
                ("priv_own_prizes_ptr", ctypes.POINTER(ctypes.c_int32))]


class FinishedGameC(ctypes.Structure):
    _fields_ = [("slot", ctypes.c_uint32), ("winner", ctypes.c_int32), ("censored", ctypes.c_uint8),
                ("_pad", ctypes.c_uint8 * 3), ("decisions", ctypes.c_uint32), ("seed", ctypes.c_uint64)]


class PoolConfigC(ctypes.Structure):
    _fields_ = [("n_slots", ctypes.c_uint32), ("n_workers", ctypes.c_uint32), ("n_groups", ctypes.c_uint32),
                ("obs_mode", ctypes.c_uint8), ("action_adapter", ctypes.c_uint8), ("ctde_priv", ctypes.c_uint8),
                ("tight_seq_len", ctypes.c_uint8), ("mask_flags", ctypes.c_uint32),
                ("unknown_opponent_rate", ctypes.c_float), ("base_seed", ctypes.c_uint64)]


_VP, _P = ctypes.c_void_p, ctypes.POINTER
_U16, _U32, _U64, _I32 = ctypes.c_uint16, ctypes.c_uint32, ctypes.c_uint64, ctypes.c_int32
_REFILL = (_P(_U32), _P(_U16), _P(_I32), _P(_U64), _U32)
PROTOTYPES: dict[str, tuple[Any, ...]] = {
    "prizeline_registry_create_standard": (_P(_VP),),
    "prizeline_registry_destroy": (_VP,),
    "prizeline_registry_card_count": (_VP, _P(_U32)),
    "prizeline_registry_resolve_printing": (_VP, ctypes.c_char_p, _U32, ctypes.c_char_p, _U32, _P(_U16)),
    "prizeline_pool_create": (_VP, _P(PoolConfigC), _P(SchemaDescriptorC), _P(VocabMapC), _P(_VP)),
    "prizeline_pool_create_scaled": (_VP, _P(PoolConfigC), _P(SchemaDescriptorC), _P(ctypes.c_float), _U32,
                                     _P(VocabMapC), _P(_VP)),
    "prizeline_pool_destroy": (_VP,),
    "prizeline_pool_reset_all": (_VP, _P(_U16), _P(_I32), _P(_U64), _U32),
    "prizeline_pool_encode_sync": (_VP, _I32, _P(OutViewC)),
    "prizeline_pool_step_sync": (_VP, _I32, _P(_I32), _U32, *_REFILL, _P(FinishedGameC), _U32, _P(_U32)),
    # (pool, slot, out_buf, cap, out_len): UTF-8 JSON of slot's game; BUFFER_TOO_SMALL sets out_len to the size needed.
    SNAPSHOT_SYMBOL: (_VP, _U32, _VP, _U32, _P(_U32)),
}
OPTIONAL_SYMBOLS = frozenset({"prizeline_pool_create_scaled", SNAPSHOT_SYMBOL})


def declare_prototypes(lib: Any) -> Any:
    missing = [n for n in PROTOTYPES if n not in OPTIONAL_SYMBOLS and not hasattr(lib, n)]
    if missing:
        raise PrizelineError(f"prizeline FFI library is missing symbols: {missing}")
    for name, argtypes in PROTOTYPES.items():
        fn = getattr(lib, name, None)
        if fn is not None:
            fn.restype = ctypes.c_int32
            fn.argtypes = list(argtypes)
    return lib


def _ptr(arr: np.ndarray, ctype: Any) -> Any:
    return arr.ctypes.data_as(_P(ctype))


def exact_array(name: str, values: Any, shape: tuple[int, ...], dtype: Any) -> np.ndarray:
    """`values` as a C-contiguous integer array of exactly `shape` within `dtype`'s range, or ValueError."""
    arr = np.asarray(values)
    if arr.shape != shape:
        raise ValueError(f"{name} has shape {arr.shape}, expected {shape}")
    if arr.dtype.kind not in "iub":
        raise ValueError(f"{name} has dtype {arr.dtype}, expected integers")
    bounds = np.iinfo(dtype)
    if arr.size and (int(arr.min()) < bounds.min or int(arr.max()) > bounds.max):
        raise ValueError(f"{name} has a value outside the range of {np.dtype(dtype)}")
    return np.ascontiguousarray(arr, dtype=dtype)


# ---------------------------------------------------------------------- schema + vocab handles
def validate_schema_descriptor(desc: Mapping[str, Any]) -> None:
    if desc.get("schema") != SCHEMA_VERSION:
        raise PrizelineError(f"schema descriptor is {desc.get('schema')!r}, expected {SCHEMA_VERSION!r}")
    if tuple(desc["array_names"]) != ARRAY_NAMES:
        raise PrizelineError("schema array order is not the prizeline ArrayId order")
    drift = {n: int(desc["array_widths"][n]) for n in ARRAY_NAMES if int(desc["array_widths"][n]) != ARRAY_WIDTHS[n]}
    if drift:
        raise PrizelineError(f"schema array widths drifted: {drift}")
    if tuple(desc["records_fields"]) != RECORD_FIELDS:
        raise PrizelineError("schema record fields drifted")
    if list(desc["token_family_order"]) != list(range(TOKEN_FAMILIES)):
        raise PrizelineError("schema token family order drifted")


class SchemaHandle:
    """`SchemaDescriptorC` plus the ctypes buffers it points into (`prizeline_schema.CSchemaHandle`)."""

    def __init__(self, desc: Mapping[str, Any]) -> None:
        zc, ac, ft, sc = desc["zone_codes"], desc["area_codes"], desc["f5_tokens"], desc["selection_contexts"]
        f4t, ovr, slots, groups = desc["f4_types"], desc["override_ext_ids"], desc["field_slots"], desc["static_zero_groups"]
        self._slots = (FieldSlotSpecC * len(slots))()
        self._scales = (ctypes.c_float * max(1, len(slots)))()
        for i, s in enumerate(slots):
            self._scales[i] = float(s.get("scale", 1.0))
            self._slots[i] = FieldSlotSpecC(semantic_field=int(s["semantic_field"]), array_id=int(s["array_id"]), _pad=0,
                                            col_idx=int(s["col_idx"]), valid_col_idx=int(s["valid_col_idx"]))
        self.has_non_unit_scales = any(float(s.get("scale", 1.0)) != 1.0 for s in slots)
        self.scales_ptr = ctypes.cast(self._scales, _P(ctypes.c_float))
        self.scales_len = len(slots)
        self._cols: list[Any] = []
        self._groups = (StaticZeroGroupC * len(groups))()
        for i, g in enumerate(groups):
            cols = (ctypes.c_uint16 * len(g["col_indices"]))(*[int(c) for c in g["col_indices"]])
            self._cols.append(cols)
            self._groups[i] = StaticZeroGroupC(mask_flag=int(g["mask_flag"]), array_id=int(g["array_id"]),
                                               token_filter=int(g["token_filter"]),
                                               cols_ptr=ctypes.cast(cols, _P(_U16)), cols_len=len(g["col_indices"]))
        self.c_struct = SchemaDescriptorC(
            zone_codes=(ctypes.c_int32 * 9)(*(zc[k] for k in ("deck", "hand", "discard", "prizes", "stadium", "attached",
                                                              "looking", "active", "bench"))),
            area_codes=(ctypes.c_int32 * 12)(*(ac[k] for k in ("deck", "hand", "trash", "active", "bench", "prize",
                                                               "stadium", "energy", "tool", "pre_evo", "player", "looking"))),
            f5_tokens=(ctypes.c_int32 * 8)(*(ft[k] for k in ("READOUT", "PRIZE_RACE", "TURN_STATE", "SELECTION",
                                                             "OPPONENT_SUMMARY", "PLAYER_STATE", "TURN_HISTORY", "RESOLUTION"))),
            selection_contexts=(ctypes.c_int32 * 8)(sc["setup"][0], sc["setup"][1], sc["switch"], sc["promotion"],
                                                    sc["attach_target"], sc["attach_card"], sc["damage_counter"][0],
                                                    sc["damage_counter"][1]),
            recon_context=int(sc["recon_context"]),
            text_prompt_types=(ctypes.c_int32 * 2)(*desc["text_prompt_types"]),
            f4_types=(ctypes.c_int32 * 18)(*[int(f4t[k]) for k in _F4_ORDER]),
            token_family_order=(ctypes.c_int32 * 5)(*desc["token_family_order"]),
            f4_eligible_col=int(desc["f4_eligible_col"]),
            recon_directive_ext_id=int(ovr["recon_directive_ext_id"]),
            crispin_ext_id=int(ovr["crispin_ext_id"]),
            card_only_reparent_ext_id=int(ovr["card_only_reparent_ext_id"]),
            field_slots_ptr=ctypes.cast(self._slots, _P(FieldSlotSpecC)), field_slots_len=len(slots),
            static_zero_groups_ptr=ctypes.cast(self._groups, _P(StaticZeroGroupC)), static_zero_groups_len=len(groups),
        )


def wire_card_meta(meta: Mapping[str, int]) -> dict[str, int]:
    """Card-map `meta` as `prizeline-env::vocab::CardObsMeta` codes (`prizeline_schema.wire_card_meta`)."""
    provides = int(meta["energy_provides"])
    return {
        "supertype": int(meta["supertype"]), "stage": _WIRE_STAGE[int(meta["stage"])],
        "element": TYPE_ORD_ELEMENT.get(int(meta["element"]), 0), "base_retreat": int(meta["base_retreat"]),
        "max_hp": int(meta["max_hp"]), "prize_value": int(meta["prize_value"]), "rule_box": int(meta["rule_box"]),
        "tera": int(meta["tera"]), "ace_spec": int(meta["ace_spec"]),
        "energy_provides": sum(1 << code for ord_, code in TYPE_ORD_ELEMENT.items() if provides >> ord_ & 1),
        "energy_amount": int(meta["energy_amount"]), "trainer_kind": _WIRE_TRAINER_KIND[int(meta["trainer_kind"])],
    }


class VocabHandle:
    """`VocabMapC` plus its buffers (`prizeline_schema.CVocabMapHandle`)."""

    def __init__(self, def_to_ext: Sequence[int], metas: Sequence[Mapping[str, int]], attacks: Mapping[int, Sequence[int]]) -> None:
        n = len(def_to_ext)
        self._defs = (ctypes.c_int32 * max(1, n))(*[int(x) for x in def_to_ext])
        self._meta = (CardObsMetaC * max(1, n))()
        for i, m in enumerate(metas):
            self._meta[i] = CardObsMetaC(**wire_card_meta(m))
        atks = sorted((int(k), [int(v[0]), int(v[1])]) for k, v in attacks.items())
        self._keys = (ctypes.c_int32 * max(1, len(atks)))(*[k for k, _ in atks])
        self._vals = (ctypes.c_int32 * max(2, 2 * len(atks)))(*[x for _, pair in atks for x in pair])
        self.c_struct = VocabMapC(card_def_to_ext_ptr=ctypes.cast(self._defs, _P(_I32)), n_defs=n,
                                  attack_by_ext_keys_ptr=ctypes.cast(self._keys, _P(_I32)),
                                  attack_by_ext_vals_ptr=ctypes.cast(self._vals, _P(_I32)), n_ext_attacks=len(atks),
                                  card_meta_ptr=ctypes.cast(self._meta, _P(CardObsMetaC)), n_card_meta=n)


def _read_json(src: str | Path | Mapping[str, Any]) -> Mapping[str, Any]:
    return src if isinstance(src, Mapping) else json.loads(Path(src).read_text(encoding="utf-8"))


class PrizelineNpRuntime:
    """Library + standard registry + ext->def resolution + schema/vocab handles (`PrizelineRuntime`)."""

    def __init__(self, dll_path: str | Path, card_map: str | Path | Mapping[str, Any],
                 schema_desc: str | Path | Mapping[str, Any], *, lib: Any | None = None) -> None:
        self.registry: ctypes.c_void_p | None = None
        self.dll_path = Path(dll_path) if lib is None else None
        self.lib = declare_prototypes(lib if lib is not None else ctypes.CDLL(str(Path(dll_path).resolve())))
        self.desc = _read_json(schema_desc)
        validate_schema_descriptor(self.desc)
        self.schema = SchemaHandle(self.desc)
        self.f4_eligible_col = int(self.desc["f4_eligible_col"])
        self.card_map = _read_json(card_map)
        reg = ctypes.c_void_p()
        check_rc("prizeline_registry_create_standard", self.lib.prizeline_registry_create_standard(ctypes.byref(reg)))
        self.registry = reg
        count = ctypes.c_uint32(0)
        check_rc("prizeline_registry_card_count", self.lib.prizeline_registry_card_count(reg, ctypes.byref(count)))
        self.n_defs = int(count.value)
        self.ext_to_def: dict[int, int] = {}
        self.unsupported: dict[int, str] = {}
        for key, entry in self.card_map["cards"].items():
            ext = int(entry.get("ext_id", key))
            set_code, number = entry.get("set_code"), entry.get("collector_number")
            if entry.get("status") != "mapped" or not set_code or not number:
                self.unsupported[ext] = "no printing in card map"
                continue
            d = self.resolve_printing(str(set_code), str(number))
            if d is None:
                self.unsupported[ext] = f"{set_code}-{number} not in prizeline registry"
            else:
                self.ext_to_def[ext] = d
        self._lut = np.full(max([0, *self.ext_to_def, *self.unsupported]) + 2, -1, dtype=np.int32)
        for ext, d in self.ext_to_def.items():
            self._lut[ext] = d
        cards = self.card_map["cards"]
        def_to_ext = [0] * self.n_defs
        for ext in sorted(self.ext_to_def, reverse=True):  # lowest ext id wins for aliased printings
            def_to_ext[self.ext_to_def[ext]] = ext
        blank = {name: 0 for name, *_ in CardObsMetaC._fields_ if name != "_pad"}
        metas = [cards[str(ext)]["meta"] if ext else blank for ext in def_to_ext]
        attacks = {int(e.get("ext_id", k)): list(e["attack_ids"]) for k, e in cards.items() if e.get("attack_ids") is not None}
        self.vocab = VocabHandle(def_to_ext, metas, attacks)

    @property
    def has_snapshot(self) -> bool:
        return hasattr(self.lib, SNAPSHOT_SYMBOL)

    def resolve_printing(self, set_code: str, number: str) -> int | None:
        sc, cn = set_code.encode("utf-8"), number.encode("utf-8")
        out = ctypes.c_uint16()
        rc = int(self.lib.prizeline_registry_resolve_printing(self.registry, sc, len(sc), cn, len(cn), ctypes.byref(out)))
        if rc == PRIZELINE_ERR_UNSUPPORTED_CARD:
            return None
        check_rc("prizeline_registry_resolve_printing", rc)
        if out.value >= self.n_defs:
            raise PrizelineError(f"resolve_printing returned def {out.value} >= card_count {self.n_defs}")
        return int(out.value)

    def lookup(self, cards: Sequence[int] | np.ndarray) -> np.ndarray:
        ext = np.asarray(cards, dtype=np.int64)
        ok = (ext >= 0) & (ext < self._lut.size)
        return np.where(ok, self._lut[np.clip(ext, 0, self._lut.size - 1)], -1)

    def unsupported_card(self, cards: Sequence[int] | np.ndarray) -> int | None:
        bad = np.flatnonzero(self.lookup(cards) < 0)
        return int(np.asarray(cards)[bad[0]]) if bad.size else None

    def convert_pair(self, pair: np.ndarray, label: str) -> np.ndarray:
        if np.shape(pair) != (PAIR_CARDS,):
            raise ValueError(f"deck pair has shape {np.shape(pair)}, expected ({PAIR_CARDS},)")
        defs = self.lookup(pair)
        bad = np.flatnonzero(defs < 0)
        if bad.size:
            card = int(np.asarray(pair)[bad[0]])
            seat = 0 if bad[0] < PAIR_CARDS // 2 else 1
            raise ValueError(f"{label} seat {seat}: card id {card} has no prizeline definition "
                             f"({self.unsupported.get(card, 'absent from card map')})")
        return defs.astype(np.uint16)

    def close(self) -> None:
        reg, self.registry = self.registry, None
        if reg is not None:
            self.lib.prizeline_registry_destroy(reg)

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:
            pass


# ---------------------------------------------------------------------- output buffers
class _Buffers:
    """One `OutViewC` and the numpy arrays it points at (wire dtypes, `[n, cap_f, width]`)."""

    def __init__(self, n: int, caps: Sequence[int]) -> None:
        self.n = int(n)
        self.caps = [max(1, int(c)) for c in caps]
        self.meta = OutMetaC()
        self.records_raw = np.zeros((n, len(RECORD_FIELDS)), dtype=np.int32)
        self.records = self.records_raw.view(RECORD_DTYPE).reshape(n)
        self.active_slots = np.zeros(n, dtype=np.int64)
        self.acting_seats = np.zeros(n, dtype=np.int64)
        self.opp_hand = np.zeros((n, PRIV_MAX_HAND), dtype=np.int32)
        self.own_prizes = np.zeros((n, PRIV_MAX_PRIZES), dtype=np.int32)
        self.finished = (FinishedGameC * n)()
        self.view = OutViewC()
        v = self.view
        v.meta = ctypes.pointer(self.meta)
        v.records_ptr = _ptr(self.records_raw, _I32)
        v.active_slots_ptr = _ptr(self.active_slots, ctypes.c_int64)
        v.acting_seats_ptr = _ptr(self.acting_seats, ctypes.c_int64)
        v.priv_opp_hand_ptr = _ptr(self.opp_hand, _I32)
        v.priv_own_prizes_ptr = _ptr(self.own_prizes, _I32)
        self.n_encoded = 0
        self._alloc_arrays()

    def _alloc_arrays(self) -> None:
        self.family_count = np.zeros((self.n, N_FAMILIES), dtype=np.int32)
        self.arrays = {name: np.zeros((self.n, self.caps[family_of(name)], ARRAY_WIDTHS[name]), dtype=wire_dtype(name))
                       for name in ARRAY_NAMES}
        self.view.family_count_ptr = _ptr(self.family_count, _I32)
        for i, name in enumerate(ARRAY_NAMES):
            self.view.arrays[i] = self.arrays[name].ctypes.data
        for f in range(N_FAMILIES):
            self.view.array_row_caps[f] = self.caps[f]

    def grow(self, req: Sequence[int]) -> bool:
        grown = False
        for f in range(N_FAMILIES):
            if int(req[f]) > self.caps[f]:
                self.caps[f] = int(req[f])
                grown = True
        if grown:
            self._alloc_arrays()
        return grown

    def batch(self) -> dict[str, np.ndarray]:
        """The model batch of the last encode, as `unpack_tensors(...)` widens it on CPU."""
        n = self.n_encoded
        counts = self.family_count[:n].astype(np.int64)
        over = [f for f in range(N_FAMILIES) if int(counts[:, f].max()) > self.caps[f]]
        if over:
            raise PrizelineError(f"family_count exceeds array_row_caps for families {over} without BUFFER_TOO_SMALL")
        caps = [max(1, int(counts[:, f].max())) for f in range(N_FAMILIES)]
        out: dict[str, np.ndarray] = {"family_count": counts}
        for name in BATCH_ARRAY_NAMES:
            src = self.arrays[name][:n, : caps[family_of(name)]]
            out[name] = src.astype(np.float32 if src.dtype.kind == "f" else np.int64)
        total = int(counts[:, :TOKEN_FAMILIES].sum(axis=1).max())
        out["seq_len"] = np.asarray(max(((total + 15) // 16) * 16, int(self.meta.seq_len)), dtype=np.int64)
        return out


# ---------------------------------------------------------------------- games
class PrizelineNpGames:
    """`fastenc.games.Games`-shaped pool over `prizeline_pool_*`: `encode` / `step` / `snapshot` / `destroy`."""

    def __init__(self, runtime: PrizelineNpRuntime, decks: np.ndarray, seeds: Sequence[int], *, seed: int, threads: int = 1,
                 obs_mode: str = "served_live_masked", mask_flags: int = LIVE_MASK_FLAGS,
                 unknown_opponent_rate: float = LIVE_UNKNOWN_OPPONENT_RATE, ctde_priv: bool = True,
                 initial_caps: Sequence[int] = DEFAULT_ROW_CAPS) -> None:
        self.handle: ctypes.c_void_p | None = None
        decks = np.asarray(decks)
        if decks.ndim != 2 or decks.shape[0] < 1 or decks.shape[1] != PAIR_CARDS:
            raise ValueError(f"decks has shape {decks.shape}, expected (n_games, {PAIR_CARDS})")
        self.runtime = runtime
        self.lib = runtime.lib
        self.n = int(decks.shape[0])
        exts = exact_array("decks", decks, decks.shape, np.int32)
        defs = np.stack([runtime.convert_pair(exts[i], f"slot {i}") for i in range(self.n)])
        seed_arr = np.array([int(s) & 0xFFFF_FFFF_FFFF_FFFF for s in seeds], dtype=np.uint64)
        if seed_arr.shape != (self.n,):
            raise ValueError(f"need one seed per game, got {seed_arr.shape[0]} for {self.n}")
        self.bufs = _Buffers(self.n, initial_caps)
        self.config = PoolConfigC(
            n_slots=self.n, n_workers=max(1, int(threads)), n_groups=1, obs_mode=OBS_MODES[obs_mode],
            action_adapter=ACTION_ADAPTER_DITTO_COMPAT, ctde_priv=int(bool(ctde_priv)), tight_seq_len=1,
            mask_flags=int(mask_flags) if obs_mode == "served_live_masked" else 0,
            unknown_opponent_rate=float(unknown_opponent_rate) if obs_mode == "served_live_masked" else 0.0,
            base_seed=int(seed) & 0xFFFF_FFFF_FFFF_FFFF)
        handle = ctypes.c_void_p()
        sch, voc = runtime.schema, runtime.vocab
        scaled = getattr(self.lib, "prizeline_pool_create_scaled", None)
        if scaled is not None and sch.scales_len > 0:
            check_rc("prizeline_pool_create_scaled", scaled(runtime.registry, ctypes.byref(self.config), ctypes.byref(sch.c_struct),
                                                            sch.scales_ptr, sch.scales_len, ctypes.byref(voc.c_struct),
                                                            ctypes.byref(handle)))
        else:
            if sch.has_non_unit_scales:
                raise PrizelineError("schema has non-unit field scales but the library lacks prizeline_pool_create_scaled")
            check_rc("prizeline_pool_create", self.lib.prizeline_pool_create(runtime.registry, ctypes.byref(self.config),
                                                                             ctypes.byref(sch.c_struct),
                                                                             ctypes.byref(voc.c_struct), ctypes.byref(handle)))
        self.handle = handle
        self._keep = (defs, exts, seed_arr)
        check_rc("prizeline_pool_reset_all", self.lib.prizeline_pool_reset_all(
            handle, _ptr(defs, _U16), _ptr(exts, _I32), _ptr(seed_arr, _U64), self.n))
        self._dummy = (np.zeros(1, np.uint32), np.zeros(PAIR_CARDS, np.uint16), np.zeros(PAIR_CARDS, np.int32), np.zeros(1, np.uint64))

    def encode(self) -> tuple[np.ndarray, dict[str, np.ndarray] | None]:
        """`(records copy, model batch or None)` for every slot."""
        b = self.bufs
        rc = int(self.lib.prizeline_pool_encode_sync(self.handle, -1, ctypes.byref(b.view)))
        if rc == PRIZELINE_ERR_BUFFER_TOO_SMALL:
            for _ in range(MAX_GROW_RETRIES):
                req = [int(c) for c in b.meta.req_cap]
                if not b.grow(req):
                    raise PrizelineError(f"BUFFER_TOO_SMALL with req_cap={req} <= caps={b.caps}", code=rc)
                rc = int(self.lib.prizeline_pool_encode_sync(self.handle, -1, ctypes.byref(b.view)))
                if rc != PRIZELINE_ERR_BUFFER_TOO_SMALL:
                    break
        check_rc("prizeline_pool_encode_sync", rc)
        n_encoded = int((b.records["batchRow"] >= 0).sum())
        if n_encoded != int(b.meta.active_count):
            raise PrizelineError(f"records report {n_encoded} batch rows but meta.active_count={b.meta.active_count}")
        b.n_encoded = n_encoded
        return b.records.copy(), (b.batch() if n_encoded > 0 else None)

    def step(self, sel: np.ndarray) -> None:
        """One action per slot (`-1` = leave the slot alone)."""
        acts = exact_array("sel", sel, (self.n,), np.int32)
        slots, defs, exts, seeds = self._dummy
        out_len = ctypes.c_uint32(0)
        check_rc("prizeline_pool_step_sync", self.lib.prizeline_pool_step_sync(
            self.handle, -1, _ptr(acts, _I32), self.n, _ptr(slots, _U32), _ptr(defs, _U16), _ptr(exts, _I32),
            _ptr(seeds, _U64), 0, self.bufs.finished, self.n, ctypes.byref(out_len)))
        self.bufs.n_encoded = 0

    def snapshot(self, slot: int) -> dict[str, Any]:
        """Slot `slot`'s game as parsed `prizeline_pool_snapshot_json` JSON."""
        return snapshot_json(self.lib, self.handle, slot)

    def destroy(self) -> None:
        handle, self.handle = self.handle, None
        if handle is not None:
            self.lib.prizeline_pool_destroy(handle)

    def __del__(self) -> None:
        try:
            self.destroy()
        except Exception:
            pass


def snapshot_json(lib: Any, handle: Any, slot: int, *, initial: int = SNAPSHOT_INITIAL_BYTES,
                  max_bytes: int = SNAPSHOT_MAX_BYTES) -> dict[str, Any]:
    """Call `prizeline_pool_snapshot_json(pool, slot, out_buf, cap, out_len)` with buffer growth.

    Starts with `initial` bytes; on BUFFER_TOO_SMALL (-2) it regrows to the `out_len` the library
    reports (or doubles when it reports nothing larger), up to `max_bytes`.
    """
    fn = getattr(lib, SNAPSHOT_SYMBOL, None)
    if fn is None:
        raise PrizelineError(f"prizeline library has no {SNAPSHOT_SYMBOL}")
    cap = int(initial)
    while True:
        buf = ctypes.create_string_buffer(cap)
        out_len = ctypes.c_uint32(0)
        rc = int(fn(handle, int(slot), ctypes.cast(buf, ctypes.c_void_p), cap, ctypes.byref(out_len)))
        if rc == PRIZELINE_ERR_BUFFER_TOO_SMALL:
            want = int(out_len.value)
            cap = want if want > cap else cap * 2
            if cap > max_bytes:
                raise PrizelineError(f"{SNAPSHOT_SYMBOL} needs {cap} bytes (> {max_bytes})", code=rc)
            continue
        check_rc(SNAPSHOT_SYMBOL, rc)
        n = int(out_len.value)
        if not 0 <= n <= cap:
            raise PrizelineError(f"{SNAPSHOT_SYMBOL} reported {n} bytes for a {cap}-byte buffer")
        return json.loads(buf.raw[:n].decode("utf-8"))


def default_lib_name(rev: str) -> str:
    """`prizeline_ffi_<rev>.dll` on Windows, `libprizeline_ffi_<rev>.so` elsewhere."""
    return f"prizeline_ffi_{rev}.dll" if os.name == "nt" else f"libprizeline_ffi_{rev}.so"
