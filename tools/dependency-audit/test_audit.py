"""The dependency audit fails on new findings only and names none in the log (synthetic reports throughout)."""

import argparse
import contextlib
import hashlib
import http.client
import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import audit

KNOWN = ("npm", "synthetic-known", "1.0.0", "GHSA-synt-hetc-0001")
NEW = ("PyPI", "synthetic-new", "2.0.0", "PYSEC-0000-0002")


def report(*findings):
    packages = [
        {
            "package": {"ecosystem": ecosystem, "name": name, "version": version},
            "vulnerabilities": [{"id": advisory}],
        }
        for ecosystem, name, version, advisory in findings
    ]
    return {"results": [{"source": {"path": "synthetic.lock"}, "packages": packages}]}


class Scan(unittest.TestCase):
    def test_a_cut_download_leaves_no_scanner(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "scanner"
            fetch = mock.MagicMock()
            fetch.return_value.__enter__.return_value.read.side_effect = http.client.IncompleteRead(b"synthetic")
            with self.assertRaisesRegex(audit.Failure, "^DEPENDENCY_AUDIT_SCANNER_FAILED$"):
                audit.install(target, fetch)
            self.assertFalse(target.exists())

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.baseline = self.root / "known.json"
        audit.write_baseline({audit.finding_key(*KNOWN)}, self.baseline)

    def scan(self, found, environment=None, **flags):
        arguments = argparse.Namespace(
            scanner=Path("unused"),
            baseline=self.baseline,
            show=flags.get("show", False),
            write_baseline=flags.get("write_baseline", False),
        )
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            try:
                code = audit.scan(arguments, environment or {}, report(*found))
            except audit.Failure as failure:
                return None, str(failure)
        return code, out.getvalue()

    def test_known_findings_pass_and_a_new_one_fails_with_its_count_alone(self):
        self.assertEqual(self.scan([KNOWN]), (0, "DEPENDENCY_AUDIT_OK\n"))
        self.assertEqual(self.scan([]), (0, "DEPENDENCY_AUDIT_OK\n"))
        code, out = self.scan([KNOWN, NEW], {"GITHUB_ACTIONS": "true"})
        self.assertEqual((code, out), (1, "::error::DEPENDENCY_AUDIT_NEW_FINDINGS new=1\n"))
        self.assertNotIn("synthetic", out)

    def test_show_names_new_findings_and_counts_gone_keys_outside_actions_only(self):
        code, out = self.scan([NEW], show=True)
        self.assertEqual(code, 1)
        self.assertIn("DEPENDENCY_AUDIT findings=1 known=0 new=1 gone=1\n", out)
        self.assertIn("NEW PyPI synthetic-new 2.0.0 PYSEC-0000-0002\n", out)
        self.assertEqual(self.scan([NEW], {"GITHUB_ACTIONS": "true"}, show=True), (None, "DEPENDENCY_AUDIT_LOCAL_ONLY"))
        self.assertEqual(
            self.scan([NEW], {"GITHUB_ACTIONS": "true"}, write_baseline=True), (None, "DEPENDENCY_AUDIT_LOCAL_ONLY")
        )

    def test_write_baseline_records_hashed_keys_only(self):
        self.assertEqual(self.scan([KNOWN, NEW], write_baseline=True), (0, "DEPENDENCY_AUDIT_OK\n"))
        text = self.baseline.read_text()
        self.assertNotIn("synthetic", text)
        self.assertEqual(json.loads(text)["findings"], sorted([audit.finding_key(*KNOWN), audit.finding_key(*NEW)]))

    def test_the_repository_baseline_holds_keys_only(self):
        document = json.loads(audit.BASELINE.read_text())
        self.assertEqual(set(document), {"comment", "findings"})
        self.assertEqual(document["findings"], sorted(set(document["findings"])))
        for key in document["findings"]:
            self.assertRegex(key, r"^[0-9a-f]{32}$")


class Scanner(unittest.TestCase):
    def test_the_scanner_reads_each_lockfile_and_a_failed_scan_fails(self):
        commands, exits = [], []

        def runner(command, **_):
            commands.append(command)
            output = Path(command[command.index("--output-file") + 1])
            if exits[-1] in audit.SCANNED:
                output.write_text(json.dumps(report(KNOWN)))
            return subprocess.CompletedProcess(command, exits[-1])

        for status in (0, 1):
            exits.append(status)
            found = audit.findings(audit.run_scanner(Path("/synthetic/osv-scanner"), Path("/repo"), runner))
            self.assertEqual(list(found.values()), [KNOWN])
        lockfiles = [commands[0][index + 1] for index, part in enumerate(commands[0]) if part == "--lockfile"]
        self.assertEqual(lockfiles, ["/repo/pnpm-lock.yaml", "/repo/uv.lock", "/repo/go.mod"])
        self.assertEqual(commands[0][:3], ["/synthetic/osv-scanner", "scan", "source"])
        for status in (127, 128):
            exits.append(status)
            with self.assertRaisesRegex(audit.Failure, "DEPENDENCY_AUDIT_SCANNER_FAILED"):
                audit.run_scanner(Path("/synthetic/osv-scanner"), Path("/repo"), runner)

    def test_install_writes_only_bytes_with_the_pinned_digest(self):
        class Response(io.BytesIO):
            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "osv-scanner"
            with self.assertRaisesRegex(audit.Failure, "DEPENDENCY_AUDIT_SCANNER_DIGEST_MISMATCH"):
                audit.install(target, lambda url, timeout: Response(b"synthetic tampered binary"))
            self.assertFalse(target.exists())
            payload = b"synthetic scanner"
            original = audit.SCANNER_SHA256
            audit.SCANNER_SHA256 = hashlib.sha256(payload).hexdigest()
            try:
                audit.install(target, lambda url, timeout: Response(payload))
            finally:
                audit.SCANNER_SHA256 = original
            self.assertEqual(target.read_bytes(), payload)
            self.assertTrue(target.stat().st_mode & 0o100)
        self.assertIn(f"/download/{audit.SCANNER_VERSION}/osv-scanner_linux_amd64", audit.SCANNER_URL)
        self.assertRegex(audit.SCANNER_SHA256, r"^[0-9a-f]{64}$")


if __name__ == "__main__":
    unittest.main()
