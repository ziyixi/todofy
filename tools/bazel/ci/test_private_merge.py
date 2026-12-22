"""private_merge.py and `merge_ready.py --private-pr` against synthetic GitHub answers."""

import contextlib
import io
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import merge_ready
import private_merge

REPO = "owner/parent"
PRIVATE_REPO = "owner/private"
PRIVATE_HEAD = "a" * 40
PIN_HEAD = "b" * 40
EARLIER = "c" * 40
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


def listing(files):
    """A synthetic tree: every file's text is its object, so equal text is an equal file."""
    entries = [{"path": path, "mode": "100644", "type": "blob", "sha": text} for path, text in files.items()]
    return {"tree": entries, "truncated": False}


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
            f"repos/{PRIVATE_REPO}/pulls/5/commits?per_page=100&page=1": [{"sha": EARLIER}, {"sha": PRIVATE_HEAD}],
        }
        self.paths = []

    def __call__(self, path):
        self.paths.append(path)
        if path not in self.answers:
            raise private_merge.GitHubError("GH_FAILED")
        return self.answers[path]


def decide(answers, merge=None):
    return private_merge.ask(answers, private_pr=5, pin_pr=9, repo=REPO, private_repo=PRIVATE_REPO, merge=merge)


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

    def test_a_run_in_which_no_private_check_passed_refuses(self):
        """A run of an invalid workflow file ends with no jobs at all; one that skipped the private check is green."""
        skipped = [job("Changes"), job("Private Bazel", "skipped"), job(private_merge.PIN_JOB), job("CI gate")]
        for run_jobs in ([], skipped):
            for conclusion in ("failure", "startup_failure"):
                with self.subTest(jobs=len(run_jobs), conclusion=conclusion):
                    run = {"id": RUN, "head_sha": PIN_HEAD, "status": "completed", "conclusion": conclusion}
                    status, lines = decide(Answers(run_jobs, runs=[run]))
                    self.assertEqual((status, len(lines)), (1, 1))
                    self.assertRegex(lines[0], r"^PRIVATE_MERGE_REFUSED reason=NO_CHECKS .* jobs=0$")

    def test_the_gathering_jobs_may_fail_only_with_the_pin_job(self):
        run_jobs = [job(private_merge.PIN_JOB), job("CI gate", "failure"), job("Changes")]
        status, lines = decide(Answers(run_jobs))
        self.assertEqual((status, lines[1:]), (1, ["  CI gate"]))
        self.assertIn("reason=CHECKS_FAILED", lines[0])

    def test_closed_pull_requests_a_pin_of_another_commit_and_missing_runs_stop_early(self):
        cases = [
            (Answers(private_state="closed"), "PRIVATE_MERGE_REFUSED reason=PRIVATE_PR_NOT_OPEN"),
            (Answers(pin_state="closed"), "PRIVATE_MERGE_REFUSED reason=PIN_PR_NOT_OPEN"),
            (Answers(gitlink="d" * 40), "PRIVATE_MERGE_REFUSED reason=PIN_MISMATCH"),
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
        mismatch = decide(Answers(gitlink="d" * 40))[1][0]
        self.assertTrue(mismatch.endswith(f"pinned={'d' * 40}"))

    def test_a_pin_of_an_earlier_commit_speaks_for_a_head_that_only_moves_handoff_notes(self):
        ids = f"private_pr=5 pin_pr=9 private_head={PRIVATE_HEAD} pin_head={PIN_HEAD} pinned={EARLIER}"
        cases = [
            (("", ["handoff/topic.md"]), 0, [f"PRIVATE_MERGE_READY {ids} notes=1 run={RUN} order=ran"]),
            (
                ("PIN_MISMATCH", ["app/main.py", "app/other.py"]),
                1,
                [f"PRIVATE_MERGE_REFUSED reason=PIN_MISMATCH {ids} files=2", "  app/main.py", "  app/other.py"],
            ),
            (
                ("HANDOFF_CHECK_FAILED", ["handoff/topic.md: R7 synthetic"]),
                1,
                [
                    f"PRIVATE_MERGE_REFUSED reason=HANDOFF_CHECK_FAILED {ids} findings=1",
                    "  handoff/topic.md: R7 synthetic",
                ],
            ),
        ]
        for answer, status, lines in cases:
            with (
                self.subTest(answer=answer),
                mock.patch.object(private_merge.private_handoff, "compare", return_value=answer) as compare,
            ):
                answers = Answers(gitlink=EARLIER)
                self.assertEqual(decide(answers), (status, lines))
                compare.assert_called_once_with(answers, PRIVATE_REPO, EARLIER, PRIVATE_HEAD)

    def test_a_pin_of_an_earlier_commit_still_needs_its_run_green(self):
        with mock.patch.object(private_merge.private_handoff, "compare", return_value=("", [])):
            red = Answers([*green_jobs(), job("Bazel (node)", "failure")], gitlink=EARLIER)
            self.assertIn("reason=CHECKS_FAILED", decide(red)[1][0])
            self.assertIn("reason=NO_RUN", decide(Answers(gitlink=EARLIER, runs=[]))[1][0])

    def test_the_trees_themselves_are_compared(self):
        answers = Answers(gitlink=EARLIER)
        tree = f"repos/{PRIVATE_REPO}/git/trees/{{}}?recursive=1"
        answers.answers[tree.format(EARLIER)] = listing({"app/main.py": "1"})
        answers.answers[tree.format(PRIVATE_HEAD)] = listing({"app/main.py": "2"})
        self.assertEqual(decide(answers)[1][1:], ["  app/main.py"])
        answers.answers[tree.format(PRIVATE_HEAD)]["truncated"] = True
        with self.assertRaisesRegex(private_merge.GitHubError, "UNEXPECTED_RESPONSE"):
            decide(answers)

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


class Merge(unittest.TestCase):
    def merge(self, answers, put, method="merge", message=""):
        return decide(answers, private_merge.merger(put, PRIVATE_REPO, 5, method, message))

    def test_a_ready_head_is_merged_at_exactly_the_commit_that_was_judged(self):
        put = mock.Mock(return_value={"sha": "e" * 40, "merged": True})
        status, lines = self.merge(Answers(), put)
        self.assertEqual((status, len(lines)), (0, 2))
        self.assertTrue(lines[0].startswith("PRIVATE_MERGE_READY "))
        self.assertEqual(lines[1], f"PRIVATE_MERGED private_pr=5 private_head={PRIVATE_HEAD} commit={'e' * 40}")
        put.assert_called_once_with(
            f"repos/{PRIVATE_REPO}/pulls/5/merge", {"sha": PRIVATE_HEAD, "merge_method": "merge"}
        )

    def test_a_message_gives_the_title_and_the_body(self):
        put = mock.Mock(return_value={"sha": "e" * 40})
        self.merge(Answers(), put, "squash", "Keep the trailer\n\nWhy.\n\nReview-Loop: 2026-12-21\n")
        fields = put.call_args.args[1]
        self.assertEqual(fields["merge_method"], "squash")
        self.assertEqual(fields["commit_title"], "Keep the trailer")
        self.assertEqual(fields["commit_message"], "Why.\n\nReview-Loop: 2026-12-21")

    def test_nothing_else_is_ever_merged(self):
        put = mock.Mock()
        red = [*green_jobs(), job("Bazel (node)", "failure")]
        for answers in (Answers(red), Answers(gitlink="d" * 40), Answers(runs=[]), Answers(private_state="closed")):
            self.assertEqual(self.merge(answers, put)[0], 1)
        put.assert_not_called()

    def test_a_head_pushed_meanwhile_stops_the_merge(self):
        put = mock.Mock(side_effect=private_merge.MergeRefused("HEAD_MOVED"))
        refused = f"PRIVATE_MERGE_REFUSED reason=HEAD_MOVED private_pr=5 private_head={PRIVATE_HEAD}"
        self.assertEqual(self.merge(Answers(), put), (1, [refused]))

    def test_gh_put_names_githubs_refusals(self):
        def answer(returncode, stdout="", stderr=""):
            result = subprocess.CompletedProcess([], returncode, stdout, stderr)
            return mock.patch.object(private_merge.subprocess, "run", return_value=result)

        with answer(0, '{"sha": "e"}') as run:
            self.assertEqual(private_merge.gh_put("path", {"sha": "a", "merge_method": "merge"}), {"sha": "e"})
        command = ["gh", "api", "-X", "PUT", "path", "-f", "sha=a", "-f", "merge_method=merge"]
        self.assertEqual(run.call_args.args[0], command)
        for stderr, reason in (("gh: moved (HTTP 409)", "HEAD_MOVED"), ("gh: no (HTTP 405)", "NOT_MERGEABLE")):
            with answer(1, stderr=stderr), self.assertRaisesRegex(private_merge.MergeRefused, reason):
                private_merge.gh_put("path", {})
        for result in (answer(1, stderr="gh: later (HTTP 502)"), answer(0, "not json")):
            with result, self.assertRaisesRegex(private_merge.GitHubError, "MERGE_FAILED"):
                private_merge.gh_put("path", {})


class Command(unittest.TestCase):
    PRIVATE = ("--private-pr", "5", "--pin-pr", "9", "--repo", REPO, "--private-repo", PRIVATE_REPO)

    def run_main(self, *argv, answers=None, put=None):
        out, err = io.StringIO(), io.StringIO()
        with (
            mock.patch.object(private_merge, "gh_api", answers or Answers()),
            mock.patch.object(private_merge, "gh_put", put or mock.Mock(side_effect=AssertionError("merged"))),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            status = merge_ready.main(list(argv))
        return status, out.getvalue(), err.getvalue()

    def test_the_private_mode_reads_github_and_prints_the_decision(self):
        status, out, err = self.run_main(*self.PRIVATE)
        self.assertEqual((status, err), (0, ""))
        self.assertTrue(out.startswith("PRIVATE_MERGE_READY private_pr=5 pin_pr=9 "), out)

    def test_it_takes_a_head_or_both_pull_requests(self):
        private = ("--private-pr", "5", "--pin-pr", "9")
        cases = [(), private[:2], private[2:], ("abc", *private), ("abc", "--merge")]
        for argv in (*cases, (*private, "--message-file", __file__)):
            with self.subTest(argv=argv):
                self.assertEqual(self.run_main(*argv), (2, "", "MERGE_READY_ERROR USAGE\n"))

    def test_merge_merges_with_the_given_method_and_message(self):
        put = mock.Mock(return_value={"sha": "e" * 40})
        status, out, err = self.run_main(*self.PRIVATE, "--merge", put=put)
        self.assertEqual((status, err), (0, ""))
        self.assertTrue(out.splitlines()[-1].startswith("PRIVATE_MERGED private_pr=5 "), out)
        self.assertEqual(put.call_args.args[1], {"sha": PRIVATE_HEAD, "merge_method": "merge"})
        with tempfile.TemporaryDirectory() as folder:
            message = Path(folder) / "message"
            message.write_text("Title\n\nBody\n")
            self.run_main(*self.PRIVATE, "--merge", "squash", "--message-file", str(message), put=put)
            self.assertEqual(put.call_args.args[1]["commit_title"], "Title")
            missing = self.run_main(*self.PRIVATE, "--merge", "--message-file", str(message) + ".gone")
        self.assertEqual(missing[0], 2)

    def test_a_failed_read_is_an_error_code(self):
        def failing(path):
            raise private_merge.GitHubError("GH_FAILED")

        status, out, err = self.run_main("--private-pr", "5", "--pin-pr", "9", answers=failing)
        self.assertEqual((status, out, err), (2, "", "MERGE_READY_ERROR GH_FAILED\n"))


if __name__ == "__main__":
    unittest.main()
