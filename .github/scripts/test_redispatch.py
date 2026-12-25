"""Deploy's `schedules` job (redispatch.py): a scheduled workflow GitHub skipped is dispatched on main, once.

A fake GitHub answers the runs pages and records the dispatches; the real list must name only workflows the job may
dispatch (github_workflows checks the bounds), and Deploy must run the script on main with the permission it needs.
"""

import contextlib
import http.client
import io
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import redispatch
import yaml

REPO = Path(__file__).absolute().parents[2]
NOW = datetime(2026, 12, 15, 12, 0, tzinfo=UTC)
BOT = {"login": "github-actions[bot]"}
PERSON = {"login": "someone"}


def run(event: str, hours_ago: float, actor: dict | None = None, branch: str = "main") -> dict:
    created = (NOW - timedelta(hours=hours_ago)).isoformat().replace("+00:00", "Z")
    return {"event": event, "head_branch": branch, "created_at": created, "triggering_actor": actor or BOT}


class FakeGithub:
    def __init__(self, runs: dict[str, list[dict]], fail: dict[tuple[str, str], str] | None = None) -> None:
        self.runs, self.fail = runs, fail or {}
        self.dispatched: list[tuple[str, dict | None]] = []

    def __call__(self, method: str, path: str, body: dict | None) -> object:
        file = path.split("/actions/workflows/", 1)[1].split("/", 1)[0]
        step = "dispatch" if method == "POST" else "read"
        if (file, step) in self.fail:
            raise redispatch.GithubError(self.fail[file, step])
        if method == "POST":
            self.check_path(path, f"/repos/o/r/actions/workflows/{file}/dispatches")
            self.dispatched.append((file, body))
            return None
        event = path.split("event=", 1)[1].split("&", 1)[0]
        self.check_path(path.split("?", 1)[0], f"/repos/o/r/actions/workflows/{file}/runs")
        return {"workflow_runs": [row for row in self.runs.get(file, []) if row["event"] == event]}

    @staticmethod
    def check_path(path: str, expected: str) -> None:
        if path != expected:
            raise AssertionError(f"{path} != {expected}")


class RedispatchTest(unittest.TestCase):
    def test_dispatches_only_a_workflow_whose_counted_run_is_older_than_its_hours(self):
        github = FakeGithub(
            {
                "fresh.yml": [run("schedule", 5)],
                "late.yml": [run("schedule", 50), run("push", 1), run("workflow_dispatch", 2, PERSON)],
                "bot.yml": [run("schedule", 50), run("workflow_dispatch", 3)],
                "never.yml": [],
                "elsewhere.yml": [run("schedule", 1, branch="other")],
            }
        )
        workflows = [("fresh.yml", 6), ("late.yml", 40), ("bot.yml", 40), ("never.yml", 40), ("elsewhere.yml", 6)]
        lines = list(redispatch.redispatch(github, "o/r", workflows, NOW))
        self.assertEqual(
            lines,
            [
                "REDISPATCH_FRESH file=fresh.yml age_hours=5 bound_hours=6",
                "::warning::REDISPATCH_STARTED file=late.yml age_hours=50 bound_hours=40",
                "REDISPATCH_FRESH file=bot.yml age_hours=3 bound_hours=40",
                "::warning::REDISPATCH_STARTED file=never.yml age_hours=none bound_hours=40",
                "::warning::REDISPATCH_STARTED file=elsewhere.yml age_hours=none bound_hours=6",
            ],
        )
        # A push run or a person's dispatch is not the schedule's run; the dispatch names main and nothing else.
        self.assertEqual(
            github.dispatched, [(name, {"ref": "main"}) for name in ("late.yml", "never.yml", "elsewhere.yml")]
        )

    def test_a_failed_answer_is_printed_and_passed_over(self):
        github = FakeGithub(
            {"a.yml": [], "b.yml": [], "c.yml": []},
            fail={("a.yml", "read"): "GITHUB_HTTP_502", ("b.yml", "dispatch"): "GITHUB_HTTP_403"},
        )
        lines = list(redispatch.redispatch(github, "o/r", [("a.yml", 6), ("b.yml", 6), ("c.yml", 6)], NOW))
        self.assertEqual(lines[0], "REDISPATCH_FAILED file=a.yml step=read code=GITHUB_HTTP_502")
        self.assertEqual(lines[1], "REDISPATCH_FAILED file=b.yml step=dispatch code=GITHUB_HTTP_403")
        self.assertTrue(lines[2].startswith("::warning::REDISPATCH_STARTED file=c.yml"))

    def test_an_answer_without_runs_is_a_failed_read(self):
        lines = list(redispatch.redispatch(lambda *_: {"message": "x"}, "o/r", [("a.yml", 6)], NOW))
        self.assertEqual(lines, ["REDISPATCH_FAILED file=a.yml step=read code=GITHUB_ANSWER_INVALID"])

    def test_a_run_without_a_zoned_creation_time_does_not_count(self):
        self.assertIsNone(redispatch.counted_at({**run("schedule", 1), "created_at": "2026-12-15T11:00:00"}))
        self.assertIsNone(redispatch.counted_at({**run("schedule", 1), "created_at": None}))
        self.assertIsNone(redispatch.counted_at("not a run"))

    def test_the_list_names_only_public_files_with_hours(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "list.toml"
            path.write_text(
                '[[workflow]]\nfile = "a.yml"\nrepository = "public"\nredispatch_hours = 6\n'
                '[[workflow]]\nfile = "b.yml"\nrepository = "public"\n'
                '[[workflow]]\nfile = "c.yml"\nrepository = "private"\nredispatch_hours = 6\n'
                '[[workflow]]\nfile = "../d.yml"\nrepository = "public"\nredispatch_hours = 6\n'
            )
            self.assertEqual(redispatch.listed(path), [("a.yml", 6)])
        self.assertIn(("account-drill.yml", 192), redispatch.listed())

    def test_after_its_time_no_request_is_sent(self) -> None:
        with (
            patch.object(redispatch.urllib.request, "urlopen", side_effect=OSError) as sent,
            patch.object(redispatch.time, "monotonic", side_effect=[0.0, 199.0, 200.0]),
        ):
            request = redispatch.github("token", 200)
            for code in ("GITHUB_REQUEST_FAILED", "OUT_OF_TIME"):
                with self.assertRaisesRegex(redispatch.GithubError, code):
                    request("GET", "/x", None)
        self.assertEqual(sent.call_count, 1)
        self.assertEqual(sent.call_args.kwargs, {"timeout": redispatch.REQUEST_SECONDS})

    def test_an_answer_that_breaks_off_is_a_failed_request(self) -> None:
        broken = http.client.IncompleteRead(b"{")
        with (
            patch.object(redispatch.urllib.request, "urlopen", side_effect=broken),
            self.assertRaisesRegex(redispatch.GithubError, "GITHUB_REQUEST_FAILED"),
        ):
            redispatch.github("token")("GET", "/x", None)

    def test_without_a_token_or_repository_it_fails(self):
        with (
            patch.dict("os.environ", {"GH_TOKEN": "", "GITHUB_REPOSITORY": "o/r"}),
            contextlib.redirect_stderr(io.StringIO()) as err,
        ):
            self.assertEqual(redispatch.main(), 1)
        self.assertIn("REDISPATCH_ENV_MISSING", err.getvalue())


class DeployJobTest(unittest.TestCase):
    def test_deploy_runs_it_on_main_with_only_the_permissions_it_needs(self):
        jobs = yaml.safe_load((REPO / ".github" / "workflows" / "deploy.yml").read_text())["jobs"]
        job = jobs["schedules"]
        self.assertEqual(job["if"], "github.ref == 'refs/heads/main'")
        self.assertNotIn("needs", job)
        # The last request may start just before the script's time is over, and the job also checks the script out.
        self.assertLess(redispatch.SECONDS + redispatch.REQUEST_SECONDS + 60, job["timeout-minutes"] * 60)
        self.assertEqual(job["permissions"], {"actions": "write", "contents": "read"})
        checkout, step = job["steps"]
        self.assertEqual(checkout["with"]["persist-credentials"], False)
        self.assertEqual(
            {REPO / path[1:] for path in checkout["with"]["sparse-checkout"].split()},
            {REPO / ".github/scripts/redispatch.py", redispatch.LIST, redispatch.HOME_COPY},
        )
        self.assertEqual(step["run"], "python3 .github/scripts/redispatch.py")
        self.assertEqual(step["env"], {"GH_TOKEN": "${{ github.token }}"})


if __name__ == "__main__":
    unittest.main()
