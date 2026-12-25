"""Deploy's `schedules` job (redispatch.py): a run on main without a machine or out of time starts again.

A fake GitHub answers the runs and the jobs of a run and records the re-runs. Which run that is is told by the
cases Home's own reader is held to (dashboard/worker/test/run-jobs.test.ts), so both sides judge a run alike.
"""

import json
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path

import redispatch

REPO = Path(__file__).absolute().parents[2]
SHARED = json.loads((REPO / "dashboard/worker/test/fixtures/run-jobs-cases.json").read_text())
CASES, LIMITS = SHARED["cases"], SHARED["limit_minutes"]
NO_MACHINE, GATE, BROKEN = (CASES[index]["answer"] for index in (0, 1, 2))
AT_LIMIT, LIMIT_AND_GATE, LIMIT_AND_FAILURE, STOPPED, STOPPED_AT_ANOTHERS = (
    next(case["answer"] for case in CASES if case["name"] == name)
    for name in (
        "a job was cancelled at its time limit on its machine",
        "a job reached its time limit and the gate after it failed",
        "a job failed by itself beside one that reached its time limit",
        "somebody stopped the run while its job was at work",
        "somebody stopped a job after just the minutes that another job may run",
    )
)
NOW = datetime(2026, 12, 20, 12, 0, tzinfo=UTC)
BOT = {"login": "github-actions[bot]"}
PERSON = {"login": "someone"}


def ago(hours: float) -> str:
    return (NOW - timedelta(hours=hours)).isoformat().replace("+00:00", "Z")


def run(number: int, conclusion: str | None, ended: float = 2, attempt: int = 1, **more: object) -> dict:
    """A run of main that a push started, which ended `ended` hours ago; without a conclusion it still goes on."""
    return {
        "id": number,
        "event": "push",
        "head_branch": "main",
        "triggering_actor": PERSON,
        "status": "queued" if conclusion is None else "completed",
        "conclusion": conclusion,
        "run_attempt": attempt,
        "created_at": ago(ended + 0.5),
        "updated_at": ago(ended),
        **more,
    }


class FakeGithub:
    """The runs of one workflow, the jobs of its runs (without a machine unless named) and the re-runs asked for."""

    def __init__(self, runs: list[dict], jobs: dict[int, object] | None = None, fail: str = "") -> None:
        self.runs, self.jobs, self.fail = runs, jobs or {}, fail
        self.asked: list[str] = []
        self.started: list[int] = []

    def __call__(self, method: str, path: str, body: dict | None) -> object:
        self.asked.append(path)
        if self.fail and self.fail in path:
            raise redispatch.GithubError("GITHUB_HTTP_502")
        if "/actions/workflows/" in path:
            size, page = (int(path.split(f"&{name}=", 1)[1].split("&", 1)[0]) for name in ("per_page", "page"))
            return {"workflow_runs": self.runs[(page - 1) * size : page * size]}
        number = int(path.split("/actions/runs/", 1)[1].split("/", 1)[0])
        if method == "POST":
            if (path, body) != (f"/repos/o/r/actions/runs/{number}/rerun-failed-jobs", None):
                raise AssertionError(path)
            self.started.append(number)
            return None
        if path != f"/repos/o/r/actions/runs/{number}/jobs?filter=latest&per_page=100":
            raise AssertionError(path)
        return self.jobs.get(number, NO_MACHINE)


class UnassignedTest(unittest.TestCase):
    def test_it_judges_the_shared_cases_like_home(self) -> None:
        for case in CASES:
            with self.subTest(case["name"]):
                known = case["expected"] or {"no_runner": False}
                self.assertEqual(redispatch.unassigned(case["answer"]), known["no_runner"])
                self.assertEqual(redispatch.out_of_time(case["answer"], LIMITS), case["out_of_time"])
                self.assertEqual(redispatch.only_out_of_time(case["answer"], LIMITS), case["starts_again"])
                self.assertFalse(redispatch.out_of_time(case["answer"], {"*": [120]}))

    def test_an_answer_without_jobs_is_refused(self) -> None:
        answers: list[object] = [None, [], {}, {"jobs": {}}, {"total_count": 1, "jobs": ["x"]}]
        for answer in answers:
            with self.assertRaises(redispatch.GithubError):
                redispatch.unassigned(answer)
            with self.assertRaises(redispatch.GithubError):
                redispatch.out_of_time(answer, LIMITS)


class RerunTest(unittest.TestCase):
    def rerun(self, github: FakeGithub, event: str = "") -> list[str]:
        return list(redispatch.rerun(github, "o/r", [("mac.yml", event)], NOW, {"mac.yml": LIMITS}))

    def test_the_failed_jobs_of_a_run_without_a_machine_start_again(self) -> None:
        for jobs in (NO_MACHINE, GATE):
            github = FakeGithub([run(7, "failure"), run(6, "success")], {7: jobs})
            self.assertEqual(self.rerun(github), ["::warning::RERUN_STARTED file=mac.yml run_id=7 attempt=1"])
            self.assertEqual(github.started, [7])
            self.assertEqual(
                github.asked[0],
                "/repos/o/r/actions/workflows/mac.yml/runs?branch=main&exclude_pull_requests=true&per_page=20&page=1",
            )

    def test_an_attempt_waits_an_hour_then_two_and_three_days_are_the_end(self) -> None:
        for attempt, hours in ((1, 1), (2, 2), (9, 2)):
            waits = FakeGithub([run(7, "failure", ended=hours - 0.1, attempt=attempt)])
            line = f"file=mac.yml run_id=7 attempt={attempt}"
            self.assertEqual((self.rerun(waits), waits.started), ([f"RERUN_WAITS {line} hours={hours}"], []))
            due = FakeGithub([run(7, "failure", ended=hours, attempt=attempt)])
            self.assertEqual((self.rerun(due), due.started), ([f"::warning::RERUN_STARTED {line}"], [7]))
        old = FakeGithub([run(7, "failure", ended=12, attempt=31, created_at=ago(72))])
        self.assertEqual(self.rerun(old), ["::warning::RERUN_GIVEN_UP file=mac.yml run_id=7 attempt=31 after_days=3"])
        self.assertEqual(old.started, [])

    def test_a_run_that_failed_by_itself_stays_failed(self) -> None:
        github = FakeGithub([run(7, "failure")], {7: BROKEN})
        self.assertEqual((self.rerun(github), github.started), ([], []))

    def test_a_run_out_of_time_starts_again_once_and_at_once(self) -> None:
        for jobs in (AT_LIMIT, LIMIT_AND_GATE):
            first = FakeGithub([run(7, "cancelled", ended=0.1), run(6, "success")], {7: jobs})
            self.assertEqual(self.rerun(first), ["::warning::RERUN_STARTED file=mac.yml run_id=7 attempt=1"])
            self.assertEqual(first.started, [7])
            second = FakeGithub([run(7, "cancelled", ended=0.1, attempt=2)], {7: jobs})
            given_up = ["::warning::RERUN_GIVEN_UP file=mac.yml run_id=7 attempt=2 at_limit=1"]
            self.assertEqual((self.rerun(second), second.started), (given_up, []))
            # GitHub starts nothing again that is a month old, so an old one is not asked for at every release.
            old = FakeGithub([run(7, "cancelled", ended=72)], {7: jobs})
            given_up = ["::warning::RERUN_GIVEN_UP file=mac.yml run_id=7 attempt=1 after_days=3"]
            self.assertEqual((self.rerun(old), old.started), (given_up, []))

    def test_any_other_cancelled_run_stays_cancelled_and_nothing_older_starts(self) -> None:
        for jobs in (STOPPED, STOPPED_AT_ANOTHERS, LIMIT_AND_FAILURE, NO_MACHINE):
            github = FakeGithub([run(8, "cancelled"), run(7, "failure")], {8: jobs})
            self.assertEqual((self.rerun(github), github.started, len(github.asked)), ([], [], 2))
        # A workflow without known limits: nothing tells its run from one that a person stopped.
        github = FakeGithub([run(8, "cancelled")], {8: AT_LIMIT})
        self.assertEqual(list(redispatch.rerun(github, "o/r", [("mac.yml", "")], NOW, {})), [])

    def test_only_the_newest_run_that_no_person_started_counts(self) -> None:
        nothing: list[list[dict]] = [
            [],
            [run(8, None), run(7, "failure")],
            [run(8, "success"), run(7, "failure")],
            [run(7, "failure", event="workflow_dispatch")],
            [run(7, "failure", head_branch="topic")],
            [run(7, "failure", created_at=None)],
            [run(8, "skipped"), run(6, "neutral")],
        ]
        for runs in nothing:
            github = FakeGithub(runs)
            self.assertEqual((self.rerun(github), len(github.asked)), ([], 1), runs)
        for newer in (run(8, "skipped"), run(8, "success", event="workflow_dispatch")):
            github = FakeGithub([newer, run(7, "failure", event="workflow_dispatch", triggering_actor=BOT)])
            self.rerun(github)
            self.assertEqual(github.started, [7])

    def test_a_workflow_that_is_nearly_always_skipped_is_read_further(self) -> None:
        size, pages = redispatch.RUNS_PER_PAGE, redispatch.RERUN_PAGES
        for skipped, started in ((size * pages - 1, [7]), (size * pages, [])):
            newer = [run(1000 - index, "skipped") for index in range(skipped)]
            github = FakeGithub([*newer, run(7, "failure")])
            self.rerun(github)
            reads = [path for path in github.asked if "/actions/workflows/" in path]
            self.assertEqual((github.started, len(reads)), (started, pages))

    def test_the_one_event_home_counts_is_the_one_asked_for(self) -> None:
        github = FakeGithub([])
        self.rerun(github, "schedule")
        self.assertIn("?branch=main&event=schedule&", github.asked[0])

    def test_a_failed_answer_is_printed_and_passed_over(self) -> None:
        for path, step in (("/workflows/", "read"), ("/jobs", "jobs"), ("/rerun-failed-jobs", "rerun")):
            github = FakeGithub([run(7, "failure")], fail=path)
            self.assertEqual(self.rerun(github), [f"RERUN_FAILED file=mac.yml step={step} code=GITHUB_HTTP_502"])

    def test_the_list_names_the_public_workflows_home_reads(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "list.toml"
            path.write_text(
                '[[workflow]]\nfile = "a.yml"\nrepository = "public"\nwatch = "home"\n'
                '[[workflow]]\nfile = "b.yml"\nrepository = "public"\nwatch = "home"\nevents = "schedule"\n'
                '[[workflow]]\nfile = "c.yml"\nrepository = "public"\nwatch = "dispatch"\n'
                '[[workflow]]\nfile = "d.yml"\nrepository = "private"\nwatch = "home"\n'
                '[[workflow]]\nfile = "../e.yml"\nrepository = "public"\nwatch = "home"\n'
            )
            self.assertEqual(redispatch.watched(path), [("a.yml", ""), ("b.yml", "schedule")])
        self.assertIn(("tasks-mac.yml", ""), redispatch.watched())
        self.assertEqual(set(redispatch.job_limits()), {file for file, _ in redispatch.watched()})


if __name__ == "__main__":
    unittest.main()
