"""private_merge_audit.py against synthetic GitHub answers."""

import contextlib
import io
import unittest
from datetime import UTC, datetime
from unittest import mock

import private_merge
import private_merge_audit

REPO = "owner/parent"
PRIVATE_REPO = "owner/private"
SINCE = "2026-12-10T00:00:00Z"
UNTIL = datetime(2026, 12, 11, 12, tzinfo=UTC)
DAYS = ("2026-12-09", "2026-12-10", "2026-12-11")
HEAD = "a" * 40
OTHER = "c" * 40
EARLIER = "e" * 40
MERGED_AT = "2026-12-10T10:00:00Z"


def pull(number=5, head=HEAD, merged_at=MERGED_AT, updated_at=None):
    return {
        "number": number,
        "head": {"sha": head},
        "merged_at": merged_at,
        "updated_at": updated_at or merged_at or "2026-12-10T12:00:00Z",
    }


def run(run_id, head_sha, created_at="2026-12-10T09:00:00Z", branch="claude/topic"):
    return {"id": run_id, "head_sha": head_sha, "created_at": created_at, "head_branch": branch}


def job(name, conclusion="success", started="2026-12-10T09:10:00Z", completed="2026-12-10T09:20:00Z"):
    return {"name": name, "conclusion": conclusion, "started_at": started, "completed_at": completed}


def pin_jobs(**changes):
    """A pin run as it stood at the merge: green apart from the pin job, the gate after the merge."""
    found = {
        "Changes": job("Changes"),
        "Bazel (python)": job("Bazel (python)"),
        "Private Bazel / Plan and check private targets": job("Private Bazel / Plan and check private targets"),
        private_merge.PIN_JOB: job(private_merge.PIN_JOB, "failure"),
        "Private Bazel / Build and test pinned private sources": job(
            "Private Bazel / Build and test pinned private sources", "failure", completed="2026-12-10T10:05:00Z"
        ),
        "Private order / Plan and check private targets": job("Private order / Plan and check private targets"),
        "CI gate": job("CI gate", "failure", started="2026-12-10T10:06:00Z", completed="2026-12-10T10:06:10Z"),
        "Website deploy": job("Website deploy", "cancelled", started="2026-12-10T10:07:00Z", completed=None),
    }
    found.update(changes)
    return [value for value in found.values() if value is not None]


class Answers:
    """A fetch function over a dictionary of paths; a missing path fails like gh does."""

    def __init__(self, pulls, runs, links, run_jobs):
        listing = f"repos/{PRIVATE_REPO}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1"
        self.answers = {listing: pulls}
        for day in DAYS:
            path = f"repos/{REPO}/actions/workflows/ci.yml/runs?event=push&created={day}&per_page=100&page=1"
            self.answers[path] = {"workflow_runs": [found for found in runs if found["created_at"].startswith(day)]}
        for sha, link in links.items():
            self.answers[f"repos/{REPO}/contents/private?ref={sha}"] = {"type": "submodule", "sha": link}
        for found in pulls:
            commits = [{"sha": EARLIER}, {"sha": found["head"]["sha"]}]
            self.answers[f"repos/{PRIVATE_REPO}/pulls/{found['number']}/commits?per_page=100&page=1"] = commits
        for run_id, found in run_jobs.items():
            self.answers[f"repos/{REPO}/actions/runs/{run_id}/jobs?filter=latest&per_page=100&page=1"] = {"jobs": found}

    def __call__(self, path):
        if path not in self.answers:
            raise private_merge.GitHubError("GH_FAILED")
        return self.answers[path]


def audit(answers):
    return private_merge_audit.audit(answers, since=SINCE, until=UNTIL, repo=REPO, private_repo=PRIVATE_REPO)


def one(run_jobs, runs=None, links=None):
    """The verdict and run for one merged pull request pinned by run 1 (unless runs say otherwise)."""
    runs = runs if runs is not None else [run(1, "p1")]
    links = links if links is not None else {found["head_sha"]: HEAD for found in runs}
    status, lines = audit(Answers([pull()], runs, links, run_jobs))
    fields = dict(part.split("=", 1) for part in lines[0].split()[1:])
    return status, fields["verdict"], fields["run"]


def ancestry(answers, commit, head, status="ahead"):
    """Let GitHub's comparison say how the head stands to the commit (ahead: it contains it)."""
    answers.answers[f"repos/{PRIVATE_REPO}/compare/{commit}...{head}?per_page=1&page=2"] = {"status": status}
    return answers


class AuditTests(unittest.TestCase):
    def test_a_pin_run_green_apart_from_the_pin_job_before_the_merge_is_ok(self):
        status, lines = audit(Answers([pull()], [run(1, "p1")], {"p1": HEAD}, {1: pin_jobs()}))
        self.assertEqual(status, 0)
        self.assertEqual(
            lines,
            [
                f"PRIVATE_MERGE_AUDIT private_pr=5 merged_at={MERGED_AT} head={HEAD} verdict=OK run=1",
                f"PRIVATE_MERGE_AUDIT_SUMMARY since={SINCE} merged=1 ok=1 flagged=0",
            ],
        )

    def test_a_head_no_run_pinned_before_the_merge_is_flagged(self):
        self.assertEqual(one({}, links={"p1": OTHER}), (1, "NO_PIN_RUN", "none"))
        late = [run(1, "p1", created_at="2026-12-10T10:30:00Z")]
        self.assertEqual(one({1: pin_jobs()}, runs=late), (1, "NO_PIN_RUN", "none"))
        on_main = [run(1, "p1", branch="main")]
        self.assertEqual(one({1: pin_jobs()}, runs=on_main), (1, "NO_PIN_RUN", "none"))

    def test_the_run_of_an_earlier_commit_counts_when_only_handoff_notes_changed_since(self):
        links = {"p1": EARLIER}
        with mock.patch.object(private_merge_audit, "compare", return_value=("", ["handoff/topic.md"])) as compare:
            self.assertEqual(one({1: pin_jobs()}, links=links), (0, "OK", "1"))
            self.assertEqual(compare.call_args.args[1:], (PRIVATE_REPO, EARLIER, HEAD))
            red = pin_jobs(**{"Bazel (python)": job("Bazel (python)", "failure")})
            self.assertEqual(one({1: red}, links=links), (1, "CHECKS_RED", "1"))
        with mock.patch.object(private_merge_audit, "compare", return_value=("PIN_MISMATCH", ["app/main.py"])):
            self.assertEqual(one({1: pin_jobs()}, links=links), (1, "NO_PIN_RUN", "none"))

    def test_a_check_still_running_at_the_merge_is_unfinished(self):
        late = job("Private Bazel / Test private targets shard 0", "cancelled", completed="2026-12-10T10:01:00Z")
        self.assertEqual(one({1: pin_jobs(late=late)}), (1, "UNFINISHED", "1"))
        queued = job("Bazel (python)", None, started=None, completed=None)
        self.assertEqual(one({1: pin_jobs(**{"Bazel (python)": queued})}), (1, "UNFINISHED", "1"))

    def test_jobs_after_the_gate_and_skipped_jobs_do_not_count(self):
        skipped = job("Private order", "skipped", completed="2026-12-10T10:30:00Z")
        self.assertEqual(one({1: pin_jobs(skipped=skipped)}), (0, "OK", "1"))
        gate = job("CI gate", None, started=None, completed=None)
        no_gate_yet = pin_jobs(**{"CI gate": gate, "Website deploy": None})
        self.assertEqual(one({1: no_gate_yet}), (0, "OK", "1"))

    def test_a_run_in_which_no_private_check_passed_is_flagged(self):
        self.assertEqual(one({1: []}), (1, "NO_CHECKS", "1"))
        unchecked = pin_jobs(**{"Private Bazel / Plan and check private targets": None})
        self.assertEqual(one({1: unchecked}), (1, "NO_CHECKS", "1"))

    def test_red_checks_name_the_order_run_apart(self):
        order = job("Private order / Plan and check private targets", "failure")
        self.assertEqual(one({1: pin_jobs(**{order["name"]: order})}), (1, "ORDER_RED", "1"))
        python = job("Bazel (python)", "failure")
        self.assertEqual(one({1: pin_jobs(**{"Bazel (python)": python})}), (1, "CHECKS_RED", "1"))

    def test_any_passing_pin_run_clears_the_merge_else_the_newest_speaks(self):
        red = pin_jobs(**{"Bazel (python)": job("Bazel (python)", "failure")})
        runs = [run(1, "p1"), run(2, "p2", created_at="2026-12-10T09:30:00Z")]
        self.assertEqual(one({1: pin_jobs(), 2: red}, runs=runs), (0, "OK", "1"))
        order = job("Private order / Plan and check private targets", "failure")
        older_red = pin_jobs(**{order["name"]: order})
        self.assertEqual(one({1: older_red, 2: red}, runs=runs), (1, "CHECKS_RED", "2"))

    def test_the_window_holds_only_pull_requests_merged_since_it_opened(self):
        pulls = [
            pull(7, OTHER, merged_at="2026-12-11T01:00:00Z"),
            pull(6, merged_at=None, updated_at="2026-12-10T20:00:00Z"),
            pull(5),
            pull(4, merged_at="2026-12-09T23:00:00Z", updated_at="2026-12-10T01:00:00Z"),
            pull(3, merged_at="2026-12-09T22:00:00Z"),
            pull(2, "f" * 40, merged_at="2026-12-10T05:00:00Z", updated_at="2026-12-09T05:00:00Z"),
        ]
        runs = [run(1, "p1")]
        answers = ancestry(Answers(pulls, runs, {"p1": HEAD}, {1: pin_jobs()}), OTHER, HEAD, "diverged")
        status, lines = audit(answers)
        self.assertEqual(status, 1)
        self.assertEqual([line.split()[1] for line in lines[:-1]], ["private_pr=5", "private_pr=7"])
        self.assertEqual(lines[-1], f"PRIVATE_MERGE_AUDIT_SUMMARY since={SINCE} merged=2 ok=1 flagged=1")

    def carried(self, runs, run_jobs, carrier_merged_at="2026-12-10T09:59:59Z", links=None):
        """Pull request 5 (HEAD, merged at 10:00) and an approved one, 6 (OTHER, pinned by p6)."""
        links = {"p6": OTHER, **(links or {})}
        return Answers([pull(), pull(6, OTHER, merged_at=carrier_merged_at)], runs, links, run_jobs)

    def lines_for(self, answers):
        """The exit status and what the audit says of pull request 5 after its head."""
        status, lines = audit(answers)
        line = next(line for line in lines if " private_pr=5 " in line)
        return status, line.partition(f" head={HEAD} ")[2], lines[-1].partition(" merged=")[2]

    def test_a_head_inside_an_approved_head_checked_before_the_merge_is_covered(self):
        answers = ancestry(self.carried([run(6, "p6")], {6: pin_jobs()}), HEAD, OTHER)
        self.assertEqual(self.lines_for(answers), (0, f"verdict=OK run=6 covered_by={OTHER}", "2 ok=2 flagged=0"))
        # Its own red run does not matter then: the carrier's run checked what reached the private main.
        red = pin_jobs(**{"Bazel (python)": job("Bazel (python)", "failure")})
        answers = self.carried([run(1, "p1"), run(6, "p6")], {1: red, 6: pin_jobs()}, links={"p1": HEAD})
        self.assertEqual(
            self.lines_for(ancestry(answers, HEAD, OTHER)),
            (0, f"verdict=OK run=6 covered_by={OTHER}", "2 ok=2 flagged=0"),
        )

    def test_a_head_inside_a_later_checked_head_only_is_flagged(self):
        later = "2026-12-10T12:00:00Z"
        created_late = self.carried([run(6, "p6", created_at="2026-12-10T10:30:00Z")], {6: pin_jobs()}, later)
        self.assertEqual(
            self.lines_for(ancestry(created_late, HEAD, OTHER)),
            (1, "verdict=NO_PIN_RUN run=none", "2 ok=1 flagged=1"),
        )
        # Created before the merge, but still running then: green only for the later merge.
        late = job("Bazel (python)", completed="2026-12-10T10:20:00Z")
        gate = job("CI gate", "failure", started="2026-12-10T10:21:00Z", completed="2026-12-10T10:21:10Z")
        slow = pin_jobs(**{"Bazel (python)": late, "CI gate": gate, "Website deploy": None})
        unfinished = self.carried([run(6, "p6")], {6: slow}, later)
        self.assertEqual(
            self.lines_for(ancestry(unfinished, HEAD, OTHER)),
            (1, "verdict=NO_PIN_RUN run=none", "2 ok=1 flagged=1"),
        )

    def test_a_head_no_approved_head_contains_is_flagged(self):
        flagged = (1, "verdict=NO_PIN_RUN run=none", "2 ok=1 flagged=1")
        for status in ("diverged", "behind"):
            answers = ancestry(self.carried([run(6, "p6")], {6: pin_jobs()}), HEAD, OTHER, status)
            self.assertEqual(self.lines_for(answers), flagged)

    def test_a_flagged_head_covers_nothing(self):
        red = pin_jobs(**{"Bazel (python)": job("Bazel (python)", "failure")})
        answers = ancestry(self.carried([run(6, "p6")], {6: red}), HEAD, OTHER)
        self.assertEqual(self.lines_for(answers), (1, "verdict=NO_PIN_RUN run=none", "2 ok=0 flagged=2"))

    def test_the_nearest_merge_is_named_and_the_others_are_not_asked(self):
        far = "f" * 40
        answers = Answers(
            [pull(), pull(6, OTHER, merged_at="2026-12-10T09:59:59Z"), pull(7, far, merged_at="2026-12-10T10:00:30Z")],
            [run(6, "p6"), run(7, "p7")],
            {"p6": OTHER, "p7": far},
            {6: pin_jobs(), 7: pin_jobs()},
        )
        self.assertEqual(
            self.lines_for(ancestry(answers, HEAD, OTHER)),
            (0, f"verdict=OK run=6 covered_by={OTHER}", "3 ok=3 flagged=0"),
        )

    def test_an_ancestry_github_cannot_tell_clears_nothing(self):
        with self.assertRaises(private_merge.GitHubError):
            audit(self.carried([run(6, "p6")], {6: pin_jobs()}))

    def test_no_merge_reads_no_runs(self):
        status, lines = audit(Answers([], [], {}, {}))
        self.assertEqual((status, lines), (0, [f"PRIVATE_MERGE_AUDIT_SUMMARY since={SINCE} merged=0 ok=0 flagged=0"]))

    def test_pages_stop_at_a_short_page_and_at_the_cap(self):
        calls = []

        def fetch(path):
            calls.append(path)
            return {"items": [path] * private_merge_audit.PAGE}

        found = list(private_merge_audit.pages(fetch, "list?x=1", "items"))
        self.assertEqual(len(calls), private_merge_audit.MAX_PAGES)
        self.assertEqual(len(found), private_merge_audit.PAGE * private_merge_audit.MAX_PAGES)
        self.assertEqual(calls[1], "list?x=1&per_page=100&page=2")


class CommandTests(unittest.TestCase):
    def run_main(self, fetch, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            status = private_merge_audit.main(
                ["--since", SINCE, "--repo", REPO, "--private-repo", PRIVATE_REPO, *argv], fetch
            )
        return status, out.getvalue(), err.getvalue()

    def test_the_window_never_opens_before_the_rule(self):
        listing = f"repos/{PRIVATE_REPO}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1"
        old = pull(3, merged_at="2026-12-15T09:00:00Z")
        new = pull(4, OTHER, merged_at="2026-12-15T12:00:00Z")
        with mock.patch.object(private_merge_audit, "branch_runs", return_value=[]):
            status, out, _ = self.run_main(lambda path: [new, old] if path == listing else {}, "--since", "2026-12-01")
        self.assertEqual(status, 1)
        self.assertEqual(
            out.splitlines(),
            [
                (
                    f"PRIVATE_MERGE_AUDIT private_pr=4 merged_at=2026-12-15T12:00:00Z head={OTHER} "
                    "verdict=NO_PIN_RUN run=none"
                ),
                f"PRIVATE_MERGE_AUDIT_SUMMARY since={private_merge_audit.RULE_START} merged=1 ok=0 flagged=1",
            ],
        )

    def test_errors_are_fixed_codes(self):
        def failing(path):
            raise private_merge.GitHubError("GH_FAILED")

        self.assertEqual(self.run_main(failing), (2, "", "PRIVATE_MERGE_AUDIT_ERROR GH_FAILED\n"))
        self.assertEqual(
            self.run_main(lambda path: {"unexpected": True}), (2, "", "PRIVATE_MERGE_AUDIT_ERROR UNEXPECTED_RESPONSE\n")
        )

    def test_the_command_prints_one_line_per_merge(self):
        listing = f"repos/{PRIVATE_REPO}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1"

        def fetch(path):
            if path == listing:
                return []
            raise private_merge.GitHubError("GH_FAILED")

        status, out, err = self.run_main(fetch)
        self.assertEqual((status, err), (0, ""))
        summary = f"PRIVATE_MERGE_AUDIT_SUMMARY since={private_merge_audit.RULE_START} merged=0 ok=0 flagged=0\n"
        self.assertEqual(out, summary)


if __name__ == "__main__":
    unittest.main()
