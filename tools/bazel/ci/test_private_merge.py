"""private_merge.py and `merge_ready.py --private-pr` against synthetic GitHub answers."""

import contextlib
import io
import os
import unittest
from pathlib import Path
from unittest import mock

import merge_ready
import private_merge

REPO = "owner/parent"
PRIVATE_REPO = "owner/private"
PRIVATE_HEAD = "a" * 40
PIN_HEAD = "b" * 40
RUN = 7001


def data_file(relative: str) -> Path:
    """A declared data file from Bazel runfiles, or the source checkout for direct runs."""
    if os.environ.get("TEST_SRCDIR") and os.environ.get("TEST_WORKSPACE"):
        candidate = Path(os.environ["TEST_SRCDIR"]) / os.environ["TEST_WORKSPACE"] / relative
        if candidate.exists():
            return candidate
    return Path(__file__).absolute().parents[3] / relative


def job(name, conclusion="success"):
    return {"name": name, "status": "completed", "conclusion": conclusion}


def green_jobs(order=True):
    names = [
        "Changes",
        "Prepare private verification",
        "Bazel (python)",
        "Private Bazel / Plan and check private targets",
        "Private Bazel / Test private targets shard 0",
    ]
    found = [job(name) for name in names]
    found += [
        job(private_merge.PIN_JOB, "failure"),
        job("Private Bazel / Build and test pinned private sources", "failure"),
        job("CI gate", "failure"),
        job("Private order / Require the pinned private commit on the private main", "skipped"),
    ]
    if order:
        found += [job("Private order / Plan and check private targets")]
    else:
        found += [job("Private order", "skipped")]
    return found


class Answers:
    """A fetch function over a dictionary of paths; a missing path fails like gh does."""

    def __init__(self, run_jobs=None, *, private_state="open", pin_state="open", gitlink=PRIVATE_HEAD, runs=None):
        self.answers = {
            f"repos/{PRIVATE_REPO}/pulls/5": {"state": private_state, "head": {"sha": PRIVATE_HEAD}},
            f"repos/{REPO}/pulls/9": {"state": pin_state, "head": {"sha": PIN_HEAD}},
            f"repos/{REPO}/contents/private?ref={PIN_HEAD}": {"type": "submodule", "sha": gitlink},
            f"repos/{REPO}/actions/workflows/ci.yml/runs?head_sha={PIN_HEAD}&event=push&per_page=20": {
                "workflow_runs": (
                    runs if runs is not None else [{"id": RUN, "head_sha": PIN_HEAD, "status": "completed"}]
                )
            },
            f"repos/{REPO}/actions/runs/{RUN}/jobs?filter=latest&per_page=100&page=1": {
                "jobs": run_jobs if run_jobs is not None else green_jobs()
            },
        }
        self.paths = []

    def __call__(self, path):
        self.paths.append(path)
        if path not in self.answers:
            raise private_merge.GitHubError("GH_FAILED")
        return self.answers[path]


def decide(answers):
    return private_merge.ask(answers, private_pr=5, pin_pr=9, repo=REPO, private_repo=PRIVATE_REPO)


class PrivateMerge(unittest.TestCase):
    def test_a_pin_green_apart_from_the_pin_job_lets_the_private_pull_request_merge(self):
        ids = f"private_pr=5 pin_pr=9 private_head={PRIVATE_HEAD} pin_head={PIN_HEAD} run={RUN}"
        self.assertEqual(decide(Answers()), (0, [f"PRIVATE_MERGE_READY {ids} order=ran"]))
        self.assertEqual(decide(Answers(green_jobs(order=False))), (0, [f"PRIVATE_MERGE_READY {ids} order=not_run"]))
        # Once the pin job passes (the head reached the private main some other way), so do the jobs that gather it.
        everything_green = [job(entry["name"]) for entry in green_jobs()]
        self.assertEqual(decide(Answers(everything_green))[0], 0)

    def test_a_red_order_run_refuses_and_names_it(self):
        run_jobs = [*green_jobs(order=False), job("Private order / Plan and check private targets", "failure")]
        status, lines = decide(Answers(run_jobs))
        self.assertEqual(status, 1)
        self.assertRegex(lines[0], r"^PRIVATE_MERGE_REFUSED reason=PRIVATE_ORDER_FAILED .* jobs=1$")
        self.assertEqual(lines[1:], ["  Private order / Plan and check private targets"])

    def test_any_other_red_cancelled_or_unfinished_job_refuses(self):
        for conclusion in ("failure", "cancelled", "timed_out", None):
            with self.subTest(conclusion=conclusion):
                status, lines = decide(Answers([*green_jobs(), job("Bazel (node)", conclusion)]))
                self.assertEqual(status, 1)
                self.assertRegex(lines[0], r"^PRIVATE_MERGE_REFUSED reason=CHECKS_FAILED .* jobs=1$")
                self.assertEqual(lines[1:], ["  Bazel (node)"])

    def test_the_gathering_jobs_may_fail_only_with_the_pin_job(self):
        run_jobs = [job(private_merge.PIN_JOB), job("CI gate", "failure"), job("Changes")]
        status, lines = decide(Answers(run_jobs))
        self.assertEqual((status, lines[1:]), (1, ["  CI gate"]))
        self.assertIn("reason=CHECKS_FAILED", lines[0])

    def test_closed_pull_requests_a_pin_of_another_commit_and_missing_runs_stop_early(self):
        cases = [
            (Answers(private_state="closed"), "PRIVATE_MERGE_REFUSED reason=PRIVATE_PR_NOT_OPEN"),
            (Answers(pin_state="closed"), "PRIVATE_MERGE_REFUSED reason=PIN_PR_NOT_OPEN"),
            (Answers(gitlink="c" * 40), "PRIVATE_MERGE_REFUSED reason=PIN_MISMATCH"),
            (Answers(runs=[]), "PRIVATE_MERGE_WAIT reason=NO_RUN"),
            (
                Answers(runs=[{"id": RUN, "head_sha": PIN_HEAD, "status": "in_progress"}]),
                "PRIVATE_MERGE_WAIT reason=RUNNING",
            ),
            (
                Answers(runs=[{"id": RUN, "head_sha": PIN_HEAD, "status": "completed", "conclusion": "cancelled"}]),
                "PRIVATE_MERGE_REFUSED reason=RUN_CANCELLED",
            ),
        ]
        for answers, line in cases:
            with self.subTest(line=line):
                status, lines = decide(answers)
                self.assertEqual(status, 1)
                self.assertTrue(lines[0].startswith(line), lines[0])
        mismatch = decide(Answers(gitlink="c" * 40))[1][0]
        self.assertTrue(mismatch.endswith(f"pinned={'c' * 40}"))

    def test_the_newest_run_of_the_pin_head_counts_and_jobs_are_read_page_by_page(self):
        runs = [
            {"id": RUN, "head_sha": PIN_HEAD, "status": "completed"},
            {"id": RUN - 1, "head_sha": PIN_HEAD, "status": "completed"},
            {"id": RUN + 1, "head_sha": "d" * 40, "status": "in_progress"},
        ]
        answers = Answers(runs=runs)
        self.assertEqual(decide(answers)[0], 0)
        page = f"repos/{REPO}/actions/runs/{RUN}/jobs?filter=latest&per_page=100&page="
        full = [job(f"Bazel ({index})") for index in range(100)]
        answers.answers[page + "1"] = {"jobs": full}
        answers.answers[page + "2"] = {"jobs": [job("Bazel (last)", "failure")]}
        status, lines = decide(answers)
        self.assertEqual((status, lines[1:]), (1, ["  Bazel (last)"]))

    def test_an_answer_of_another_shape_is_an_error_code(self):
        answers = Answers()
        answers.answers[f"repos/{REPO}/contents/private?ref={PIN_HEAD}"] = {"type": "file", "sha": PRIVATE_HEAD}
        with self.assertRaisesRegex(private_merge.GitHubError, "NO_GITLINK"):
            decide(answers)
        answers = Answers()
        answers.answers[f"repos/{PRIVATE_REPO}/pulls/5"] = {"state": "open"}
        with self.assertRaisesRegex(private_merge.GitHubError, "UNEXPECTED_RESPONSE"):
            decide(answers)

    def test_the_job_names_are_the_workflows_own(self):
        ci = data_file(".github/workflows/ci.yml").read_text()
        check = data_file(".github/workflows/private-check.yml").read_text()
        for name in ("Private Bazel", "Private order", "CI gate"):
            self.assertIn(f"    name: {name}\n", ci)
        for name in (private_merge.PIN_JOB, *private_merge.GATHERING_JOBS - {"CI gate"}):
            self.assertIn(f"    name: {name.split(' / ', 1)[1]}\n", check)


class Command(unittest.TestCase):
    def run_main(self, *argv, answers=None):
        out, err = io.StringIO(), io.StringIO()
        with (
            mock.patch.object(private_merge, "gh_api", answers or Answers()),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            status = merge_ready.main(list(argv))
        return status, out.getvalue(), err.getvalue()

    def test_the_private_mode_reads_github_and_prints_the_decision(self):
        status, out, err = self.run_main(
            "--private-pr", "5", "--pin-pr", "9", "--repo", REPO, "--private-repo", PRIVATE_REPO
        )
        self.assertEqual((status, err), (0, ""))
        self.assertTrue(out.startswith("PRIVATE_MERGE_READY private_pr=5 pin_pr=9 "), out)

    def test_it_takes_a_head_or_both_pull_requests(self):
        for argv in ((), ("--private-pr", "5"), ("--pin-pr", "9"), ("abc", "--private-pr", "5", "--pin-pr", "9")):
            with self.subTest(argv=argv):
                self.assertEqual(self.run_main(*argv), (2, "", "MERGE_READY_ERROR USAGE\n"))

    def test_a_failed_read_is_an_error_code(self):
        def failing(path):
            raise private_merge.GitHubError("GH_FAILED")

        status, out, err = self.run_main("--private-pr", "5", "--pin-pr", "9", answers=failing)
        self.assertEqual((status, out, err), (2, "", "MERGE_READY_ERROR GH_FAILED\n"))


if __name__ == "__main__":
    unittest.main()
