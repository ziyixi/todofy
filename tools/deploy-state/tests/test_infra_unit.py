"""infra_unit.py: when Deploy applies `infra/`, over whole records on test_desired.py's fake GitHub."""

import contextlib
import copy
import io
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import desired
import infra_newest
import infra_unit
import state
from test_desired import (
    BASE,
    INFRA,
    NOW,
    PIN,
    REPO,
    S0,
    S1,
    S2,
    S3,
    T1,
    T2,
    T3,
    FakeApi,
    branch,
    infra_apply,
    infra_runs,
    run,
    runs_answer,
)

CONFIG = desired.Config("on", ())
OTHER = "8" * 40  # another `infra/` tree
RUN = 500  # the Deploy run a record names


def reconcile(result: str, at: str, *, compared: str = "success", event: str = "push", actor: str = "owner") -> dict:
    """A reconcile and its jobs, by its time: `result` is its verdict on the infrastructure."""
    identifier = int(at[8:10] + at[11:13] + at[14:16])
    listed = {
        "id": identifier,
        "head_sha": S1,
        "event": event,
        "status": "completed",
        "conclusion": result,
        "updated_at": at,
        "triggering_actor": {"login": actor},
    }
    jobs = [{"name": state.INFRA_JOB, "conclusion": compared}, {"name": state.INFRA_RESULT, "conclusion": result}]
    return {"run": listed, "jobs": {f"{BASE}/actions/runs/{identifier}/jobs?per_page=100": {"jobs": jobs}}}


class Records(unittest.TestCase):
    """One record after another: each starts from the desired.json the one before it wrote."""

    def setUp(self) -> None:
        self.trees = {T1: INFRA, T2: INFRA, T3: INFRA}
        self.applies = [infra_apply(S0, "2026-12-14T08:00:00Z")]
        self.reconciles: list[dict] = []
        self.deploys: dict[str, object] = {}
        self.previous: dict | None = None

    def record(self, source: str, tree: str) -> dict:
        """The record of this green commit; returns the unit's verdict."""
        answers = runs_answer([run(10, source, tree)]) | infra_runs(self.applies, [r["run"] for r in self.reconciles])
        for name, infra in self.trees.items():
            entries = [
                {"path": "private", "type": "commit", "sha": PIN},
                {"path": "infra", "type": "tree", "sha": infra},
            ]
            answers[f"{BASE}/git/trees/{name}"] = {"tree": entries}
        for item in self.reconciles:
            answers |= item["jobs"]
        files = {"desired.json": state.render(self.previous)} if self.previous else {"releases.json": "{}\n"}
        # A commit Deploy has not folded yet: what its plan releases is no matter here, so the fold is left out.
        folded = copy.deepcopy(self.previous)
        if folded:
            folded["green"] = run(10, source, tree)
        api = FakeApi(answers | self.deploys | branch(files))
        with (
            mock.patch.object(state, "releases", return_value={"units": {"tasks": {"kind": "worker", "source": S3}}}),
            mock.patch.object(desired, "fold", return_value=(folded, [], 0)),
        ):
            self.previous, _, _ = desired.record(api, REPO, CONFIG, lambda _: b"", NOW)
        return self.previous["convergence"]["infra"]

    def deploy(self, conclusion: str, at: str, *, applied: str | None = None, held: str = "skipped") -> None:
        """The Deploy run of the last record, whose infra job ended so, and in it the apply (by default as the job)."""
        assert self.previous is not None
        self.previous["run"] = RUN
        job = {
            "name": "infra deploy",
            "conclusion": conclusion,
            "completed_at": at,
            "html_url": "https://run/500/job",
            "steps": [
                {"name": infra_unit.APPLY_STEP, "conclusion": applied or conclusion},
                {"name": infra_unit.HELD_STEP, "conclusion": held},
            ],
        }
        self.deploys = {
            f"{BASE}/actions/runs/{RUN}": {"id": RUN, "status": "completed", "updated_at": at},
            f"{BASE}/actions/runs/{RUN}/jobs?per_page=100": {"jobs": [job]},
        }

    def test_a_changed_tree_is_applied_once_and_the_same_tree_never_again(self):
        self.assertEqual(self.record(S1, T1), {"state": "due", "desired": S1, "observed": S0})
        self.deploy("success", "2026-12-15T10:00:00Z")
        self.assertEqual(self.record(S1, T1)["state"], "converged")
        applied = {"source": S1, "verified_at": "2026-12-15T10:00:00Z", "run": "https://run/500/job"}
        self.assertEqual(self.previous["units"]["infra"]["applied"], applied)
        # The next commit leaves infra/ alone: what is desired stays the commit that changed it, also once the run
        # that applied it is no longer the one the record names.
        self.previous.pop("run", None)
        self.deploys = {}
        self.assertEqual(self.record(S2, T2), {"state": "converged", "desired": S1, "observed": S1})
        self.assertEqual(self.previous["units"]["infra"]["applied"], applied)
        self.trees[T3] = OTHER
        self.assertEqual(self.record(S3, T3), {"state": "due", "desired": S3, "observed": S1})
        self.assertEqual(self.previous["units"]["infra"]["tree"], OTHER)

    def test_a_failed_apply_waits_like_a_failed_release(self):
        self.record(S1, T1)
        self.deploy("failure", "2026-12-15T11:50:00Z")
        verdict = self.record(S1, T1)
        self.assertEqual((verdict["state"], verdict["failures"]), ("failed", 1))
        self.assertNotIn("applied", self.previous["units"]["infra"])

    def test_a_newer_green_commit_does_not_wait_for_the_backoff(self):
        """The plan's gates read files outside infra/ too, so a commit that leaves infra/ alone may be the fix."""
        self.record(S1, T1)
        self.deploy("failure", "2026-12-15T11:50:00Z")
        self.assertEqual(self.record(S2, T2), {"state": "due", "desired": S1, "observed": S0})

    def test_a_held_plan_counts_once_and_a_run_turned_away_under_the_lock_not_at_all(self):
        self.record(S1, T1)
        self.deploy("success", "2026-12-15T10:00:00Z", applied="skipped")
        self.assertEqual(self.record(S1, T1)["state"], "due")
        self.assertNotIn("applied", self.previous["units"]["infra"])
        self.deploy("success", "2026-12-15T10:10:00Z", held="success")
        for _ in range(2):
            self.assertEqual(self.record(S1, T1)["state"], "converged")
            self.assertIs(self.previous["units"]["infra"]["applied"]["held"], True)
            self.previous.pop("run", None)

    def test_drift_found_after_the_last_apply_makes_it_due_until_an_apply_after_it(self):
        self.applies = [infra_apply(S1, "2026-12-15T08:00:00Z")]
        self.reconciles = [reconcile("failure", "2026-12-15T07:00:00Z")]
        self.assertEqual(self.record(S1, T1)["state"], "converged")
        self.reconciles = [reconcile("failure", "2026-12-15T09:00:00Z")]
        self.assertEqual(self.record(S1, T1)["state"], "due")
        self.deploy("success", "2026-12-15T09:30:00Z")
        self.assertEqual(self.record(S1, T1)["state"], "converged")
        # The check Deploy starts after its apply still finds drift: no second apply until another reconcile says so.
        own = reconcile("failure", "2026-12-15T09:40:00Z", event="workflow_dispatch", actor=state.JOB_TOKEN)
        self.reconciles.insert(0, own)
        self.assertEqual(self.record(S1, T1)["state"], "converged")
        self.reconciles.insert(0, reconcile("failure", "2026-12-15T10:00:00Z", event="workflow_dispatch"))
        self.assertEqual(self.record(S1, T1)["state"], "due")

    def test_a_reconcile_without_a_verdict_or_without_drift_applies_nothing(self):
        self.applies = [infra_apply(S1, "2026-12-15T08:00:00Z")]
        for item in (
            reconcile("failure", "2026-12-15T09:00:00Z", compared="failure"),
            reconcile("success", "2026-12-15T09:00:00Z"),
        ):
            with self.subTest(item=item["run"]["conclusion"]):
                self.reconciles = [item]
                self.assertEqual(self.record(S1, T1)["state"], "converged")

    def test_a_commit_behind_a_reviewed_apply_is_never_applied(self):
        """Its older configuration would undo what the owner's dispatch from a newer commit applied."""
        self.applies = [infra_apply(S2, "2026-12-15T08:00:00Z")]
        self.reconciles = [reconcile("failure", "2026-12-15T09:00:00Z")]
        self.assertEqual(self.record(S1, T1), {"state": "converged", "desired": S1, "observed": S2})
        # Only a successful dispatch on main counts as one.
        for change in ({"conclusion": "failure"}, {"event": "push"}, {"status": "in_progress", "conclusion": None}):
            with self.subTest(change=change):
                self.applies = [infra_apply(S2) | change]
                self.previous = None
                self.assertEqual(self.record(S1, T1)["state"], "unknown")

    def test_the_newer_of_the_own_and_the_reviewed_apply_counts(self):
        self.record(S1, T1)
        self.deploy("success", "2026-12-15T10:00:00Z")
        self.applies = [infra_apply(S0, "2026-12-15T09:00:00Z")]
        self.assertEqual(self.record(S1, T1)["observed"], S1)
        self.applies = [infra_apply(S2, "2026-12-15T10:30:00Z")]
        self.assertEqual(self.record(S1, T1)["observed"], S2)
        # The newer commit, not the later run: an older one that finished last must not hide it.
        self.applies = [infra_apply(S0, "2026-12-15T10:30:00Z")]
        self.assertEqual(self.record(S1, T1)["observed"], S1)


class Newest(unittest.TestCase):
    """infra_newest.py, asked under the lock by the run that its record named."""

    def ask(self, applies: list[dict], *, record: dict | None = None) -> str:
        found = {"format": desired.FORMAT, "green": {"id": 1}, "units": {}} | (record or {"run": RUN})
        api = FakeApi(infra_runs(applies) | branch({"desired.json": state.render(found)}))
        arguments = ["--source", S2, "--github-output"]
        environ = {"GITHUB_REPOSITORY": REPO, "GITHUB_RUN_ID": str(RUN)}
        with (
            tempfile.TemporaryDirectory() as directory,
            mock.patch.object(infra_newest, "Api", return_value=api),
            contextlib.redirect_stdout(io.StringIO()) as printed,
        ):
            output = Path(directory, "output")
            self.assertEqual(infra_newest.main([*arguments, str(output)], environ), 0)
            line = printed.getvalue().strip()
            self.assertEqual(output.read_text(), line.split()[1] + "\n")
        return line

    def test_a_commit_is_applied_only_while_nothing_newer_was(self):
        self.assertEqual(self.ask([infra_apply(S1)]), "INFRA_NEWEST newest=true")
        self.assertEqual(self.ask([infra_apply(S2)]), "INFRA_NEWEST newest=true")
        self.assertEqual(self.ask([]), "INFRA_NEWEST newest=true")
        # Whatever became of the dispatch: one that failed can have applied a part, and one still ending holds no lock.
        for change in ({}, {"conclusion": "failure"}, {"conclusion": None, "status": "in_progress"}):
            with self.subTest(change=change):
                applies = [infra_apply(S3) | change, infra_apply(S1)]
                self.assertEqual(self.ask(applies), "INFRA_NEWEST newest=false reason=NEWER_INFRA_APPLY")

    def test_a_job_run_again_after_a_later_record_applies_nothing(self):
        for record in ({"run": RUN + 1}, {"dispatch": 0}):
            with self.subTest(record=record):
                self.assertEqual(
                    self.ask([infra_apply(S1)], record=record), "INFRA_NEWEST newest=false reason=LATER_DEPLOY"
                )

    def test_an_unreadable_record_stops_the_job(self):
        api = FakeApi(branch({"desired.json": state.render({"format": desired.FORMAT})}))
        with mock.patch.object(infra_newest, "Api", return_value=api), contextlib.redirect_stdout(io.StringIO()):
            environ = {"GITHUB_REPOSITORY": REPO, "GITHUB_RUN_ID": str(RUN)}
            self.assertEqual(infra_newest.main(["--source", S2, "--github-output", "/dev/null"], environ), 2)


class Reads(unittest.TestCase):
    def test_what_the_branch_says_about_an_apply_is_checked(self):
        """Anything else counts as no apply, which only makes Deploy plan once more."""
        for known in (None, {}, {"source": "main", "verified_at": "2026-12-15T10:00:00Z"}, {"source": S1}):
            with self.subTest(known=known):
                previous = {"units": {"infra": {"applied": known}}}
                self.assertEqual(infra_unit.own_apply(FakeApi({}), REPO, previous, None, None), {})
        self.assertEqual(infra_unit.own_apply(FakeApi({}), REPO, None, None, None), {})


if __name__ == "__main__":
    unittest.main()
