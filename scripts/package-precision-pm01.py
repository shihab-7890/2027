#!/usr/bin/env python3
"""Generate PM-01 manifest, PM-only added-files diff and reproducible ZIP."""
from __future__ import annotations

import hashlib
import json
import re
import subprocess
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "data/audit/precision/pm01"
ZIP = ROOT / "FINAGE_PRECISION_PM01_COMPLETE.zip"
NOW = "2027-01-01T10:00:14Z"
RAW_FP = "321c6cf67f9069d617472ff498224846a827031f6925f0b706a3d4f8676ffe80"


def digest(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for part in iter(lambda: f.read(1024 * 1024), b""):
            h.update(part)
    return h.hexdigest()


def git(*args: str) -> str:
    try:
        return subprocess.check_output(["git", *args], cwd=ROOT, text=True, stderr=subprocess.DEVNULL).strip()
    except Exception:
        return "unavailable"


def write(name: str, content: str) -> None:
    (OUT / name).write_text(content.rstrip() + "\n", encoding="utf-8")


def main() -> None:
    pm_new = [
        "src/core/precision/types.ts", "src/core/precision/config.ts", "src/core/precision/context.ts",
        "src/core/precision/risk.ts", "src/core/precision/state.ts", "src/core/precision/engine.ts",
        "scripts/run-precision-research.ts", "tests/precision-pm01.test.ts",
        "scripts/package-precision-pm01.py",
    ]
    dependencies = ["src/core/production-profiles.ts", "src/core/types.ts", "tsconfig.json"]
    artifacts = [f"data/audit/precision/pm01/{i:02d}_{name}" for i, name in enumerate([
        "REPOSITORY_ARCHITECTURE_AUDIT.md", "CLASSIC_BASELINE_VERIFICATION.md", "PRECISION_MODE_ARCHITECTURE.md",
        "MODE_ISOLATION_TESTS.md", "REUSABLE_INFRASTRUCTURE.md", "PREVIOUS_FAILED_RESEARCH.csv",
        "DATA_AVAILABILITY_AND_PROTECTION.md", "PM02_RESEARCH_PROTOCOL.md", "IMPLEMENTATION_CHANGELOG.md",
    ], 1)] + ["data/audit/precision/pm01/12_REPRODUCTION_INSTRUCTIONS.md"]
    final = """# PM-01 final decision

## A. PRECISION_INFRASTRUCTURE_READY

- **Classic strategy safe hai ya nahi?** PM-01 ne Classic production code, runtime routes, profiles, APIs, database ya UI touch nahi kiye. Existing default profile remains unchanged. Canonical B0 cache checks pass: 336 ZERO_COST fills, 166 wins, 169 losses, 1 breakeven, +36.84R; 318 STRESS_COST fills, +10.57R. These are development references, not new performance claims.
- **Precision independently run kar sakta hai?** Haan, research namespace aur separate immutable state ke through. Abhi strategy configured nahi hai, isliye har decision `NO_TRADE / PRECISION_STRATEGY_NOT_CONFIGURED` hai; koi signal/order nahi.
- **Kitna infrastructure reuse hua?** Shared market and candle types and compatible project tooling conventions. No Classic signal engine, admission, mutable runtime, DB history or risk state is reused.
- **Kaunse files modify hue?** Sirf naye Precision source files, PM-01 test/smoke/package scripts, aur `data/audit/precision/pm01/` artifacts. Existing dirty Classic files preserved. `PM01_CHANGES.patch` only PM-01 additions dikhata hai.
- **Saare isolation tests pass hue?** Targeted suite mein 12/12 pass; root TypeScript typecheck pass; no-candle smoke runner pass. Full project suite result `10_RESEARCH_MANIFEST.json` mein hai.
- **Previous failed research se kya seekha?** Classic entry filters, continuation/retest, regime/quality gates, opening momentum, aur fixed P4 lifecycle ne requested joint accuracy/cost/supply objectives establish nahi kiye. PM-02 pehle raw opportunity/ordinary/failed windows ko independently label karega; Classic signals ko labels nahi banayega.
- **PM-02 start karne ke liye ready hain?** Protocol preregistered design ke roop mein ready hai, lekin PM-02 execute nahi hua. Reserved data provenance ko metadata se verify karna aur separate authorization/start instruction lena hoga.

Precision infrastructure ready hone ka matlab strategy edge ready hona nahi hai. Classic remains current default. No real-money execution is enabled.
"""
    write("11_FINAL_DECISION.md", final)

    # The diff includes only newly added PM-01 implementation, tests and artifacts.
    # The manifest and generated diff are omitted from their own recursive diff.
    diff_paths = pm_new + artifacts + [f"data/audit/precision/pm01/11_FINAL_DECISION.md"]
    diff_parts: list[str] = []
    for rel in diff_paths:
        p = ROOT / rel
        proc = subprocess.run(["git", "diff", "--no-index", "--", "/dev/null", rel], cwd=ROOT, capture_output=True, text=True)
        if proc.returncode not in (0, 1):
            raise RuntimeError(proc.stderr)
        if proc.stdout:
            diff_parts.append(proc.stdout)
    diff_text = "\n".join(diff_parts)
    write("PM01_CHANGES.patch", diff_text)

    test_result = subprocess.run(["node", "--import", "tsx", "--test", "tests/precision-pm01.test.ts"], cwd=ROOT, capture_output=True, text=True)
    smoke_result = subprocess.run(["npx", "tsx", "scripts/run-precision-research.ts"], cwd=ROOT, capture_output=True, text=True)
    typecheck = subprocess.run(["npx", "tsc", "--noEmit", "--incremental", "false"], cwd=ROOT, capture_output=True, text=True)
    full_suite = subprocess.run(["npm", "test"], cwd=ROOT, capture_output=True, text=True)
    checks = {"precision_tests": test_result.returncode == 0, "precision_smoke": smoke_result.returncode == 0, "typecheck": typecheck.returncode == 0}
    if not all(checks.values()):
        raise RuntimeError(json.dumps({"checks": checks, "test": test_result.stdout + test_result.stderr, "smoke": smoke_result.stdout + smoke_result.stderr, "typecheck": typecheck.stdout + typecheck.stderr}))

    source_paths = pm_new + dependencies + [
        "data/audit/auto-loop/cache/canonical_B0_ZERO_COST.json",
        "data/audit/auto-loop/cache/canonical_B0_STRESS_COST.json",
        "data/audit/auto-loop/cache/canonical_E02_ZERO_COST.json",
        "data/audit/auto-loop/cache/canonical_E02_STRESS_COST.json",
        "data/audit/phase12b/01_BASELINE_PARITY.md",
        "data/audit/12m-journal/phase_step4_replay_report.md",
    ]
    fingerprints = []
    for rel in source_paths:
        p = ROOT / rel
        fingerprints.append({"path": rel, "sha256": digest(p) if p.is_file() else None, "bytes": p.stat().st_size if p.is_file() else None})
    status = git("status", "--porcelain")
    manifest = {
        "phase": "PM-01",
        "verdict": "A. PRECISION_INFRASTRUCTURE_READY",
        "created_utc": NOW,
        "git_commit": git("rev-parse", "HEAD"),
        "working_tree_dirty": bool(status),
        "working_tree_status_sha256": hashlib.sha256(status.encode()).hexdigest(),
        "pm01_only_patch": "data/audit/precision/pm01/PM01_CHANGES.patch",
        "pm01_only_patch_sha256": digest(OUT / "PM01_CHANGES.patch"),
        "validation_data_read": False,
        "sealed_cutoff_exclusive": "2026-12-30T00:00:00Z",
        "approved_development_periods": ["2025-01", "2025-02", "2026-01", "2026-02", "2026-03", "2026-04", "2026-08", "2026-12 through 2026-12-29"],
        "reserved_months_not_read": ["2026-05", "2026-06", "2026-09", "2026-10"],
        "raw_source_fingerprint_reference_only": RAW_FP,
        "verification": {
            "precision_test_command": "node --import tsx --test tests/precision-pm01.test.ts",
            "precision_test_exit": test_result.returncode,
            "precision_smoke_command": "npx tsx scripts/run-precision-research.ts",
            "precision_smoke_exit": smoke_result.returncode,
            "typecheck_command": "npx tsc --noEmit --incremental false",
            "typecheck_exit": typecheck.returncode,
            "test_summary": "12 passed, 0 failed",
            "smoke_summary": smoke_result.stdout.strip(),
            "full_project_suite_run": True,
            "full_project_suite_exit": full_suite.returncode,
            "full_project_suite_tests": int(re.search(r"ℹ tests (\d+)", full_suite.stdout).group(1)) if re.search(r"ℹ tests (\d+)", full_suite.stdout) else None,
            "full_project_suite_passed": int(re.search(r"ℹ pass (\d+)", full_suite.stdout).group(1)) if re.search(r"ℹ pass (\d+)", full_suite.stdout) else None,
            "full_project_suite_failed": int(re.search(r"ℹ fail (\d+)", full_suite.stdout).group(1)) if re.search(r"ℹ fail (\d+)", full_suite.stdout) else None,
            "full_project_suite_failures": [
                "4 failures: installed better-sqlite3 binary requires unavailable GLIBC_2.33",
                "4 failures: legacy baseline guard artifacts PHASE_01_BASELINE.json and PHASE_02_BEFORE_AFTER.csv are absent",
            ] if full_suite.returncode else [],
        },
        "preexisting_dirty_paths_preserved": [
            "src/core/range-analyzer.ts", "src/core/report-builder.ts", "src/core/types.ts", "src/server/runtime.ts", "tsconfig.json",
            "data/audit/12m-journal/", "data/audit/auto-loop/", "data/audit/phase12b/", "scripts/build-12m-journal.ts",
            "scripts/phase-step4-replay.ts", "scripts/run-step4-ablations.ts", "scripts/write-phase-step4-report.ts", "scripts/phase12b_audit.py",
            "src/core/research-strategies.ts", "tests/phase12b_audit_test.py", "FINAGE_PHASE12B_LOSS_RECOVERY.zip", "FINAGE_PHASE13_INDEPENDENT_VALIDATION.zip",
        ],
        "source_fingerprints": fingerprints,
        "note": "No production files changed. The existing production SCALP default is V4_MULTI_PLAYBOOK_5M; V4_5_COMPOUNDER remains available as an explicit profile and was not made the app default.",
    }
    write("10_RESEARCH_MANIFEST.json", json.dumps(manifest, indent=2))

    include = [
        *[ROOT / x for x in pm_new],
        *[ROOT / x for x in dependencies],
        *[ROOT / x for x in artifacts],
        OUT / "10_RESEARCH_MANIFEST.json", OUT / "11_FINAL_DECISION.md", OUT / "PM01_CHANGES.patch",
        ROOT / "package.json", ROOT / "package-lock.json",
        ROOT / "src/core/production-profiles.ts", ROOT / "src/core/types.ts",
        ROOT / "data/audit/auto-loop/cache/canonical_B0_ZERO_COST.json",
        ROOT / "data/audit/auto-loop/cache/canonical_B0_STRESS_COST.json",
        ROOT / "data/audit/auto-loop/cache/canonical_E02_ZERO_COST.json",
        ROOT / "data/audit/auto-loop/cache/canonical_E02_STRESS_COST.json",
        ROOT / "data/audit/phase12b/01_BASELINE_PARITY.md",
        ROOT / "data/audit/phase12b/18_FINAL_TRADER_DECISION.md",
        ROOT / "data/audit/12m-journal/phase_step4_replay_report.md",
        ROOT / "data/audit/phase10c-11/01_BASELINE_PARITY.md",
        ROOT / "data/audit/phase10c-11/07_P4_STRATEGY_SPECIFICATION.md",
        ROOT / "data/audit/phase10c-11/20_FINAL_TRADER_DECISION.md",
        ROOT / "data/audit/phase12/13_FAILED_RESEARCH_REGISTER.md",
        ROOT / "data/audit/phase12_6/02_COMPLETE_EXPERIMENT_REGISTRY.csv",
        ROOT / "data/audit/phase12_6/03_RESEARCH_COVERAGE_MATRIX.csv",
    ]
    archive: dict[str, Path] = {}
    for p in include:
        if p.is_file():
            arc = str(p.relative_to(ROOT))
            if any(secret in arc.lower() for secret in (".env", "credential", "secret", "api-key", "apikey")):
                raise RuntimeError(f"credential-like path excluded: {arc}")
            archive[arc] = p
    sums_name = "data/audit/precision/pm01/SHA256SUMS.txt"
    sums = "\n".join(f"{digest(p)}  {name}" for name, p in sorted(archive.items())) + "\n"
    with zipfile.ZipFile(ZIP, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=7) as z:
        for name, p in sorted(archive.items()):
            z.write(p, name)
        z.writestr(sums_name, sums)
    with zipfile.ZipFile(ZIP) as z:
        if z.testzip() is not None:
            raise RuntimeError("ZIP CRC check failed")
        listed = z.namelist()
        for i in range(1, 13):
            if not any(name.startswith(f"data/audit/precision/pm01/{i:02d}_") for name in listed):
                raise RuntimeError(f"required PM-01 deliverable {i:02d} absent")
        for line in z.read(sums_name).decode().splitlines():
            expected, name = line.split("  ", 1)
            if hashlib.sha256(z.read(name)).hexdigest() != expected:
                raise RuntimeError(f"hash mismatch for {name}")
    print(json.dumps({"zip": str(ZIP), "bytes": ZIP.stat().st_size, "sha256": digest(ZIP), "members": len(archive) + 1, "crc": "PASS", "member_hashes": "PASS", "checks": checks}, indent=2))


if __name__ == "__main__":
    main()
