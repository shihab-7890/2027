#!/usr/bin/env python3
"""Run the bounded PM-03R2 protection checks and package an allowlist."""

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
REPORT = ROOT / "data/audit/precision/pm03r2"
ARCHIVE = ROOT / "FINAGE_PRECISION_PM03R2_COMPLETE.zip"
CHECKSUMS = REPORT / "SHA256SUMS.txt"

COMMANDS = [
    ("PM-03R2 scoped acquisition", ["node", "--import", "tsx", "--test", "tests/precision-pm03r2-acquisition.test.ts"], 11),
    ("PM-03 loader", ["node", "--import", "tsx", "--test", "tests/precision-pm03-loader.test.ts"], 6),
    ("PM-02A protection", ["node", "--import", "tsx", "--test", "tests/precision-pm02a-protection.test.ts"], 17),
    ("PM-01 isolation", ["node", "--import", "tsx", "--test", "tests/precision-pm01.test.ts"], 12),
    ("TypeScript", ["npx", "tsc", "--noEmit", "--incremental", "false"], None),
    ("Precision no-candle smoke", ["npx", "tsx", "scripts/run-precision-research.ts"], None),
    ("PM-03R2 preflight", ["npx", "tsx", "scripts/run-precision-pm03r2-preflight.ts"], None),
]


def run_checks() -> list[dict[str, object]]:
    result: list[dict[str, object]] = []
    for label, command, expected_tests in COMMANDS:
        proc = subprocess.run(command, cwd=ROOT, text=True, capture_output=True)
        output = proc.stdout + proc.stderr
        if proc.returncode != 0:
            raise RuntimeError(f"{label} failed ({proc.returncode}):\n{output}")
        count = None
        if expected_tests is not None:
            match = re.search(r"ℹ tests (\d+)", output)
            failed = re.search(r"ℹ fail (\d+)", output)
            if not match or int(match.group(1)) != expected_tests or not failed or int(failed.group(1)) != 0:
                raise RuntimeError(f"{label} did not report its expected passing test count:\n{output}")
            count = int(match.group(1))
        if label == "Precision no-candle smoke":
            parsed = json.loads(output.strip().splitlines()[-1])
            if parsed.get("action") != "NO_TRADE" or parsed.get("signals") != 0:
                raise RuntimeError(f"Unexpected Precision smoke: {parsed}")
        if label == "PM-03R2 preflight":
            parsed = json.loads(output.strip().splitlines()[-1])
            if parsed.get("providerRequests") != 0 or parsed.get("acquisitionStatus") != "BLOCKED_BEFORE_PROVIDER_REQUEST":
                raise RuntimeError(f"Unexpected PM-03R2 preflight: {parsed}")
        result.append({"label": label, "command": " ".join(command), "tests": count, "output": output.strip()})
        print(f"PASS {label}" + (f": {count} tests" if count is not None else ""))
    return result


def write_patch() -> None:
    relpaths = [
        "src/core/precision/pm03r2-acquisition.ts",
        "src/core/precision/pm03r2-finage-adapter.ts",
        "tests/precision-pm03r2-acquisition.test.ts",
        "scripts/run-precision-pm03r2-preflight.ts",
        "scripts/package-precision-pm03r2.py",
    ]
    output: list[str] = []
    for rel in relpaths:
        lines = (ROOT / rel).read_text(encoding="utf-8").splitlines(keepends=True)
        output.extend(difflib.unified_diff([], lines, fromfile="/dev/null", tofile=rel, lineterm="\n"))
    (REPORT / "PM03R2_CHANGES.patch").write_text("".join(output), encoding="utf-8")


def write_results(results: list[dict[str, object]]) -> None:
    lines = [
        "# PM-03R2 test results", "",
        "Final deterministic verification from the packaging run:", "",
        "| Command | Result |", "|---|---|",
    ]
    for item in results:
        if item["tests"] is not None:
            value = f"{item['tests']} passed, 0 failed"
        elif item["label"] == "TypeScript":
            value = "PASS"
        elif item["label"] == "Precision no-candle smoke":
            value = "PASS; NO_TRADE, zero signals"
        else:
            value = "PASS; blocked before provider request, zero calls"
        lines.append(f"| {item['command']} | {value} |")
    lines += [
        "",
        "Focused regression suites total 46 passing tests. The PM-03R2 suite uses synthetic metadata and stub fetchers only. No Finage request was made.",
        "",
        "The broader project suite was not run. PM-02A previously documented four SQLite native-load failures on the host GLIBC and four missing legacy baseline artifacts. Those historical blockers were not modified.",
        "",
        "The full PM-01 test source and its historical cache inputs are not included in this archive because they embed prior outcome assertions. PM-01 was run in the repository and its passing result is recorded above. Other included tests are PM-03R2 acquisition-gate, PM-03 loader, and PM-02A protection tests.",
        "",
    ]
    (REPORT / "TEST_RESULTS.md").write_text("\n".join(lines), encoding="utf-8")


def package_files() -> list[Path]:
    selected: set[Path] = {path for path in REPORT.iterdir() if path.is_file()}
    fixed = [
        "scripts/package-precision-pm03r2.py",
        "scripts/run-precision-pm03r2-preflight.ts",
        "scripts/run-precision-research.ts",
        "src/core/precision/authorization.ts",
        "src/core/precision/pm03-loader.ts",
        "src/core/precision/pm03r2-acquisition.ts",
        "src/core/precision/pm03r2-finage-adapter.ts",
        "src/data/finage-rest.ts",
        "tests/precision-pm03r2-acquisition.test.ts",
        "tests/precision-pm03-loader.test.ts",
        "tests/precision-pm02a-protection.test.ts",
        "data/audit/precision/pm02a/09_DATA_AUTHORIZATION_POLICY.json",
        "data/audit/precision/pm02a/10_PROTECTION_TEST_RESULTS.md",
        "data/audit/precision/pm02a/14_FINAL_GATE_DECISION.md",
        "data/audit/precision/pm03r/01_RECOVERY_SUMMARY.md",
        "data/audit/precision/pm03r/09_FINAL_DECISION.md",
        "data/audit/precision/pm03/01_PM03_EXECUTIVE_SUMMARY.md",
        "data/audit/precision/pm03/10_TEST_RESULTS.md",
        "package.json",
        "package-lock.json",
        "tsconfig.json",
    ]
    selected.update(ROOT / item for item in fixed)
    missing = [path.relative_to(ROOT).as_posix() for path in selected if not path.is_file()]
    if missing:
        raise FileNotFoundError(f"Missing package files: {missing}")
    return sorted(selected, key=lambda p: p.relative_to(ROOT).as_posix())


def write_checksums(files: list[Path]) -> None:
    lines = []
    for path in files:
        rel = path.relative_to(ROOT).as_posix()
        if rel == CHECKSUMS.relative_to(ROOT).as_posix():
            continue
        lines.append(f"{hashlib.sha256(path.read_bytes()).hexdigest()}  {rel}")
    CHECKSUMS.write_text("\n".join(lines) + "\n", encoding="utf-8")


def build_and_verify() -> str:
    files = package_files()
    names = [path.relative_to(ROOT).as_posix() for path in files]
    prohibited = ("02_RAW_1M_CANDLES.csv", "phase3-holdout-results.json", "v42-2026-cache.sqlite", ".env", "credentials")
    if any(any(token.lower() in name.lower() for token in prohibited) for name in names):
        raise RuntimeError("Prohibited path selected for archive")
    with zipfile.ZipFile(ARCHIVE, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for path in files:
            zf.write(path, path.relative_to(ROOT).as_posix())
    with zipfile.ZipFile(ARCHIVE, "r") as zf:
        if zf.testzip() is not None:
            raise RuntimeError("ZIP CRC check failed")
        if set(zf.namelist()) != set(names):
            raise RuntimeError("ZIP member-list mismatch")
        for path in files:
            rel = path.relative_to(ROOT).as_posix()
            if hashlib.sha256(zf.read(rel)).digest() != hashlib.sha256(path.read_bytes()).digest():
                raise RuntimeError(f"ZIP member hash mismatch: {rel}")
        expected = {line.split("  ", 1)[1]: line.split("  ", 1)[0] for line in CHECKSUMS.read_text(encoding="utf-8").splitlines()}
        for rel, digest in expected.items():
            if hashlib.sha256(zf.read(rel)).hexdigest() != digest:
                raise RuntimeError(f"SHA256SUMS mismatch: {rel}")
    return hashlib.sha256(ARCHIVE.read_bytes()).hexdigest()


def main() -> int:
    results = run_checks()
    write_results(results)
    write_patch()
    files = package_files()
    write_checksums(files)
    files = package_files()
    archive_hash = build_and_verify()
    print(json.dumps({
        "archive": str(ARCHIVE),
        "sha256": archive_hash,
        "members": len(files),
        "zipCrc": "PASS",
        "packagedHashes": "PASS",
        "providerRequests": 0,
    }))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"PM-03R2 packaging failed: {exc}", file=sys.stderr)
        raise SystemExit(1)
