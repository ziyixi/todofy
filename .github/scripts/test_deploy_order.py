"""Deploy's order after a failed release: the record's real answers (tools/deploy-state/desired.py) read by the real
job conditions of deploy.yml. A unit whose failed release waits for its retry holds the units that wait for it, as its
failure does in the run it happens in; every other unit goes on. A new application's failed first release holds none."""

import os
import subprocess
import sys
import tempfile
import unittest
from datetime import UTC, datetime
from pathlib import Path

from workflow_sources import ROOT, job_condition, workflow_data

for directory in ("tools/deploy-state", "tools/cloud-release", "tools/bazel/ci"):
    sys.path.insert(0, str(ROOT / directory))

import desired  # noqa: E402 - found through the paths above
import infra_unit  # noqa: E402 - as above

REPO = "owner/cloud"
OLD, NEW, TREE, PINNED = ("0" * 39 + digit for digit in "1234")
FAILED_AT, SOON_AFTER = "2026-12-15T10:17:00Z", datetime(2026, 12, 15, 10, 40, tzinfo=UTC)


class Answers:
    def call(self, path: str) -> dict:
        if "/git/commits/" in path:
            return {"tree": {"sha": TREE}}
        if "/git/trees/" in path:
            return {"tree": [{"path": "private", "type": "commit", "sha": PINNED}]}
        return {"artifacts": [{"workflow_run": {"id": 40, "head_branch": "main"}}]}


class DeployOrderTest(unittest.TestCase):
    def setUp(self) -> None:
        self.jobs = workflow_data(ROOT / ".github/workflows/deploy.yml")["jobs"]
        outputs = [key.removesuffix("_deploy") for key in self.jobs["record"]["outputs"] if key.endswith("_deploy")]
        self.units = {key.replace("_", "-") for key in outputs}

    def released(self, verdicts: dict[str, dict], failures: dict[str, dict]) -> set[str]:
        """The units whose Deploy job starts after a record of `verdicts` (every other unit is converged), when each
        job it needs did not run."""
        settled = {unit: {"state": "converged", "desired": OLD, "observed": OLD} for unit in self.units}
        convergence, _, _ = desired.quarantine(settled | verdicts, failures, SOON_AFTER)
        record = {"controller": "on", "green": {"source": NEW}, "units": {}, "convergence": convergence}
        outputs, _ = desired.release_plan(Answers(), REPO, record, self.units)
        context = {f"needs.record.outputs.{key}": value for key, value in outputs.items()} | {
            "needs.record.result": "success",
            "needs.record.outputs.dashboard_private_pending": "false",
            "github.ref": "refs/heads/main",
            "github.repository": "ziyixi/todofy",
        }
        started = set()
        for unit in verdicts:
            job = self.jobs[f"{unit}-deploy"]
            skipped = {f"needs.{need}.result": "skipped" for need in job["needs"]}
            if job_condition(job, skipped | context):
                started.add(unit)
        return started

    def test_a_failed_first_release_holds_back_only_the_new_application(self) -> None:
        """Until its first verified release the account has no such Worker, and the release of a unit that binds it
        leaves a placeholder (worker-release.yml), so Home and Personal MCP go on, in the run it fails in and until its
        retry. One that ran before holds them (the next test), and so does a VPS service, which has no placeholder."""
        due = {"state": "due", "desired": NEW, "observed": OLD}
        first = {"state": "unknown", "desired": NEW, "observed": None}
        failure = {"source": NEW, "count": 1, "at": FAILED_AT, "run": 500}
        for waiting in ("personal-mcp", "dashboard"):
            with self.subTest(waiting=waiting):
                verdicts: dict[str, dict] = {"money": dict(first), waiting: dict(due)}
                self.assertEqual(self.released(verdicts, {"money": failure}), {waiting})
                self.assertEqual(self.released(verdicts, {}), {waiting, "money"})
        gateway: dict[str, dict] = {"codex-gateway": dict(first), "model-router": dict(due)}
        self.assertNotIn("model-router", self.released(gateway, {"codex-gateway": failure}))

    def test_a_failed_release_holds_the_units_that_wait_for_it_until_its_retry(self) -> None:
        due = {"state": "due", "desired": NEW, "observed": OLD}
        failure = {"source": NEW, "count": 1, "at": FAILED_AT, "run": 500}
        for failed, waiting, others in (
            ("ui", {"links", "tasks", "dashboard", "website"}, set()),
            ("storage", {"todofy", "tasks", "dashboard"}, {"ui"}),
            ("tasks", {"flows", "dashboard"}, {"links", "watch"}),
        ):
            with self.subTest(failed=failed):
                verdicts = {unit: dict(due) for unit in {failed} | waiting | others}
                self.assertEqual(self.released(verdicts, {failed: failure}) & (waiting | {failed}), set())
                # A unit that does not wait for it is not held by its failure.
                alone = {unit: dict(due) for unit in {failed} | others}
                self.assertEqual(self.released(alone, {failed: failure}), others)
                # A hold on the failed unit (config/deploy.toml) lets the units that wait for it go.
                held = {failed: {"state": "held", "desired": OLD, "observed": OLD}}
                for unit in waiting:
                    self.assertEqual(self.released(held | {unit: dict(due)}, {failed: failure}), {unit})

    def test_the_infrastructure_comes_first_and_its_failure_holds_nothing(self) -> None:
        """Each Worker waits for the `ui` canary and that for `infra deploy`, so a new application finds its resources;
        an apply that failed or was held leaves the other releases alone."""
        self.assertIn("infra-deploy", self.jobs["ui-deploy"]["needs"])
        due = {"state": "due", "desired": NEW, "observed": OLD}
        failure = {"infra": {"source": NEW, "count": 1, "at": FAILED_AT, "run": 500}}
        for other in ("ui", "links"):
            for verdict in (due, {"state": "unknown", "desired": NEW, "observed": None}):
                self.assertEqual(self.released({"infra": dict(verdict), other: dict(due)}, {}), {"infra", other})
            self.assertEqual(self.released({"infra": dict(due), other: dict(due)}, failure), {other})
        self.assertNotIn("infra-deploy.result", str(self.jobs["ui-deploy"]["if"]))

    def test_under_the_lock_it_applies_only_the_newest_commit(self) -> None:
        """A commit without the check is older than one that has it; the tools and the plan are for the newest only."""
        steps = self.jobs["infra-deploy"]["steps"]
        checkout, newest, tofu, apply, held = steps
        self.assertIn("actions/checkout@", checkout["uses"])
        self.assertNotIn("if", newest)
        for step in (tofu, apply):
            self.assertEqual(step["if"], "steps.newest.outputs.newest == 'true'")
        self.assertEqual(held["if"], "steps.apply.outputs.state == 'held'")
        # What the next record reads (tools/deploy-state/infra_unit.py).
        self.assertEqual((apply["name"], held["name"]), (infra_unit.APPLY_STEP, infra_unit.HELD_STEP))
        for present, printed in ((False, "INFRA_NEWEST newest=false reason=TOO_OLD\n"), (True, "--source abc\n")):
            with self.subTest(present=present), tempfile.TemporaryDirectory() as directory:
                tool = Path(directory, "tools/deploy-state/infra_newest.py")
                tool.parent.mkdir(parents=True)
                if present:
                    tool.write_text("import sys\nprint(*sys.argv[1:3])\n", encoding="utf-8")
                done = subprocess.run(
                    ["bash", "-e", "-c", newest["run"]],
                    cwd=directory,
                    env={"PATH": os.environ["PATH"], "SOURCE": "abc", "GITHUB_OUTPUT": "/dev/null"},
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual((done.returncode, done.stdout), (0, printed))


if __name__ == "__main__":
    unittest.main()
