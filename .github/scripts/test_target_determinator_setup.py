"""Run the Target Determinator installer with real curl against a synthetic loopback download service."""

import hashlib
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from test_bazel_setup import DownloadService, quick_retries
from workflow_sources import ROOT, workflow_data

STEP = "Install fixed Target Determinator"
VERSION = "v0.34.0"
SOURCE = (
    f"https://github.com/bazel-contrib/target-determinator/releases/download/{VERSION}/target-determinator.linux.amd64"
)
SHA256 = "115e1c63d39e2cd0d0b011c9fadc80f059f021176a4ae0de2232cdd83b1f8011"
PAYLOAD = b"synthetic Target Determinator download\n"


def install_script(workflow=".github/workflows/ci.yml", job="changes"):
    steps = workflow_data(ROOT / workflow)["jobs"][job]["steps"]
    return next(step["run"] for step in steps if step.get("name") == STEP)


def run_installer(directory, url):
    """Replace only the URL, the checksum and the retry wait in the workflow's own shell step, never run the binary."""
    script = install_script()
    if script.count(SOURCE) != 1 or script.count(SHA256) != 1:
        raise AssertionError("The installer source or checksum changed")
    script = quick_retries(script).replace(SOURCE, url).replace(SHA256, hashlib.sha256(PAYLOAD).hexdigest())
    temporary = Path(directory)
    runner = temporary / "runner"
    output = runner / "bazel-tools/target-determinator"
    github_path = temporary / "github-path"
    environment = {
        **os.environ,
        "RUNNER_TEMP": str(runner),
        "GITHUB_PATH": str(github_path),
        "NO_PROXY": "127.0.0.1",
        "no_proxy": "127.0.0.1",
    }
    if sys.platform == "darwin":
        # macOS sha256sum lacks GNU options; shasum performs the same real checksum verification.
        tools = temporary / "checksum-tools"
        tools.mkdir()
        checksum = tools / "sha256sum"
        checksum.write_text('#!/bin/sh\nexec /usr/bin/shasum -a 256 "$@"\n')
        checksum.chmod(0o755)
        environment["PATH"] = str(tools) + os.pathsep + os.environ["PATH"]
    # Actions runs an unspecified `run:` shell as `bash -e {0}`.
    result = subprocess.run(
        ["bash", "-e", "-c", script],
        cwd=temporary,
        env=environment,
        capture_output=True,
        text=True,
        timeout=60,
        check=False,
    )
    return result, output, github_path


class TargetDeterminatorSetup(unittest.TestCase):
    def test_keeps_the_fixed_version_checksum_and_source_with_bounded_retries(self):
        script = install_script()
        self.assertEqual(script, install_script(".github/workflows/private-check.yml", "plan"))
        self.assertEqual(script.count(SOURCE), 1)
        self.assertEqual(script.count(SHA256), 1)
        planner = (ROOT / "tools/bazel/ci/plan.py").read_text()
        self.assertIn(f'TD_VERSION = "target-determinator {VERSION}"', planner)
        curl = next(line for line in script.splitlines() if line.startswith("curl "))
        for option in (
            "-fsSL",
            "--retry 5",
            "--retry-all-errors",
            "--retry-delay 3",
            "--retry-max-time 90",
            "--connect-timeout 10",
            "--max-time 60",
            '-o "$partial"',
        ):
            self.assertIn(option, curl)
        self.assertIn("set -uo pipefail", script)
        self.assertIn("trap 'rm -f \"$partial\"' EXIT", script)
        for install in ("chmod +x", "mv -f"):
            self.assertLess(script.index("sha256sum --check --status"), script.index(install))
        self.assertLess(script.index("chmod +x"), script.index("mv -f"))
        self.assertNotIn("GITHUB_PATH", script)

    def test_recovers_from_a_nonstandard_status_and_installs_verified_bytes(self):
        with (
            DownloadService([(618, b"nonstandard status"), (200, PAYLOAD)]) as service,
            tempfile.TemporaryDirectory() as directory,
        ):
            result, output, github_path = run_installer(directory, service.url)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(len(service.requests), 2)
            self.assertEqual(output.read_bytes(), PAYLOAD)
            self.assertTrue(os.access(output, os.X_OK))
            self.assertEqual(sorted(path.name for path in output.parent.iterdir()), ["target-determinator"])
            self.assertFalse(github_path.exists())

    def test_persistent_failure_stops_after_six_requests_and_installs_nothing(self):
        with (
            DownloadService([(504, b"gateway timeout")]) as service,
            tempfile.TemporaryDirectory() as directory,
        ):
            result, output, github_path = run_installer(directory, service.url)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(len(service.requests), 6)
            self.assertFalse(output.exists())
            self.assertEqual(list(output.parent.iterdir()), [])
            self.assertFalse(github_path.exists())

    def test_corrupt_download_never_installs(self):
        with (
            DownloadService([(200, b"corrupt download")]) as service,
            tempfile.TemporaryDirectory() as directory,
        ):
            result, output, github_path = run_installer(directory, service.url)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(len(service.requests), 1)
            self.assertFalse(output.exists())
            self.assertEqual(list(output.parent.iterdir()), [])
            self.assertFalse(github_path.exists())


if __name__ == "__main__":
    unittest.main()
