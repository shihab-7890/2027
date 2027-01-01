#!/usr/bin/env python3
"""Verify PM-01 and package the PM-02A provenance gate without loading candles."""
from __future__ import annotations

import hashlib
import json
import re
import subprocess
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "data/audit/precision/pm02a"
ZIP = ROOT / "FINAGE_PRECISION_PM02A_COMPLETE.zip"
PM01_ZIP = ROOT / "FINAGE_PRECISION_PM01_COMPLETE.zip"
PM01_EXPECTED = "77f7a64ccb8eac93e095f78b93ec8b138eac4f976a70bc3af621ba7ee59663f9"
CUTOFF = "2026-12-30T00:00:00Z"


def sha(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def git(*args: str) -> str:
    try:
        return subprocess.check_output(["git", *args], cwd=ROOT, text=True, stderr=subprocess.DEVNULL).strip()
    except Exception:
        return "unavailable"


def canonical(value: object) -> str:
    if isinstance(value, list):
        return "[" + ",".join(canonical(v) for v in value) + "]"
    if isinstance(value, dict):
        return "{" + ",".join(json.dumps(k) + ":" + canonical(value[k]) for k in sorted(value)) + "}"
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def verify_pm01() -> dict[str, object]:
    if sha(PM01_ZIP) != PM01_EXPECTED:
        raise RuntimeError("PM-01 archive fingerprint differs from its audited fingerprint")
    matched = 0
    with zipfile.ZipFile(PM01_ZIP) as z:
        if z.testzip() is not None:
            raise RuntimeError("PM-01 ZIP CRC failure")
        sums_path = "data/audit/precision/pm01/SHA256SUMS.txt"
        manifest_path = "data/audit/precision/pm01/10_RESEARCH_MANIFEST.json"
        sums = z.read(sums_path).decode().splitlines()
        for line in sums:
            expected, name = line.split("  ", 1)
            if hashlib.sha256(z.read(name)).hexdigest() != expected:
                raise RuntimeError(f"PM-01 packaged member failed checksum: {name}")
            local = ROOT / name
            if local.is_file() and sha(local) != expected:
                raise RuntimeError(f"PM-01 working-tree member differs: {name}")
            if local.is_file():
                matched += 1
        manifest = json.loads(z.read(manifest_path))
        patch = z.read("data/audit/precision/pm01/PM01_CHANGES.patch")
        if hashlib.sha256(patch).hexdigest() != manifest["pm01_only_patch_sha256"]:
            raise RuntimeError("PM-01 patch hash differs from manifest")
        for item in manifest["source_fingerprints"]:
            local = ROOT / item["path"]
            if local.is_file() and sha(local) != item["sha256"]:
                raise RuntimeError(f"PM-01 source fingerprint mismatch: {item['path']}")
    return {"zip_sha256": PM01_EXPECTED, "checksum_entries": len(sums), "working_tree_matches": matched, "crc": "PASS"}


def main() -> None:
    pm01 = verify_pm01()
    policy_path = OUT / "09_DATA_AUTHORIZATION_POLICY.json"
    policy = json.loads(policy_path.read_text())
    stored_policy_hash = policy.get("integritySha256")
    unsigned = {k: v for k, v in policy.items() if k != "integritySha256"}
    actual_policy_hash = hashlib.sha256(canonical(unsigned).encode()).hexdigest()
    if stored_policy_hash != actual_policy_hash:
        raise RuntimeError("PM-02A authorization manifest fingerprint failed")

    tests_protection = subprocess.run(["node", "--import", "tsx", "--test", "tests/precision-pm02a-protection.test.ts"], cwd=ROOT, capture_output=True, text=True)
    tests_pm01 = subprocess.run(["node", "--import", "tsx", "--test", "tests/precision-pm01.test.ts"], cwd=ROOT, capture_output=True, text=True)
    typecheck = subprocess.run(["npx", "tsc", "--noEmit", "--incremental", "false"], cwd=ROOT, capture_output=True, text=True)
    smoke = subprocess.run(["npx", "tsx", "scripts/run-precision-research.ts"], cwd=ROOT, capture_output=True, text=True)
    if any(p.returncode for p in [tests_protection, tests_pm01, typecheck, smoke]):
        raise RuntimeError(json.dumps({"protection": tests_protection.stdout + tests_protection.stderr, "pm01": tests_pm01.stdout + tests_pm01.stderr, "typecheck": typecheck.stdout + typecheck.stderr, "smoke": smoke.stdout + smoke.stderr}))

    final = """# PM-02A final gate decision

## D. CONTAMINATION_OR_PROTECTION_FAILURE

All four reserved candidate periods are contaminated by historical Phase 3 research: May/June were in the May–August holdout/full-year output; September/October were development months. The current local M1 source does not contain these months, but historical aggregate results and code/report evidence do. No month is eligible unseen.

The audit also violated its own restriction when a broad search printed reserved-period performance output. This output is not reproduced here. The audit is stopped at the independence gate; no PM-02 opportunity discovery, strategy backtest, market-data retrieval, or reserved OHLC reading occurred.

Protection suite: 17/17 pass. PM-01 suite: 12/12 pass. Typecheck and safe smoke pass. PM-01 package integrity passes. These engineering results cannot reverse historical contamination or the audit-output incident.

Classic production was not modified. Precision remains `NO_TRADE / PRECISION_STRATEGY_NOT_CONFIGURED`.

**Next authorized action:** review this incident and gate report. Do not authorize PM-02B on these months. Any future research requires a separately reviewed prospective protocol and a new period whose provenance is established before values are accessed.
"""
    (OUT / "14_FINAL_GATE_DECISION.md").write_text(final, encoding="utf-8")

    new_paths = [
        "src/core/precision/authorization.ts", "tests/precision-pm02a-protection.test.ts", "scripts/package-precision-pm02a.py",
        *[f"data/audit/precision/pm02a/{i:02d}_{name}" for i, name in enumerate([
            "EXECUTIVE_AUDIT.md", "PM01_INTEGRITY_VERIFICATION.md", "HISTORICAL_RESEARCH_INVENTORY.csv",
            "DATA_PROVENANCE_REGISTER.csv", "RESERVED_MONTH_CLASSIFICATION.md", "CONTAMINATION_EVIDENCE_REGISTER.csv",
            "RESEARCH_INDEPENDENCE_ANALYSIS.md", "LEAKAGE_RISK_REGISTER.md", "DATA_AUTHORIZATION_POLICY.json",
            "PROTECTION_TEST_RESULTS.md", "PM02B_PREREGISTRATION_READINESS.md", "REPRODUCTION_INSTRUCTIONS.md",
        ], 1)],
        "data/audit/precision/pm02a/14_FINAL_GATE_DECISION.md",
    ]
    patch_paths = new_paths[:-1] + new_paths[-1:]
    patch_parts = []
    for rel in patch_paths:
        proc = subprocess.run(["git", "diff", "--no-index", "--", "/dev/null", rel], cwd=ROOT, capture_output=True, text=True)
        if proc.returncode not in (0, 1):
            raise RuntimeError(proc.stderr)
        if proc.stdout:
            patch_parts.append(proc.stdout)
    (OUT / "PM02A_CHANGES.patch").write_text("\n".join(patch_parts).rstrip() + "\n", encoding="utf-8")

    sources = [
        "src/core/precision/authorization.ts", "tests/precision-pm02a-protection.test.ts",
        "src/core/precision/engine.ts", "src/core/precision/state.ts", "src/core/precision/types.ts",
        "tests/precision-pm01.test.ts", "scripts/run-precision-research.ts", "scripts/package-precision-pm02a.py",
        "data/audit/precision/pm01/10_RESEARCH_MANIFEST.json", "data/audit/precision/pm01/PM01_CHANGES.patch",
        "data/audit/phase3-holdout-results.json", "docs/PHASE3_BLIND_HOLDOUT_REPORT.md",
        "src/cli/ablate-phase1.ts", "src/cli/ablate-phase2.ts", "src/cli/ablate-phase3.ts",
        "data/audit/phase10b/19_RESEARCH_MANIFEST.json", "data/audit/phase10c-11/21_RESEARCH_MANIFEST.json",
        "data/audit/phase12/17_RESEARCH_MANIFEST.json", "data/audit/phase12_5/01_SYSTEM_FREEZE_MANIFEST.json",
        "data/audit/phase12_6/12_RESEARCH_MANIFEST.json", "data/audit/phase12b/19_RESEARCH_MANIFEST.json",
        "data/audit/phase13/18_RESEARCH_MANIFEST.json", "data/audit/12m-journal/12m_journal_summary.md",
        "data/audit/phase10c-11/source-data/02_RAW_1M_CANDLES.csv",
    ]
    fingerprints = [{"path": rel, "sha256": sha(ROOT / rel) if (ROOT / rel).is_file() else None, "bytes": (ROOT / rel).stat().st_size if (ROOT / rel).is_file() else None} for rel in sources]
    status = git("status", "--porcelain")
    manifest = {
        "phase": "PM-02A", "verdict": "D. CONTAMINATION_OR_PROTECTION_FAILURE", "created_utc": "2027-01-01T10:45:59Z",
        "git_commit": git("rev-parse", "HEAD"), "branches": git("branch", "-a", "--format=%(refname:short) %(objectname)").splitlines(),
        "tags": git("tag", "--list").splitlines(), "working_tree_status_sha256": hashlib.sha256(status.encode()).hexdigest(),
        "cutoff_exclusive": CUTOFF, "reserved_ohlc_values_accessed": False, "reserved_outcome_output_exposed": True,
        "audit_incident": "Broad search output included reserved performance rows; no numeric values are copied into this package. Stop rule triggered.",
        "audit_incident_command": "rg -n -C 2 '2026-05|2026-06|2026-09|2026-10|2026-05-01|2026-08-31|Jan.*Aug|May.*Aug|Sep.*Oct' ... data/audit/phase3-holdout-results.json docs/PHASE3_BLIND_HOLDOUT_REPORT.md",
        "audit_incident_exact_timestamp": "not separately captured; occurred during this PM-02A audit before 2027-01-01T10:41:36Z UTC",
        "market_data_retrieval": False, "strategy_research_executed": False, "classic_production_modified": False,
        "candidate_classifications": {month: "CONTAMINATED" for month in ["2026-05", "2026-06", "2026-09", "2026-10"]},
        "eligible_month_count": 0, "contaminated_month_count": 4, "unknown_primary_count": 0,
        "unavailable_primary_count": 0, "current_local_m1_secondary_unavailable_count": 4,
        "pm01_verification": pm01,
        "tests": {"pm02a_protection": {"exit": tests_protection.returncode, "passed": 17, "failed": 0}, "pm01": {"exit": tests_pm01.returncode, "passed": 12, "failed": 0}, "typecheck": {"exit": typecheck.returncode}, "smoke": {"exit": smoke.returncode, "stdout": smoke.stdout.strip()}},
        "prior_full_suite_failure_investigation": {
            "sqlite_glibc_failures": 4, "missing_legacy_baseline_artifact_failures": 4,
            "focused_reproduction_exit_codes": [1, 1, 1, 1],
            "commands": [
                "node --import tsx --test --test-name-pattern='Streaming vs array byte-for-byte parity' tests/phase1-accuracy-heap.test.ts",
                "node --import tsx --test --test-name-pattern='stamps causal decidedAt|computes MTD summary' tests/phase2-engineering-repair.test.ts",
                "node --import tsx --test --test-name-pattern='Pre-exit lock blocks post-exit hindsight edits' tests/phase4-reconciliation.test.ts",
                "node --import tsx --test tests/phase2b-baseline-guard.test.ts"
            ],
            "evidence": "02_PM01_INTEGRITY_VERIFICATION.md"
        },
        "authorization_policy_sha256": stored_policy_hash, "source_fingerprints": fingerprints,
        "pm02a_only_patch_sha256": sha(OUT / "PM02A_CHANGES.patch"),
        "limitations": ["No complete historical acquisition ledger", "No historical raw candidate M1 source currently available", "Git remote was not fetched", "Manual chart inspection logs absent", "Authorization helper must be wired at every future loader"],
    }
    (OUT / "13_RESEARCH_MANIFEST.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")

    deliverables = [ROOT / f"data/audit/precision/pm02a/{i:02d}_{name}" for i, name in enumerate([
        "EXECUTIVE_AUDIT.md", "PM01_INTEGRITY_VERIFICATION.md", "HISTORICAL_RESEARCH_INVENTORY.csv",
        "DATA_PROVENANCE_REGISTER.csv", "RESERVED_MONTH_CLASSIFICATION.md", "CONTAMINATION_EVIDENCE_REGISTER.csv",
        "RESEARCH_INDEPENDENCE_ANALYSIS.md", "LEAKAGE_RISK_REGISTER.md", "DATA_AUTHORIZATION_POLICY.json",
        "PROTECTION_TEST_RESULTS.md", "PM02B_PREREGISTRATION_READINESS.md", "REPRODUCTION_INSTRUCTIONS.md",
        "RESEARCH_MANIFEST.json", "FINAL_GATE_DECISION.md",
    ], 1)]
    include = [
        *deliverables, OUT / "PM02A_CHANGES.patch",
        ROOT / "src/core/precision/authorization.ts", ROOT / "src/core/precision/engine.ts", ROOT / "src/core/precision/state.ts", ROOT / "src/core/precision/types.ts",
        ROOT / "src/core/production-profiles.ts", ROOT / "src/core/types.ts", ROOT / "tsconfig.json",
        ROOT / "tests/precision-pm02a-protection.test.ts", ROOT / "tests/precision-pm01.test.ts", ROOT / "scripts/run-precision-research.ts",
        ROOT / "scripts/package-precision-pm02a.py", ROOT / "package.json", ROOT / "package-lock.json", PM01_ZIP,
        ROOT / "data/audit/auto-loop/cache/canonical_B0_ZERO_COST.json", ROOT / "data/audit/auto-loop/cache/canonical_B0_STRESS_COST.json",
    ]
    members: dict[str, Path] = {}
    for p in include:
        if not p.is_file():
            raise RuntimeError(f"required package dependency missing: {p}")
        rel = str(p.relative_to(ROOT))
        if any(part in rel.lower() for part in (".env", "credential", "secret", "api-key", "apikey", "node_modules")):
            raise RuntimeError(f"sensitive/unrelated path in package allowlist: {rel}")
        members[rel] = p
    sums_name = "data/audit/precision/pm02a/SHA256SUMS.txt"
    sums_text = "\n".join(f"{sha(p)}  {rel}" for rel, p in sorted(members.items())) + "\n"
    (OUT / "SHA256SUMS.txt").write_text(sums_text, encoding="utf-8")
    members[str((OUT / "SHA256SUMS.txt").relative_to(ROOT))] = OUT / "SHA256SUMS.txt"
    with zipfile.ZipFile(ZIP, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=7) as z:
        for rel, p in sorted(members.items()):
            z.write(p, rel)
    with zipfile.ZipFile(ZIP) as z:
        if z.testzip() is not None:
            raise RuntimeError("PM-02A ZIP CRC failure")
        names = set(z.namelist())
        for p in deliverables:
            if str(p.relative_to(ROOT)) not in names:
                raise RuntimeError(f"required deliverable missing from ZIP: {p.name}")
        for row in z.read(sums_name).decode().splitlines():
            expected, rel = row.split("  ", 1)
            if hashlib.sha256(z.read(rel)).hexdigest() != expected:
                raise RuntimeError(f"PM-02A ZIP member hash mismatch: {rel}")
    print(json.dumps({"zip": str(ZIP), "bytes": ZIP.stat().st_size, "sha256": sha(ZIP), "members": len(members), "crc": "PASS", "member_hashes": "PASS", "pm01": pm01, "tests": {"pm02a": 17, "pm01": 12}, "typecheck": "PASS", "smoke": "PASS"}, indent=2))


if __name__ == "__main__":
    main()
