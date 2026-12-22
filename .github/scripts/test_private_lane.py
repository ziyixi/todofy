"""The private lane's decisions: what select proceeds with, Home's redeploy decision, a run's admit and settle, and
reconcile's reading of a completed run."""

import contextlib
import io
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import ClassVar

import private_lane
import private_source
from private_lane import Refused

REPOSITORY = "synthetic-owner/synthetic-repository"
BASE = "/repos/" + REPOSITORY
# Public commits on main, oldest first; SOURCE is the run's commit (github.sha), the checkout's head.
P1, P2, P3, SOURCE = "1" * 40, "2" * 40, "3" * 40, "d" * 40
ORDER = [P1, P2, P3, SOURCE]
OLDER = "f" * 40
# A commit main moved on to after the event: on main's history as GitHub knows it, not in the checkout.
NEWER = "9" * 40
MAIN_ORDER = [*ORDER, NEWER]
# The private commits those commits pin.
A1, A2, A3, A4, A5 = "a" * 40, "b" * 40, "c" * 40, "e" * 40, "8" * 40
PINS = {P1: A1, P2: A2, P3: A3, SOURCE: A4, NEWER: A5}
RUN_ID, RUN_NUMBER = "7001", 501


def private_record(identifier, parent, creator="github-actions[bot]"):
    return {
        "id": identifier,
        "sha": parent,
        "creator": {"login": creator},
        "payload": {"private_sha": PINS[parent], "parent_sha": parent},
    }


def receipt(identifier, private_sha, creator="github-actions[bot]", **changes):
    payload = {"format": "personal-cloud-release-v1", "workers": []}
    if private_sha is not None:
        payload["private_sha"] = private_sha
    value = {"id": identifier, "sha": P3, "creator": {"login": creator}, "payload": payload}
    value.update(changes)
    return value


def ci_run(**changes):
    value = {
        "id": int(RUN_ID),
        "run_number": RUN_NUMBER,
        "path": ".github/workflows/ci.yml",
        "event": "push",
        "head_branch": "main",
        "head_sha": SOURCE,
        "head_repository": {"full_name": REPOSITORY},
        "status": "completed",
        "conclusion": "success",
    }
    value.update(changes)
    return value


def listed(number, status, event="push", identifier=None, **changes):
    """A run as a workflow's run listing shows it."""
    value = {
        "id": 9000 + number if identifier is None else identifier,
        "run_number": number,
        "event": event,
        "status": status,
    }
    value.update(changes)
    return value


def job(name, conclusion="success"):
    return {"name": name, "conclusion": conclusion, "status": "completed"}


# The triggering CI run's jobs: it did not defer Home to the lane.
CI_JOBS = [job("Changes"), job("CI gate"), job(private_lane.HOME_MARKER, "skipped")]
# A CI run that deferred Home to the lane.
DEFERRED = [job("Changes"), job(private_lane.HOME_MARKER)]


def history_run(identifier, head, event="push", **changes):
    """A CI run on main as the newest-first listing of every run shows it."""
    value = {
        "id": identifier,
        "run_number": identifier,
        "head_sha": head,
        "head_branch": "main",
        "event": event,
        "status": "completed",
        "conclusion": "success",
    }
    value.update(changes)
    return value


class FakeApi:
    """GitHub's answers: main's head, the triggering CI run, the CI runs on main and the Private operations runs by
    state, CI runs' jobs, the newest CI runs on main, CI's completed runs at a commit, the private release records
    (with statuses, comparisons over ORDER and gitlinks) and Home's receipts."""

    def __init__(
        self,
        *,
        run=None,
        ci_runs=None,
        ops_runs=None,
        main=SOURCE,
        main_ref=None,
        records=None,
        receipts=None,
        statuses=None,
        failures=None,
        jobs=None,
        history=None,
        green=None,
        completed=None,
        plain=None,
    ):
        self.run = ci_run() if run is None else run
        # The plain listings (no status filter) by workflow file: Deploy's are its in-flight `ci_runs` (as listed by
        # state) and Private operations' its `ops_runs` unless a test says otherwise, every other workflow's none.
        self.plain = plain or {}
        self.ci_runs = [listed(RUN_NUMBER, "completed", identifier=int(RUN_ID))] if ci_runs is None else ci_runs
        self.ops_runs = ops_runs or []
        # Run id -> its jobs; the triggering run did not defer Home unless a test says otherwise.
        self.jobs = {int(RUN_ID): CI_JOBS, **(jobs or {})}
        # The newest CI runs on main: the triggering run's push, then the push of P3, the commit Home was released from.
        self.history = [history_run(int(RUN_ID), SOURCE), history_run(6990, P3)] if history is None else history
        # CI's completed runs at the source: the triggering run, green.
        self.green = [ci_run()] if green is None else green
        # CI's newest completed runs on main, which select reads for the run's source: the triggering run, green.
        self.completed = [history_run(int(RUN_ID), SOURCE)] if completed is None else completed
        self.main_ref = (
            {"ref": "refs/heads/main", "object": {"sha": main, "type": "commit"}} if main_ref is None else main_ref
        )
        # The lane released SOURCE's pin; P3 was the release before it.
        self.records = [private_record(4, SOURCE), private_record(3, P3)] if records is None else records
        # Home redeployed with the new pin; before it, Home ran P3's. Both receipts name the public commit P3.
        self.receipts = [receipt(41, A4), receipt(40, A3)] if receipts is None else receipts
        self.statuses = statuses or {}
        self.failures = failures or {}
        self.requests = []

    def __call__(self, path):
        self.requests.append(path)
        for prefix, failure in self.failures.items():
            if path.startswith(prefix):
                raise failure
        if path == f"{BASE}/actions/runs/{RUN_ID}":
            return self.run
        jobs = re.fullmatch(
            re.escape(BASE) + r"/actions/runs/([0-9]+)/jobs\?filter=latest&per_page=100&page=([1-9])", path
        )
        if jobs:
            listing = self.jobs.get(int(jobs[1]), [])
            if not isinstance(listing, list):
                return listing
            page = int(jobs[2])
            return {"total_count": len(listing), "jobs": listing[(page - 1) * 100 : page * 100]}
        if path == BASE + "/actions/workflows/ci.yml/runs?branch=main&per_page=30":
            return {"workflow_runs": self.history}
        if path == BASE + "/actions/workflows/ci.yml/runs?branch=main&per_page=50":
            return self.completed if not isinstance(self.completed, list) else {"workflow_runs": self.completed}
        green = re.fullmatch(
            re.escape(BASE) + r"/actions/workflows/ci\.yml/runs\?head_sha=([0-9a-f]{40})"
            r"&per_page=50",
            path,
        )
        if green:
            return {"workflow_runs": [run for run in self.green if run.get("head_sha") == green[1]]}
        if path == BASE + "/git/ref/heads/main":
            return self.main_ref
        plain = re.fullmatch(
            re.escape(BASE) + r"/actions/workflows/([a-z-]+\.yml)/runs\?(branch=main&)?per_page=30", path
        )
        if plain:
            defaults = {"deploy.yml": self.ci_runs, "private-ops.yml": self.ops_runs}
            return {"workflow_runs": self.plain.get(plain[1], defaults.get(plain[1], []))}
        listing = re.fullmatch(
            re.escape(BASE) + r"/actions/workflows/(deploy\.yml/runs\?branch=main&|private-ops\.yml/runs\?)"
            r"status=([a-z_]+)&per_page=100",
            path,
        )
        if listing:
            runs = self.ci_runs if listing[1].startswith("deploy.yml") else self.ops_runs
            # A listing by state; `listed_as` stands for an index that has not caught up with the run.
            return {
                "workflow_runs": [
                    run
                    for run in runs
                    if not isinstance(run, dict) or run.get("listed_as", run.get("status")) == listing[2]
                ]
            }
        if path == BASE + "/deployments?environment=private&per_page=100":
            return self.records
        if path == BASE + "/deployments?environment=production&task=deploy:dashboard&per_page=100":
            return self.receipts
        if path.startswith(BASE + "/deployments/") and path.endswith("/statuses?per_page=10"):
            identifier = int(path.split("/deployments/", 1)[1].split("/", 1)[0])
            return self.statuses.get(identifier, [{"state": "success"}])
        if path.startswith(BASE + "/compare/") and path.endswith("?per_page=1&page=2"):
            older, newer = path.removeprefix(BASE + "/compare/").removesuffix("?per_page=1&page=2").split("...")
            if older == newer:
                return {"status": "identical"}
            if older not in MAIN_ORDER or newer not in MAIN_ORDER:
                return {"status": "diverged"}
            return {"status": "ahead" if MAIN_ORDER.index(older) < MAIN_ORDER.index(newer) else "behind"}
        if path.startswith(BASE + "/contents/private?ref="):
            return {"type": "submodule", "sha": PINS[path.split("?ref=", 1)[1]]}
        raise AssertionError("unexpected request")

    def read(self, fragment):
        return any(fragment in path for path in self.requests)


class FakeGit:
    """The checked-out parent: main's linear history ORDER, at SOURCE."""

    def __init__(self, head=SOURCE, gitlinks=None):
        self.head_sha, self.gitlinks = head, {**PINS, **(gitlinks or {})}

    def head(self):
        return self.head_sha

    def gitlink(self, commit):
        if commit not in self.gitlinks:
            raise Refused(private_lane.SOURCE_INVALID)
        return self.gitlinks[commit]

    def is_ancestor(self, older, newer):
        return older in ORDER and newer in ORDER and ORDER.index(older) <= ORDER.index(newer)


def workflow_run(**changes):
    value = {
        "GITHUB_EVENT_NAME": "workflow_run",
        "GITHUB_REPOSITORY": REPOSITORY,
        "GITHUB_SHA": SOURCE,
        "GITHUB_REF": "refs/heads/main",
        "GITHUB_RUN_ATTEMPT": "1",
        "LANE_CI_RUN_ID": RUN_ID,
        "LANE_FORCE_HOME": "",
    }
    value.update(changes)
    return value


def dispatch(**changes):
    return workflow_run(
        **{"GITHUB_EVENT_NAME": "workflow_dispatch", "LANE_CI_RUN_ID": "", "LANE_FORCE_HOME": "false", **changes}
    )


def schedule(**changes):
    return workflow_run(**{"GITHUB_EVENT_NAME": "schedule", "LANE_CI_RUN_ID": "", **changes})


# What a CI run on main proceeds with when the lane released its pin and Home runs it.
PROCEEDS = {
    "proceed": "true",
    "reason": "ready",
    "force_home": "false",
    "home_owed": "false",
    "release_deferred": "false",
    "source": SOURCE,
    "revision": A4,
    "released_parent": SOURCE,
    "released_private": A4,
    # The plan runs from the released parent itself.
    "shadow_base": SOURCE,
    "home_before": A4,
    # Home's inputs compare with the released private commit.
    "home_revision": A4,
}


class Select(unittest.TestCase):
    def select(self, environment, api=None, git=None):
        return private_lane.select(environment, api or FakeApi(), git or FakeGit())

    def assert_refused(self, code, environment, api=None, git=None):
        with self.assertRaises((Refused, private_source.Refused)) as caught:
            self.select(environment, api, git)
        self.assertEqual(str(caught.exception), code)

    def test_a_ci_run_proceeds_from_what_is_released_now(self):
        values = self.select(workflow_run())
        self.assertEqual(values, PROCEEDS)
        self.assertEqual(set(values), set(private_lane.OUTPUTS))
        # A pin not released yet: the plan runs from the released parent (P3) and Home compares with its private
        # commit, which Home runs.
        api = FakeApi(records=[private_record(3, P3)], receipts=[receipt(40, A3)])
        self.assertEqual(
            self.select(workflow_run(), api),
            {
                **PROCEEDS,
                "released_parent": P3,
                "released_private": A3,
                "shadow_base": P3,
                "home_before": A3,
                "home_revision": A3,
            },
        )

    def test_the_outputs_are_one_fixed_set(self):
        self.assertEqual(
            private_lane.OUTPUTS,
            (
                "proceed",
                "reason",
                "force_home",
                "home_owed",
                "release_deferred",
                "source",
                "revision",
                "released_parent",
                "released_private",
                "shadow_base",
                "home_before",
                "home_revision",
            ),
        )
        self.assertEqual(private_lane.REASONS, ("ready", "rehearsal", "superseded", "ci_busy", "ci_not_green"))
        self.assertEqual(private_lane.PROCEEDS, ("ready", "rehearsal"))

    def test_home_before_is_the_private_commit_of_homes_newest_successful_receipt(self):
        receipts = [receipt(45, OLDER, creator="synthetic-person"), receipt(44, A4), receipt(43, A3), receipt(42, A2)]
        api = FakeApi(
            receipts=receipts, statuses={44: [{"state": "failure"}], 43: [{"state": "inactive"}, {"state": "success"}]}
        )
        self.assertEqual(self.select(workflow_run(), api)["home_before"], A3)
        # Another creator's record in the receipt format is skipped.
        for receipts, expected in (
            ([receipt(45, OLDER, creator="synthetic-person"), receipt(41, A4)], A4),
            ([receipt(45, OLDER, creator="synthetic-person"), receipt(40, A3)], A3),
        ):
            with self.subTest(receipts=[item["id"] for item in receipts]):
                self.assertEqual(self.select(workflow_run(), FakeApi(receipts=receipts))["home_before"], expected)
        # Not a receipt of a release: another format, or none at all, leaves it empty, and Home is owed.
        for receipts in ([receipt(45, A4, payload={"format": "other"})], []):
            with self.subTest(receipts=len(receipts)):
                values = self.select(workflow_run(), FakeApi(receipts=receipts))
                self.assertEqual((values["home_before"], values["home_owed"]), ("", "true"))
        # A receipt from before Home recorded its private commit names none.
        values = self.select(workflow_run(), FakeApi(receipts=[receipt(40, None)]))
        self.assertEqual((values["home_before"], values["home_owed"]), ("", "false"))
        # A dispatch on main reads the same receipt.
        self.assertEqual(self.select(dispatch())["home_before"], A4)

    def test_a_malformed_home_receipt_fails_closed(self):
        for changes in ({"id": "41"}, {"id": 0}, {"sha": "not-a-sha"}):
            with self.subTest(changes=changes):
                api = FakeApi(receipts=[receipt(41, A4, **changes)])
                self.assert_refused(private_lane.RECEIPT_INVALID, workflow_run(), api)
        self.assert_refused(private_lane.UNAVAILABLE, workflow_run(), FakeApi(receipts={"message": "synthetic"}))

    def test_runs_in_flight_on_main_never_stop_the_run(self):
        # A newer CI push run, a CI dispatch or a Private operations run in flight: the run proceeds with the newest
        # green commit, and only admit looks at the private release lock.
        self.assertEqual(private_lane.ACTIVE, ("queued", "in_progress", "waiting", "requested", "pending"))
        for status in private_lane.ACTIVE:
            for api in (
                FakeApi(ci_runs=[listed(RUN_NUMBER + 1, status), listed(RUN_NUMBER, "completed", identifier=7001)]),
                FakeApi(ci_runs=[listed(RUN_NUMBER - 1, status, event="workflow_dispatch")]),
                FakeApi(ops_runs=[listed(12, status, event="workflow_dispatch")]),
            ):
                with self.subTest(status=status, ci=api.ci_runs, ops=api.ops_runs):
                    self.assertEqual(self.select(workflow_run(), api), PROCEEDS)
                    self.assertFalse(api.read("status=" + status))
        for environment in (dispatch(), schedule()):
            with self.subTest(event=environment["GITHUB_EVENT_NAME"]):
                api = FakeApi(ci_runs=[listed(3, "queued")])
                self.assertEqual(self.select(environment, api)["reason"], "ready")

    def test_the_source_is_the_newest_green_commit_on_the_runs_history(self):
        # main's head (the run's commit) is red and P3's run is the newest green one: the run releases P3's pin from
        # the release before it.
        completed = [
            history_run(7003, SOURCE, conclusion="failure"),
            history_run(7002, P3),
            history_run(7001, P2),
        ]
        # Home runs P2's release; the CI runs after it, up to the source, deferred nothing.
        history = [history_run(7003, SOURCE), history_run(7002, P3), history_run(7001, P2)]
        api = FakeApi(
            completed=completed, records=[private_record(2, P2)], receipts=[receipt(40, A2, sha=P2)], history=history
        )
        values = self.select(dispatch(), api)
        self.assertEqual(
            values,
            {
                **PROCEEDS,
                "source": P3,
                "revision": A3,
                "released_parent": P2,
                "released_private": A2,
                "shadow_base": P2,
                "home_before": A2,
                "home_revision": A2,
            },
        )
        # The listing's order does not matter: an older commit's run listed first.
        api = FakeApi(completed=[history_run(7001, P2), history_run(7002, P3)], records=[private_record(2, P2)])
        self.assertEqual(self.select(dispatch(), api)["source"], P3)
        # Home is owed what CI deferred up to the source, not after it.
        api = FakeApi(
            completed=completed,
            records=[private_record(2, P2)],
            receipts=[receipt(40, A2, sha=P2)],
            history=history,
            jobs={7003: DEFERRED},
        )
        self.assertEqual(self.select(dispatch(), api)["home_owed"], "false")
        api = FakeApi(
            completed=completed,
            records=[private_record(2, P2)],
            receipts=[receipt(40, A2, sha=P2)],
            history=history,
            jobs={7002: DEFERRED},
        )
        self.assertEqual(self.select(dispatch(), api)["home_owed"], "true")
        # The newest completed run at a commit decides it, a dispatch after its push run included.
        for runs, expected in (
            (
                [history_run(7004, SOURCE, event="workflow_dispatch", conclusion="failure"), history_run(7001, SOURCE)],
                P3,
            ),
            (
                [history_run(7004, SOURCE, event="workflow_dispatch"), history_run(7001, SOURCE, conclusion="failure")],
                SOURCE,
            ),
            # A pull request's or another branch's run at a commit is not main's.
            (
                [history_run(7004, SOURCE, event="pull_request", conclusion="failure"), history_run(7001, SOURCE)],
                SOURCE,
            ),
            ([history_run(7004, SOURCE, event="pull_request")], P3),
            ([history_run(7004, SOURCE, head_branch="feature")], P3),
            # A commit off the checkout's history (main moved on, or another history) is not the run's.
            ([history_run(7005, NEWER), history_run(7004, OLDER)], P3),
        ):
            with self.subTest(runs=[(run["id"], run["head_sha"][:1], run["event"], run["conclusion"]) for run in runs]):
                api = FakeApi(completed=[*runs, history_run(7000, P3)], records=[private_record(3, P3)])
                self.assertEqual(self.select(dispatch(), api)["source"], expected)

    def test_without_a_green_commit_the_run_stops_before_any_record_is_read(self):
        for completed in (
            [],
            [history_run(7001, SOURCE, conclusion="failure"), history_run(7000, P3, conclusion="cancelled")],
            [history_run(7001, NEWER)],
        ):
            for environment in (workflow_run(), dispatch(), schedule()):
                with self.subTest(completed=len(completed), event=environment["GITHUB_EVENT_NAME"]):
                    api = FakeApi(completed=completed)
                    values = self.select(environment, api)
                    self.assertEqual(
                        values,
                        {
                            **dict.fromkeys(private_lane.OUTPUTS, ""),
                            "proceed": "false",
                            "reason": "ci_not_green",
                            "force_home": "false",
                            "home_owed": "false",
                            "release_deferred": "false",
                        },
                    )
                    self.assertFalse(api.read("/deployments"))
        for completed in ([{**history_run(7001, SOURCE), "id": "7001"}], [history_run(7001, "main")], ["synthetic"]):
            with self.subTest(completed=completed):
                self.assert_refused(private_lane.UNAVAILABLE, dispatch(), FakeApi(completed=completed))
        self.assert_refused(private_lane.UNAVAILABLE, dispatch(), FakeApi(completed={"message": "synthetic"}))

    def test_main_moved_past_the_run_still_releases_its_source(self):
        # main moved on to a commit the checkout does not hold; what is released is read on main's history.
        for environment in (workflow_run(), dispatch(), schedule()):
            with self.subTest(event=environment["GITHUB_EVENT_NAME"]):
                api = FakeApi(main=NEWER)
                self.assertEqual(self.select(environment, api), PROCEEDS)
                self.assertTrue(api.read(f"/compare/{SOURCE}...{NEWER}"))

    def test_a_deferred_release_catches_up_on_schedule_and_dispatch_only_however_far_main_moved(self):
        # Deferred at the source itself (nothing to plan), or before main moved on to a source whose own plan selects no
        # release: the daily run and a dispatch release what is owed either way.
        for parent, plan in ((SOURCE, ("skipped", "")), (P3, ("success", "false"))):
            with self.subTest(parent=parent[:1]):
                deferred_record = private_record(5, parent)
                deferred_record["payload"]["deferred"] = True
                api = FakeApi(records=[deferred_record])
                for environment, expected in ((workflow_run(), "false"), (schedule(), "true"), (dispatch(), "true")):
                    values = self.select(environment, api)
                    self.assertEqual((values["released_parent"], values["release_deferred"]), (parent, expected))
                verdicts = {}
                for owed in ("true", "false"):
                    verdicts[owed] = private_lane.admit(
                        {
                            "GITHUB_REPOSITORY": REPOSITORY,
                            "GITHUB_SHA": SOURCE,
                            "GITHUB_REF": "refs/heads/main",
                            "GITHUB_RUN_ATTEMPT": "1",
                            "LANE_SOURCE": SOURCE,
                            "LANE_PLAN_RESULT": plan[0],
                            "LANE_RELEASE_REQUIRED": plan[1],
                            "LANE_RELEASE_DEFERRED": owed,
                            "LANE_SHADOW_BASE": parent,
                        },
                        FakeApi(),
                    )
                admitted = {"go": "true", "reason": "ready", "attempt": "1"}
                self.assertEqual(verdicts["true"], {**admitted, "release_required": "true"})
                self.assertEqual(verdicts["false"], {**admitted, "release_required": "false"})
                settled = settlement(
                    plan_result=plan[0],
                    release_required=plan[1],
                    release_deferred="true",
                    shadow_base=parent,
                    home_revision=A4,
                    redeploy="false",
                    home_reason="current",
                    artifact_result="skipped",
                    deploy_result="skipped",
                )
                self.assertEqual(
                    private_lane.settle(settled), "PRIVATE_LANE_SETTLED release=true redeploy=false home=current"
                )
                # The owed release has to have run: a run that skipped it does not settle.
                with self.assertRaises(private_lane.Refused):
                    private_lane.settle({**settled, "release_result": "skipped"})
        # Nothing deferred: no run releases without its plan.
        api = FakeApi(records=[private_record(5, P3)])
        self.assertEqual({self.select(run, api)["release_deferred"] for run in (schedule(), dispatch())}, {"false"})

    def test_a_source_older_than_what_is_released_is_superseded(self):
        # A release of a newer commit (a re-run of an old run, or the newer commit's own run): never put an older pin
        # back, whether the released commit is in the checkout or only on main.
        for api in (
            FakeApi(main=NEWER, records=[private_record(5, NEWER), private_record(4, SOURCE)]),
            FakeApi(completed=[history_run(7000, P3)]),
        ):
            with self.subTest(records=[record["sha"][:1] for record in api.records]):
                values = self.select(dispatch(), api)
                self.assertEqual((values["proceed"], values["reason"]), ("false", "superseded"))
                self.assertEqual(values["shadow_base"], "")
                self.assertFalse(api.read("deploy:dashboard"))
        # The released parent itself is the source: nothing to plan, Home still compared.
        values = self.select(dispatch(), FakeApi(completed=[history_run(7000, P3)], records=[private_record(3, P3)]))
        self.assertEqual((values["proceed"], values["source"], values["shadow_base"]), ("true", P3, P3))
        # A rehearsal has nothing to do with main.
        api = FakeApi(main=NEWER)
        values = self.select(dispatch(GITHUB_REF="refs/heads/claude/synthetic"), api)
        self.assertEqual(values["reason"], "rehearsal")
        self.assertFalse(api.read("/git/"))

    def test_an_unreadable_main_fails_closed(self):
        for main_ref in (
            {"object": {"sha": "main", "type": "commit"}},
            {"object": {"sha": SOURCE, "type": "tag"}},
            {"object": None},
            {"message": "synthetic"},
            [],
        ):
            with self.subTest(main_ref=main_ref):
                self.assert_refused(private_lane.UNAVAILABLE, workflow_run(), FakeApi(main_ref=main_ref))

    def test_the_triggering_run_running_again_or_no_longer_green_stops_the_run(self):
        for changes, reason in (
            ({"status": "in_progress", "conclusion": None}, "ci_busy"),
            ({"conclusion": "failure"}, "ci_not_green"),
            ({"conclusion": "cancelled"}, "ci_not_green"),
        ):
            with self.subTest(changes=changes):
                api = FakeApi(run=ci_run(**changes))
                values = self.select(workflow_run(), api)
                self.assertEqual((values["proceed"], values["reason"]), ("false", reason))
                self.assertFalse(api.read("/deployments"))

    def test_only_a_ci_push_run_on_this_repositorys_main_on_the_runs_history_is_an_event(self):
        for changes in (
            # A commit the run's checkout does not hold.
            {"head_sha": NEWER},
            {"head_sha": OLDER},
            {"head_sha": "main"},
            {"event": "pull_request"},
            {"event": "workflow_dispatch"},
            {"head_branch": "feature"},
            {"head_repository": {"full_name": "synthetic-fork/synthetic-repository"}},
            {"head_repository": None},
            {"path": ".github/workflows/other.yml"},
            {"run_number": "501"},
        ):
            with self.subTest(changes=changes):
                self.assert_refused(private_lane.EVENT_INVALID, workflow_run(), FakeApi(run=ci_run(**changes)))
        # The workflow path may carry the ref it ran from.
        api = FakeApi(run=ci_run(path=".github/workflows/ci.yml@refs/heads/main"))
        self.assertEqual(self.select(workflow_run(), api)["reason"], "ready")
        # A run of an older commit on main: main moved on while it ran. The run still releases the newest green commit.
        self.assertEqual(self.select(workflow_run(), FakeApi(run=ci_run(head_sha=P3))), PROCEEDS)

    def test_a_main_dispatch_plans_from_the_released_parent_and_may_force_home(self):
        api = FakeApi()
        self.assertEqual(self.select(dispatch(), api), PROCEEDS)
        # A dispatch has no triggering run to read.
        self.assertNotIn(f"{BASE}/actions/runs/{RUN_ID}", api.requests)
        values = self.select(dispatch(LANE_FORCE_HOME="true"))
        self.assertEqual((values["proceed"], values["force_home"]), ("true", "true"))

    def test_the_daily_run_is_a_backstop_that_proceeds_like_a_dispatch_on_main(self):
        self.assertEqual(self.select(schedule()), PROCEEDS)
        # It has no inputs and runs on the default branch only.
        for environment in (
            schedule(LANE_FORCE_HOME="true"),
            schedule(LANE_FORCE_HOME="false"),
            schedule(LANE_CI_RUN_ID=RUN_ID),
            schedule(GITHUB_REF="refs/heads/claude/synthetic"),
        ):
            with self.subTest(environment=environment):
                api = FakeApi()
                self.assert_refused(private_lane.INPUT_INVALID, environment, api)
                self.assertEqual(api.requests, [])

    def test_a_dispatch_on_another_ref_is_a_rehearsal_that_never_reads_cis_state(self):
        api = FakeApi(ci_runs=[listed(3, "queued")], ops_runs=[listed(12, "queued", event="workflow_dispatch")])
        values = self.select(dispatch(GITHUB_REF="refs/heads/claude/synthetic"), api)
        self.assertEqual(values, {**PROCEEDS, "reason": "rehearsal"})
        # A rehearsal reads what is released and CI's Home deferrals on main; it never reads the triggering run, what
        # is in flight or main's head.
        self.assertFalse(api.read("status="))
        self.assertFalse(api.read("/git/"))
        self.assertNotIn(f"{BASE}/actions/runs/{RUN_ID}", api.requests)
        values = self.select(dispatch(GITHUB_REF="refs/heads/claude/synthetic", LANE_FORCE_HOME="true"))
        self.assertEqual((values["reason"], values["force_home"]), ("rehearsal", "true"))

    def test_invalid_inputs_are_refused_with_one_fixed_code(self):
        for environment in (
            dispatch(LANE_FORCE_HOME="yes"),
            dispatch(LANE_FORCE_HOME=""),
            dispatch(LANE_CI_RUN_ID=RUN_ID),
            # force_home is a dispatch input; a CI-triggered run has none.
            workflow_run(LANE_FORCE_HOME="true"),
            workflow_run(LANE_FORCE_HOME="false"),
            workflow_run(LANE_CI_RUN_ID=""),
            workflow_run(LANE_CI_RUN_ID="7001; true"),
            workflow_run(GITHUB_REF="refs/heads/feature"),
            workflow_run(GITHUB_EVENT_NAME="push"),
            workflow_run(GITHUB_EVENT_NAME="pull_request"),
            workflow_run(GITHUB_SHA="main"),
            workflow_run(GITHUB_RUN_ATTEMPT="0"),
            workflow_run(GITHUB_REPOSITORY="synthetic owner/repository"),
        ):
            with self.subTest(environment=environment):
                api = FakeApi()
                self.assert_refused(private_lane.INPUT_INVALID, environment, api)
                self.assertEqual(api.requests, [])

    def test_the_revision_is_the_gitlink_of_the_source(self):
        self.assertEqual(self.select(workflow_run(), git=FakeGit(gitlinks={SOURCE: OLDER}))["revision"], OLDER)
        self.assert_refused(private_lane.SOURCE_INVALID, workflow_run(), git=FakeGit(head=P3))
        git = FakeGit()
        del git.gitlinks[SOURCE]
        self.assert_refused(private_lane.SOURCE_INVALID, workflow_run(), git=git)

    def test_release_record_failures_keep_their_fixed_codes(self):
        # No release record: nothing to plan from.
        self.assert_refused("PRIVATE_SOURCE_UNRELEASED", workflow_run(), FakeApi(records=[]))
        # The newest record names an older parent than the one before it.
        self.assert_refused(
            "PRIVATE_SOURCE_RECORD_INVALID",
            workflow_run(),
            FakeApi(records=[private_record(3, P3), private_record(4, SOURCE)]),
        )
        failure = private_source.Refused(private_source.UNAVAILABLE)
        self.assert_refused(
            "PRIVATE_SOURCE_UNAVAILABLE",
            workflow_run(),
            FakeApi(failures={BASE + "/deployments?environment=private": failure}),
        )
        for prefix in (
            BASE + "/actions/runs/",
            BASE + "/git/ref/",
            BASE + "/actions/workflows/ci.yml/runs?branch=main&per_page=50",
            BASE + "/actions/workflows/ci.yml/",
            BASE + "/deployments?environment=prod",
        ):
            with self.subTest(prefix=prefix):
                self.assert_refused(private_lane.UNAVAILABLE, workflow_run(), FakeApi(failures={prefix: failure}))

    def test_the_record_listing_is_read_once(self):
        api = FakeApi()
        self.select(workflow_run(), api)
        self.assertEqual(api.requests.count(BASE + "/deployments?environment=private&per_page=100"), 1)


class SinglePath(unittest.TestCase):
    def test_the_lane_has_no_mode_to_read(self):
        # The lane is the only path that releases the private application: nothing reads a switch.
        for name in ("mode", "MODES", "DEFAULT_MODE", "MODE_INVALID", "MARKER"):
            with self.subTest(name=name):
                self.assertFalse(hasattr(private_lane, name))
        self.assertNotIn("PRIVATE_LANE_MODE_INVALID", private_lane.CODES)
        self.assertNotIn("PRIVATE_LANE", Path(private_lane.__file__).read_text().replace("PRIVATE_LANE_", ""))


class HomeOwed(unittest.TestCase):
    """Whether Home is owed a deploy CI deferred to the lane."""

    def select(self, environment, api=None, git=None):
        return private_lane.select(environment, api or FakeApi(), git or FakeGit())

    def owed(self, history, jobs=None, receipts=None, git=None):
        api = FakeApi(jobs=jobs, history=history, receipts=receipts if receipts is not None else [receipt(41, A4)])
        return self.select(workflow_run(), api, git)["home_owed"], api

    def test_home_is_owed_when_a_ci_run_after_its_receipt_deferred_it(self):
        not_deferred = [job("Changes"), job(private_lane.HOME_MARKER, "skipped")]
        cancelled = [job("Changes"), job(private_lane.HOME_MARKER, "cancelled")]
        # Home's receipt is P3's (receipt() records the public commit P3).
        for history, jobs, expected in (
            # In range (P3, SOURCE]: the triggering run, and a run of a commit between.
            ([history_run(int(RUN_ID), SOURCE), history_run(6990, P3)], {int(RUN_ID): DEFERRED}, "true"),
            (
                [
                    history_run(int(RUN_ID), SOURCE),
                    history_run(6995, P3, event="workflow_dispatch"),
                    history_run(6990, P3),
                ],
                {},
                "false",
            ),
            # A dispatch of all on a commit in range that deferred Home.
            (
                [
                    history_run(int(RUN_ID), SOURCE),
                    history_run(6996, SOURCE, event="workflow_dispatch"),
                    history_run(6990, P3),
                ],
                {6996: DEFERRED},
                "true",
            ),
            # Out of range: the receipt's own commit and older ones were deployed or are behind Home already.
            (
                [history_run(int(RUN_ID), SOURCE), history_run(6990, P3), history_run(6980, P2)],
                {6990: DEFERRED, 6980: DEFERRED},
                "false",
            ),
            # A dispatch on an older commit listed first does not end the search; the push run of P3 does.
            (
                [
                    history_run(6999, P1, event="workflow_dispatch"),
                    history_run(int(RUN_ID), SOURCE),
                    history_run(6990, P3),
                ],
                {int(RUN_ID): DEFERRED, 6999: DEFERRED},
                "true",
            ),
            # A cancelled or skipped marker is no deferral.
            ([history_run(int(RUN_ID), SOURCE), history_run(6990, P3)], {int(RUN_ID): cancelled}, "false"),
            ([history_run(int(RUN_ID), SOURCE), history_run(6990, P3)], {int(RUN_ID): not_deferred}, "false"),
            # Not found: the newest runs never reach the receipt's commit.
            ([history_run(int(RUN_ID), SOURCE)], {}, "true"),
            (
                [history_run(7000 - index, SOURCE, event="workflow_dispatch") for index in range(30)]
                + [history_run(6900, P3)],
                {},
                "true",
            ),
            ([], {}, "true"),
        ):
            with self.subTest(history=[(run["id"], run["head_sha"][:1], run["event"]) for run in history]):
                self.assertEqual(self.owed(history, jobs)[0], expected)

    def test_the_marker_is_found_on_any_page_and_a_run_with_too_many_jobs_fails_closed(self):
        history = [history_run(int(RUN_ID), SOURCE), history_run(6990, P3)]
        filler = [job(f"Bazel (shard {index})") for index in range(100)]
        self.assertEqual(self.owed(history, {int(RUN_ID): filler + DEFERRED})[0], "true")
        self.assertEqual(self.owed(history, {int(RUN_ID): filler * 2})[0], "false")
        too_many = [job(f"Bazel (shard {index})") for index in range(500)] + DEFERRED
        with self.assertRaises(Refused) as caught:
            self.owed(history, {int(RUN_ID): too_many})
        self.assertEqual(str(caught.exception), private_lane.UNAVAILABLE)
        # A listing that is not one, or a job without a name, is unreadable.
        for listing in ({"message": "synthetic"}, [{"name": None, "conclusion": "success"}], ["synthetic"]):
            with self.subTest(listing=listing), self.assertRaises(Refused) as caught:
                self.owed(history, {int(RUN_ID): listing})
            self.assertEqual(str(caught.exception), private_lane.UNAVAILABLE)
        # A similar name is not the marker.
        similar = [job(private_lane.HOME_MARKER + " (copy)"), job(private_lane.HOME_MARKER.lower())]
        self.assertEqual(self.owed(history, {int(RUN_ID): similar})[0], "false")

    def test_a_deferral_for_a_commit_after_the_run_is_not_owed_to_it(self):
        """The upper end of (receipt, sha]: a CI run of a later main commit (main moved on, or a rehearsal branch
        behind main) deferred Home for that commit, not for this run's."""
        history = [history_run(7100, SOURCE), history_run(7000, P3), history_run(6990, P2)]
        receipts = [receipt(41, A2, sha=P2)]
        self.assertFalse(
            private_lane.home_owed(
                FakeApi(jobs={7100: DEFERRED}, history=history), REPOSITORY, FakeGit(head=P3), P3, P2
            )
        )
        # A rehearsal of a branch at P3, behind main's deferring run at SOURCE.
        rehearsal = dispatch(GITHUB_REF="refs/heads/claude/synthetic", GITHUB_SHA=P3)
        api = FakeApi(jobs={7100: DEFERRED}, history=history, receipts=receipts)
        self.assertEqual(self.select(rehearsal, api, FakeGit(head=P3))["home_owed"], "false")
        self.assertTrue(api.read("ci.yml/runs?branch=main&per_page=30"))
        # The same deferral on the run's own history is owed.
        self.assertTrue(
            private_lane.home_owed(FakeApi(jobs={7100: DEFERRED}, history=history), REPOSITORY, FakeGit(), SOURCE, P2)
        )
        api = FakeApi(jobs={7100: DEFERRED}, history=history, receipts=receipts)
        self.assertEqual(self.select(dispatch(GITHUB_REF="refs/heads/claude/synthetic"), api)["home_owed"], "true")

    def test_home_without_a_receipt_on_the_history_is_owed(self):
        history = [history_run(int(RUN_ID), SOURCE), history_run(6990, P3)]
        for receipts in ([], [receipt(41, A4, sha=OLDER)], [receipt(41, A4, sha=NEWER)]):
            with self.subTest(receipts=receipts):
                owed, api = self.owed(history, receipts=receipts)
                self.assertEqual(owed, "true")
                self.assertFalse(api.read("ci.yml/runs?branch=main&per_page=30"))
        # Home released from the source itself owes nothing, whatever deferred before it.
        owed, _ = self.owed(history, {int(RUN_ID): DEFERRED}, receipts=[receipt(41, A4, sha=SOURCE)])
        self.assertEqual(owed, "false")

    def test_an_unreadable_run_history_fails_closed(self):
        for run in (
            {"id": "7001", "head_sha": SOURCE, "event": "push"},
            {"id": 7001, "head_sha": "main", "event": "push"},
            {"id": 7001, "head_sha": SOURCE, "event": None},
            "synthetic",
        ):
            with self.subTest(run=run):
                with self.assertRaises(Refused) as caught:
                    self.owed([run])
                self.assertEqual(str(caught.exception), private_lane.UNAVAILABLE)
        failure = private_source.Refused(private_source.UNAVAILABLE)
        api = FakeApi(failures={BASE + "/actions/workflows/ci.yml/runs?branch=main&per_page=30": failure})
        with self.assertRaises(Refused) as caught:
            self.select(workflow_run(), api)
        self.assertEqual(str(caught.exception), private_lane.UNAVAILABLE)


class Home(unittest.TestCase):
    def test_the_plan_compares_only_two_different_recorded_commits(self):
        self.assertEqual(private_lane.home_plan(A4, A3, False), (True, None))
        self.assertEqual(private_lane.home_plan(A4, A4, False), (False, False))
        # A Home that recorded no private commit, or a forced run, redeploys without a comparison.
        self.assertEqual(private_lane.home_plan(A4, "", False), (False, True))
        self.assertEqual(private_lane.home_plan(A4, A3, True), (False, True))
        self.assertEqual(private_lane.home_plan(A4, A4, True), (False, True))
        for revision, before in (("", A3), ("main", A3), (A4, "A" * 40), (A4, "synthetic")):
            with self.subTest(revision=revision, before=before), self.assertRaises(Refused) as caught:
                private_lane.home_plan(revision, before, False)
            self.assertEqual(str(caught.exception), private_lane.HOME_INVALID)

    def write(self, directory, side, catalogue, policy):
        for name, content in zip(private_lane.HOME_FILES[side], (catalogue, policy), strict=True):
            path = Path(directory) / name
            path.write_bytes(content)
            path.chmod(0o600)

    def test_the_comparison_is_by_digest_of_both_the_catalogue_and_the_policy(self):
        for lane, home, redeploy in (
            ((b"catalogue", b"policy"), (b"catalogue", b"policy"), False),
            ((b"catalogue-2", b"policy"), (b"catalogue", b"policy"), True),
            ((b"catalogue", b"policy-2"), (b"catalogue", b"policy"), True),
            # The files are compared separately, not as one stream.
            ((b"catalogue", b"policy"), (b"catalog", b"uepolicy"), True),
        ):
            with self.subTest(lane=lane, home=home), tempfile.TemporaryDirectory() as directory:
                self.write(directory, "r", *lane)
                self.write(directory, "h", *home)
                self.assertEqual(private_lane.home_compare(A4, A3, False, directory), redeploy)

    def test_missing_or_linked_inputs_fail_closed_and_no_comparison_reads_none(self):
        with tempfile.TemporaryDirectory() as directory:
            self.write(directory, "r", b"catalogue", b"policy")
            with self.assertRaises(Refused):
                private_lane.home_compare(A4, A3, False, directory)
            self.write(directory, "h", b"catalogue", b"policy")
            link = Path(directory) / private_lane.HOME_FILES["h"][1]
            link.unlink()
            link.symlink_to(Path(directory) / private_lane.HOME_FILES["r"][1])
            with self.assertRaises(Refused):
                private_lane.home_compare(A4, A3, False, directory)
        # Without a comparison nothing is read.
        self.assertTrue(private_lane.home_compare(A4, "", False, "/nonexistent"))
        self.assertFalse(private_lane.home_compare(A4, A4, False, "/nonexistent"))
        self.assertTrue(private_lane.home_compare(A4, A4, True, "/nonexistent"))


class HomeRevision(unittest.TestCase):
    """R, the private commit Home's inputs come from, and why Home is redeployed."""

    def test_r_is_the_gitlink_once_this_run_released_it_and_the_released_one_otherwise(self):
        self.assertEqual(private_lane.lane_revision("success", A4, A3), A4)
        self.assertEqual(private_lane.lane_revision("skipped", A4, A3), A3)
        for arguments in (
            ("failure", A4, A3),
            ("cancelled", A4, A3),
            ("", A4, A3),
            ("synthetic", A4, A3),
            ("success", "", A3),
            ("success", "main", A3),
        ):
            with self.subTest(arguments=arguments), self.assertRaises(Refused) as caught:
                private_lane.lane_revision(*arguments)
            self.assertEqual(str(caught.exception), private_lane.HOME_INVALID)

    def test_force_and_owed_redeploy_without_a_comparison_and_name_their_reason(self):
        self.assertEqual(private_lane.home_plan(A4, A4, False, owed=True), (False, True))
        self.assertEqual(private_lane.home_plan(A4, A3, False, owed=True), (False, True))
        self.assertTrue(private_lane.home_compare(A4, A4, False, "/nonexistent", owed=True))
        self.assertEqual(private_lane.home_reason(True, True, True), "force_home")
        self.assertEqual(private_lane.home_reason(False, True, True), "owed")
        self.assertEqual(private_lane.home_reason(False, False, True), "digest")
        self.assertEqual(private_lane.home_reason(False, False, False), "current")
        self.assertEqual(private_lane.HOME_REASONS, ("force_home", "owed", "digest", "current"))

    def run_home(self, environment, files):
        with tempfile.TemporaryDirectory() as directory:
            for side, content in files.items():
                for name in private_lane.HOME_FILES[side]:
                    (Path(directory) / name).write_bytes(content)
            results = []
            for operation in ("home-plan", "home-compare"):
                output = Path(directory) / ("output-" + operation)
                output.write_text("")
                stdout = io.StringIO()
                with contextlib.redirect_stdout(stdout):
                    status = private_lane.main(
                        [operation, "--github-output", str(output)],
                        environment={**environment, "RUNNER_TEMP": directory},
                    )
                results.append((status, stdout.getvalue(), output.read_text()))
            return results

    def test_a_release_this_run_made_is_compared_with_homes_inputs_and_redeploys_them_when_they_differ(self):
        # The run released the gitlink A4; Home still runs A3 and no CI run deferred it: the digest decides.
        environment = {
            "LANE_RELEASE_RESULT": "success",
            "LANE_GITLINK": A4,
            "LANE_HOME_REVISION": A3,
            "LANE_HOME_BEFORE": A3,
            "LANE_HOME_OWED": "false",
            "LANE_FORCE_HOME": "false",
        }
        plan, compare = self.run_home(environment, {"r": b"new-policy", "h": b"old-policy"})
        self.assertEqual(plan, (0, "", f"compare=true\nrevision={A4}\n"))
        self.assertEqual(
            compare, (0, "PRIVATE_LANE_HOME redeploy=true reason=digest\n", "redeploy=true\nreason=digest\n")
        )
        # The same inputs: nothing to redeploy.
        _, compare = self.run_home(environment, {"r": b"policy", "h": b"policy"})
        self.assertEqual(compare[2], "redeploy=false\nreason=current\n")
        # Without a release R is the released commit; Home already runs it.
        plan, compare = self.run_home({**environment, "LANE_RELEASE_RESULT": "skipped"}, {})
        self.assertEqual(plan, (0, "", f"compare=false\nrevision={A3}\n"))
        self.assertEqual(compare[2], "redeploy=false\nreason=current\n")
        # An owed deploy needs no comparison.
        plan, compare = self.run_home({**environment, "LANE_RELEASE_RESULT": "skipped", "LANE_HOME_OWED": "true"}, {})
        self.assertEqual((plan[2], compare[2]), (f"compare=false\nrevision={A3}\n", "redeploy=true\nreason=owed\n"))
        # Without a release, a Home that runs another private commit than the released one compares both sets of
        # inputs and names the digest.
        behind = {**environment, "LANE_RELEASE_RESULT": "skipped", "LANE_HOME_REVISION": OLDER, "LANE_HOME_BEFORE": A3}
        plan, compare = self.run_home(behind, {"r": b"older-policy", "h": b"policy"})
        self.assertEqual(plan, (0, "", f"compare=true\nrevision={OLDER}\n"))
        self.assertEqual(
            compare, (0, "PRIVATE_LANE_HOME redeploy=true reason=digest\n", "redeploy=true\nreason=digest\n")
        )
        for changes in (
            {"LANE_RELEASE_RESULT": "failure"},
            {"LANE_RELEASE_RESULT": ""},
            {"LANE_HOME_OWED": ""},
            {"LANE_FORCE_HOME": ""},
        ):
            with self.subTest(changes=changes):
                plan, _ = self.run_home({**environment, **changes}, {})
                self.assertEqual(plan[0], 1)
                self.assertRegex(plan[1], r"^::error::PRIVATE_LANE_(HOME|INPUT)_INVALID\n$")


def admission(**changes):
    """The admit step's environment on main after a plan that selected a release."""
    value = {
        "GITHUB_REPOSITORY": REPOSITORY,
        "GITHUB_SHA": SOURCE,
        "GITHUB_REF": "refs/heads/main",
        "GITHUB_RUN_ATTEMPT": "1",
        "LANE_SOURCE": SOURCE,
        "LANE_PLAN_RESULT": "success",
        "LANE_RELEASE_REQUIRED": "true",
        "LANE_SHADOW_BASE": P3,
    }
    value.update(changes)
    return value


# The jobs Deploy's two private release calls list once their needs finished, and the reusable workflow's job under
# each.
OBSERVER, TUNNEL = private_lane.LOCK_JOBS
OBSERVER_RELEASE = OBSERVER + " / Release pinned private sources"
TUNNEL_RELEASE = TUNNEL + " / Release pinned private sources"


def running(name, status="in_progress"):
    return {"name": name, "conclusion": None, "status": status}


class Admit(unittest.TestCase):
    def admit(self, environment=None, api=None):
        return private_lane.admit(environment or admission(), api or FakeApi())

    def answer(self, *arguments, **options):
        values = self.admit(*arguments, **options)
        return values["go"], values["reason"]

    def test_a_release_goes_when_main_is_at_the_commit_ci_is_green_and_nothing_else_holds_the_lock(self):
        api = FakeApi()
        self.assertEqual(
            self.admit(api=api), {"go": "true", "reason": "ready", "attempt": "1", "release_required": "true"}
        )
        for status in private_lane.ACTIVE:
            self.assertIn(
                f"{BASE}/actions/workflows/deploy.yml/runs?branch=main&status={status}&per_page=100", api.requests
            )
            self.assertIn(f"{BASE}/actions/workflows/private-ops.yml/runs?status={status}&per_page=100", api.requests)
        # The attempt admit decided in, which the release and Home deploy compare with their own.
        self.assertEqual(self.admit(admission(GITHUB_RUN_ATTEMPT="2"))["attempt"], "2")

    def test_a_source_main_moved_past_still_goes_and_one_off_main_is_superseded(self):
        # main moved on: the source is still on its history.
        api = FakeApi(main=NEWER)
        self.assertEqual(self.answer(api=api), ("true", "ready"))
        self.assertTrue(api.read(f"/compare/{SOURCE}...{NEWER}"))
        # An older source than the run's commit.
        api = FakeApi(green=[ci_run(head_sha=P3)])
        self.assertEqual(self.answer(admission(LANE_SOURCE=P3), api), ("true", "ready"))
        # A source main no longer holds.
        api = FakeApi(green=[ci_run(head_sha=OLDER)])
        self.assertEqual(self.answer(admission(LANE_SOURCE=OLDER), api), ("false", "superseded"))
        self.assertFalse(api.read("status="))
        self.assertFalse(api.read("private-ops.yml"))
        self.assert_refused(
            private_lane.UNAVAILABLE,
            api=FakeApi(main=NEWER, failures={BASE + "/compare/": private_source.Refused(private_source.UNAVAILABLE)}),
        )

    def test_ci_must_be_green_at_the_commit(self):
        for green, expected in (
            ([ci_run(conclusion="failure")], ("false", "ci_not_green")),
            ([ci_run(conclusion="cancelled")], ("false", "ci_not_green")),
            ([], ("false", "ci_not_green")),
            # The newest run (a dispatch after the push run) decides.
            ([ci_run(), ci_run(id=7002, event="workflow_dispatch", conclusion="failure")], ("false", "ci_not_green")),
            ([ci_run(conclusion="failure"), ci_run(id=7002, event="workflow_dispatch")], ("true", "ready")),
            # A pull request run or another branch's run at the same commit is not main's.
            ([ci_run(), ci_run(id=7002, event="pull_request", conclusion="failure")], ("true", "ready")),
            ([ci_run(), ci_run(id=7002, head_branch="feature", conclusion="failure")], ("true", "ready")),
            ([ci_run(id=7002, head_branch="feature")], ("false", "ci_not_green")),
        ):
            with self.subTest(
                green=[(run["id"], run["event"], run["head_branch"], run["conclusion"]) for run in green]
            ):
                self.assertEqual(self.answer(api=FakeApi(green=green)), expected)
        self.assert_refused(private_lane.UNAVAILABLE, api=FakeApi(green=[ci_run(id="7001")]))

    def test_a_needed_release_is_deferred_while_something_holds_or_waits_for_the_private_release_lock(self):
        for status in private_lane.ACTIVE:
            for api in (
                # A Private operations run in flight, whatever it does.
                FakeApi(ops_runs=[listed(12, status, event="workflow_dispatch")]),
                # A CI run in flight on main (any event) that reached its Observer workload access job.
                FakeApi(
                    ci_runs=[listed(RUN_NUMBER + 1, status)], jobs={9502: [job("CI gate"), running(OBSERVER, "queued")]}
                ),
                FakeApi(
                    ci_runs=[listed(RUN_NUMBER - 1, status, event="workflow_dispatch")],
                    jobs={9500: [job(OBSERVER, None), running(OBSERVER_RELEASE, "waiting")]},
                ),
                # ...or its Data-plane tunnel secret sync job, which takes the same lock after the observer finished.
                FakeApi(
                    ci_runs=[listed(RUN_NUMBER + 1, status)],
                    jobs={9502: [job(OBSERVER, None), job(OBSERVER_RELEASE, "success"), running(TUNNEL, "queued")]},
                ),
                FakeApi(
                    ci_runs=[listed(RUN_NUMBER + 1, status)],
                    jobs={9502: [job(TUNNEL, None), running(TUNNEL_RELEASE, "waiting")]},
                ),
            ):
                with self.subTest(status=status, ci=api.ci_runs, ops=api.ops_runs):
                    self.assertEqual(self.answer(api=api), ("false", "busy"))
                    # Without a release nothing takes the lock: Home goes ahead.
                    environment = admission(LANE_RELEASE_REQUIRED="false")
                    self.assertEqual(self.answer(environment, api=api), ("true", "ready"))

    def test_a_ci_run_short_of_the_lock_does_not_defer_a_release(self):
        # main's CI is nearly always in flight on a busy main: a run before its observer job is listed, one whose
        # observer job was skipped or finished, and a similar name do not hold the lock.
        filler = [job(f"Bazel (shard {index})") for index in range(100)]
        for status in private_lane.ACTIVE:
            for jobs in (
                [],
                [job("Changes"), running("Bazel (cpu)")],
                [job("CI gate"), job(OBSERVER, "skipped")],
                [job(OBSERVER, None), job(OBSERVER_RELEASE, "success")],
                [job(OBSERVER_RELEASE, "success"), job(TUNNEL, "skipped")],
                [job(OBSERVER_RELEASE, "success"), job(TUNNEL, None), job(TUNNEL_RELEASE, "success")],
                [running(OBSERVER + " (copy)"), running("Observer workload")],
                [running(TUNNEL + "s"), running("Data-plane tunnel")],
            ):
                with self.subTest(status=status, jobs=[item["name"] for item in jobs]):
                    api = FakeApi(ci_runs=[listed(RUN_NUMBER + 1, status)], jobs={9502: jobs})
                    self.assertEqual(self.answer(api=api), ("true", "ready"))
        # Either lock job is found on any page.
        for lock in (OBSERVER, TUNNEL):
            api = FakeApi(ci_runs=[listed(RUN_NUMBER + 1, "in_progress")], jobs={9502: [*filler, running(lock)]})
            self.assertEqual(self.answer(api=api), ("false", "busy"), lock)
        # Finished runs and a run the listing has not yet seen finish are not at the lock.
        for api in (
            FakeApi(ci_runs=[listed(RUN_NUMBER + 1, "completed")], jobs={9502: [running(OBSERVER)]}),
            FakeApi(ops_runs=[listed(12, "completed", event="workflow_dispatch", listed_as="queued")]),
        ):
            with self.subTest(ci=api.ci_runs, ops=api.ops_runs):
                self.assertEqual(self.answer(api=api), ("true", "ready"))

    def test_an_unreadable_run_listing_or_job_listing_fails_closed(self):
        for run in (
            listed(RUN_NUMBER + 1, "queued", identifier="9502"),
            listed(RUN_NUMBER + 1, "queued", event=None),
            {**listed(RUN_NUMBER + 1, "queued"), "status": None, "listed_as": "queued"},
            {**listed(RUN_NUMBER + 1, "queued"), "run_number": "502"},
            "synthetic",
        ):
            for field in ("ci_runs", "ops_runs"):
                with self.subTest(run=run, field=field):
                    self.assert_refused(private_lane.UNAVAILABLE, api=FakeApi(**{field: [run]}))
        too_many = [job(f"Bazel (shard {index})") for index in range(500)]
        for listing in ({"message": "synthetic"}, [{"name": None, "status": "completed"}], ["synthetic"], too_many):
            with self.subTest(listing=str(listing)[:40]):
                api = FakeApi(ci_runs=[listed(RUN_NUMBER + 1, "in_progress")], jobs={9502: listing})
                self.assert_refused(private_lane.UNAVAILABLE, api=api)

    def test_admit_answers_from_one_fixed_set_and_only_busy_defers(self):
        self.assertEqual(private_lane.ADMIT_REASONS, ("ready", "superseded", "ci_not_green", "busy"))
        self.assertEqual(private_lane.DEFERRALS, ("busy",))

    def test_a_plan_skipped_from_the_source_itself_needs_no_release(self):
        environment = admission(LANE_PLAN_RESULT="skipped", LANE_RELEASE_REQUIRED="", LANE_SHADOW_BASE=SOURCE)
        values = self.admit(environment, FakeApi(ops_runs=[listed(12, "queued")]))
        self.assertEqual((values["go"], values["release_required"]), ("true", "false"))
        # The source, not the run's commit: an older source that is the released parent.
        environment = admission(
            LANE_SOURCE=P3, LANE_PLAN_RESULT="skipped", LANE_RELEASE_REQUIRED="", LANE_SHADOW_BASE=P3
        )
        values = self.admit(environment, FakeApi(green=[ci_run(head_sha=P3)]))
        self.assertEqual((values["go"], values["release_required"]), ("true", "false"))
        self.assert_refused(
            private_lane.INPUT_INVALID,
            admission(LANE_SOURCE=P3, LANE_PLAN_RESULT="skipped", LANE_RELEASE_REQUIRED="", LANE_SHADOW_BASE=SOURCE),
        )

    def assert_refused(self, code, environment=None, api=None):
        with self.assertRaises(Refused) as caught:
            self.admit(environment, api)
        self.assertEqual(str(caught.exception), code)

    def test_an_unfinished_plan_or_an_invalid_run_is_refused(self):
        for changes in (
            {"LANE_PLAN_RESULT": "failure"},
            {"LANE_PLAN_RESULT": "cancelled"},
            {"LANE_PLAN_RESULT": "skipped"},
            {"LANE_RELEASE_REQUIRED": ""},
            {"LANE_RELEASE_REQUIRED": "yes"},
            {"LANE_SOURCE": ""},
            {"LANE_SOURCE": "main"},
            # A rehearsal's source is its own commit.
            {"GITHUB_REF": "refs/heads/claude/synthetic", "LANE_SOURCE": P3},
            {"GITHUB_SHA": "main"},
            {"GITHUB_RUN_ATTEMPT": "0"},
            {"GITHUB_REF": "refs/tags/v1"},
            {"GITHUB_REF": "refs/heads/a b"},
            {"GITHUB_REPOSITORY": "synthetic owner/repository"},
        ):
            with self.subTest(changes=changes):
                api = FakeApi()
                self.assert_refused(private_lane.INPUT_INVALID, admission(**changes), api)
                self.assertEqual(api.requests, [])

    def test_a_rehearsal_answers_as_main_would_from_its_own_branch(self):
        branch = "claude/synthetic"
        environment = admission(GITHUB_REF="refs/heads/" + branch)
        api = FakeApi(main=NEWER, green=[ci_run(head_branch=branch)])
        self.assertEqual(self.answer(environment, api), ("true", "ready"))
        self.assertFalse(api.read("/git/"))
        self.assertEqual(self.answer(environment, FakeApi(green=[ci_run()])), ("false", "ci_not_green"))
        self.assertEqual(
            self.answer(environment, FakeApi(green=[ci_run(head_branch=branch)], ops_runs=[listed(12, "queued")])),
            ("false", "busy"),
        )


HOST = private_lane.HOST_JOB
# The lane's admit and release jobs, and the reusable workflow's job under the release.
ADMIT, RELEASE = private_lane.ADMIT_JOB, private_lane.RELEASE_JOB
RELEASE_UNDER = RELEASE + " / Release pinned private sources"
# The host converge job's own Deploy run and the deadline its clock step wrote.
OWN_RUN, NOW = 9600, 1_800_000_000


def host_lock_environment(**changes):
    value = {"GITHUB_REPOSITORY": REPOSITORY, "GITHUB_RUN_ID": str(OWN_RUN), "HOST_DEADLINE": str(NOW + 3300)}
    value.update(changes)
    return value


class Clock:
    """Wall-clock seconds that pass only in sleep."""

    def __init__(self):
        self.now = float(NOW)
        self.pauses = []

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.pauses.append(seconds)
        self.now += seconds


class HostConverge(unittest.TestCase):
    """A host converge holds the lane back: admit defers, source refuses; the converge job waits for the private
    release lock and gives up with PRIVATE_LANE_BUSY, never failing."""

    def host_runs(self, status="in_progress"):
        # A converge-only dispatch in flight on main.
        return {"vps-host-converge.yml": [listed(3, status, event="workflow_dispatch")]}

    def test_a_host_converge_in_flight_defers_a_needed_release(self):
        for status in ("queued", "waiting", "in_progress"):
            for api in (
                # Deploy's converge job, listed once the VPS releases before it finished.
                FakeApi(
                    ci_runs=[listed(RUN_NUMBER + 1, "in_progress")],
                    jobs={9502: [job("VPS deploy"), running(HOST, status)]},
                ),
                FakeApi(plain=self.host_runs(status)),
            ):
                with self.subTest(status=status, plain=api.plain):
                    self.assertEqual(private_lane.admit(admission(), api)["reason"], "busy")
                    # Without a release the lane does not wait: Home goes ahead.
                    values = private_lane.admit(admission(LANE_RELEASE_REQUIRED="false"), api)
                    self.assertEqual(values["reason"], "ready")
        # A finished converge job or dispatch, a skipped one and a job of a similar name do not.
        for api in (
            FakeApi(ci_runs=[listed(RUN_NUMBER + 1, "in_progress")], jobs={9502: [job(HOST, "skipped")]}),
            FakeApi(ci_runs=[listed(RUN_NUMBER + 1, "in_progress")], jobs={9502: [running(HOST + " check")]}),
            FakeApi(ci_runs=[listed(RUN_NUMBER + 1, "completed")], jobs={9502: [running(HOST)]}),
            FakeApi(plain=self.host_runs("completed")),
        ):
            with self.subTest(plain=api.plain, ci=api.ci_runs):
                self.assertEqual(private_lane.admit(admission(), api)["reason"], "ready")
        # The plain listing of each workflow's newest runs on main, not the status-filtered one.
        api = FakeApi()
        private_lane.admit(admission(), api)
        self.assertIn(f"{BASE}/actions/workflows/vps-host-converge.yml/runs?branch=main&per_page=30", api.requests)
        self.assertIn(f"{BASE}/actions/workflows/deploy.yml/runs?branch=main&per_page=30", api.requests)
        # An unreadable listing fails closed, as the lock's own does.
        with self.assertRaises(Refused) as caught:
            private_lane.admit(admission(), FakeApi(plain={"vps-host-converge.yml": [{"id": "3", "status": "queued"}]}))
        self.assertEqual(str(caught.exception), private_lane.UNAVAILABLE)

    def test_source_refuses_while_a_host_converge_runs(self):
        environment = {"GITHUB_REPOSITORY": REPOSITORY, "GITHUB_SHA": SOURCE, "GITHUB_REF": "refs/heads/main"}
        for api in (
            FakeApi(plain=self.host_runs()),
            FakeApi(ci_runs=[listed(RUN_NUMBER + 1, "in_progress")], jobs={9502: [running(HOST, "waiting")]}),
        ):
            with self.subTest(plain=api.plain):
                result = Main.run_main(self, "source", environment, api=api, git=FakeGit())
                self.assertEqual(result, (1, "::error::PRIVATE_HOST_CONVERGE_ACTIVE\n", ""))
        status, _, output = Main.run_main(self, "source", environment, api=FakeApi(), git=FakeGit())
        self.assertEqual((status, output), (0, f"source={SOURCE}\nrevision={A4}\n"))
        self.assertIn(private_lane.HOST_ACTIVE, private_lane.CODES)

    def lock(self, api, environment=None):
        clock = Clock()
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "output"
            stdout = io.StringIO()
            with contextlib.redirect_stdout(stdout):
                status = private_lane._host_lock_main(
                    str(output), environment or host_lock_environment(), api, clock=clock, sleep=clock.sleep
                )
            self.assertEqual(status, 0)
            return stdout.getvalue(), output.read_text(), clock

    def test_the_lock_is_free_when_nothing_private_holds_it(self):
        # Its own Deploy run's lock jobs ran before the VPS releases; a lane run past its release does not hold it.
        api = FakeApi(
            ci_runs=[listed(1, "in_progress", identifier=OWN_RUN)],
            jobs={OWN_RUN: [running(OBSERVER)], 9701: [job(ADMIT), job(RELEASE_UNDER), running("Dashboard deploy")]},
            plain={"private-deploy.yml": [listed(1, "in_progress", identifier=9701)]},
        )
        stdout, output, clock = self.lock(api)
        self.assertEqual((stdout, output, clock.pauses), ("PRIVATE_HOST_LOCK free=true\n", "free=true\n", []))
        for workflow in ("private-ops.yml", "private-admin.yml"):
            self.assertIn(f"{BASE}/actions/workflows/{workflow}/runs?per_page=30", api.requests)

    def test_the_lock_waits_with_backoff_while_something_private_holds_it(self):
        for plain, jobs in (
            ({"private-ops.yml": [listed(1, "queued", event="workflow_dispatch")]}, {}),
            ({"private-admin.yml": [listed(1, "in_progress", event="workflow_dispatch")]}, {}),
            ({"deploy.yml": [listed(2, "in_progress", identifier=9502)]}, {9502: [running(TUNNEL_RELEASE, "waiting")]}),
            ({"private-deploy.yml": [listed(1, "in_progress", identifier=9701)]}, {9701: [running(ADMIT)]}),
            (
                {"private-deploy.yml": [listed(1, "in_progress", identifier=9701)]},
                {9701: [job(ADMIT), running(RELEASE_UNDER)]},
            ),
            # Admit let the release go and the release job is not listed yet.
            ({"private-deploy.yml": [listed(1, "in_progress", identifier=9701)]}, {9701: [job(ADMIT)]}),
            # An unreadable listing is busy too.
            ({"private-admin.yml": {"message": "synthetic"}}, {}),
        ):
            with self.subTest(plain=plain, jobs=jobs):
                stdout, output, clock = self.lock(FakeApi(plain=plain, jobs=jobs))
                self.assertEqual(stdout, "::notice title=VPS host converge::PRIVATE_LANE_BUSY\n")
                self.assertEqual(output, "free=false\n")
                self.assertEqual(clock.pauses, [30, 60, 120, 240, 150])
                self.assertEqual(clock.now - NOW, private_lane.HOST_LOCK_SECONDS)

    def test_the_lock_is_taken_once_it_frees_and_never_past_the_jobs_deadline(self):
        class Freeing(FakeApi):
            def __call__(self, path):
                if path.endswith("private-admin.yml/runs?per_page=30") and len(self.requests) > 4:
                    self.plain = {}
                return super().__call__(path)

        stdout, output, clock = self.lock(Freeing(plain={"private-admin.yml": [listed(1, "in_progress")]}))
        self.assertEqual((stdout, output), ("PRIVATE_HOST_LOCK free=true\n", "free=true\n"))
        self.assertEqual(clock.pauses, [30, 60])
        # 700 s before the deadline leaves 100 s to wait, so an attempt still has its 600.
        busy = FakeApi(plain={"private-admin.yml": [listed(1, "in_progress")]})
        _, output, clock = self.lock(busy, host_lock_environment(HOST_DEADLINE=str(NOW + 700)))
        self.assertEqual((output, clock.pauses), ("free=false\n", [30, 60, 10]))
        _, output, clock = self.lock(busy, host_lock_environment(HOST_DEADLINE=str(NOW + 500)))
        self.assertEqual((output, clock.pauses), ("free=false\n", []))

    def test_bad_inputs_are_a_warning_and_never_fail_the_job(self):
        for changes in ({"GITHUB_RUN_ID": "run"}, {"HOST_DEADLINE": ""}, {"GITHUB_REPOSITORY": "a/b/c"}):
            with self.subTest(changes=changes):
                stdout, output, clock = self.lock(FakeApi(), host_lock_environment(**changes))
                self.assertEqual(stdout, "::warning title=VPS host converge::PRIVATE_LANE_INPUT_INVALID\n")
                self.assertEqual((output, clock.pauses), ("free=false\n", []))
        # main runs it the same way, and it never fails.
        status, stdout, output = Main.run_main(
            self, "host-lock", host_lock_environment(GITHUB_RUN_ID=""), api=FakeApi()
        )
        self.assertEqual((status, output), (0, "free=false\n"))


def settlement(**changes):
    """A run on main that released the gitlink and redeployed Home for it."""
    value = {
        "reason": "ready",
        "sha": SOURCE,
        "source": SOURCE,
        "plan_result": "success",
        "release_required": "true",
        "shadow_base": P3,
        "admit_result": "success",
        "admit_go": "true",
        "release_result": "success",
        "gitlink": A4,
        "home_revision": A3,
        "home_result": "success",
        "home_used": A4,
        "redeploy": "true",
        "home_reason": "digest",
        "artifact_result": "success",
        "deploy_result": "success",
    }
    value.update(changes)
    return value


class Settle(unittest.TestCase):
    NOTHING: ClassVar[dict[str, str]] = {
        "release_required": "false",
        "release_result": "skipped",
        "home_used": A3,
        "redeploy": "false",
        "home_reason": "current",
        "artifact_result": "skipped",
        "deploy_result": "skipped",
    }

    def test_the_settle_table(self):
        for changes, line in (
            ({}, "PRIVATE_LANE_SETTLED release=true redeploy=true home=digest"),
            # A release that leaves Home's inputs as they were.
            (
                {
                    "redeploy": "false",
                    "home_reason": "current",
                    "artifact_result": "skipped",
                    "deploy_result": "skipped",
                },
                "PRIVATE_LANE_SETTLED release=true redeploy=false home=current",
            ),
            # Nothing to release: Home compared with the released commit, current.
            (self.NOTHING, "PRIVATE_LANE_SETTLED release=false redeploy=false home=current"),
            # The plan skipped from the source itself.
            (
                {**self.NOTHING, "plan_result": "skipped", "release_required": "", "shadow_base": SOURCE},
                "PRIVATE_LANE_SETTLED release=false redeploy=false home=current",
            ),
            # A source older than the run's commit, released, and one that is itself the released parent.
            ({"source": P3, "shadow_base": P2}, "PRIVATE_LANE_SETTLED release=true redeploy=true home=digest"),
            (
                {**self.NOTHING, "source": P3, "plan_result": "skipped", "release_required": "", "shadow_base": P3},
                "PRIVATE_LANE_SETTLED release=false redeploy=false home=current",
            ),
            # No release, Home owed a deferred deploy or forced.
            (
                {
                    **self.NOTHING,
                    "redeploy": "true",
                    "home_reason": "owed",
                    "artifact_result": "success",
                    "deploy_result": "success",
                },
                "PRIVATE_LANE_SETTLED release=false redeploy=true home=owed",
            ),
            (
                {
                    **self.NOTHING,
                    "redeploy": "true",
                    "home_reason": "force_home",
                    "artifact_result": "success",
                    "deploy_result": "success",
                },
                "PRIVATE_LANE_SETTLED release=false redeploy=true home=force_home",
            ),
        ):
            with self.subTest(changes=changes):
                self.assertEqual(private_lane.settle(settlement(**changes)), line)

    def test_anything_short_of_that_is_not_settled(self):
        for changes in (
            {"plan_result": "failure"},
            {"plan_result": "cancelled"},
            {"plan_result": "skipped"},
            {"plan_result": "success", "release_required": ""},
            {"admit_result": "failure"},
            {"admit_result": "skipped"},
            # Settle never follows a refusal, but would not settle one.
            {"admit_go": "false"},
            {"admit_go": ""},
            # A needed release that did not succeed, a cancelled one included, or one that ran unneeded.
            {"release_result": "failure"},
            {"release_result": "cancelled"},
            {"release_result": "skipped"},
            {**self.NOTHING, "release_result": "success", "home_used": A4},
            {"home_result": "failure"},
            {"home_result": "skipped"},
            {"home_result": "cancelled"},
            # Home compared against anything but the private commit the run ended with.
            {"home_used": A3},
            {**self.NOTHING, "home_used": A4},
            {"home_used": ""},
            {"redeploy": ""},
            {"home_reason": "current"},
            {"home_reason": "synthetic"},
            {"redeploy": "false", "home_reason": "digest", "artifact_result": "skipped", "deploy_result": "skipped"},
            # Home redeployed without its archive or its deploy, or deployed when it should not have.
            {"artifact_result": "failure"},
            {"artifact_result": "skipped"},
            {"deploy_result": "failure"},
            {"deploy_result": "cancelled"},
            {"deploy_result": "skipped"},
            {**self.NOTHING, "deploy_result": "success"},
            {**self.NOTHING, "artifact_result": "success"},
            {"sha": "main"},
            {"source": ""},
            {"source": "main"},
            # The plan skipped from the run's commit, not from its source.
            {**self.NOTHING, "source": P3, "plan_result": "skipped", "release_required": "", "shadow_base": SOURCE},
            # A rehearsal works on its own commit.
            {"reason": "rehearsal", "release_result": "skipped", "deploy_result": "skipped", "source": P3},
        ):
            with self.subTest(changes=changes), self.assertRaises(Refused) as caught:
                private_lane.settle(settlement(**changes))
            self.assertEqual(str(caught.exception), private_lane.NOT_SETTLED)
        values = settlement()
        del values["deploy_result"]
        with self.assertRaises(Refused):
            private_lane.settle(values)

    def test_a_rehearsal_evaluates_with_its_release_and_home_deploy_skipped(self):
        rehearsal = {"reason": "rehearsal", "release_result": "skipped", "home_used": A3, "deploy_result": "skipped"}
        self.assertEqual(
            private_lane.settle(settlement(**rehearsal)),
            "PRIVATE_LANE_REHEARSED go=true release=true redeploy=true home=digest",
        )
        # Admit may refuse in a rehearsal; it only has to have answered.
        self.assertEqual(
            private_lane.settle(settlement(**rehearsal, admit_go="false")),
            "PRIVATE_LANE_REHEARSED go=false release=true redeploy=true home=digest",
        )
        self.assertEqual(
            private_lane.settle(settlement(**{**rehearsal, **self.NOTHING, "release_required": "true"})),
            "PRIVATE_LANE_REHEARSED go=true release=true redeploy=false home=current",
        )
        for changes in (
            {"release_result": "success", "home_used": A4},
            {"deploy_result": "success"},
            {"admit_result": "failure"},
            {"artifact_result": "skipped"},
            {"home_result": "failure"},
        ):
            with self.subTest(changes=changes), self.assertRaises(Refused):
                private_lane.settle(settlement(**{**rehearsal, **changes}))


class Main(unittest.TestCase):
    """The public log: fixed codes, booleans and SHAs only."""

    def run_main(self, operation, environment, **options):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "output"
            output.write_text("")
            stdout = io.StringIO()
            with contextlib.redirect_stdout(stdout):
                status = private_lane.main(
                    [operation, "--github-output", str(output)], environment=environment, **options
                )
            return status, stdout.getvalue(), output.read_text()

    def test_select_writes_its_outputs_and_logs_only_the_decision(self):
        status, stdout, output = self.run_main("select", workflow_run(), api=FakeApi(), git=FakeGit())
        self.assertEqual(status, 0)
        self.assertEqual(
            stdout,
            f"PRIVATE_LANE_SELECT proceed=true reason=ready source={SOURCE} revision={A4} shadow_base={SOURCE}\n",
        )
        self.assertEqual(dict(line.split("=", 1) for line in output.splitlines()), self.select_outputs())

    def test_select_notes_a_newer_pin_on_main_that_waits_for_its_ci(self):
        # main moved on to NEWER (pinning A5) while this run releases SOURCE's A4: the log names the pin that waits.
        status, stdout, _ = self.run_main("select", workflow_run(), api=FakeApi(main=NEWER), git=FakeGit())
        self.assertEqual(status, 0)
        self.assertEqual(
            stdout.splitlines()[1:],
            [f"::notice::PRIVATE_LANE_QUEUED revision={A5} commit={NEWER} source={SOURCE}"],
        )
        # A rehearsal, or a main whose pin cannot be read now: no note, and the run's outputs stand.
        unreadable = private_source.Refused(private_source.UNAVAILABLE)
        for name, environment, api in (
            ("rehearsal", dispatch(GITHUB_REF="refs/heads/claude/synthetic"), FakeApi(main=NEWER)),
            (
                "unreadable",
                workflow_run(),
                FakeApi(main=NEWER, failures={BASE + f"/contents/private?ref={NEWER}": unreadable}),
            ),
        ):
            with self.subTest(name):
                status, stdout, _ = self.run_main("select", environment, api=api, git=FakeGit())
                self.assertEqual((status, len(stdout.splitlines())), (0, 1))
        # A newer commit that pins the same private commit queues nothing.
        values = self.select_outputs()
        self.assertIsNone(private_lane.queued(workflow_run(), FakeApi(main=P3), {**values, "revision": A3}))
        self.assertIsNone(private_lane.queued(workflow_run(), FakeApi(main=NEWER), {**values, "revision": A5}))

    def select_outputs(self):
        return private_lane.select(workflow_run(), FakeApi(), FakeGit())

    def test_failures_print_one_fixed_code_and_no_detail(self):
        failure = RuntimeError("synthetic-private-detail")
        for environment, api, code in (
            (dispatch(LANE_FORCE_HOME="synthetic-private-value"), FakeApi(), "PRIVATE_LANE_INPUT_INVALID"),
            (workflow_run(), FakeApi(failures={BASE + "/actions/runs/": failure}), "PRIVATE_LANE_UNAVAILABLE"),
            (workflow_run(), FakeApi(run=ci_run(head_sha=NEWER)), "PRIVATE_LANE_EVENT_INVALID"),
            (workflow_run(), FakeApi(records=[]), "PRIVATE_SOURCE_UNRELEASED"),
        ):
            with self.subTest(code=code):
                status, stdout, output = self.run_main("select", environment, api=api, git=FakeGit())
                self.assertEqual((status, stdout, output), (1, f"::error::{code}\n", ""))

    def test_source_writes_the_newest_green_commit_and_its_gitlink(self):
        environment = {
            "GITHUB_REPOSITORY": REPOSITORY,
            "GITHUB_SHA": SOURCE,
            "GITHUB_REF": "refs/heads/main",
        }
        completed = [history_run(7002, SOURCE, conclusion="failure"), history_run(7001, P3)]
        status, stdout, output = self.run_main("source", environment, api=FakeApi(completed=completed), git=FakeGit())
        self.assertEqual(
            (status, stdout, output),
            (
                0,
                # main's head (SOURCE) pins A4, whose CI failed: the note names it as the pin that waits.
                (
                    f"PRIVATE_LANE_SOURCE source={P3} revision={A3}\n"
                    f"::notice::PRIVATE_LANE_QUEUED revision={A4} commit={SOURCE} source={P3}\n"
                ),
                f"source={P3}\nrevision={A3}\n",
            ),
        )
        for changes, api, git, code in (
            (
                {},
                FakeApi(completed=[history_run(7001, SOURCE, conclusion="failure")]),
                FakeGit(),
                "PRIVATE_LANE_NOT_GREEN",
            ),
            ({"GITHUB_REF": "refs/heads/claude/synthetic"}, FakeApi(), FakeGit(), "PRIVATE_LANE_INPUT_INVALID"),
            ({"GITHUB_SHA": "main"}, FakeApi(), FakeGit(), "PRIVATE_LANE_INPUT_INVALID"),
            ({}, FakeApi(), FakeGit(head=P3), "PRIVATE_LANE_SOURCE_INVALID"),
            ({}, FakeApi(completed={"message": "synthetic"}), FakeGit(), "PRIVATE_LANE_UNAVAILABLE"),
        ):
            with self.subTest(code=code, changes=changes):
                result = self.run_main("source", {**environment, **changes}, api=api, git=git)
                self.assertEqual(result, (1, f"::error::{code}\n", ""))

    def test_home_steps_write_only_their_boolean(self):
        # The plan also hands the private commit it compares (R) to the catalogue step; the comparison its reason.
        environment = {
            "LANE_HOME_REVISION": A4,
            "LANE_HOME_BEFORE": A3,
            "LANE_FORCE_HOME": "false",
            "LANE_RELEASE_RESULT": "skipped",
            "LANE_GITLINK": A4,
            "LANE_HOME_OWED": "false",
            "RUNNER_TEMP": "/nonexistent",
        }
        self.assertEqual(self.run_main("home-plan", environment), (0, "", f"compare=true\nrevision={A4}\n"))
        self.assertEqual(
            self.run_main("home-plan", {**environment, "LANE_HOME_BEFORE": A4}),
            (0, "", f"compare=false\nrevision={A4}\n"),
        )
        self.assertEqual(
            self.run_main("home-compare", {**environment, "LANE_HOME_BEFORE": ""}),
            (0, "PRIVATE_LANE_HOME redeploy=true reason=digest\n", "redeploy=true\nreason=digest\n"),
        )
        self.assertEqual(self.run_main("home-compare", environment), (1, "::error::PRIVATE_LANE_HOME_INVALID\n", ""))
        self.assertEqual(
            self.run_main("home-plan", {**environment, "LANE_FORCE_HOME": "1"}),
            (1, "::error::PRIVATE_LANE_INPUT_INVALID\n", ""),
        )


class MainGates(unittest.TestCase):
    """The public log of the admit and settle steps: fixed codes, booleans and SHAs only."""

    def run_main(self, operation, environment, **options):
        return Main.run_main(self, operation, environment, **options)

    def test_there_is_no_mode_step(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as caught:
            self.run_main("mode", {"PRIVATE_LANE": "old"})
        self.assertEqual(caught.exception.code, 2)

    def test_admit_writes_its_decision_and_logs_it(self):
        status, stdout, output = self.run_main("admit", admission(), api=FakeApi())
        self.assertEqual((status, output), (0, "go=true\nreason=ready\nattempt=1\nrelease_required=true\n"))
        self.assertEqual(stdout, "PRIVATE_LANE_ADMIT go=true reason=ready release_required=true attempt=1\n")
        status, stdout, _ = self.run_main(
            "admit",
            admission(GITHUB_REF="refs/heads/claude/synthetic"),
            api=FakeApi(green=[ci_run(head_branch="claude/synthetic")]),
        )
        self.assertEqual(
            (status, stdout),
            (0, "PRIVATE_LANE_ADMIT rehearsal=true go=true reason=ready release_required=true attempt=1\n"),
        )
        failure = RuntimeError("synthetic-private-detail")
        self.assertEqual(
            self.run_main("admit", admission(), api=FakeApi(failures={BASE + "/git/": failure})),
            (1, "::error::PRIVATE_LANE_UNAVAILABLE\n", ""),
        )

    def settle_environment(self, **changes):
        values = settlement(**changes)
        return {
            "LANE_REASON": values["reason"],
            "GITHUB_SHA": values["sha"],
            "LANE_SOURCE": values["source"],
            "LANE_PLAN_RESULT": values["plan_result"],
            "LANE_RELEASE_REQUIRED": values["release_required"],
            "LANE_SHADOW_BASE": values["shadow_base"],
            "LANE_ADMIT_RESULT": values["admit_result"],
            "LANE_ADMIT_GO": values["admit_go"],
            "LANE_RELEASE_RESULT": values["release_result"],
            "LANE_GITLINK": values["gitlink"],
            "LANE_HOME_REVISION": values["home_revision"],
            "LANE_HOME_RESULT": values["home_result"],
            "LANE_HOME_USED": values["home_used"],
            "LANE_REDEPLOY": values["redeploy"],
            "LANE_HOME_REASON": values["home_reason"],
            "LANE_HOME_ARTIFACT_RESULT": values["artifact_result"],
            "LANE_HOME_DEPLOY_RESULT": values["deploy_result"],
        }

    def test_settle_is_a_notice_or_fails_with_one_code(self):
        self.assertEqual(
            self.run_main("settle", self.settle_environment()),
            (0, "::notice::PRIVATE_LANE_SETTLED release=true redeploy=true home=digest\n", "settled=true\n"),
        )
        self.assertEqual(
            self.run_main("settle", self.settle_environment(release_result="cancelled")),
            (1, "::error::PRIVATE_LANE_NOT_SETTLED\n", ""),
        )


# A job of the lane runs from before the lane released, which only compared: such a run decided nothing.
EARLIER_REPORT = "Report the shadow comparison"


class LaneRunApi:
    """A completed lane run on main (run LANE_ID at SOURCE): the run, its jobs by page, the newest lane runs on main
    (with the jobs of each other run in `other_jobs`, none listed by default) and CI's completed runs at SOURCE. Its
    rows by event are in test_reconcile_workflow."""

    LANE_ID = 8001

    def __init__(self, conclusion="success", jobs=None, lane_runs=None, green=None, other_jobs=None, **run):
        self.run = {
            "id": self.LANE_ID,
            "path": ".github/workflows/private-deploy.yml@refs/heads/main",
            "head_branch": "main",
            "head_sha": SOURCE,
            "head_repository": {"full_name": REPOSITORY},
            "status": "completed",
            "conclusion": conclusion,
            **run,
        }
        self.jobs = [job(private_lane.ADMIT_JOB), job(private_lane.SETTLED_JOB)] if jobs is None else jobs
        self.lane_runs = (
            [{"id": self.LANE_ID, "head_branch": "main", "status": "completed", "conclusion": conclusion}]
            if lane_runs is None
            else lane_runs
        )
        self.green = [ci_run()] if green is None else green
        self.other_jobs = other_jobs or {}
        self.requests = []

    def __call__(self, path):
        self.requests.append(path)
        if path == f"{BASE}/actions/runs/{self.LANE_ID}":
            return self.run
        jobs = re.fullmatch(
            re.escape(f"{BASE}/actions/runs/")
            + "([0-9]+)"
            + re.escape("/jobs?filter=latest&per_page=100&page=")
            + "([1-9])",
            path,
        )
        if jobs and int(jobs[1]) != self.LANE_ID:
            return {"jobs": self.other_jobs.get(int(jobs[1]), [])[(int(jobs[2]) - 1) * 100 : int(jobs[2]) * 100]}
        if jobs:
            if not isinstance(self.jobs, list):
                return self.jobs
            page = int(jobs[2])
            return {"jobs": self.jobs[(page - 1) * 100 : page * 100]}
        if path == BASE + "/actions/workflows/private-deploy.yml/runs?branch=main&per_page=30":
            return {"workflow_runs": self.lane_runs}
        if path == BASE + f"/actions/workflows/ci.yml/runs?head_sha={SOURCE}&per_page=50":
            return {"workflow_runs": self.green}
        raise AssertionError("unexpected request")


def reconciliation(**changes):
    return {"GITHUB_REPOSITORY": REPOSITORY, "LANE_RUN_ID": str(LaneRunApi.LANE_ID), "LANE_RUN_SHA": SOURCE, **changes}


class Reconcile(unittest.TestCase):
    """private_lane.reconcile: what Personal cloud reconcile makes of a completed lane run on main."""

    def test_a_settled_run_with_ci_green_is_followed(self):
        api = LaneRunApi()
        self.assertEqual(private_lane.reconcile(reconciliation(), api), ("success", "settled"))
        # It reads the run, its jobs and CI at its commit; a successful run needs no listing of newer runs.
        self.assertFalse(any("private-deploy.yml/runs" in path for path in api.requests))

    def test_inputs_are_validated_before_any_read(self):
        for changes in (
            {"LANE_RUN_ID": ""},
            {"LANE_RUN_ID": "0"},
            {"LANE_RUN_ID": "8001\n"},
            {"LANE_RUN_SHA": SOURCE.upper()},
            {"LANE_RUN_SHA": ""},
            {"GITHUB_REPOSITORY": "not a repository"},
        ):
            with self.subTest(changes=changes):
                api = LaneRunApi()
                with self.assertRaises(Refused) as caught:
                    private_lane.reconcile(reconciliation(**changes), api)
                self.assertEqual(str(caught.exception), private_lane.INPUT_INVALID)
                self.assertEqual(api.requests, [])

    def test_jobs_are_read_across_pages_and_fail_closed_past_the_bound(self):
        filler = [job(f"Synthetic job {index}") for index in range(100)]
        api = LaneRunApi(jobs=[*filler, job(private_lane.ADMIT_JOB), job(private_lane.DEFERRED_JOB)])
        self.assertEqual(private_lane.reconcile(reconciliation(), api), ("success", "deferred"))
        api = LaneRunApi(jobs=[job(f"Synthetic job {index}") for index in range(100 * private_lane.JOB_PAGES)])
        with self.assertRaises(Refused) as caught:
            private_lane.reconcile(reconciliation(), api)
        self.assertEqual(str(caught.exception), private_lane.UNAVAILABLE)
        for jobs in ({}, [{"conclusion": "success"}], [7]):
            with self.subTest(jobs=jobs), self.assertRaises(Refused) as caught:
                private_lane.reconcile(reconciliation(), LaneRunApi(jobs=jobs))
            self.assertEqual(str(caught.exception), private_lane.UNAVAILABLE)

    def test_a_newer_run_takes_over_only_on_main_and_once_it_decided(self):
        def runs(*newer):
            return [
                *newer,
                {"id": LaneRunApi.LANE_ID, "head_branch": "main", "status": "completed", "conclusion": "failure"},
            ]

        newer_id = LaneRunApi.LANE_ID + 1
        newer = {"id": newer_id, "head_branch": "main", "status": "queued", "conclusion": None}
        running = {**newer, "status": "in_progress"}
        done = {**newer, "status": "completed", "conclusion": "success"}
        select = job("Select the private lane run")
        admit_running = {"name": private_lane.ADMIT_JOB, "conclusion": None, "status": "in_progress"}
        for lane_runs, jobs, expected in (
            # Queued, or running but short of admit (its select may still skip it, or stop it): this run's failure is
            # reported, and the newer run's own reconcile clears it once it settles.
            (runs(newer), [], ("failure", "failure")),
            (runs(running), [select], ("failure", "failure")),
            (runs(running), [select, job(private_lane.ADMIT_JOB, "skipped")], ("failure", "failure")),
            (runs(running), [select, job(private_lane.ADMIT_JOB, "cancelled")], ("failure", "failure")),
            # Past admit, it proceeded: its own completion decides.
            (runs(running), [select, admit_running], ("ignore", "newer_run")),
            (runs(running), [select, job(private_lane.ADMIT_JOB)], ("ignore", "newer_run")),
            # A newer run that settled or deferred takes over; one that failed keeps the failure standing.
            (runs(done), [job(private_lane.ADMIT_JOB), job(private_lane.SETTLED_JOB)], ("ignore", "newer_run")),
            (runs(done), [job(private_lane.ADMIT_JOB), job(private_lane.DEFERRED_JOB)], ("ignore", "newer_run")),
            (runs({**done, "conclusion": "failure"}), [], ("failure", "standing")),
            (runs({**done, "conclusion": "timed_out"}), [], ("failure", "standing")),
            # A newer run that decided nothing: stopped by select, superseded at admit, one from before the lane
            # released (its admit skipped, it only compared), skipped, or cancelled before admit.
            (runs(done), [select], ("failure", "failure")),
            (
                runs(done),
                [select, job(private_lane.ADMIT_JOB), job(private_lane.SETTLED_JOB, "skipped")],
                ("failure", "failure"),
            ),
            (runs(done), [select, job(private_lane.ADMIT_JOB, "skipped"), job(EARLIER_REPORT)], ("failure", "failure")),
            (runs({**done, "conclusion": "skipped"}), [], ("failure", "failure")),
            (runs({**done, "conclusion": "cancelled"}), [select], ("failure", "failure")),
            (runs({**done, "conclusion": "cancelled"}), [job(private_lane.ADMIT_JOB)], ("failure", "standing")),
            (
                runs({**newer, "head_branch": "claude/synthetic", "status": "completed", "conclusion": "success"}),
                [job(private_lane.SETTLED_JOB)],
                ("failure", "failure"),
            ),
            (runs({**done, "id": LaneRunApi.LANE_ID - 1}), [job(private_lane.SETTLED_JOB)], ("failure", "failure")),
            (runs(), [], ("failure", "failure")),
        ):
            with self.subTest(lane_runs=lane_runs, jobs=jobs):
                api = LaneRunApi(
                    "failure", lane_runs=lane_runs, other_jobs={newer_id: jobs, LaneRunApi.LANE_ID - 1: jobs}
                )
                self.assertEqual(private_lane.reconcile(reconciliation(), api), expected)
        # The newest run that decided counts, newest first by id whatever the listing's order.
        later = {**done, "id": newer_id + 1}
        api = LaneRunApi(
            "failure",
            lane_runs=runs(done, later),
            other_jobs={newer_id: [job(private_lane.SETTLED_JOB)], newer_id + 1: []},
        )
        self.assertEqual(private_lane.reconcile(reconciliation(), api), ("ignore", "newer_run"))
        api = LaneRunApi(
            "failure",
            lane_runs=runs({**done, "conclusion": "failure"}, later),
            other_jobs={newer_id + 1: [job(private_lane.SETTLED_JOB)]},
        )
        self.assertEqual(private_lane.reconcile(reconciliation(), api), ("ignore", "newer_run"))
        for malformed in (
            {"workflow_runs": [{"id": "8002", "status": "queued"}]},
            {"workflow_runs": [{"id": 8002}]},
            {},
        ):
            with self.subTest(malformed=malformed), self.assertRaises(Refused) as caught:
                api = LaneRunApi("failure")
                api.lane_runs = malformed.get("workflow_runs", "missing")
                private_lane.reconcile(reconciliation(), api)
            self.assertEqual(str(caught.exception), private_lane.UNAVAILABLE)

    def test_ci_green_reads_the_newest_completed_run_at_the_commit(self):
        green = [ci_run(id=7002, conclusion="failure"), ci_run(id=7001)]
        self.assertEqual(private_lane.reconcile(reconciliation(), LaneRunApi(green=green)), ("ignore", "ci_not_green"))
        green = [ci_run(id=7001, conclusion="failure"), ci_run(id=7002)]
        self.assertEqual(private_lane.reconcile(reconciliation(), LaneRunApi(green=green)), ("success", "settled"))
        self.assertEqual(private_lane.reconcile(reconciliation(), LaneRunApi(green=[])), ("ignore", "ci_not_green"))

    def test_main_writes_the_answer_and_logs_only_fixed_words(self):
        status, stdout, output = Main.run_main(self, "reconcile", reconciliation(), api=LaneRunApi())
        self.assertEqual(
            (status, stdout, output),
            (0, "PRIVATE_LANE_RECONCILE result=success reason=settled\n", "result=success\nreason=settled\n"),
        )
        status, stdout, output = Main.run_main(self, "reconcile", reconciliation(), api=LaneRunApi("failure"))
        self.assertEqual(
            (status, stdout, output),
            (0, "PRIVATE_LANE_RECONCILE result=failure reason=failure\n", "result=failure\nreason=failure\n"),
        )
        failing = LaneRunApi()
        failing.run = RuntimeError("synthetic-private-detail")

        def api(path):
            if isinstance(failing.run, Exception) and path.endswith(str(LaneRunApi.LANE_ID)):
                raise failing.run
            return failing(path)

        self.assertEqual(
            Main.run_main(self, "reconcile", reconciliation(), api=api), (1, "::error::PRIVATE_LANE_UNAVAILABLE\n", "")
        )
        self.assertEqual(
            Main.run_main(self, "reconcile", reconciliation(), api=LaneRunApi(head_sha=P3)),
            (1, "::error::PRIVATE_LANE_EVENT_INVALID\n", ""),
        )
        unavailable = private_source.Refused(private_source.UNAVAILABLE)

        def refusing(path):
            raise unavailable

        self.assertEqual(
            Main.run_main(self, "reconcile", reconciliation(), api=refusing),
            (1, "::error::PRIVATE_LANE_UNAVAILABLE\n", ""),
        )

    def test_answers_are_from_the_fixed_sets(self):
        for api in (
            LaneRunApi(),
            LaneRunApi("failure"),
            LaneRunApi("cancelled", jobs=[]),
            LaneRunApi(jobs=[job(private_lane.ADMIT_JOB)]),
            LaneRunApi(status="queued"),
        ):
            with self.subTest(conclusion=api.run["conclusion"]):
                result, reason = private_lane.reconcile(reconciliation(), api)
                self.assertIn(result, private_lane.RECONCILE_RESULTS)
                self.assertIn(
                    reason,
                    (
                        *private_lane.IGNORED,
                        "settled",
                        "deferred",
                        "cancelled",
                        *private_lane.LANE_FAILED,
                        private_lane.STANDING,
                    ),
                )

    def test_a_run_cancelled_after_admit_answered_failed(self):
        """admit answered (go or not), or failed answering: the run proceeded and did not finish."""
        for admit, expected in (
            ("success", ("failure", "cancelled")),
            ("failure", ("failure", "cancelled")),
            ("cancelled", ("ignore", "not_proceeded")),
            ("skipped", ("ignore", "not_proceeded")),
            (None, ("ignore", "not_proceeded")),
        ):
            with self.subTest(admit=admit):
                jobs = [job("Select the private lane run")] + ([job(private_lane.ADMIT_JOB, admit)] if admit else [])
                self.assertEqual(private_lane.reconcile(reconciliation(), LaneRunApi("cancelled", jobs=jobs)), expected)

    def test_a_passed_over_run_reports_a_failure_that_stands(self):
        """A run reconcile passes over compares nothing, and its reconcile would conclude success: it reports failure
        while the newest lane run on main that decided failed and no run since decided."""
        older_id, newer_id = LaneRunApi.LANE_ID - 1, LaneRunApi.LANE_ID + 1
        select = job("Select the private lane run")
        passed_over = {
            "superseded": ("success", [select, job(private_lane.ADMIT_JOB), job(private_lane.SETTLED_JOB, "skipped")]),
            "stopped": ("success", [select]),
            "not_proceeded": ("cancelled", []),
        }

        def lane_runs(conclusion, *others):
            return [
                {"id": LaneRunApi.LANE_ID, "head_branch": "main", "status": "completed", "conclusion": conclusion},
                *others,
            ]

        older_failed = {"id": older_id, "head_branch": "main", "status": "completed", "conclusion": "failure"}
        older_settled = {**older_failed, "conclusion": "success"}
        older_stopped = {**older_settled, "id": older_id - 1}
        newer_settled = {**older_settled, "id": newer_id}
        for reason, (conclusion, jobs) in passed_over.items():
            for label, others, other_jobs, expected in (
                ("nothing decided", (), {}, ("ignore", reason)),
                ("an earlier failure", (older_failed,), {}, ("failure", "standing")),
                (
                    "an earlier failure past a run that decided nothing",
                    ({**older_failed, "id": older_id - 2}, older_stopped),
                    {older_stopped["id"]: [select]},
                    ("failure", "standing"),
                ),
                (
                    "an earlier settled run",
                    (older_settled,),
                    {older_id: [job(private_lane.SETTLED_JOB)]},
                    ("ignore", reason),
                ),
                (
                    "an earlier failure a later run settled",
                    ({**older_failed, "id": older_id - 2}, older_settled),
                    {older_id: [job(private_lane.SETTLED_JOB)]},
                    ("ignore", reason),
                ),
                (
                    "a newer settled run",
                    (older_failed, newer_settled),
                    {newer_id: [job(private_lane.SETTLED_JOB)]},
                    ("ignore", reason),
                ),
                ("a newer failed run", ({**newer_settled, "conclusion": "failure"},), {}, ("failure", "standing")),
            ):
                with self.subTest(reason=reason, row=label):
                    api = LaneRunApi(
                        conclusion, jobs=jobs, lane_runs=lane_runs(conclusion, *others), other_jobs=other_jobs
                    )
                    self.assertEqual(private_lane.reconcile(reconciliation(), api), expected)
        # A run from before the lane released (its admit skipped, it only compared) never reached admit.
        api = LaneRunApi(jobs=[select, job(private_lane.ADMIT_JOB, "skipped"), job(EARLIER_REPORT)])
        self.assertEqual(private_lane.reconcile(reconciliation(), api), ("ignore", "stopped"))
        # A run running again is passed over; once past admit its own completion decides, so nothing earlier stands.
        for jobs, expected in (
            ([select], ("failure", "standing")),
            (
                [select, {"name": private_lane.ADMIT_JOB, "conclusion": None, "status": "in_progress"}],
                ("ignore", "running"),
            ),
        ):
            with self.subTest(running=jobs):
                api = LaneRunApi(
                    status="in_progress", conclusion=None, jobs=jobs, lane_runs=lane_runs(None, older_failed)
                )
                self.assertEqual(private_lane.reconcile(reconciliation(), api), expected)
        # A settled run reads no other lane run: a newer run's reconcile is the newer one.
        api = LaneRunApi(lane_runs=lane_runs("success", {**newer_settled, "conclusion": "failure"}))
        self.assertEqual(private_lane.reconcile(reconciliation(), api), ("success", "settled"))
        self.assertFalse(any("private-deploy.yml/runs" in path for path in api.requests))


def standing_environment(**changes):
    return {"GITHUB_REPOSITORY": REPOSITORY, **changes}


class Standing(unittest.TestCase):
    """private_lane.standing: whether a reconcile run the lane did not start reports a lane failure that stands."""

    def api(self, lane_runs, other_jobs=None):
        return LaneRunApi(lane_runs=lane_runs, other_jobs=other_jobs)

    def test_it_reports_the_newest_run_that_decided(self):
        def run(identifier, conclusion, status="completed"):
            return {"id": identifier, "head_branch": "main", "status": status, "conclusion": conclusion}

        settled = [job(private_lane.ADMIT_JOB), job(private_lane.SETTLED_JOB)]
        deferred = [job(private_lane.ADMIT_JOB), job(private_lane.DEFERRED_JOB)]
        stopped = [job("Select the private lane run")]
        admit_running = [{"name": private_lane.ADMIT_JOB, "conclusion": None, "status": "in_progress"}]
        for label, lane_runs, other_jobs, failed in (
            ("no lane run", [], {}, False),
            ("settled", [run(9003, "success")], {9003: settled}, False),
            ("deferred", [run(9003, "success")], {9003: deferred}, False),
            ("failed", [run(9003, "failure")], {}, True),
            ("timed out", [run(9003, "timed_out")], {}, True),
            ("cancelled after admit", [run(9003, "cancelled")], {9003: [job(private_lane.ADMIT_JOB)]}, True),
            ("cancelled before admit, then nothing", [run(9003, "cancelled")], {9003: stopped}, False),
            (
                "failed, then skipped and stopped runs",
                [run(9005, "skipped"), run(9004, "success"), run(9003, "failure")],
                {9004: stopped},
                True,
            ),
            ("failed, then settled", [run(9004, "success"), run(9003, "failure")], {9004: settled}, False),
            ("settled, then failed", [run(9004, "failure"), run(9003, "success")], {9003: settled}, True),
            (
                "failed, then one running past admit",
                [run(9004, None, "in_progress"), run(9003, "failure")],
                {9004: admit_running},
                False,
            ),
            ("failed, then one queued", [run(9004, None, "queued"), run(9003, "failure")], {}, True),
            ("a failure on another branch", [{**run(9003, "failure"), "head_branch": "claude/synthetic"}], {}, False),
        ):
            with self.subTest(row=label):
                self.assertIs(private_lane.standing(standing_environment(), self.api(lane_runs, other_jobs)), failed)

    def test_no_variable_is_read_and_a_bad_repository_fails(self):
        failed = [{"id": 9003, "head_branch": "main", "status": "completed", "conclusion": "failure"}]
        # A leftover PRIVATE_LANE value, whatever it is, changes nothing.
        for value in ("old", "new", "", "bogus"):
            with self.subTest(value=value):
                api = self.api(failed)
                self.assertIs(private_lane.standing(standing_environment(PRIVATE_LANE=value), api), True)
                self.assertTrue(api.requests)
        with self.assertRaises(Refused) as caught:
            private_lane.standing(standing_environment(GITHUB_REPOSITORY="not a repository"), self.api([]))
        self.assertEqual(str(caught.exception), private_lane.INPUT_INVALID)

    def test_main_writes_the_answer_and_logs_only_fixed_words(self):
        failed = [{"id": 9003, "head_branch": "main", "status": "completed", "conclusion": "failure"}]
        self.assertEqual(
            Main.run_main(self, "standing", standing_environment(), api=self.api(failed)),
            (0, "PRIVATE_LANE_STANDING failed=true\n", "failed=true\n"),
        )
        self.assertEqual(
            Main.run_main(self, "standing", standing_environment(), api=self.api([])),
            (0, "PRIVATE_LANE_STANDING failed=false\n", "failed=false\n"),
        )

        def refusing(path):
            raise private_source.Refused(private_source.UNAVAILABLE)

        self.assertEqual(
            Main.run_main(self, "standing", standing_environment(), api=refusing),
            (1, "::error::PRIVATE_LANE_UNAVAILABLE\n", ""),
        )
        self.assertEqual(
            Main.run_main(self, "standing", standing_environment(GITHUB_REPOSITORY=""), api=refusing),
            (1, "::error::PRIVATE_LANE_INPUT_INVALID\n", ""),
        )


class RealGit(unittest.TestCase):
    def git(self, root, *arguments):
        return subprocess.run(
            ["git", "-C", str(root), *arguments],
            capture_output=True,
            text=True,
            check=True,
            env={**os.environ, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null"},
        ).stdout.strip()

    def test_the_parent_checkout_answers_its_head_gitlink_and_ancestry(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.git(root, "init", "--quiet")
            self.git(root, "config", "user.email", "lane@example.com")
            self.git(root, "config", "user.name", "Lane")
            self.git(root, "update-index", "--add", "--cacheinfo", f"160000,{A1},private")
            self.git(root, "commit", "--quiet", "-m", "synthetic first")
            first = self.git(root, "rev-parse", "HEAD")
            self.git(root, "update-index", "--cacheinfo", f"160000,{A2},private")
            self.git(root, "commit", "--quiet", "-m", "synthetic second")
            second = self.git(root, "rev-parse", "HEAD")
            git = private_lane.Git(root)
            self.assertEqual(git.head(), second)
            self.assertEqual((git.gitlink(first), git.gitlink(second)), (A1, A2))
            self.assertTrue(git.is_ancestor(first, second))
            self.assertTrue(git.is_ancestor(second, second))
            self.assertFalse(git.is_ancestor(second, first))
            self.assertFalse(git.is_ancestor(OLDER, second))
            (root / "file").write_text("synthetic")
            self.git(root, "add", "file")
            self.git(root, "rm", "--cached", "--quiet", "private")
            self.git(root, "commit", "--quiet", "-m", "synthetic without the gitlink")
            with self.assertRaises(Refused):
                git.gitlink(self.git(root, "rev-parse", "HEAD"))


if __name__ == "__main__":
    unittest.main()
