"""Deploy's order after a failed release: the record's real answers (tools/deploy-state/desired.py) read by the real
job conditions of deploy.yml. A unit whose failed release waits for its retry holds the units that wait for it, as its
failure does in the run it happens in; every other unit goes on. A new application's failed first release holds none."""

import sys
import unittest
from datetime import UTC, datetime

from workflow_sources import ROOT, job_condition, workflow_data

for directory in ("tools/deploy-state", "tools/cloud-release", "tools/bazel/ci"):
    sys.path.insert(0, str(ROOT / directory))

import desired  # noqa: E402 - found through the paths above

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
        record = {"controller": "on", "units": {}, "convergence": convergence}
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


if __name__ == "__main__":
    unittest.main()
