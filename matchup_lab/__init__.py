"""Ditto 6 Model Matchup Lab: decklist parsing, paired self-play spreads, sanitized replays, HTTP API.

All outputs are `simulation` (the same Ditto 6 policy pilots both seats); they are not
predictions of human play.
"""
from .deck_parser import DeckCatalog, load_presets, parse_and_validate_deck

__all__ = ["DeckCatalog", "load_presets", "parse_and_validate_deck"]
