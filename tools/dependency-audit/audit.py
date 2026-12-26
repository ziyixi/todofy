#!/usr/bin/env python3
"""Audit the locked dependencies against the OSV database and fail on a finding not already known.

    python3 tools/dependency-audit/audit.py install --into PATH   # the pinned OSV-Scanner, checked by SHA-256
    python3 tools/dependency-audit/audit.py scan --scanner PATH   # what the daily workflow runs
    python3 tools/dependency-audit/audit.py scan --scanner PATH --show             # locally: name the new findings
    python3 tools/dependency-audit/audit.py scan --scanner PATH --write-baseline   # locally: record every finding

`scan` runs OSV-Scanner over LOCKFILES (OSV-Scanner reads Go's module versions from go.mod; go.sum only checks their
hashes) and keys each finding as a hash of its ecosystem, package, version and advisory id. A key missing from
known.json is new: the run prints `::error::DEPENDENCY_AUDIT_NEW_FINDINGS new=<n>` and fails, otherwise
`DEPENDENCY_AUDIT_OK`. The log never shows a package, version, advisory or the other counts: `--show` prints them
(findings, known, new, and `gone` for keys of known.json no finding has any more) and names each new finding, and it
and `--write-baseline` refuse to run in GitHub Actions. After upgrading, rewrite the baseline to drop gone keys; record
a finding in it only once it has been looked at and cannot be upgraded yet.

The scanner sends the locked package names and versions (public, like the lockfiles) to the OSV API and nothing else.
"""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import os
import subprocess
import sys
import tempfile
import urllib.request
from collections.abc import Callable
from pathlib import Path
from typing import Any

REPO = Path(__file__).resolve().parents[2]
BASELINE = Path(__file__).with_name("known.json")
LOCKFILES = ("pnpm-lock.yaml", "uv.lock", "go.mod")
# OSV-Scanner's Linux amd64 release binary, released 2026-11-09; the digest is its release's osv-scanner_SHA256SUMS
# entry, checked against the downloaded bytes.
SCANNER_VERSION = "v2.7.1"
SCANNER_SHA256 = "fb7dab19a8bd9bbe5c3189f09d4b7ee1820c9553a23bac202648a56efd2f6ee8"
SCANNER_URL = f"https://github.com/google/osv-scanner/releases/download/{SCANNER_VERSION}/osv-scanner_linux_amd64"
SCANNER_MAX_BYTES = 256 * 1024 * 1024
# OSV-Scanner exits 0 without findings and 1 with some; anything else is a failed scan.
SCANNED = (0, 1)


class Failure(Exception):
    """A fixed code the run prints and fails with."""


def install(target: Path, fetch: Callable[..., Any] = urllib.request.urlopen) -> None:
    """Download the pinned scanner to `target`, executable, only when its bytes have the pinned digest."""
    try:
        with fetch(SCANNER_URL, timeout=120) as response:
            data = response.read(SCANNER_MAX_BYTES + 1)
    except http.client.HTTPException:
        raise Failure("DEPENDENCY_AUDIT_SCANNER_FAILED") from None
    if len(data) > SCANNER_MAX_BYTES or hashlib.sha256(data).hexdigest() != SCANNER_SHA256:
        raise Failure("DEPENDENCY_AUDIT_SCANNER_DIGEST_MISMATCH")
    target.write_bytes(data)
    target.chmod(0o755)


def finding_key(ecosystem: str, name: str, version: str, advisory: str) -> str:
    return hashlib.sha256(f"{ecosystem}\0{name}\0{version}\0{advisory}".encode()).hexdigest()[:32]


def findings(report: dict) -> dict[str, tuple[str, str, str, str]]:
    """Each finding of an OSV-Scanner JSON report by its key."""
    found: dict[str, tuple[str, str, str, str]] = {}
    for result in report.get("results") or []:
        for entry in result.get("packages") or []:
            package = entry.get("package") or {}
            ecosystem, name, version = (str(package.get(field, "")) for field in ("ecosystem", "name", "version"))
            for vulnerability in entry.get("vulnerabilities") or []:
                advisory = str(vulnerability.get("id", ""))
                found[finding_key(ecosystem, name, version, advisory)] = (ecosystem, name, version, advisory)
    return found


def run_scanner(scanner: Path, root: Path = REPO, runner: Callable[..., Any] = subprocess.run) -> dict:
    """The scanner's JSON report over LOCKFILES; its own stderr (errors only) reaches the log."""
    with tempfile.TemporaryDirectory(prefix="dependency-audit-") as directory:
        output = Path(directory) / "report.json"
        command = [str(scanner), "scan", "source", "--verbosity", "error", "--format", "json"]
        command += ["--output-file", str(output)]
        for lockfile in LOCKFILES:
            command += ["--lockfile", str(root / lockfile)]
        status = runner(command, cwd=root, stdout=subprocess.DEVNULL, check=False).returncode
        if status not in SCANNED or not output.is_file():
            raise Failure("DEPENDENCY_AUDIT_SCANNER_FAILED")
        try:
            report = json.loads(output.read_text())
        except ValueError:
            raise Failure("DEPENDENCY_AUDIT_REPORT_UNREADABLE") from None
    if not isinstance(report, dict):
        raise Failure("DEPENDENCY_AUDIT_REPORT_UNREADABLE")
    return report


def read_baseline(path: Path = BASELINE) -> set[str]:
    return set(json.loads(path.read_text())["findings"])


def write_baseline(keys: set[str], path: Path = BASELINE) -> None:
    document = {
        "comment": "Hashed keys (audit.py finding_key) of the findings known when this file was last written.",
        "findings": sorted(keys),
    }
    path.write_text(json.dumps(document, indent=2) + "\n")


def scan(arguments: argparse.Namespace, environment: dict[str, str], report: dict | None = None) -> int:
    local = arguments.show or arguments.write_baseline
    if local and environment.get("GITHUB_ACTIONS") == "true":
        raise Failure("DEPENDENCY_AUDIT_LOCAL_ONLY")
    found = findings(run_scanner(arguments.scanner) if report is None else report)
    if arguments.write_baseline:
        write_baseline(set(found), arguments.baseline)
    known = read_baseline(arguments.baseline)
    new = sorted(key for key in found if key not in known)
    if arguments.show:
        still, gone = len(known & set(found)), len(known - set(found))
        print(f"DEPENDENCY_AUDIT findings={len(found)} known={still} new={len(new)} gone={gone}")
        for key in new:
            print("NEW " + " ".join(found[key]))
    if new:
        print(f"::error::DEPENDENCY_AUDIT_NEW_FINDINGS new={len(new)}")
        return 1
    print("DEPENDENCY_AUDIT_OK")
    return 0


def main(argv: list[str] | None = None, environment: dict[str, str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    commands = parser.add_subparsers(dest="command", required=True)
    installer = commands.add_parser("install", help="download the pinned OSV-Scanner and check its digest")
    installer.add_argument("--into", required=True, type=Path, help="where to write the scanner")
    scanner = commands.add_parser("scan", help="scan the lockfiles and compare with known.json")
    scanner.add_argument("--scanner", required=True, type=Path, help="the installed OSV-Scanner")
    scanner.add_argument("--baseline", default=BASELINE, type=Path, help=argparse.SUPPRESS)
    scanner.add_argument("--show", action="store_true", help="name each new finding (not in GitHub Actions)")
    scanner.add_argument("--write-baseline", action="store_true", help="record every finding (not in GitHub Actions)")
    arguments = parser.parse_args(argv)
    try:
        if arguments.command == "install":
            install(arguments.into)
            print(f"DEPENDENCY_AUDIT_SCANNER_INSTALLED {SCANNER_VERSION}")
            return 0
        return scan(arguments, dict(os.environ) if environment is None else environment)
    except Failure as failure:
        print(f"::error::{failure}")
        return 1
    except OSError:
        print("::error::DEPENDENCY_AUDIT_SCANNER_FAILED")
        return 1


if __name__ == "__main__":
    sys.exit(main())
