#!/usr/bin/env python3
"""Hash and package the PM-03R integrity-stop record without touching data."""

from __future__ import annotations

import hashlib
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REPORT_DIR = ROOT / "data/audit/precision/pm03r"
ARCHIVE = ROOT / "FINAGE_PRECISION_PM03R_COMPLETE.zip"
CHECKSUMS = REPORT_DIR / "SHA256SUMS.txt"


def main() -> int:
    files = sorted([p for p in REPORT_DIR.iterdir() if p.is_file() and p != CHECKSUMS], key=lambda p: p.name)
    files.append(ROOT / "scripts/package-precision-pm03r.py")
    if any(not p.is_file() for p in files):
        raise FileNotFoundError("A PM-03R report or packaging script is missing")

    rows = [f"{hashlib.sha256(p.read_bytes()).hexdigest()}  {p.relative_to(ROOT).as_posix()}" for p in files]
    CHECKSUMS.write_text("\n".join(rows) + "\n", encoding="utf-8")
    files.append(CHECKSUMS)

    blocked = ("02_RAW_1M_CANDLES.csv", "phase3-holdout-results.json", "v42-2026-cache.sqlite", ".env")
    names = [p.relative_to(ROOT).as_posix() for p in files]
    if any(any(token.lower() in name.lower() for token in blocked) for name in names):
        raise RuntimeError("A prohibited input path was selected for packaging")

    with zipfile.ZipFile(ARCHIVE, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for path in files:
            zf.write(path, path.relative_to(ROOT).as_posix())
    with zipfile.ZipFile(ARCHIVE, "r") as zf:
        if zf.testzip() is not None:
            raise RuntimeError("PM-03R ZIP CRC failure")
        if set(zf.namelist()) != set(names):
            raise RuntimeError("PM-03R ZIP member list mismatch")
        for path in files:
            name = path.relative_to(ROOT).as_posix()
            if hashlib.sha256(zf.read(name)).digest() != hashlib.sha256(path.read_bytes()).digest():
                raise RuntimeError(f"Packaged hash mismatch: {name}")
        for line in CHECKSUMS.read_text(encoding="utf-8").splitlines():
            digest, name = line.split("  ", 1)
            if hashlib.sha256(zf.read(name)).hexdigest() != digest:
                raise RuntimeError(f"SHA256SUMS mismatch: {name}")

    print(f"Archive: {ARCHIVE}")
    print(f"SHA-256: {hashlib.sha256(ARCHIVE.read_bytes()).hexdigest()}")
    print(f"Members: {len(files)}; ZIP CRC: PASS; packaged hashes: PASS")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"PM-03R packaging failed: {exc}", file=sys.stderr)
        raise SystemExit(1)
