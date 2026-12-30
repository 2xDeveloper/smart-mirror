"""Loads server/config.json, then ~/smartmirror/config.local.json on top of it when that file exists.

The local file survives deploys, so the settings of one mirror (camera rotate, a fixed location) live there.

Run by itself to print one value, for shell scripts: python config.py timezone
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
LOCAL = Path(os.path.expanduser("~/smartmirror/config.local.json"))


def _merge(base: dict, over: dict) -> dict:
    for key, value in over.items():
        if isinstance(value, dict) and isinstance(base.get(key), dict):
            _merge(base[key], value)
        else:
            base[key] = value
    return base


def load_config() -> dict:
    cfg = json.loads((HERE / "config.json").read_text(encoding="utf-8"))
    if LOCAL.is_file():
        _merge(cfg, json.loads(LOCAL.read_text(encoding="utf-8")))
    return cfg


if __name__ == "__main__":
    value = load_config()
    for part in (sys.argv[1] if len(sys.argv) > 1 else "").split("."):
        if part:
            value = value.get(part) if isinstance(value, dict) else None
    print("" if value is None else value)
