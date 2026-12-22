"""The private check's plan step keeps the private planner's output out of the public log.

The planner's tools name private targets and files when they fail, and so does its traceback. The step runs here as
real shell against a synthetic planner. The same holds for every other command of a workflow whose output is the
private repository's: its output goes to a runner file or nowhere.
"""

import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from workflow_sources import ROOT, workflow_data

STEP = "Select the pinned private checks and release inputs"
LABEL = "@private//synthetic-app/worker:unit_test"
# As plan.py does: its fixed codes on stdout, a failed tool's own output on stderr, then the error's traceback.
PLANNER = f"""import os, subprocess, sys
mode = os.environ["SYNTHETIC_MODE"]
print("PRIVATE_INCREMENTAL_FALLBACK")
if mode == "tool":
    sys.stderr.write("ERROR: {LABEL} failed to load\\n")
    raise subprocess.CalledProcessError(7, ["bazel", "query", "set({LABEL})"])
if mode == "refused":
    raise ValueError("PRIVATE_PLAN_TEST_OUTSIDE_CHECK")
print("INFO: {LABEL}")
with open(sys.argv[sys.argv.index("--github-output") + 1], "a") as output:
    output.write("run_mode=single\\ntest_count=2\\ntotal_test_count=9\\nrelease_required=false\\n")
"""
# Commands whose output names private targets, files or resources: Bazel on the private repository's targets or on a
# list of them, its planner, its drill and its release entry point.
PRIVATE_COMMAND = re.compile(
    r"\bbazel (?:build|test|run|query|cquery) [^\n]*(?:@private//|--target_pattern_file=\S*private-)"
    r"|\bpython3 private/ci/(?:plan|rollback_drill|release)\.py"
)
REDIRECTED = re.compile(r' > "\$\w+" 2>(?:&1| "\$\w+")')


class PrivatePlanOutputTest(unittest.TestCase):
    def run_step(self, mode: str) -> tuple[subprocess.CompletedProcess[str], dict[str, str], list[str]]:
        """The step on a synthetic planner: its result, what it kept for the sealed failure output and the runner's
        other files."""
        steps = workflow_data(ROOT / ".github/workflows/private-check.yml")["jobs"]["plan"]["steps"]
        script = next(step["run"] for step in steps if step.get("name") == STEP)
        with tempfile.TemporaryDirectory() as work, tempfile.TemporaryDirectory() as runner:
            (Path(work) / "private/ci").mkdir(parents=True)
            (Path(work) / "private/ci/plan.py").write_text(PLANNER)
            (Path(work) / "bin").mkdir()
            (Path(work) / "bin/python3").symlink_to(sys.executable)
            # With no `shell:` (private-check.yml sets none), Actions runs a `run` block with bash -e.
            result = subprocess.run(
                ["bash", "-e", "-c", script],
                cwd=work,
                env={
                    "PATH": f"{work}/bin{os.pathsep}{os.environ['PATH']}",
                    "RUNNER_TEMP": runner,
                    "GITHUB_OUTPUT": f"{work}/output",
                    "BASE_SHA": "b" * 40,
                    "VERIFIED": "false",
                    "ORDER_HEAD": "",
                    "ANCESTOR": "",
                    "MERGED": "",
                    "SYNTHETIC_MODE": mode,
                },
                capture_output=True,
                text=True,
                check=False,
            )
            kept = Path(runner) / "private-failure-logs"
            logs = {path.name: path.read_text() for path in kept.iterdir()} if kept.is_dir() else {}
            return result, logs, sorted(path.name for path in Path(runner).iterdir() if path != kept)

    def test_a_planner_that_succeeds_prints_its_codes_and_the_summary_only(self) -> None:
        result, kept, left = self.run_step("")
        self.assertEqual(result.returncode, 0, result.stderr)
        summary = "PRIVATE_PLAN_SUMMARY mode=single count=2 total=9 release=false verified=false\n"
        self.assertEqual((result.stdout, result.stderr), (f"PRIVATE_INCREMENTAL_FALLBACK\n{summary}", ""))
        self.assertEqual((kept, left), ({}, []))

    def test_a_planner_that_fails_prints_fixed_codes_and_keeps_its_output_for_the_seal(self) -> None:
        for mode, refusal in (("tool", ""), ("refused", "::error::PRIVATE_PLAN_TEST_OUTSIDE_CHECK\n")):
            with self.subTest(mode=mode):
                result, kept, left = self.run_step(mode)
                self.assertEqual(result.returncode, 1)
                self.assertEqual(
                    (result.stdout, result.stderr),
                    (f"PRIVATE_INCREMENTAL_FALLBACK\n{refusal}::error::PRIVATE_PLAN_FAILED\n", ""),
                )
                self.assertEqual(list(kept), ["plan.log"])
                self.assertIn("Traceback", kept["plan.log"])
                self.assertEqual(LABEL in kept["plan.log"], mode == "tool")
                self.assertEqual(left, [])


class PrivateCommandOutputTest(unittest.TestCase):
    def test_every_command_on_the_private_repository_writes_to_a_runner_file(self) -> None:
        found = 0
        for path in sorted((ROOT / ".github/workflows").glob("*.yml")):
            for name, job in workflow_data(path)["jobs"].items():
                for step in job.get("steps", []):
                    for line in step.get("run", "").splitlines():
                        if PRIVATE_COMMAND.search(line) and not line.lstrip().startswith("#"):
                            found += 1
                            where = f"{path.name} {name} / {step.get('name')}: {line.strip()}"
                            self.assertRegex(line, REDIRECTED, where)
        self.assertGreaterEqual(found, 8)


if __name__ == "__main__":
    unittest.main()
