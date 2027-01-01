#!/usr/bin/env python3
"""Reproduce the safe PM-03 gate checks and build its allowlisted archive."""

from __future__ import annotations

import difflib
import hashlib
import json
import re
import subprocess
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REPORT_DIR = ROOT / "data/audit/precision/pm03"
ARCHIVE = ROOT / "FINAGE_PRECISION_PM03_COMPLETE.zip"
CHECKSUMS = REPORT_DIR / "SHA256SUMS.txt"

COMMANDS = [
    ("PM-03 loader", ["node", "--import", "tsx", "--test", "tests/precision-pm03-loader.test.ts"], 6),
    ("PM-02A protection", ["node", "--import", "tsx", "--test", "tests/precision-pm02a-protection.test.ts"], 17),
    ("PM-01 isolation", ["node", "--import", "tsx", "--test", "tests/precision-pm01.test.ts"], 12),
    ("TypeScript", ["npx", "tsc", "--noEmit", "--incremental", "false"], None),
    ("Precision no-candle smoke", ["npx", "tsx", "scripts/run-precision-research.ts"], None),
    ("PM-03 data gate", ["npx", "tsx", "scripts/run-precision-pm03.ts"], None),
]


def run_checks() -> list[dict[str, object]]:
    results: list[dict[str, object]] = []
    for label, command, expected_tests in COMMANDS:
        proc = subprocess.run(command, cwd=ROOT, text=True, capture_output=True)
        output = proc.stdout + proc.stderr
        if proc.returncode != 0:
            raise RuntimeError(f"{label} failed ({proc.returncode}):\n{output}")
        count: int | None = None
        if expected_tests is not None:
            match = re.search(r"ℹ tests (\d+)", output)
            failed = re.search(r"ℹ fail (\d+)", output)
            if not match or int(match.group(1)) != expected_tests or not failed or int(failed.group(1)) != 0:
                raise RuntimeError(f"{label} did not report the expected passing test count:\n{output}")
            count = int(match.group(1))
        if label == "Precision no-candle smoke":
            data = json.loads(output.strip().splitlines()[-1])
            if data.get("action") != "NO_TRADE" or data.get("signals") != 0:
                raise RuntimeError(f"Unexpected Precision smoke result: {data}")
        if label == "PM-03 data gate":
            data = json.loads(output.strip().splitlines()[-1])
            if data.get("status") != "BLOCKED_BEFORE_MARKET_DATA_READ" or data.get("dataReaderInvocations") != 0:
                raise RuntimeError(f"Unexpected PM-03 gate result: {data}")
        results.append({"label": label, "command": " ".join(command), "exit": proc.returncode, "tests": count, "output": output.strip()})
        print(f"PASS {label}" + (f": {count} tests" if count is not None else ""))
    return results


def write_patch() -> None:
    paths = [
        "src/core/precision/pm03-loader.ts",
        "tests/precision-pm03-loader.test.ts",
        "scripts/run-precision-pm03.ts",
        "scripts/package-precision-pm03.py",
    ]
    chunks: list[str] = []
    for relative in paths:
        lines = (ROOT / relative).read_text(encoding="utf-8").splitlines(keepends=True)
        if lines and not lines[-1].endswith("\n"):
            lines[-1] += "\n"
        chunks.extend(difflib.unified_diff([], lines, fromfile="/dev/null", tofile=relative, lineterm="\n"))
    (REPORT_DIR / "PM03_CHANGES.patch").write_text("".join(chunks), encoding="utf-8")


def write_test_report(results: list[dict[str, object]]) -> None:
    lines = [
        "# PM-03 test results",
        "",
        "Commands and actual results from the packaging run:",
        "",
        "| Command | Result |",
        "|---|---|",
    ]
    for item in results:
        command = str(item["command"])
        if item["tests"] is not None:
            result = f"{item['tests']} passed, 0 failed"
        elif item["label"] == "TypeScript":
            result = "PASS"
        elif item["label"] == "Precision no-candle smoke":
            result = "PASS; `NO_TRADE`, `PRECISION_STRATEGY_NOT_CONFIGURED`, zero signals"
        else:
            result = "PASS; `BLOCKED_BEFORE_MARKET_DATA_READ`, zero reader invocations"
        lines.append(f"| `{command}` | {result} |")
    lines += [
        "",
        "Combined focused suites: 35 passed, 0 failed. The PM-03 loader tests cover the configured mixed-source gate, contaminated-request denial, missing trusted index, a synthetic allowlisted byte-range path, index tampering, and cross-segment warmup. The synthetic reader returns a sentinel and receives no market values.",
        "",
        "Not run: Stage A behavior analysis; P01/P02/P03 strategy implementations; E01/E02/E03 simulator; primary/sensitivity matrix; full project suite. PM-03 stopped before market-value access. PM-02A documents eight prior broader-suite blockers: four SQLite native-load failures on GLIBC 2.31 versus required 2.33 and four missing legacy baseline artifacts. PM-03 did not modify Classic to address them.",
        "",
    ]
    (REPORT_DIR / "10_TEST_RESULTS.md").write_text("\n".join(lines), encoding="utf-8")


def package_files() -> list[Path]:
    files: set[Path] = set()
    files.update(path for path in REPORT_DIR.iterdir() if path.is_file())
    fixed = [
        "src/core/production-profiles.ts",
        "tests/precision-pm01.test.ts",
        "tests/precision-pm02a-protection.test.ts",
        "tests/precision-pm03-loader.test.ts",
        "scripts/run-precision-research.ts",
        "scripts/run-precision-pm03.ts",
        "scripts/package-precision-pm03.py",
        "data/audit/precision/pm02a/09_DATA_AUTHORIZATION_POLICY.json",
        "data/audit/precision/pm02a/10_PROTECTION_TEST_RESULTS.md",
        "data/audit/precision/pm02a/14_FINAL_GATE_DECISION.md",
        "data/audit/auto-loop/cache/canonical_B0_ZERO_COST.json",
        "data/audit/auto-loop/cache/canonical_B0_STRESS_COST.json",
        "package.json",
        "package-lock.json",
        "tsconfig.json",
    ]
    files.update(ROOT / item for item in fixed)
    files.update((ROOT / "src/core/precision").glob("*.ts"))
    missing = [str(path.relative_to(ROOT)) for path in files if not path.is_file()]
    if missing:
        raise FileNotFoundError(f"Missing required package files: {missing}")
    return sorted(files, key=lambda p: p.relative_to(ROOT).as_posix())


def write_checksums(files: list[Path]) -> None:
    rows = []
    for path in files:
        relative = path.relative_to(ROOT).as_posix()
        if relative == CHECKSUMS.relative_to(ROOT).as_posix():
            continue
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        rows.append(f"{digest}  {relative}")
    CHECKSUMS.write_text("\n".join(rows) + "\n", encoding="utf-8")


def verify_and_zip(files: list[Path]) -> str:
    files = package_files()
    relative_paths = [path.relative_to(ROOT).as_posix() for path in files]
    blocked_names = (
        "02_RAW_1M_CANDLES.csv",
        "v42-2026-cache.sqlite",
        "phase3-holdout-results.json",
        "PHASE3_BLIND_HOLDOUT_REPORT.md",
        ".env",
        "credentials",
        "secrets",
    )
    bad = [name for name in relative_paths if any(token.lower() in name.lower() for token in blocked_names)]
    if bad:
        raise RuntimeError(f"Prohibited archive paths: {bad}")
    expected = set(relative_paths)
    with zipfile.ZipFile(ARCHIVE, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
        for path in files:
            archive.write(path, path.relative_to(ROOT).as_posix())
    with zipfile.ZipFile(ARCHIVE, "r") as archive:
        if archive.testzip() is not None:
            raise RuntimeError("ZIP CRC check failed")
        names = set(archive.namelist())
        if names != expected:
            raise RuntimeError(f"Archive member mismatch: missing={sorted(expected - names)}, extra={sorted(names - expected)}")
        for path in files:
            name = path.relative_to(ROOT).as_posix()
            if name == CHECKSUMS.relative_to(ROOT).as_posix():
                continue
            zipped_hash = hashlib.sha256(archive.read(name)).hexdigest()
            current_hash = hashlib.sha256(path.read_bytes()).hexdigest()
            if zipped_hash != current_hash:
                raise RuntimeError(f"Archive hash mismatch: {name}")
        checksum_lines = CHECKSUMS.read_text(encoding="utf-8").splitlines()
        expected_checksums = {line.split("  ", 1)[1] for line in checksum_lines if "  " in line}
        required_checksums = expected - {CHECKSUMS.relative_to(ROOT).as_posix()}
        if expected_checksums != required_checksums:
            raise RuntimeError("SHA256SUMS coverage does not match packaged files")
        for line in checksum_lines:
            digest, name = line.split("  ", 1)
            if hashlib.sha256(archive.read(name)).hexdigest() != digest:
                raise RuntimeError(f"Packaged checksum mismatch: {name}")
    return hashlib.sha256(ARCHIVE.read_bytes()).hexdigest()


def main() -> int:
    results = run_checks()
    write_test_report(results)
    write_patch()
    files = package_files()
    write_checksums(files)
    # Include the checksum file itself in the archive, but not in its own digest list.
    files = package_files()
    archive_hash = verify_and_zip(files)
    print(json.dumps({
        "archive": str(ARCHIVE),
        "archiveSha256": archive_hash,
        "members": len(files),
        "zipCrc": "PASS",
        "packagedHashes": "PASS",
        "prohibitedRawOrResultArtifacts": "ABSENT",
    }))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:  # pragma: no cover - command-line failure path
        print(f"PM-03 packaging failed: {exc}", file=sys.stderr)
        raise SystemExit(1)
