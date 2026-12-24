"""The new-account drill rebuilds once, runs every planned test in CI's groups, and fails unless every group passed; a
branch run's quick form runs the Python group in the job that rebuilt.

account-drill.yml's plan job rebuilds the checkout (tools/cloud-bootstrap/account_drill.py) and plans the tests with
tools/bazel/ci/drill_shards.py (its own unit tests prove the coverage check and the digests); one job per group then
applies that rebuild and runs the group with run.py, and the gate turns the jobs' results into the run's conclusion,
which Home reads.
"""

import os
import subprocess
import unittest
from pathlib import Path

from workflow_sources import evaluate, workflow_data

ROOT = Path(__file__).absolute().parents[2]
WORKFLOW = ROOT / ".github/workflows/account-drill.yml"


def step(job, name=None, uses=None):
    [found] = [
        item
        for item in job["steps"]
        if (name is not None and item.get("name") == name)
        or (uses is not None and item.get("uses", "").startswith(uses))
    ]
    return found


class AccountDrillWorkflow(unittest.TestCase):
    def setUp(self):
        self.workflow = workflow_data(WORKFLOW)
        self.jobs = self.workflow["jobs"]

    def test_one_plan_job_one_job_per_planned_group_and_a_gate(self):
        self.assertEqual(set(self.jobs), {"plan", "tests", "gate"})
        tests = self.jobs["tests"]
        self.assertEqual(tests["needs"], "plan")
        self.assertEqual(tests["strategy"]["matrix"], "${{ fromJSON(needs.plan.outputs.matrix) }}")
        self.assertEqual(tests["strategy"]["fail-fast"], "false")
        self.assertEqual(tests["name"], "Drill tests (${{ matrix.group }})")
        self.assertEqual(
            self.jobs["plan"]["outputs"],
            {
                "matrix": "${{ steps.plan.outputs.matrix }}",
                "has_work": "${{ steps.plan.outputs.has_work }}",
                "plan_sha256": "${{ steps.plan.outputs.plan_sha256 }}",
            },
        )
        self.assertEqual(self.workflow["permissions"], {"contents": "read"})
        for name, job in self.jobs.items():
            with self.subTest(job=name):
                self.assertNotIn("permissions", job)
                self.assertIn("timeout-minutes", job)

    def test_the_plan_job_rebuilds_once_and_groups_the_tests_as_ci_does(self):
        plan = self.jobs["plan"]
        names = [item.get("name") or item["uses"].split("@")[0] for item in plan["steps"]]
        self.assertLess(
            names.index("Regenerate this checkout for a synthetic account"),
            names.index("Plan every test whose inputs changed"),
        )
        self.assertIn(
            "bazel run //tools/cloud-bootstrap:account_drill",
            step(plan, "Regenerate this checkout for a synthetic account")["run"],
        )
        planned = step(plan, "Plan every test whose inputs changed")
        self.assertEqual(planned["id"], "plan")
        script = planned["run"]
        self.assertIn("--output=xml", script)
        self.assertIn("except attr(tags, 'manual|cpu|container', $affected)", script)
        self.assertIn('> "$work/tests.xml"', script)
        self.assertTrue(script.rstrip().endswith('python3 tools/bazel/ci/drill_shards.py plan --work "$work"'))
        upload = step(plan, uses="actions/upload-artifact@")
        self.assertEqual(upload["with"]["name"], "account-drill-plan")
        self.assertEqual(
            upload["with"]["path"].splitlines(),
            ["${{ runner.temp }}/account-drill/plan.json", "${{ runner.temp }}/account-drill/drill.patch"],
        )
        self.assertEqual(upload["with"]["if-no-files-found"], "error")
        # Only the plan job needs OpenTofu and runs the drill; the group jobs apply its patch.
        self.assertNotIn("account_drill", str(self.jobs["tests"]))
        self.assertNotIn("setup-opentofu", str(self.jobs["tests"]))

    def test_the_quick_form_is_the_plan_job_alone_with_the_python_tests(self):
        """The call's result is then that job's. The schedule and a dispatch have no `quick`, which is null."""
        plan = self.jobs["plan"]
        self.assertNotIn("if", plan)
        *_, run = quick = [item for item in plan["steps"] if item.get("if") == "inputs.quick"]
        self.assertEqual(len(quick), 3)
        self.assertEqual(run, plan["steps"][-1])
        self.assertEqual(
            run["run"],
            'python3 tools/bazel/ci/run.py --plan "$RUNNER_TEMP/account-drill/plan.json" --group python --keep-going',
        )
        for part in (step(plan, uses="actions/upload-artifact@"), self.jobs["tests"], self.jobs["gate"]):
            for value, runs in ((True, False), (None, True)):
                with self.subTest(part=part.get("name", "upload"), quick=value):
                    context = {"inputs.quick": value, "needs.plan.outputs.has_work": "true"}
                    self.assertIs(evaluate(part["if"], context), runs)
        # An empty matrix is no work: the group jobs are skipped instead of failing on an empty matrix.
        self.assertFalse(evaluate(self.jobs["tests"]["if"], {"needs.plan.outputs.has_work": "false"}))

    def test_each_group_job_tests_the_plan_jobs_rebuild_and_keeps_going(self):
        tests = self.jobs["tests"]
        names = [item.get("name") or item["uses"].split("@")[0] for item in tests["steps"]]
        download = step(tests, uses="actions/download-artifact@")
        self.assertEqual(download["with"], {"name": "account-drill-plan", "path": "${{ runner.temp }}/account-drill"})
        applied = step(tests, "Apply the plan job's rebuild")
        self.assertEqual(applied["env"], {"PLAN_SHA256": "${{ needs.plan.outputs.plan_sha256 }}"})
        self.assertEqual(
            applied["run"].split(),
            [
                "python3",
                "tools/bazel/ci/drill_shards.py",
                "apply",
                "--work",
                '"$RUNNER_TEMP/account-drill"',
                "--plan-sha256",
                '"$PLAN_SHA256"',
            ],
        )
        browser = step(tests, "Prepare the isolated browser environment")
        self.assertEqual(browser["if"], "matrix.cache == 'browser'")
        run = step(tests, "Run this group's tests")
        self.assertEqual(run["env"], {"BAZEL_GROUP": "${{ matrix.group }}"})
        self.assertEqual(
            run["run"].split(),
            [
                "python3",
                "tools/bazel/ci/run.py",
                "--plan",
                '"$RUNNER_TEMP/account-drill/plan.json"',
                "--group",
                '"$BAZEL_GROUP"',
                "--keep-going",
            ],
        )
        self.assertLess(names.index("actions/download-artifact"), names.index("Apply the plan job's rebuild"))
        self.assertLess(
            names.index("Apply the plan job's rebuild"), names.index("Prepare the isolated browser environment")
        )
        self.assertEqual(names[-1], "Run this group's tests")

    def test_group_jobs_restore_mains_cache_of_their_own_family_and_nothing_saves(self):
        """The same keys as CI's check groups, so each job starts from main's entry for its family; the synthetic
        rebuild's outputs are never written back."""
        self.assertNotIn("actions/cache/save", WORKFLOW.read_text())
        checks = workflow_data(ROOT / ".github/workflows/ci.yml")["jobs"]["checks"]

        def restores(job):
            return {
                item["with"]["path"]: item["with"]
                for item in job["steps"]
                if item.get("uses", "").startswith("actions/cache/restore@")
            }

        self.assertEqual(restores(self.jobs["tests"]), restores(checks))
        # The quick form's job is the Python group's.
        python = str(restores(checks)).replace("${{ matrix.cache }}", "python").replace("${{ matrix.group }}", "python")
        self.assertEqual(str(restores(self.jobs["plan"])), python)
        for job in ("plan", "tests"):
            self.assertEqual(
                step(self.jobs[job], "Cache bucket (UTC ISO week)")["run"],
                step(checks, "Cache bucket (UTC ISO week)")["run"],
            )
        self.assertIn(
            "${{ matrix.cache }}", restores(self.jobs["tests"])["~/.cache/personal-cloud-bazel/actions"]["key"]
        )

    def test_only_the_daily_audit_keeps_the_browser_packages_on_main_and_nothing_waits_for_it(self):
        jobs = workflow_data(ROOT / ".github/workflows/dependency-audit.yml")["jobs"]
        keep = jobs["browser-packages"]
        self.assertEqual(keep["if"], "github.ref == 'refs/heads/main'")
        self.assertEqual(keep["continue-on-error"], "true")
        self.assertEqual(keep["strategy"]["matrix"], {"browsers": ["chromium", "chromium-webkit"]})
        self.assertFalse([name for name, job in jobs.items() if "browser-packages" in job.get("needs", [])])
        keepers = [
            (path.name, name)
            for path in sorted((ROOT / ".github/workflows").glob("*.yml"))
            for name, job in workflow_data(path)["jobs"].items()
            for item in job.get("steps", [])
            if item.get("uses") == "./.github/actions/browser-packages" and item["with"]["keep"] != "false"
        ]
        self.assertEqual(keepers, [("dependency-audit.yml", "browser-packages")])

    def test_the_gate_passes_only_every_planned_group_or_no_work(self):
        gate = self.jobs["gate"]
        self.assertEqual(gate["needs"], ["plan", "tests"])
        [only] = gate["steps"]
        self.assertEqual(
            only["env"],
            {
                "PLAN": "${{ needs.plan.result }}",
                "TESTS": "${{ needs.tests.result }}",
                "HAS_WORK": "${{ needs.plan.outputs.has_work }}",
            },
        )
        for plan, tests, has_work, passes in (
            ("success", "success", "true", True),
            ("success", "failure", "true", False),
            ("success", "cancelled", "true", False),
            # A has_work the plan job did not mean, or group jobs that never ran, are no pass.
            ("success", "skipped", "true", False),
            ("success", "skipped", "false", True),
            ("success", "success", "false", False),
            ("success", "skipped", "", False),
            ("failure", "skipped", "", False),
            ("cancelled", "skipped", "", False),
            ("failure", "skipped", "false", False),
        ):
            with self.subTest(plan=plan, tests=tests, has_work=has_work):
                result = subprocess.run(
                    ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", only["run"]],
                    env={**os.environ, "PLAN": plan, "TESTS": tests, "HAS_WORK": has_work},
                    capture_output=True,
                    check=False,
                )
                self.assertEqual(result.returncode == 0, passes)

    def test_ci_calls_it_and_main_runs_it_weekly_never_for_a_push(self):
        on = self.workflow["on"]
        self.assertEqual(set(on), {"workflow_call", "schedule", "workflow_dispatch"})
        self.assertEqual(
            on["workflow_call"]["inputs"],
            {
                "quick": {"type": "boolean", "required": "false", "default": "false"},
                "slots": {"type": "string", "required": "false", "default": ""},
            },
        )
        # A call has its caller's ref and workflow, so a branch's CI run and a dispatch there never cancel each other.
        self.assertEqual(
            self.workflow["concurrency"]["group"], "account-drill-${{ github.workflow }}-${{ github.ref }}"
        )


if __name__ == "__main__":
    unittest.main()
