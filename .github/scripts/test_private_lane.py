"""The private lane's decisions: the mode, what select proceeds with, Home's redeploy decision, the shadow report, and
a new-mode run's admit and settle."""

import contextlib
import datetime
import io
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path
from zoneinfo import ZoneInfo

import private_lane
import private_source
from private_lane import Refused

REPOSITORY = "synthetic-owner/synthetic-repository"
BASE = "/repos/" + REPOSITORY
# Public commits on main, oldest first; SOURCE is main's head (github.sha).
P1, P2, P3, SOURCE = "1" * 40, "2" * 40, "3" * 40, "d" * 40
ORDER = [P1, P2, P3, SOURCE]
# The private commits those commits pin.
A1, A2, A3, A4 = "a" * 40, "b" * 40, "c" * 40, "e" * 40
PINS = {P1: A1, P2: A2, P3: A3, SOURCE: A4}
OLDER = "f" * 40
# A commit main moved on to after the event.
NEWER = "9" * 40
RUN_ID, RUN_NUMBER = "7001", 501
# The triggering CI run was created at CREATED; records before it are what a lane run at that time would have read.
CREATED = "2026-12-07T18:00:00Z"
EARLIER, LATER = "2026-12-07T17:00:00Z", "2026-12-07T18:30:00Z"
NOW = datetime.datetime(2026, 12, 7, 19, 0, tzinfo=datetime.UTC)
LOS_ANGELES = ZoneInfo("America/Los_Angeles")


def private_record(identifier, parent, created, creator="github-actions[bot]"):
    return {
        "id": identifier,
        "sha": parent,
        "created_at": created,
        "creator": {"login": creator},
        "payload": {"private_sha": PINS[parent], "parent_sha": parent},
    }


def receipt(identifier, private_sha, created, creator="github-actions[bot]", **changes):
    payload = {"format": "personal-cloud-release-v1", "workers": []}
    if private_sha is not None:
        payload["private_sha"] = private_sha
    value = {"id": identifier, "sha": P3, "created_at": created, "creator": {"login": creator}, "payload": payload}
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
        "created_at": CREATED,
    }
    value.update(changes)
    return value


def listed(number, status, event="push", identifier=None, **changes):
    """A run as a workflow's run listing shows it."""
    value = {"id": 9000 + number if identifier is None else identifier, "run_number": number, "event": event,
             "status": status}
    value.update(changes)
    return value


def job(name, conclusion="success"):
    return {"name": name, "conclusion": conclusion, "status": "completed"}


# The triggering CI run's jobs in old mode (no marker) and in new mode (the private release left to the lane).
OLD_JOBS = [job("Changes"), job("CI gate"), job(private_lane.MARKER, "skipped"), job("Private deploy")]
NEW_JOBS = [job("Changes"), job("CI gate"), job(private_lane.MARKER), job("Private deploy", "skipped")]


def history_run(identifier, head, event="push", **changes):
    """A CI run on main as the newest-first listing of every run shows it."""
    value = {"id": identifier, "run_number": identifier, "head_sha": head, "head_branch": "main", "event": event,
             "status": "completed", "conclusion": "success"}
    value.update(changes)
    return value


class FakeApi:
    """GitHub's answers: main's head, the triggering CI run, the CI runs on main and the Private operations runs by
    state, CI runs' jobs, the newest CI runs on main, CI's completed runs at a commit, the private release records
    (with statuses, comparisons over ORDER and gitlinks) and Home's receipts."""

    def __init__(self, *, run=None, ci_runs=None, ops_runs=None, main=SOURCE, main_ref=None, records=None,
                 receipts=None, statuses=None, failures=None, jobs=None, history=None, green=None):
        self.run = ci_run() if run is None else run
        self.ci_runs = [listed(RUN_NUMBER, "completed", identifier=int(RUN_ID))] if ci_runs is None else ci_runs
        self.ops_runs = ops_runs or []
        # Run id -> its jobs; the triggering run is an old-mode run unless a test says otherwise.
        self.jobs = {int(RUN_ID): OLD_JOBS, **(jobs or {})}
        # The newest CI runs on main: the triggering run's push, then the push of P3, the commit Home was released from.
        self.history = [history_run(int(RUN_ID), SOURCE), history_run(6990, P3)] if history is None else history
        # CI's completed runs at the source: the triggering run, green.
        self.green = [ci_run()] if green is None else green
        self.main_ref = {"ref": "refs/heads/main", "object": {"sha": main, "type": "commit"}} if main_ref is None \
            else main_ref
        # CI released SOURCE's pin after the run was created; P3 was the release before it.
        self.records = [private_record(4, SOURCE, LATER), private_record(3, P3, EARLIER)] if records is None else records
        # Home redeployed with the new pin after the run was created; before it, Home ran P3's.
        self.receipts = [receipt(41, A4, LATER), receipt(40, A3, EARLIER)] if receipts is None else receipts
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
        jobs = re.fullmatch(re.escape(BASE) + r"/actions/runs/([0-9]+)/jobs\?filter=latest&per_page=100&page=([1-9])",
                            path)
        if jobs:
            listing = self.jobs.get(int(jobs[1]), [])
            if not isinstance(listing, list):
                return listing
            page = int(jobs[2])
            return {"total_count": len(listing), "jobs": listing[(page - 1) * 100:page * 100]}
        if path == BASE + "/actions/workflows/ci.yml/runs?branch=main&per_page=30":
            return {"workflow_runs": self.history}
        green = re.fullmatch(re.escape(BASE) + r"/actions/workflows/ci\.yml/runs\?head_sha=([0-9a-f]{40})"
                             r"&status=completed&per_page=50", path)
        if green:
            return {"workflow_runs": [run for run in self.green if run.get("head_sha") == green[1]]}
        if path == BASE + "/git/ref/heads/main":
            return self.main_ref
        listing = re.fullmatch(
            re.escape(BASE) + r"/actions/workflows/(ci\.yml/runs\?branch=main&|private-ops\.yml/runs\?)"
            r"status=([a-z_]+)&per_page=100",
            path,
        )
        if listing:
            runs = self.ci_runs if listing[1].startswith("ci.yml") else self.ops_runs
            # A listing by state; `listed_as` stands for an index that has not caught up with the run.
            return {"workflow_runs": [
                run for run in runs
                if not isinstance(run, dict) or run.get("listed_as", run.get("status")) == listing[2]
            ]}
        if path == BASE + "/deployments?environment=private&per_page=100":
            return self.records
        if path == BASE + "/deployments?environment=production&task=deploy:dashboard&per_page=100":
            return self.receipts
        if path.startswith(BASE + "/deployments/") and path.endswith("/statuses?per_page=10"):
            identifier = int(path.split("/deployments/", 1)[1].split("/", 1)[0])
            return self.statuses.get(identifier, [{"state": "success"}])
        if path.startswith(BASE + "/compare/") and path.endswith("?per_page=1"):
            older, newer = path.removeprefix(BASE + "/compare/").removesuffix("?per_page=1").split("...")
            if older == newer:
                return {"status": "identical"}
            return {"status": "ahead" if ORDER.index(older) < ORDER.index(newer) else "behind"}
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


class AnyAncestorGit(FakeGit):
    """A parent whose history answers yes for every value asked about; it records what was asked."""

    def __init__(self):
        super().__init__()
        self.ancestry = []

    def is_ancestor(self, older, newer):
        self.ancestry.append(older)
        return True


def workflow_run(**changes):
    value = {
        "GITHUB_EVENT_NAME": "workflow_run",
        "GITHUB_REPOSITORY": REPOSITORY,
        "GITHUB_SHA": SOURCE,
        "GITHUB_REF": "refs/heads/main",
        "GITHUB_RUN_ATTEMPT": "1",
        "LANE_CI_RUN_ID": RUN_ID,
        "LANE_CALIBRATE_BASE": "",
        "LANE_COMPARE_WITH": "",
        "LANE_FORCE_HOME": "",
    }
    value.update(changes)
    return value


def dispatch(**changes):
    return workflow_run(**{"GITHUB_EVENT_NAME": "workflow_dispatch", "LANE_CI_RUN_ID": "", "LANE_FORCE_HOME": "false",
                           **changes})


def schedule(**changes):
    return workflow_run(**{"GITHUB_EVENT_NAME": "schedule", "LANE_CI_RUN_ID": "", **changes})


class Freeze(unittest.TestCase):
    def local(self, *parts):
        return datetime.datetime(*parts, tzinfo=LOS_ANGELES)

    def test_the_weekly_freeze_runs_from_saturday_16_to_sunday_06_local_time_in_both_dst_periods(self):
        # (Saturday, Sunday) pairs: one in daylight time, one in standard time, and both transition weekends.
        weekends = (
            ((2026, 7, 11), (2026, 7, 12)),
            ((2026, 12, 5), (2026, 12, 6)),
            ((2026, 10, 31), (2026, 11, 1)),
            ((2027, 3, 13), (2027, 3, 14)),
        )
        for saturday, sunday in weekends:
            with self.subTest(saturday=saturday):
                self.assertEqual(datetime.date(*saturday).weekday(), 5)
                self.assertEqual(datetime.date(*sunday).weekday(), 6)
                for moment, frozen in (
                    (self.local(*saturday, 15, 59), False),
                    (self.local(*saturday, 16, 0), True),
                    (self.local(*saturday, 23, 59), True),
                    (self.local(*sunday, 0, 0), True),
                    (self.local(*sunday, 5, 59), True),
                    (self.local(*sunday, 6, 0), False),
                    (self.local(*saturday, 9, 0) - datetime.timedelta(days=1), False),
                    (self.local(*sunday, 6, 0) + datetime.timedelta(days=1), False),
                ):
                    # The decision reads UTC time, as the runner's clock gives it.
                    self.assertEqual(private_lane.freeze(moment.astimezone(datetime.UTC)), frozen, moment)

    def test_the_boundaries_follow_the_local_offset_not_a_fixed_one(self):
        # Saturday 16:00 is 23:00 UTC in daylight time and 00:00 UTC (Sunday) in standard time.
        self.assertTrue(private_lane.freeze(datetime.datetime(2026, 7, 11, 23, 0, tzinfo=datetime.UTC)))
        self.assertFalse(private_lane.freeze(datetime.datetime(2026, 7, 11, 22, 59, tzinfo=datetime.UTC)))
        self.assertTrue(private_lane.freeze(datetime.datetime(2026, 12, 6, 0, 0, tzinfo=datetime.UTC)))
        self.assertFalse(private_lane.freeze(datetime.datetime(2026, 12, 5, 23, 59, tzinfo=datetime.UTC)))
        # Sunday 06:00 is 13:00 UTC in daylight time and 14:00 UTC in standard time.
        self.assertFalse(private_lane.freeze(datetime.datetime(2026, 7, 12, 13, 0, tzinfo=datetime.UTC)))
        self.assertTrue(private_lane.freeze(datetime.datetime(2026, 12, 6, 13, 59, tzinfo=datetime.UTC)))
        self.assertFalse(private_lane.freeze(datetime.datetime(2026, 12, 6, 14, 0, tzinfo=datetime.UTC)))


class Select(unittest.TestCase):
    def select(self, environment, api=None, git=None, now=NOW):
        return private_lane.select(environment, api or FakeApi(), git or FakeGit(), now)

    def assert_refused(self, code, environment, api=None, git=None):
        with self.assertRaises((Refused, private_source.Refused)) as caught:
            self.select(environment, api, git)
        self.assertEqual(str(caught.exception), code)

    def test_the_default_mode_is_new_and_old_stays_the_explicit_rollback(self):
        self.assertEqual(private_lane.DEFAULT_MODE, "new")
        self.assertEqual(private_lane.MODES, ("old", "new"))
        # A CI-triggered run takes the triggering run's mode, never the variable: this CI run has no marker.
        self.assertEqual(self.select(workflow_run())["mode"], "old")
        # A dispatch on main reads the variable: unset or empty is new, and `old` set explicitly is old.
        self.assertEqual(self.select(dispatch())["mode"], "new")
        self.assertEqual(self.select(dispatch(PRIVATE_LANE=""))["mode"], "new")
        self.assertEqual(self.select(dispatch(PRIVATE_LANE="old"))["mode"], "old")

    def test_a_ci_run_that_released_models_the_lane_from_the_release_before_it(self):
        api = FakeApi()
        values = self.select(workflow_run(), api)
        self.assertEqual(values, {
            "mode": "old",
            "proceed": "true",
            "reason": "ready",
            "freeze": "false",
            "attempt": "1",
            "force_home": "false",
            "revision": A4,
            # Now: the CI run's own release. Before it: P3, which the shadow plans from.
            "released_parent": SOURCE,
            "released_private": A4,
            "shadow_base": P3,
            "old_release": "true",
            # Home ran P3's private commit before the run and the new pin's after it.
            "home_before": A3,
            "home_after": A4,
            "home_revision": A4,
            "old_home": "true",
            # CI deploys Home in old mode, so it owes the lane nothing.
            "home_owed": "false",
        })
        self.assertEqual(set(values), set(private_lane.OUTPUTS))
        # The attempt select decided in, which the read-only check compares with its own.
        self.assertEqual(self.select(workflow_run(GITHUB_RUN_ATTEMPT="3"), FakeApi())["attempt"], "3")

    def test_a_ci_run_without_a_release_plans_from_the_released_parent_and_compares_nothing_new(self):
        api = FakeApi(records=[private_record(3, P3, EARLIER)], receipts=[receipt(40, A3, EARLIER)])
        values = self.select(workflow_run(), api)
        self.assertEqual(
            {key: values[key] for key in ("released_parent", "shadow_base", "old_release", "home_before",
                                          "home_after", "old_home", "home_revision")},
            {"released_parent": P3, "shadow_base": P3, "old_release": "false", "home_before": A3,
             "home_after": A3, "old_home": "false", "home_revision": A3},
        )

    def test_home_before_is_the_newest_successful_receipt_created_before_the_ci_run(self):
        receipts = [
            receipt(45, A4, LATER),
            receipt(44, A3, LATER, creator="synthetic-person"),
            receipt(43, OLDER, EARLIER),
            receipt(42, A2, "2026-12-07T16:00:00Z"),
            receipt(41, A1, "2026-12-07T15:00:00Z"),
        ]
        api = FakeApi(receipts=receipts, statuses={43: [{"state": "failure"}],
                                                   42: [{"state": "inactive"}, {"state": "success"}]})
        values = self.select(workflow_run(), api)
        self.assertEqual((values["home_before"], values["home_after"], values["old_home"]), (A2, A4, "true"))
        # Another creator's record in the receipt format is skipped, as the newest one and as the one before the run.
        for receipts, expected in (
            ([receipt(45, OLDER, LATER, creator="synthetic-person"), receipt(41, A4, LATER), receipt(40, A3, EARLIER)],
             (A3, A4)),
            ([receipt(45, OLDER, LATER, creator="synthetic-person"), receipt(40, A3, EARLIER)], (A3, A3)),
            ([receipt(41, A4, LATER), receipt(40, OLDER, EARLIER, creator="synthetic-person"),
              receipt(39, A2, EARLIER)], (A2, A4)),
        ):
            with self.subTest(receipts=[item["id"] for item in receipts]):
                values = self.select(workflow_run(), FakeApi(receipts=receipts))
                self.assertEqual((values["home_before"], values["home_after"]), expected)
        # Not a receipt of a release: another format, or another creator; none at all leaves both empty.
        for receipts in ([receipt(45, A4, LATER, payload={"format": "other"})], []):
            with self.subTest(receipts=len(receipts)):
                values = self.select(workflow_run(), FakeApi(receipts=receipts))
                self.assertEqual((values["home_before"], values["home_after"], values["old_home"]), ("", "", "false"))
        # A receipt from before Home recorded its private commit names none.
        values = self.select(workflow_run(), FakeApi(receipts=[receipt(41, A4, LATER), receipt(40, None, EARLIER)]))
        self.assertEqual((values["home_before"], values["home_after"]), ("", A4))
        # A newest successful receipt from before the run is both.
        values = self.select(workflow_run(), FakeApi(receipts=[receipt(41, A4, LATER), receipt(40, A3, EARLIER)],
                                                     statuses={41: [{"state": "in_progress"}]}))
        self.assertEqual((values["home_before"], values["home_after"], values["old_home"]), (A3, A3, "false"))
        # A dispatch has no CI run: Home's current receipt is both, in either mode.
        for variable in ("", "old"):
            with self.subTest(variable=variable):
                values = self.select(dispatch(PRIVATE_LANE=variable))
                self.assertEqual((values["home_before"], values["home_after"], values["old_home"]), (A4, A4, "false"))

    def test_a_malformed_home_receipt_fails_closed(self):
        for changes in ({"id": "41"}, {"created_at": "yesterday"}, {"sha": "not-a-sha"}):
            with self.subTest(changes=changes):
                api = FakeApi(receipts=[receipt(41, A4, LATER, **changes)])
                self.assert_refused(private_lane.RECEIPT_INVALID, workflow_run(), api)
        self.assert_refused(private_lane.UNAVAILABLE, workflow_run(), FakeApi(receipts={"message": "synthetic"}))

    def test_a_newer_ci_push_run_in_flight_stops_the_run_before_any_record_is_read(self):
        self.assertEqual(private_lane.ACTIVE, ("queued", "in_progress", "waiting", "requested", "pending"))
        for status in private_lane.ACTIVE:
            with self.subTest(status=status):
                api = FakeApi(ci_runs=[listed(RUN_NUMBER + 1, status),
                                       listed(RUN_NUMBER, "completed", identifier=int(RUN_ID))])
                values = self.select(workflow_run(), api)
                self.assertEqual((values["proceed"], values["reason"]), ("false", "ci_busy"))
                self.assertFalse(api.read("/deployments"))
                self.assertEqual(values["revision"], A4)
                self.assertEqual(values["shadow_base"], "")
        # A newer completed run started its own lane run.
        self.assertEqual(self.select(workflow_run(), FakeApi(ci_runs=[listed(RUN_NUMBER + 1, "completed")]))["reason"],
                         "ready")

    def test_anything_else_at_the_private_release_lock_runs_the_shadow_without_the_check(self):
        # The read-only check would join the lock and could replace a waiting entry: an older main run re-running, a
        # CI dispatch on main (its own private deploy), and any Private operations run.
        for status in private_lane.ACTIVE:
            for api in (
                FakeApi(ci_runs=[listed(RUN_NUMBER - 40, status)]),
                FakeApi(ci_runs=[listed(RUN_NUMBER - 1, status, event="workflow_dispatch")]),
                FakeApi(ci_runs=[listed(RUN_NUMBER + 1, status, event="workflow_dispatch")]),
                FakeApi(ops_runs=[listed(12, status, event="workflow_dispatch")]),
            ):
                with self.subTest(status=status, ci=api.ci_runs, ops=api.ops_runs):
                    values = self.select(workflow_run(), api)
                    self.assertEqual((values["proceed"], values["reason"]), ("true", "private_busy"))
                    # The shadow itself is unchanged.
                    self.assertEqual(values, {**self.select(workflow_run()), "reason": "private_busy"})
        # A dispatch on main reads the same lock, in either mode.
        for variable in ("", "old"):
            with self.subTest(dispatch=True, variable=variable):
                values = self.select(dispatch(PRIVATE_LANE=variable),
                                     FakeApi(ops_runs=[listed(12, "in_progress", event="workflow_dispatch")]))
                self.assertEqual((values["proceed"], values["reason"]), ("true", "private_busy"))
        # Finished runs, the triggering run itself (its state is the run's own answer) and a run the listing has not
        # yet seen finish are not at the lock.
        for api in (
            FakeApi(ci_runs=[listed(RUN_NUMBER - 1, "completed", event="workflow_dispatch")],
                    ops_runs=[listed(12, "completed", event="workflow_dispatch")]),
            FakeApi(ci_runs=[listed(RUN_NUMBER, "in_progress", identifier=int(RUN_ID))]),
            FakeApi(ops_runs=[listed(12, "completed", event="workflow_dispatch", listed_as="queued")]),
        ):
            with self.subTest(ci=api.ci_runs, ops=api.ops_runs):
                self.assertEqual(self.select(workflow_run(), api)["reason"], "ready")
        # Every state of both workflows is read; CI's on main only.
        api = FakeApi()
        self.select(workflow_run(), api)
        for status in private_lane.ACTIVE:
            self.assertIn(f"{BASE}/actions/workflows/ci.yml/runs?branch=main&status={status}&per_page=100",
                          api.requests)
            self.assertIn(f"{BASE}/actions/workflows/private-ops.yml/runs?status={status}&per_page=100", api.requests)

    def test_a_run_for_a_commit_main_has_moved_past_is_superseded(self):
        for environment in (workflow_run(), dispatch(), dispatch(PRIVATE_LANE="old")):
            with self.subTest(event=environment["GITHUB_EVENT_NAME"], variable=environment.get("PRIVATE_LANE")):
                api = FakeApi(main=NEWER)
                values = self.select(environment, api)
                self.assertEqual((values["proceed"], values["reason"]), ("false", "superseded"))
                self.assertFalse(api.read("/deployments"))
                self.assertFalse(api.read("/actions/workflows/"))
        # A rehearsal has nothing to do with main.
        api = FakeApi(main=NEWER)
        values = self.select(dispatch(GITHUB_REF="refs/heads/claude/synthetic"), api)
        self.assertEqual(values["reason"], "rehearsal")
        self.assertFalse(api.read("/git/"))

    def test_an_unreadable_main_or_run_listing_fails_closed(self):
        for main_ref in ({"object": {"sha": "main", "type": "commit"}}, {"object": {"sha": SOURCE, "type": "tag"}},
                         {"object": None}, {"message": "synthetic"}, []):
            with self.subTest(main_ref=main_ref):
                self.assert_refused(private_lane.UNAVAILABLE, workflow_run(), FakeApi(main_ref=main_ref))
        for run in (listed(RUN_NUMBER + 1, "queued", identifier="9502"), listed(RUN_NUMBER + 1, "queued", event=None),
                    {**listed(RUN_NUMBER + 1, "queued"), "status": None, "listed_as": "queued"},
                    {**listed(RUN_NUMBER + 1, "queued"), "run_number": "502"}, "synthetic"):
            for field in ("ci_runs", "ops_runs"):
                with self.subTest(run=run, field=field):
                    self.assert_refused(private_lane.UNAVAILABLE, workflow_run(), FakeApi(**{field: [run]}))

    def test_the_triggering_run_running_again_or_no_longer_green_stops_the_run(self):
        for changes, reason in (({"status": "in_progress", "conclusion": None}, "ci_busy"),
                                ({"conclusion": "failure"}, "ci_not_green"),
                                ({"conclusion": "cancelled"}, "ci_not_green")):
            with self.subTest(changes=changes):
                api = FakeApi(run=ci_run(**changes))
                values = self.select(workflow_run(), api)
                self.assertEqual((values["proceed"], values["reason"]), ("false", reason))
                self.assertFalse(api.read("/deployments"))

    def test_only_a_ci_push_run_on_this_repositorys_main_at_the_source_is_an_event(self):
        for changes in (
            {"head_sha": P3},
            {"event": "pull_request"},
            {"event": "workflow_dispatch"},
            {"head_branch": "feature"},
            {"head_repository": {"full_name": "synthetic-fork/synthetic-repository"}},
            {"head_repository": None},
            {"path": ".github/workflows/other.yml"},
            {"run_number": "501"},
            {"created_at": None},
        ):
            with self.subTest(changes=changes):
                self.assert_refused(private_lane.EVENT_INVALID, workflow_run(), FakeApi(run=ci_run(**changes)))
        # The workflow path may carry the ref it ran from.
        api = FakeApi(run=ci_run(path=".github/workflows/ci.yml@refs/heads/main"))
        self.assertEqual(self.select(workflow_run(), api)["reason"], "ready")

    def test_a_main_dispatch_plans_from_the_released_parent_or_the_calibration_base(self):
        # Unset (new mode) and old alike plan a dispatch on main from the released parent.
        for variable in ("", "old"):
            with self.subTest(variable=variable):
                values = self.select(dispatch(PRIVATE_LANE=variable))
                self.assertEqual((values["proceed"], values["reason"], values["shadow_base"], values["old_release"]),
                                 ("true", "ready", SOURCE, "false"))
        # Calibration, in old mode (new mode refuses it, NewModeSelect): from P1, the old path has released since
        # (SOURCE's release).
        values = self.select(dispatch(PRIVATE_LANE="old", LANE_CALIBRATE_BASE=P1))
        self.assertEqual((values["shadow_base"], values["old_release"]), (P1, "true"))
        api = FakeApi(records=[private_record(3, P3, EARLIER)])
        values = self.select(dispatch(PRIVATE_LANE="old", LANE_CALIBRATE_BASE=P3), api)
        self.assertEqual((values["shadow_base"], values["old_release"]), (P3, "false"))
        # compare_with replaces the released private commit as the lane's Home input; force_home is passed on.
        values = self.select(dispatch(PRIVATE_LANE="old", LANE_COMPARE_WITH=OLDER, LANE_FORCE_HOME="true"))
        self.assertEqual((values["home_revision"], values["force_home"], values["released_private"]),
                         (OLDER, "true", A4))
        # A dispatch on main while a CI push run is in flight waits for it, in either mode.
        for variable in ("", "old"):
            with self.subTest(variable=variable, busy=True):
                api = FakeApi(ci_runs=[listed(3, "queued")])
                self.assertEqual(self.select(dispatch(PRIVATE_LANE=variable), api)["reason"], "ci_busy")
                self.assertFalse(api.read("/actions/runs/"))

    def test_a_dispatch_on_another_ref_is_a_rehearsal_that_never_reads_cis_state(self):
        api = FakeApi(ci_runs=[listed(3, "queued")], ops_runs=[listed(12, "queued", event="workflow_dispatch")])
        values = self.select(dispatch(GITHUB_REF="refs/heads/claude/synthetic"), api)
        self.assertEqual((values["proceed"], values["reason"]), ("true", "rehearsal"))
        # A rehearsal runs new-mode logic, which reads CI's Home deferrals on main; it never reads the triggering run,
        # what is in flight or main's head.
        self.assertFalse(api.read("status="))
        self.assertFalse(api.read(f"/actions/runs/{RUN_ID}?"))
        self.assertFalse(api.read("/git/"))
        self.assertNotIn(f"{BASE}/actions/runs/{RUN_ID}", api.requests)

    def test_malformed_calibration_inputs_are_refused_by_their_format_not_by_ancestry(self):
        # A history in which every value is an ancestor (as `git merge-base` resolves HEAD~1 or main): only the 40-hex
        # check can refuse these, and it does before ancestry is asked.
        for environment in (
            dispatch(LANE_CALIBRATE_BASE="1" * 39),
            dispatch(LANE_CALIBRATE_BASE="A" * 40),
            dispatch(LANE_CALIBRATE_BASE=P1 + "\n"),
            dispatch(LANE_CALIBRATE_BASE="synthetic-ref"),
            dispatch(LANE_CALIBRATE_BASE="HEAD~1"),
            dispatch(LANE_CALIBRATE_BASE="main"),
            dispatch(LANE_COMPARE_WITH="main"),
            dispatch(LANE_COMPARE_WITH="E" * 40),
            dispatch(LANE_COMPARE_WITH="HEAD~1"),
        ):
            with self.subTest(environment=environment):
                api, git = FakeApi(), AnyAncestorGit()
                self.assert_refused(private_lane.INPUT_INVALID, environment, api, git)
                self.assertEqual((api.requests, git.ancestry), ([], []))

    def test_invalid_inputs_are_refused_with_one_fixed_code(self):
        for environment in (
            dispatch(LANE_CALIBRATE_BASE="1" * 39),
            dispatch(LANE_CALIBRATE_BASE="A" * 40),
            dispatch(LANE_CALIBRATE_BASE=P1 + "\n"),
            dispatch(LANE_CALIBRATE_BASE="synthetic-ref"),
            dispatch(LANE_COMPARE_WITH="main"),
            dispatch(LANE_COMPARE_WITH="E" * 40),
            dispatch(LANE_FORCE_HOME="yes"),
            dispatch(LANE_CI_RUN_ID=RUN_ID),
            # Not on the source's history.
            dispatch(LANE_CALIBRATE_BASE=OLDER),
            # The calibration inputs never come with a CI run.
            workflow_run(LANE_CALIBRATE_BASE=P1),
            workflow_run(LANE_COMPARE_WITH=OLDER),
            workflow_run(LANE_FORCE_HOME="true"),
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

    def test_the_revision_is_the_gitlink_of_the_checked_out_source(self):
        self.assertEqual(self.select(workflow_run(), git=FakeGit(gitlinks={SOURCE: OLDER}))["revision"], OLDER)
        self.assert_refused(private_lane.SOURCE_INVALID, workflow_run(), git=FakeGit(head=P3))
        git = FakeGit()
        del git.gitlinks[SOURCE]
        self.assert_refused(private_lane.SOURCE_INVALID, workflow_run(), git=git)

    def test_release_record_failures_keep_their_fixed_codes(self):
        # No release record before the CI run: nothing the shadow could plan from.
        api = FakeApi(records=[private_record(4, SOURCE, LATER)])
        self.assert_refused("PRIVATE_SOURCE_UNRELEASED", workflow_run(), api)
        record = private_record(3, P3, EARLIER)
        del record["created_at"]
        self.assert_refused("PRIVATE_SOURCE_RECORD_INVALID", workflow_run(),
                            FakeApi(records=[private_record(4, SOURCE, LATER), record]))
        failure = private_source.Refused(private_source.UNAVAILABLE)
        self.assert_refused("PRIVATE_SOURCE_UNAVAILABLE", workflow_run(),
                            FakeApi(failures={BASE + "/deployments?environment=private": failure}))
        for prefix in (BASE + "/actions/runs/", BASE + "/git/ref/", BASE + "/actions/workflows/ci.yml/",
                       BASE + "/actions/workflows/private-ops.yml/", BASE + "/deployments?environment=prod"):
            with self.subTest(prefix=prefix):
                self.assert_refused(private_lane.UNAVAILABLE, workflow_run(), FakeApi(failures={prefix: failure}))

    def test_the_record_listing_is_read_once_for_both_points_in_time(self):
        api = FakeApi()
        self.select(workflow_run(), api)
        self.assertEqual(api.requests.count(BASE + "/deployments?environment=private&per_page=100"), 1)

    def test_the_freeze_is_reported_and_does_not_stop_the_shadow(self):
        saturday = datetime.datetime(2026, 12, 5, 17, 0, tzinfo=LOS_ANGELES).astimezone(datetime.UTC)
        values = self.select(workflow_run(), now=saturday)
        self.assertEqual((values["freeze"], values["proceed"], values["reason"]), ("true", "true", "ready"))


class Mode(unittest.TestCase):
    def test_the_variable_is_old_or_new_and_unset_is_the_default(self):
        self.assertEqual(private_lane.mode(""), private_lane.DEFAULT_MODE)
        self.assertEqual(private_lane.mode(""), "new")
        self.assertEqual(private_lane.mode("old"), "old")
        self.assertEqual(private_lane.mode("new"), "new")
        for value in ("OLD", "New", " old", "new\n", "shadow", "true", "false", "0", "old,new", "sha"):
            with self.subTest(value=value), self.assertRaises(Refused) as caught:
                private_lane.mode(value)
            self.assertEqual(str(caught.exception), private_lane.MODE_INVALID)


class NewModeSelect(unittest.TestCase):
    """The mode a run takes and what select proceeds with in new mode."""

    def select(self, environment, api=None, git=None, now=NOW):
        return private_lane.select(environment, api or FakeApi(), git or FakeGit(), now)

    def assert_refused(self, code, environment, api=None, git=None):
        with self.assertRaises((Refused, private_source.Refused)) as caught:
            self.select(environment, api, git)
        self.assertEqual(str(caught.exception), code)

    def new_run(self, **changes):
        """A new-mode CI run: its marker succeeded."""
        return FakeApi(jobs={int(RUN_ID): NEW_JOBS}, **changes)

    def test_a_ci_triggered_run_takes_the_mode_of_the_triggering_runs_marker(self):
        for jobs, expected in (
            (NEW_JOBS, "new"),
            (OLD_JOBS, "old"),
            ([job("Changes"), job(private_lane.MARKER, "failure")], "old"),
            ([job("Changes"), job(private_lane.MARKER, "cancelled")], "old"),
            ([job("Changes"), job(private_lane.MARKER, None)], "old"),
            ([], "old"),
            # A similar name is not the marker.
            ([job(private_lane.MARKER + " (copy)"), job("private release in the private lane")], "old"),
        ):
            with self.subTest(jobs=jobs):
                api = FakeApi(jobs={int(RUN_ID): jobs})
                values = self.select(workflow_run(), api)
                self.assertEqual(values["mode"], expected)
                self.assertIn(f"{BASE}/actions/runs/{RUN_ID}/jobs?filter=latest&per_page=100&page=1", api.requests)

    def test_the_marker_is_found_on_any_page_and_a_run_with_too_many_jobs_fails_closed(self):
        filler = [job(f"Bazel (shard {index})") for index in range(100)]
        self.assertEqual(self.select(workflow_run(), FakeApi(jobs={int(RUN_ID): filler + NEW_JOBS}))["mode"], "new")
        self.assertEqual(self.select(workflow_run(), FakeApi(jobs={int(RUN_ID): filler * 2}))["mode"], "old")
        too_many = [job(f"Bazel (shard {index})") for index in range(500)] + NEW_JOBS
        self.assert_refused(private_lane.UNAVAILABLE, workflow_run(), FakeApi(jobs={int(RUN_ID): too_many}))
        # A listing that is not one, or a job without a name, is unreadable.
        for listing in ({"message": "synthetic"}, [{"name": None, "conclusion": "success"}], ["synthetic"]):
            with self.subTest(listing=listing):
                self.assert_refused(private_lane.UNAVAILABLE, workflow_run(), FakeApi(jobs={int(RUN_ID): listing}))

    def test_a_switch_in_flight_follows_what_ci_did_not_the_variable(self):
        # The owner set new after CI ran in old mode: CI released, so the lane stays in shadow.
        values = self.select(workflow_run(PRIVATE_LANE="new"), FakeApi())
        self.assertEqual(values["mode"], "old")
        # The owner set old after CI ran in new mode: CI left the release to the lane, which still releases it.
        values = self.select(workflow_run(PRIVATE_LANE="old"), self.new_run())
        self.assertEqual(values["mode"], "new")
        # An invalid variable is not read by a CI-triggered run.
        self.assertEqual(self.select(workflow_run(PRIVATE_LANE="bogus"), self.new_run())["mode"], "new")

    def test_a_dispatch_and_the_daily_run_on_main_read_the_variable(self):
        for event in (dispatch, schedule):
            for variable, expected in (("", "new"), ("old", "old"), ("new", "new")):
                with self.subTest(event=event.__name__, variable=variable):
                    values = self.select(event(PRIVATE_LANE=variable))
                    self.assertEqual(values["mode"], expected)
            with self.subTest(event=event.__name__, variable="unset"):
                # Unset (no value at all) is the default, new.
                self.assertEqual(self.select(event())["mode"], "new")
            with self.subTest(event=event.__name__, variable="invalid"):
                api = FakeApi()
                self.assert_refused(private_lane.MODE_INVALID, event(PRIVATE_LANE="NEW"), api)
                self.assertEqual(api.requests, [])

    def test_the_daily_run_in_old_mode_only_logs_that_it_has_nothing_to_do(self):
        api = FakeApi()
        values = self.select(schedule(PRIVATE_LANE="old"), api)
        self.assertEqual((values["mode"], values["proceed"], values["reason"]), ("old", "false", "old_mode_schedule"))
        self.assertEqual(api.requests, [])
        self.assertEqual(values["shadow_base"], "")
        # In new mode (also the default, unset) it is a backstop that proceeds like a dispatch on main.
        values = self.select(schedule(PRIVATE_LANE="new"))
        self.assertEqual((values["mode"], values["proceed"], values["reason"]), ("new", "true", "ready"))
        for environment in (schedule(), schedule(PRIVATE_LANE="")):
            with self.subTest(variable=environment.get("PRIVATE_LANE")):
                values = self.select(environment)
                self.assertEqual((values["mode"], values["proceed"], values["reason"]), ("new", "true", "ready"))
        values = self.select(schedule(PRIVATE_LANE="new"), FakeApi(main=NEWER))
        self.assertEqual(values["reason"], "superseded")
        values = self.select(schedule(PRIVATE_LANE="new"), FakeApi(ci_runs=[listed(3, "in_progress")]))
        self.assertEqual((values["proceed"], values["reason"]), ("false", "ci_busy"))
        # It has no inputs and runs on the default branch only.
        for environment in (schedule(LANE_FORCE_HOME="true"), schedule(LANE_FORCE_HOME="false"),
                            schedule(LANE_CALIBRATE_BASE=P1), schedule(LANE_COMPARE_WITH=OLDER),
                            schedule(LANE_CI_RUN_ID=RUN_ID), schedule(GITHUB_REF="refs/heads/claude/synthetic")):
            with self.subTest(environment=environment):
                api = FakeApi()
                self.assert_refused(private_lane.INPUT_INVALID, environment, api)
                self.assertEqual(api.requests, [])

    def test_calibration_inputs_belong_to_the_shadow_and_rehearsals(self):
        for changes in ({"LANE_CALIBRATE_BASE": P1}, {"LANE_COMPARE_WITH": OLDER},
                        {"LANE_CALIBRATE_BASE": P1, "LANE_COMPARE_WITH": OLDER, "LANE_FORCE_HOME": "true"}):
            with self.subTest(changes=changes):
                api = FakeApi()
                self.assert_refused(private_lane.SHADOW_ONLY, dispatch(PRIVATE_LANE="new", **changes), api)
                self.assertEqual(api.requests, [])
                # Unset is new mode, which refuses them the same way.
                api = FakeApi()
                self.assert_refused(private_lane.SHADOW_ONLY, dispatch(**changes), api)
                self.assertEqual(api.requests, [])
                # Old mode calibrates with them; a rehearsal uses them whatever the variable says.
                self.assertEqual(self.select(dispatch(PRIVATE_LANE="old", **changes))["mode"], "old")
                values = self.select(dispatch(PRIVATE_LANE="new", GITHUB_REF="refs/heads/claude/synthetic", **changes))
                self.assertEqual((values["mode"], values["reason"]), ("new", "rehearsal"))
        # force_home is not a calibration: a new-mode dispatch on main may force Home's redeploy.
        values = self.select(dispatch(PRIVATE_LANE="new", LANE_FORCE_HOME="true"))
        self.assertEqual((values["mode"], values["proceed"], values["force_home"]), ("new", "true", "true"))

    def test_a_rehearsal_is_new_mode_logic_whatever_the_variable(self):
        for variable in ("", "old", "new", "bogus"):
            with self.subTest(variable=variable):
                values = self.select(dispatch(PRIVATE_LANE=variable, GITHUB_REF="refs/heads/claude/synthetic"))
                self.assertEqual((values["mode"], values["proceed"], values["reason"]), ("new", "true", "rehearsal"))
        values = self.select(dispatch(GITHUB_REF="refs/heads/claude/synthetic", LANE_COMPARE_WITH=OLDER,
                                      LANE_CALIBRATE_BASE=P1))
        self.assertEqual((values["home_revision"], values["shadow_base"], values["old_release"]), (OLDER, P1, "false"))

    def test_new_mode_works_from_what_is_released_now(self):
        # CI ran in new mode and released nothing; the newest release is P3's, before and after the run.
        api = self.new_run(records=[private_record(3, P3, EARLIER)], receipts=[receipt(40, A3, EARLIER)])
        values = self.select(workflow_run(), api)
        self.assertEqual(values, {
            "mode": "new",
            "proceed": "true",
            "reason": "ready",
            "freeze": "false",
            "attempt": "1",
            "force_home": "false",
            "revision": A4,
            "released_parent": P3,
            "released_private": A3,
            # The plan runs from the released parent itself, not from a release before the CI run.
            "shadow_base": P3,
            "old_release": "false",
            "home_before": A3,
            "home_after": A3,
            "home_revision": A3,
            "old_home": "false",
            "home_owed": "false",
        })
        # A release record created after the CI run started (another lane run's) is the released source now.
        values = self.select(workflow_run(), self.new_run())
        self.assertEqual((values["shadow_base"], values["released_private"], values["home_before"]), (SOURCE, A4, A4))
        # Busy, superseded and the freeze are select's as in old mode; admit decides what they mean for a release.
        values = self.select(workflow_run(), self.new_run(ops_runs=[listed(12, "queued", event="workflow_dispatch")]))
        self.assertEqual((values["proceed"], values["reason"]), ("true", "private_busy"))
        self.assertEqual(self.select(workflow_run(), self.new_run(main=NEWER))["reason"], "superseded")

    def owed(self, history, jobs=None, receipts=None, git=None):
        api = FakeApi(jobs={int(RUN_ID): NEW_JOBS, **(jobs or {})}, history=history,
                      receipts=receipts if receipts is not None else [receipt(41, A4, LATER), receipt(40, A3, EARLIER)])
        return self.select(workflow_run(), api, git)["home_owed"], api

    def test_home_is_owed_when_a_ci_run_after_its_receipt_deferred_it(self):
        deferred = [job("Changes"), job(private_lane.HOME_MARKER)]
        not_deferred = [job("Changes"), job(private_lane.HOME_MARKER, "skipped")]
        cancelled = [job("Changes"), job(private_lane.HOME_MARKER, "cancelled")]
        # Home's receipt is P3's (receipt() records the public commit P3).
        for history, jobs, expected in (
            # In range (P3, SOURCE]: the triggering run, and a run of a commit between.
            ([history_run(int(RUN_ID), SOURCE), history_run(6990, P3)], {int(RUN_ID): NEW_JOBS + deferred}, "true"),
            ([history_run(int(RUN_ID), SOURCE), history_run(6995, P3, event="workflow_dispatch"),
              history_run(6990, P3)], {}, "false"),
            # A dispatch of all on a commit in range that deferred Home.
            ([history_run(int(RUN_ID), SOURCE), history_run(6996, SOURCE, event="workflow_dispatch"),
              history_run(6990, P3)], {6996: deferred}, "true"),
            # Out of range: the receipt's own commit and older ones were deployed or are behind Home already.
            ([history_run(int(RUN_ID), SOURCE), history_run(6990, P3), history_run(6980, P2)],
             {6990: deferred, 6980: deferred}, "false"),
            # A dispatch on an older commit listed first does not end the search; the push run of P3 does.
            ([history_run(6999, P1, event="workflow_dispatch"), history_run(int(RUN_ID), SOURCE),
              history_run(6990, P3)], {int(RUN_ID): NEW_JOBS + deferred, 6999: deferred}, "true"),
            # A cancelled or skipped marker is no deferral.
            ([history_run(int(RUN_ID), SOURCE), history_run(6990, P3)], {int(RUN_ID): NEW_JOBS + cancelled}, "false"),
            ([history_run(int(RUN_ID), SOURCE), history_run(6990, P3)], {int(RUN_ID): NEW_JOBS + not_deferred},
             "false"),
            # Not found: the newest runs never reach the receipt's commit.
            ([history_run(int(RUN_ID), SOURCE)], {}, "true"),
            ([history_run(7000 - index, SOURCE, event="workflow_dispatch") for index in range(30)]
             + [history_run(6900, P3)], {}, "true"),
            ([], {}, "true"),
        ):
            with self.subTest(history=[(run["id"], run["head_sha"][:1], run["event"]) for run in history]):
                self.assertEqual(self.owed(history, jobs)[0], expected)

    def test_a_deferral_for_a_commit_after_the_run_is_not_owed_to_it(self):
        """The upper end of (receipt, sha]: a CI run of a later main commit (main moved on, or a rehearsal branch
        behind main) deferred Home for that commit, not for this run's."""
        deferred = [job("Changes"), job(private_lane.HOME_MARKER)]
        history = [history_run(7100, SOURCE), history_run(7000, P3), history_run(6990, P2)]
        receipts = [receipt(41, A2, LATER, sha=P2)]
        self.assertFalse(private_lane.home_owed(FakeApi(jobs={7100: deferred}, history=history), REPOSITORY,
                                                FakeGit(head=P3), P3, P2))
        # A rehearsal of a branch at P3, behind main's deferring run at SOURCE.
        rehearsal = dispatch(GITHUB_REF="refs/heads/claude/synthetic", GITHUB_SHA=P3)
        api = FakeApi(jobs={7100: deferred}, history=history, receipts=receipts)
        self.assertEqual(self.select(rehearsal, api, FakeGit(head=P3))["home_owed"], "false")
        self.assertTrue(api.read("ci.yml/runs?branch=main&per_page=30"))
        # The same deferral on the run's own history is owed.
        self.assertTrue(private_lane.home_owed(FakeApi(jobs={7100: deferred}, history=history), REPOSITORY,
                                               FakeGit(), SOURCE, P2))
        api = FakeApi(jobs={7100: deferred}, history=history, receipts=receipts)
        self.assertEqual(self.select(dispatch(GITHUB_REF="refs/heads/claude/synthetic"), api)["home_owed"], "true")

    def test_a_calibration_rehearsal_measures_the_digest_and_is_never_owed(self):
        """compare_with calibrates the digest comparison, so a rehearsal given one never counts Home as owed, even on
        a branch that does not hold Home's receipt commit or with a deferral in range, and never reads the history."""
        deferred = [job("Changes"), job(private_lane.HOME_MARKER)]
        rehearsal = dispatch(GITHUB_REF="refs/heads/claude/synthetic", LANE_COMPARE_WITH=OLDER)
        for receipts, history, jobs in (
            # Home's receipt is on a main commit the branch does not hold.
            ([receipt(41, A4, LATER, sha=NEWER)], [history_run(7100, NEWER)], {}),
            # A run in range deferred Home.
            ([receipt(40, A3, EARLIER)], [history_run(int(RUN_ID), SOURCE), history_run(6990, P3)],
             {int(RUN_ID): NEW_JOBS + deferred}),
            # No receipt at all, or none the newest runs reach.
            ([], [], {}),
            ([receipt(40, A3, EARLIER)], [history_run(int(RUN_ID), SOURCE)], {}),
        ):
            with self.subTest(receipts=receipts, history=history):
                api = FakeApi(jobs=jobs, history=history, receipts=receipts)
                values = self.select(rehearsal, api)
                self.assertEqual((values["reason"], values["home_owed"], values["home_revision"]),
                                 ("rehearsal", "false", OLDER))
                self.assertFalse(api.read("ci.yml/runs?branch=main&per_page=30"))
                self.assertFalse(api.read("/jobs?"))
                # Without compare_with the same rehearsal applies the rule as main would.
                api = FakeApi(jobs=jobs, history=history, receipts=receipts)
                self.assertEqual(self.select(dispatch(GITHUB_REF="refs/heads/claude/synthetic"), api)["home_owed"],
                                 "true")

    def test_home_without_a_receipt_on_the_history_is_owed(self):
        history = [history_run(int(RUN_ID), SOURCE), history_run(6990, P3)]
        for receipts in ([], [receipt(41, A4, LATER, sha=OLDER)], [receipt(41, A4, LATER, sha=NEWER)]):
            with self.subTest(receipts=receipts):
                owed, api = self.owed(history, receipts=receipts)
                self.assertEqual(owed, "true")
                self.assertFalse(api.read("ci.yml/runs?branch=main&per_page=30"))
        # Home released from the source itself owes nothing, whatever deferred before it.
        owed, _ = self.owed(history, {int(RUN_ID): NEW_JOBS + [job(private_lane.HOME_MARKER)]},
                            receipts=[receipt(41, A4, LATER, sha=SOURCE)])
        self.assertEqual(owed, "false")

    def test_an_unreadable_run_history_fails_closed(self):
        for run in ({"id": "7001", "head_sha": SOURCE, "event": "push"}, {"id": 7001, "head_sha": "main", "event": "push"},
                    {"id": 7001, "head_sha": SOURCE, "event": None}, "synthetic"):
            with self.subTest(run=run):
                with self.assertRaises(Refused) as caught:
                    self.owed([run])
                self.assertEqual(str(caught.exception), private_lane.UNAVAILABLE)
        failure = private_source.Refused(private_source.UNAVAILABLE)
        api = FakeApi(jobs={int(RUN_ID): NEW_JOBS}, failures={BASE + "/actions/workflows/ci.yml/runs?branch=": failure})
        with self.assertRaises(Refused):
            self.select(workflow_run(), api)
        # Old mode never reads it.
        api = FakeApi(failures={BASE + "/actions/workflows/ci.yml/runs?branch=main&per_page=30": failure})
        self.assertEqual(self.select(workflow_run(), api)["home_owed"], "false")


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
        self.assertEqual(private_lane.lane_revision("new", "success", A4, A3), A4)
        self.assertEqual(private_lane.lane_revision("new", "skipped", A4, A3), A3)
        # In old mode the lane never releases; R is the shadow's (the released one, or compare_with).
        self.assertEqual(private_lane.lane_revision("old", "skipped", A4, OLDER), OLDER)
        for arguments in (("old", "success", A4, A3), ("new", "failure", A4, A3), ("new", "cancelled", A4, A3),
                          ("new", "", A4, A3), ("shadow", "skipped", A4, A3), ("new", "success", "", A3),
                          ("new", "success", "main", A3)):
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
                    status = private_lane.main([operation, "--github-output", str(output)],
                                               environment={**environment, "RUNNER_TEMP": directory})
                results.append((status, stdout.getvalue(), output.read_text()))
            return results

    def test_a_release_this_run_made_is_compared_with_homes_inputs_and_redeploys_them_when_they_differ(self):
        # The run released the gitlink A4; Home still runs A3 and no CI run deferred it: the digest decides.
        environment = {"LANE_MODE": "new", "LANE_RELEASE_RESULT": "success", "LANE_GITLINK": A4,
                       "LANE_HOME_REVISION": A3, "LANE_HOME_BEFORE": A3, "LANE_HOME_OWED": "false",
                       "LANE_FORCE_HOME": "false"}
        plan, compare = self.run_home(environment, {"r": b"new-policy", "h": b"old-policy"})
        self.assertEqual(plan, (0, "", f"compare=true\nrevision={A4}\n"))
        self.assertEqual(compare, (0, "PRIVATE_LANE_HOME redeploy=true reason=digest\n",
                                   "redeploy=true\nreason=digest\n"))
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
        # A calibration rehearsal: R is compare_with, Home's own private commit differs and nothing is owed, so the
        # home job compares both sets of inputs and names the digest (the rehearsal's expected answer).
        rehearsal = {**environment, "LANE_RELEASE_RESULT": "skipped", "LANE_HOME_REVISION": OLDER,
                     "LANE_HOME_BEFORE": A3}
        plan, compare = self.run_home(rehearsal, {"r": b"older-policy", "h": b"policy"})
        self.assertEqual(plan, (0, "", f"compare=true\nrevision={OLDER}\n"))
        self.assertEqual(compare, (0, "PRIVATE_LANE_HOME redeploy=true reason=digest\n",
                                   "redeploy=true\nreason=digest\n"))
        for changes in ({"LANE_MODE": ""}, {"LANE_RELEASE_RESULT": "failure"}, {"LANE_HOME_OWED": ""},
                        {"LANE_MODE": "old"}):
            with self.subTest(changes=changes):
                plan, _ = self.run_home({**environment, **changes}, {})
                self.assertEqual(plan[0], 1)
                self.assertRegex(plan[1], r"^::error::PRIVATE_LANE_(HOME|INPUT)_INVALID\n$")


def shadow(**changes):
    """A CI run that released a pin changing Home's private inputs, which the old path redeployed."""
    value = {
        "event": "workflow_run",
        "sha": SOURCE,
        "plan_result": "success",
        "release_required": "true",
        "shadow_base": P3,
        "home_result": "success",
        "redeploy": "true",
        "old_release": "true",
        "old_home": "true",
        "force_home": "false",
        "home_before": A3,
        "home_after": A4,
        "home_revision": A4,
    }
    value.update(changes)
    return value


class Report(unittest.TestCase):
    def line(self, **changes):
        return private_lane.report(shadow(**changes))

    def test_the_report_table(self):
        nothing = {"plan_result": "skipped", "release_required": "", "shadow_base": SOURCE, "redeploy": "false",
                   "old_release": "false", "old_home": "false", "home_after": A3, "home_revision": A3}
        for changes, fields in (
            # A policy-changing pin that the old path released and redeployed Home for.
            ({}, "old_release=true lane_release=true old_home=true lane_home=true truth_home=true agree=true"),
            # Nothing released: the plan is skipped from the source itself and Home runs what it ran.
            (nothing, "old_release=false lane_release=false old_home=false lane_home=false truth_home=false agree=true"),
            # A pin that keeps Home's private inputs: Home redeployed on the old path, the lane would not.
            ({"redeploy": "false"},
             "old_release=true lane_release=true old_home=true lane_home=false truth_home=false agree=true"),
            # The lane would release where the old path did not, and the reverse.
            ({"old_release": "false"},
             "old_release=false lane_release=true old_home=true lane_home=true truth_home=true agree=false"),
            ({"release_required": "false"},
             "old_release=true lane_release=false old_home=true lane_home=true truth_home=true agree=false"),
            # Home's inputs really changed (it had recorded none) but the lane would not redeploy it.
            ({"home_before": "", "redeploy": "false"},
             "old_release=true lane_release=true old_home=true lane_home=false truth_home=true agree=false"),
            # A Home without a recorded private commit that now has one changed.
            ({"home_before": ""},
             "old_release=true lane_release=true old_home=true lane_home=true truth_home=true agree=true"),
            # A receipt after the run that names neither commit cannot be judged here.
            ({"home_after": OLDER},
             "old_release=true lane_release=true old_home=true lane_home=true truth_home=unknown agree=false"),
            # Redeploying Home where nothing changed is harmless, so it agrees.
            ({"home_after": A3, "old_home": "false"},
             "old_release=true lane_release=true old_home=false lane_home=true truth_home=false agree=true"),
        ):
            with self.subTest(changes=changes):
                line, agree = self.line(**changes)
                self.assertEqual(line, "PRIVATE_LANE_SHADOW " + fields)
                self.assertEqual(agree, fields.endswith("agree=true"))

    def test_a_dispatch_has_no_ci_run_to_compare_homes_receipts_over(self):
        line, agree = self.line(event="workflow_dispatch", old_release="true", old_home="false", home_after=A3,
                                home_revision=OLDER)
        self.assertEqual(line, "PRIVATE_LANE_SHADOW old_release=true lane_release=true old_home=false lane_home=true "
                               "truth_home=false agree=true")
        self.assertTrue(agree)
        # force_home redeploys whatever the digests say, so its answer is no evidence about the receipt after a run.
        line, agree = self.line(force_home="true")
        self.assertIn("truth_home=unknown agree=false", line)

    def test_an_unfinished_plan_or_comparison_is_incomplete(self):
        for changes in (
            {"plan_result": "failure"},
            {"plan_result": "cancelled"},
            {"plan_result": "skipped"},
            {"plan_result": "skipped", "shadow_base": SOURCE, "sha": ""},
            {"plan_result": "success", "release_required": ""},
            {"home_result": "failure"},
            {"home_result": "skipped"},
            {"redeploy": ""},
            {"old_release": ""},
            {"force_home": ""},
            {"home_before": "synthetic"},
        ):
            with self.subTest(changes=changes), self.assertRaises(Refused) as caught:
                self.line(**changes)
            self.assertEqual(str(caught.exception), private_lane.SHADOW_INCOMPLETE)


def admission(**changes):
    """The admit step's environment on main after a plan that selected a release."""
    value = {
        "GITHUB_REPOSITORY": REPOSITORY,
        "GITHUB_SHA": SOURCE,
        "GITHUB_REF": "refs/heads/main",
        "GITHUB_RUN_ATTEMPT": "1",
        "LANE_PLAN_RESULT": "success",
        "LANE_RELEASE_REQUIRED": "true",
        "LANE_SHADOW_BASE": P3,
    }
    value.update(changes)
    return value


class Admit(unittest.TestCase):
    def admit(self, environment=None, api=None, now=NOW):
        return private_lane.admit(environment or admission(), api or FakeApi(), now)

    def answer(self, *arguments, **options):
        values = self.admit(*arguments, **options)
        return values["go"], values["reason"]

    def test_a_release_goes_when_main_is_at_the_commit_ci_is_green_and_nothing_else_holds_the_lock(self):
        api = FakeApi()
        self.assertEqual(self.admit(api=api), {"go": "true", "reason": "ready", "attempt": "1",
                                               "release_required": "true"})
        for status in private_lane.ACTIVE:
            self.assertIn(f"{BASE}/actions/workflows/ci.yml/runs?branch=main&status={status}&per_page=100",
                          api.requests)
            self.assertIn(f"{BASE}/actions/workflows/private-ops.yml/runs?status={status}&per_page=100", api.requests)
        # The attempt admit decided in, which the release and Home deploy compare with their own.
        self.assertEqual(self.admit(admission(GITHUB_RUN_ATTEMPT="2"))["attempt"], "2")

    def test_main_moved_on_is_superseded(self):
        api = FakeApi(main=NEWER)
        self.assertEqual(self.answer(api=api), ("false", "superseded"))
        self.assertFalse(api.read("status="))
        self.assertFalse(api.read("private-ops.yml"))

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
            with self.subTest(green=[(run["id"], run["event"], run["head_branch"], run["conclusion"]) for run in green]):
                self.assertEqual(self.answer(api=FakeApi(green=green)), expected)
        self.assert_refused(private_lane.UNAVAILABLE, api=FakeApi(green=[ci_run(id="7001")]))

    def test_a_needed_release_is_deferred_while_anything_else_is_at_the_private_release_lock(self):
        for status in private_lane.ACTIVE:
            for api in (
                FakeApi(ci_runs=[listed(RUN_NUMBER + 1, status)]),
                FakeApi(ci_runs=[listed(RUN_NUMBER - 1, status, event="workflow_dispatch")]),
                # Even the triggering run, running again.
                FakeApi(ci_runs=[listed(RUN_NUMBER, status, identifier=int(RUN_ID))]),
                FakeApi(ops_runs=[listed(12, status, event="workflow_dispatch")]),
            ):
                with self.subTest(status=status, ci=api.ci_runs, ops=api.ops_runs):
                    self.assertEqual(self.answer(api=api), ("false", "busy"))
                    # Without a release nothing takes the lock: Home goes ahead.
                    environment = admission(LANE_RELEASE_REQUIRED="false")
                    self.assertEqual(self.answer(environment, api=api), ("true", "ready"))

    def test_a_needed_release_is_admitted_during_the_weekly_freeze(self):
        for moment in (
            datetime.datetime(2026, 12, 5, 15, 59, tzinfo=LOS_ANGELES),
            datetime.datetime(2026, 12, 5, 16, 0, tzinfo=LOS_ANGELES),
            datetime.datetime(2026, 12, 6, 5, 59, tzinfo=LOS_ANGELES),
            datetime.datetime(2026, 12, 6, 6, 0, tzinfo=LOS_ANGELES),
            datetime.datetime(2026, 7, 11, 16, 0, tzinfo=LOS_ANGELES),
            datetime.datetime(2026, 7, 12, 6, 0, tzinfo=LOS_ANGELES),
        ):
            with self.subTest(moment=moment):
                api = FakeApi()
                self.assertEqual(self.answer(api=api, now=moment.astimezone(datetime.UTC)), ("true", "ready"))
                self.assertEqual(self.answer(admission(LANE_RELEASE_REQUIRED="false"), FakeApi(),
                                             now=moment.astimezone(datetime.UTC)), ("true", "ready"))
        # During the former freeze window, an active release lock still defers as busy.
        saturday = datetime.datetime(2026, 12, 5, 17, 0, tzinfo=LOS_ANGELES).astimezone(datetime.UTC)
        self.assertEqual(self.answer(api=FakeApi(ops_runs=[listed(12, "queued")]), now=saturday), ("false", "busy"))

    def test_a_plan_skipped_from_the_source_itself_needs_no_release(self):
        environment = admission(LANE_PLAN_RESULT="skipped", LANE_RELEASE_REQUIRED="", LANE_SHADOW_BASE=SOURCE)
        values = self.admit(environment, FakeApi(ops_runs=[listed(12, "queued")]))
        self.assertEqual((values["go"], values["release_required"]), ("true", "false"))

    def assert_refused(self, code, environment=None, api=None):
        with self.assertRaises(Refused) as caught:
            self.admit(environment, api)
        self.assertEqual(str(caught.exception), code)

    def test_an_unfinished_plan_or_an_invalid_run_is_refused(self):
        for changes in ({"LANE_PLAN_RESULT": "failure"}, {"LANE_PLAN_RESULT": "cancelled"},
                        {"LANE_PLAN_RESULT": "skipped"}, {"LANE_RELEASE_REQUIRED": ""},
                        {"LANE_RELEASE_REQUIRED": "yes"}, {"GITHUB_SHA": "main"}, {"GITHUB_RUN_ATTEMPT": "0"},
                        {"GITHUB_REF": "refs/tags/v1"}, {"GITHUB_REF": "refs/heads/a b"},
                        {"GITHUB_REPOSITORY": "synthetic owner/repository"}):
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
        self.assertEqual(self.answer(environment, FakeApi(green=[ci_run(head_branch=branch)],
                                                          ops_runs=[listed(12, "queued")])), ("false", "busy"))


def settlement(**changes):
    """A new-mode run on main that released the gitlink and redeployed Home for it."""
    value = {
        "mode": "new",
        "reason": "ready",
        "sha": SOURCE,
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
    NOTHING = {"release_required": "false", "release_result": "skipped", "home_used": A3, "redeploy": "false",
               "home_reason": "current", "artifact_result": "skipped", "deploy_result": "skipped"}

    def test_the_settle_table(self):
        for changes, line in (
            ({}, "PRIVATE_LANE_SETTLED release=true redeploy=true home=digest"),
            # A release that leaves Home's inputs as they were.
            ({"redeploy": "false", "home_reason": "current", "artifact_result": "skipped", "deploy_result": "skipped"},
             "PRIVATE_LANE_SETTLED release=true redeploy=false home=current"),
            # Nothing to release: Home compared with the released commit, current.
            (self.NOTHING, "PRIVATE_LANE_SETTLED release=false redeploy=false home=current"),
            # The plan skipped from the source itself.
            ({**self.NOTHING, "plan_result": "skipped", "release_required": "", "shadow_base": SOURCE},
             "PRIVATE_LANE_SETTLED release=false redeploy=false home=current"),
            # No release, Home owed a deferred deploy or forced.
            ({**self.NOTHING, "redeploy": "true", "home_reason": "owed", "artifact_result": "success",
              "deploy_result": "success"}, "PRIVATE_LANE_SETTLED release=false redeploy=true home=owed"),
            ({**self.NOTHING, "redeploy": "true", "home_reason": "force_home", "artifact_result": "success",
              "deploy_result": "success"}, "PRIVATE_LANE_SETTLED release=false redeploy=true home=force_home"),
        ):
            with self.subTest(changes=changes):
                self.assertEqual(private_lane.settle(settlement(**changes)), line)

    def test_anything_short_of_that_is_not_settled(self):
        for changes in (
            {"mode": "old"},
            {"mode": ""},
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
        self.assertEqual(private_lane.settle(settlement(**rehearsal)),
                         "PRIVATE_LANE_REHEARSED go=true release=true redeploy=true home=digest")
        # Admit may refuse in a rehearsal; it only has to have answered.
        self.assertEqual(private_lane.settle(settlement(**rehearsal, admit_go="false")),
                         "PRIVATE_LANE_REHEARSED go=false release=true redeploy=true home=digest")
        self.assertEqual(private_lane.settle(settlement(**{**rehearsal, **self.NOTHING, "release_required": "true"})),
                         "PRIVATE_LANE_REHEARSED go=true release=true redeploy=false home=current")
        for changes in ({"release_result": "success", "home_used": A4}, {"deploy_result": "success"},
                        {"admit_result": "failure"}, {"artifact_result": "skipped"}, {"home_result": "failure"}):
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
                status = private_lane.main([operation, "--github-output", str(output)], environment=environment,
                                           **options)
            return status, stdout.getvalue(), output.read_text()

    def test_select_writes_its_outputs_and_logs_only_the_decision(self):
        status, stdout, output = self.run_main("select", workflow_run(), api=FakeApi(), git=FakeGit(), now=NOW)
        self.assertEqual(status, 0)
        self.assertEqual(stdout, f"PRIVATE_LANE_SELECT mode=old proceed=true reason=ready freeze=false revision={A4} "
                                 f"shadow_base={P3}\n")
        self.assertEqual(dict(line.split("=", 1) for line in output.splitlines()),
                         self.select_outputs())

    def select_outputs(self):
        return private_lane.select(workflow_run(), FakeApi(), FakeGit(), NOW)

    def test_failures_print_one_fixed_code_and_no_detail(self):
        failure = RuntimeError("synthetic-private-detail")
        for environment, api, code in (
            (dispatch(LANE_CALIBRATE_BASE="synthetic-private-ref"), FakeApi(), "PRIVATE_LANE_INPUT_INVALID"),
            (workflow_run(), FakeApi(failures={BASE + "/actions/runs/": failure}), "PRIVATE_LANE_UNAVAILABLE"),
            (workflow_run(), FakeApi(run=ci_run(head_sha=P3)), "PRIVATE_LANE_EVENT_INVALID"),
            (workflow_run(), FakeApi(records=[]), "PRIVATE_SOURCE_UNRELEASED"),
        ):
            with self.subTest(code=code):
                status, stdout, output = self.run_main("select", environment, api=api, git=FakeGit(), now=NOW)
                self.assertEqual((status, stdout, output), (1, f"::error::{code}\n", ""))

    def test_home_steps_write_only_their_boolean(self):
        # The plan also hands the private commit it compares (R) to the catalogue step; the comparison its reason.
        environment = {"LANE_HOME_REVISION": A4, "LANE_HOME_BEFORE": A3, "LANE_FORCE_HOME": "false",
                       "LANE_MODE": "old", "LANE_RELEASE_RESULT": "skipped", "LANE_GITLINK": A4,
                       "LANE_HOME_OWED": "false", "RUNNER_TEMP": "/nonexistent"}
        self.assertEqual(self.run_main("home-plan", environment), (0, "", f"compare=true\nrevision={A4}\n"))
        self.assertEqual(self.run_main("home-plan", {**environment, "LANE_HOME_BEFORE": A4}),
                         (0, "", f"compare=false\nrevision={A4}\n"))
        self.assertEqual(self.run_main("home-compare", {**environment, "LANE_HOME_BEFORE": ""}),
                         (0, "PRIVATE_LANE_HOME redeploy=true reason=digest\n", "redeploy=true\nreason=digest\n"))
        self.assertEqual(self.run_main("home-compare", environment),
                         (1, "::error::PRIVATE_LANE_HOME_INVALID\n", ""))
        self.assertEqual(self.run_main("home-plan", {**environment, "LANE_FORCE_HOME": "1"}),
                         (1, "::error::PRIVATE_LANE_INPUT_INVALID\n", ""))

    def report_environment(self, **changes):
        values = shadow(**changes)
        return {
            "GITHUB_EVENT_NAME": values["event"],
            "GITHUB_SHA": values["sha"],
            "LANE_PLAN_RESULT": values["plan_result"],
            "LANE_RELEASE_REQUIRED": values["release_required"],
            "LANE_SHADOW_BASE": values["shadow_base"],
            "LANE_HOME_RESULT": values["home_result"],
            "LANE_REDEPLOY": values["redeploy"],
            "LANE_OLD_RELEASE": values["old_release"],
            "LANE_OLD_HOME": values["old_home"],
            "LANE_FORCE_HOME": values["force_home"],
            "LANE_HOME_BEFORE": values["home_before"],
            "LANE_HOME_AFTER": values["home_after"],
            "LANE_HOME_REVISION": values["home_revision"],
        }

    def test_the_report_is_a_notice_or_a_warning_and_never_fails_on_a_disagreement(self):
        status, stdout, output = self.run_main("report", self.report_environment())
        self.assertEqual((status, output), (0, ""))
        self.assertEqual(stdout, "::notice::PRIVATE_LANE_SHADOW old_release=true lane_release=true old_home=true "
                                 "lane_home=true truth_home=true agree=true\n")
        status, stdout, _ = self.run_main("report", self.report_environment(old_release="false"))
        self.assertEqual(status, 0)
        self.assertTrue(stdout.startswith("::warning::PRIVATE_LANE_SHADOW old_release=false lane_release=true "))
        self.assertEqual(self.run_main("report", self.report_environment(home_result="failure")),
                         (1, "::error::PRIVATE_LANE_SHADOW_INCOMPLETE\n", ""))


class MainNewMode(unittest.TestCase):
    """The public log of the mode, admit and settle steps: fixed codes, booleans and SHAs only."""

    def run_main(self, operation, environment, **options):
        return Main.run_main(self, operation, environment, **options)

    def test_the_mode_step_writes_the_mode_or_fails_with_one_code(self):
        self.assertEqual(self.run_main("mode", {}), (0, "PRIVATE_LANE_MODE mode=new\n", "mode=new\n"))
        self.assertEqual(self.run_main("mode", {"PRIVATE_LANE": ""}), (0, "PRIVATE_LANE_MODE mode=new\n", "mode=new\n"))
        self.assertEqual(self.run_main("mode", {"PRIVATE_LANE": "new"}), (0, "PRIVATE_LANE_MODE mode=new\n", "mode=new\n"))
        self.assertEqual(self.run_main("mode", {"PRIVATE_LANE": "old"}),
                         (0, "PRIVATE_LANE_MODE mode=old\n", "mode=old\n"))
        for value in ("NEW", "synthetic-private-value", "old\nmode=new"):
            with self.subTest(value=value):
                self.assertEqual(self.run_main("mode", {"PRIVATE_LANE": value}),
                                 (1, "::error::PRIVATE_LANE_MODE_INVALID\n", ""))

    def test_admit_writes_its_decision_and_logs_it(self):
        status, stdout, output = self.run_main("admit", admission(), api=FakeApi(), now=NOW)
        self.assertEqual((status, output), (0, "go=true\nreason=ready\nattempt=1\nrelease_required=true\n"))
        self.assertEqual(stdout, "PRIVATE_LANE_ADMIT go=true reason=ready release_required=true attempt=1\n")
        status, stdout, _ = self.run_main("admit", admission(GITHUB_REF="refs/heads/claude/synthetic"),
                                          api=FakeApi(green=[ci_run(head_branch="claude/synthetic")]), now=NOW)
        self.assertEqual((status, stdout), (0, "PRIVATE_LANE_ADMIT rehearsal=true go=true reason=ready "
                                               "release_required=true attempt=1\n"))
        failure = RuntimeError("synthetic-private-detail")
        self.assertEqual(self.run_main("admit", admission(), api=FakeApi(failures={BASE + "/git/": failure}), now=NOW),
                         (1, "::error::PRIVATE_LANE_UNAVAILABLE\n", ""))

    def settle_environment(self, **changes):
        values = settlement(**changes)
        return {
            "LANE_MODE": values["mode"], "LANE_REASON": values["reason"], "GITHUB_SHA": values["sha"],
            "LANE_PLAN_RESULT": values["plan_result"], "LANE_RELEASE_REQUIRED": values["release_required"],
            "LANE_SHADOW_BASE": values["shadow_base"], "LANE_ADMIT_RESULT": values["admit_result"],
            "LANE_ADMIT_GO": values["admit_go"], "LANE_RELEASE_RESULT": values["release_result"],
            "LANE_GITLINK": values["gitlink"], "LANE_HOME_REVISION": values["home_revision"],
            "LANE_HOME_RESULT": values["home_result"], "LANE_HOME_USED": values["home_used"],
            "LANE_REDEPLOY": values["redeploy"], "LANE_HOME_REASON": values["home_reason"],
            "LANE_HOME_ARTIFACT_RESULT": values["artifact_result"], "LANE_HOME_DEPLOY_RESULT": values["deploy_result"],
        }

    def test_settle_is_a_notice_or_fails_with_one_code(self):
        self.assertEqual(self.run_main("settle", self.settle_environment()),
                         (0, "::notice::PRIVATE_LANE_SETTLED release=true redeploy=true home=digest\n",
                          "settled=true\n"))
        self.assertEqual(self.run_main("settle", self.settle_environment(release_result="cancelled")),
                         (1, "::error::PRIVATE_LANE_NOT_SETTLED\n", ""))


class LaneRunApi:
    """A completed lane run on main (run LANE_ID at SOURCE): the run, its jobs by page, the newest lane runs on main
    (with the jobs of each other run in `other_jobs`, none listed by default) and CI's completed runs at SOURCE. Its
    rows by event are in test_reconcile_workflow."""

    LANE_ID = 8001

    def __init__(self, conclusion="success", jobs=None, lane_runs=None, green=None, other_jobs=None, **run):
        self.run = {"id": self.LANE_ID, "path": ".github/workflows/private-deploy.yml@refs/heads/main",
                    "head_branch": "main", "head_sha": SOURCE, "head_repository": {"full_name": REPOSITORY},
                    "status": "completed", "conclusion": conclusion, **run}
        self.jobs = [job(private_lane.ADMIT_JOB), job(private_lane.SETTLED_JOB)] if jobs is None else jobs
        self.lane_runs = [{"id": self.LANE_ID, "head_branch": "main", "status": "completed",
                           "conclusion": conclusion}] if lane_runs is None else lane_runs
        self.green = [ci_run()] if green is None else green
        self.other_jobs = other_jobs or {}
        self.requests = []

    def __call__(self, path):
        self.requests.append(path)
        if path == f"{BASE}/actions/runs/{self.LANE_ID}":
            return self.run
        jobs = re.fullmatch(re.escape(f"{BASE}/actions/runs/") + "([0-9]+)"
                            + re.escape("/jobs?filter=latest&per_page=100&page=") + "([1-9])", path)
        if jobs and int(jobs[1]) != self.LANE_ID:
            return {"jobs": self.other_jobs.get(int(jobs[1]), [])[(int(jobs[2]) - 1) * 100:int(jobs[2]) * 100]}
        if jobs:
            if not isinstance(self.jobs, list):
                return self.jobs
            page = int(jobs[2])
            return {"jobs": self.jobs[(page - 1) * 100:page * 100]}
        if path == BASE + "/actions/workflows/private-deploy.yml/runs?branch=main&per_page=30":
            return {"workflow_runs": self.lane_runs}
        if path == BASE + f"/actions/workflows/ci.yml/runs?head_sha={SOURCE}&status=completed&per_page=50":
            return {"workflow_runs": self.green}
        raise AssertionError("unexpected request")


def reconciliation(**changes):
    return {"GITHUB_REPOSITORY": REPOSITORY, "LANE_RUN_ID": str(LaneRunApi.LANE_ID), "LANE_RUN_SHA": SOURCE,
            **changes}


class Reconcile(unittest.TestCase):
    """private_lane.reconcile: what Personal cloud reconcile makes of a completed lane run on main in new mode."""

    def test_a_settled_run_with_ci_green_is_followed(self):
        api = LaneRunApi()
        self.assertEqual(private_lane.reconcile(reconciliation(), api), ("success", "settled"))
        # It reads the run, its jobs and CI at its commit; a successful run needs no listing of newer runs.
        self.assertFalse(any("private-deploy.yml/runs" in path for path in api.requests))

    def test_inputs_are_validated_before_any_read(self):
        for changes in ({"LANE_RUN_ID": ""}, {"LANE_RUN_ID": "0"}, {"LANE_RUN_ID": "8001\n"},
                        {"LANE_RUN_SHA": SOURCE.upper()}, {"LANE_RUN_SHA": ""}, {"GITHUB_REPOSITORY": "not a repository"}):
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
            return [*newer, {"id": LaneRunApi.LANE_ID, "head_branch": "main", "status": "completed",
                             "conclusion": "failure"}]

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
            # Past admit, it proceeded in new mode: its own completion decides.
            (runs(running), [select, admit_running], ("ignore", "newer_run")),
            (runs(running), [select, job(private_lane.ADMIT_JOB)], ("ignore", "newer_run")),
            # A newer run that settled or deferred takes over; one that failed keeps the failure standing.
            (runs(done), [job(private_lane.ADMIT_JOB), job(private_lane.SETTLED_JOB)], ("ignore", "newer_run")),
            (runs(done), [job(private_lane.ADMIT_JOB), job(private_lane.DEFERRED_JOB)], ("ignore", "newer_run")),
            (runs({**done, "conclusion": "failure"}), [], ("failure", "standing")),
            (runs({**done, "conclusion": "timed_out"}), [], ("failure", "standing")),
            # A newer run that decided nothing: stopped by select, superseded at admit, the shadow, skipped, or
            # cancelled before admit.
            (runs(done), [select], ("failure", "failure")),
            (runs(done), [select, job(private_lane.ADMIT_JOB), job(private_lane.SETTLED_JOB, "skipped")],
             ("failure", "failure")),
            (runs(done), [select, job(private_lane.REPORT_JOB)], ("failure", "failure")),
            (runs({**done, "conclusion": "skipped"}), [], ("failure", "failure")),
            (runs({**done, "conclusion": "cancelled"}), [select], ("failure", "failure")),
            (runs({**done, "conclusion": "cancelled"}), [job(private_lane.ADMIT_JOB)], ("failure", "standing")),
            (runs({**newer, "head_branch": "claude/synthetic", "status": "completed", "conclusion": "success"}),
             [job(private_lane.SETTLED_JOB)], ("failure", "failure")),
            (runs({**done, "id": LaneRunApi.LANE_ID - 1}), [job(private_lane.SETTLED_JOB)], ("failure", "failure")),
            (runs(), [], ("failure", "failure")),
        ):
            with self.subTest(lane_runs=lane_runs, jobs=jobs):
                api = LaneRunApi("failure", lane_runs=lane_runs,
                                 other_jobs={newer_id: jobs, LaneRunApi.LANE_ID - 1: jobs})
                self.assertEqual(private_lane.reconcile(reconciliation(), api), expected)
        # The newest run that decided counts, newest first by id whatever the listing's order.
        later = {**done, "id": newer_id + 1}
        api = LaneRunApi("failure", lane_runs=runs(done, later),
                         other_jobs={newer_id: [job(private_lane.SETTLED_JOB)], newer_id + 1: []})
        self.assertEqual(private_lane.reconcile(reconciliation(), api), ("ignore", "newer_run"))
        api = LaneRunApi("failure", lane_runs=runs({**done, "conclusion": "failure"}, later),
                         other_jobs={newer_id + 1: [job(private_lane.SETTLED_JOB)]})
        self.assertEqual(private_lane.reconcile(reconciliation(), api), ("ignore", "newer_run"))
        for malformed in ({"workflow_runs": [{"id": "8002", "status": "queued"}]}, {"workflow_runs": [{"id": 8002}]},
                          {}):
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
        self.assertEqual((status, stdout, output), (0, "PRIVATE_LANE_RECONCILE result=success reason=settled\n",
                                                    "result=success\nreason=settled\n"))
        status, stdout, output = Main.run_main(self, "reconcile", reconciliation(), api=LaneRunApi("failure"))
        self.assertEqual((status, stdout, output), (0, "PRIVATE_LANE_RECONCILE result=failure reason=failure\n",
                                                    "result=failure\nreason=failure\n"))
        failing = LaneRunApi()
        failing.run = RuntimeError("synthetic-private-detail")

        def api(path):
            if isinstance(failing.run, Exception) and path.endswith(str(LaneRunApi.LANE_ID)):
                raise failing.run
            return failing(path)

        self.assertEqual(Main.run_main(self, "reconcile", reconciliation(), api=api),
                         (1, "::error::PRIVATE_LANE_UNAVAILABLE\n", ""))
        self.assertEqual(Main.run_main(self, "reconcile", reconciliation(), api=LaneRunApi(head_sha=P3)),
                         (1, "::error::PRIVATE_LANE_EVENT_INVALID\n", ""))
        unavailable = private_source.Refused(private_source.UNAVAILABLE)

        def refusing(path):
            raise unavailable

        self.assertEqual(Main.run_main(self, "reconcile", reconciliation(), api=refusing),
                         (1, "::error::PRIVATE_LANE_UNAVAILABLE\n", ""))

    def test_answers_are_from_the_fixed_sets(self):
        for api in (LaneRunApi(), LaneRunApi("failure"), LaneRunApi("cancelled", jobs=[]),
                    LaneRunApi(jobs=[job(private_lane.ADMIT_JOB)]), LaneRunApi(status="queued")):
            with self.subTest(conclusion=api.run["conclusion"]):
                result, reason = private_lane.reconcile(reconciliation(), api)
                self.assertIn(result, private_lane.RECONCILE_RESULTS)
                self.assertIn(reason, (*private_lane.IGNORED, "settled", "deferred", "cancelled",
                                       *private_lane.LANE_FAILED, private_lane.STANDING))

    def test_a_run_cancelled_after_admit_answered_failed(self):
        """admit answered (go or not), or failed answering: the run proceeded in new mode and did not finish."""
        for admit, expected in (("success", ("failure", "cancelled")), ("failure", ("failure", "cancelled")),
                                ("cancelled", ("ignore", "not_proceeded")), ("skipped", ("ignore", "not_proceeded")),
                                (None, ("ignore", "not_proceeded"))):
            with self.subTest(admit=admit):
                jobs = [job("Select the private lane run")] + ([job(private_lane.ADMIT_JOB, admit)] if admit else [])
                self.assertEqual(private_lane.reconcile(reconciliation(), LaneRunApi("cancelled", jobs=jobs)),
                                 expected)

    def test_a_passed_over_run_reports_a_failure_that_stands(self):
        """A run reconcile passes over compares nothing, and its reconcile would conclude success: it reports failure
        while the newest lane run on main that decided failed and no run since decided."""
        older_id, newer_id = LaneRunApi.LANE_ID - 1, LaneRunApi.LANE_ID + 1
        select = job("Select the private lane run")
        passed_over = {
            "superseded": ("success", [select, job(private_lane.ADMIT_JOB), job(private_lane.SETTLED_JOB, "skipped")]),
            "shadow": ("success", [select, job(private_lane.ADMIT_JOB, "skipped"), job(private_lane.REPORT_JOB)]),
            "stopped": ("success", [select]),
            "not_proceeded": ("cancelled", []),
        }

        def lane_runs(conclusion, *others):
            return [{"id": LaneRunApi.LANE_ID, "head_branch": "main", "status": "completed",
                     "conclusion": conclusion}, *others]

        older_failed = {"id": older_id, "head_branch": "main", "status": "completed", "conclusion": "failure"}
        older_settled = {**older_failed, "conclusion": "success"}
        older_stopped = {**older_settled, "id": older_id - 1}
        newer_settled = {**older_settled, "id": newer_id}
        for reason, (conclusion, jobs) in passed_over.items():
            for label, others, other_jobs, expected in (
                ("nothing decided", (), {}, ("ignore", reason)),
                ("an earlier failure", (older_failed,), {}, ("failure", "standing")),
                ("an earlier failure past a run that decided nothing",
                 ({**older_failed, "id": older_id - 2}, older_stopped), {older_stopped["id"]: [select]},
                 ("failure", "standing")),
                ("an earlier settled run", (older_settled,), {older_id: [job(private_lane.SETTLED_JOB)]},
                 ("ignore", reason)),
                ("an earlier failure a later run settled", ({**older_failed, "id": older_id - 2}, older_settled),
                 {older_id: [job(private_lane.SETTLED_JOB)]}, ("ignore", reason)),
                ("a newer settled run", (older_failed, newer_settled), {newer_id: [job(private_lane.SETTLED_JOB)]},
                 ("ignore", reason)),
                ("a newer failed run", ({**newer_settled, "conclusion": "failure"},), {}, ("failure", "standing")),
            ):
                with self.subTest(reason=reason, row=label):
                    api = LaneRunApi(conclusion, jobs=jobs, lane_runs=lane_runs(conclusion, *others),
                                     other_jobs=other_jobs)
                    self.assertEqual(private_lane.reconcile(reconciliation(), api), expected)
        # A run running again is passed over; once past admit its own completion decides, so nothing earlier stands.
        for jobs, expected in (([select], ("failure", "standing")),
                               ([select, {"name": private_lane.ADMIT_JOB, "conclusion": None, "status": "in_progress"}],
                                ("ignore", "running"))):
            with self.subTest(running=jobs):
                api = LaneRunApi(status="in_progress", conclusion=None, jobs=jobs,
                                 lane_runs=lane_runs(None, older_failed))
                self.assertEqual(private_lane.reconcile(reconciliation(), api), expected)
        # A settled run reads no other lane run: a newer run's reconcile is the newer one.
        api = LaneRunApi(lane_runs=lane_runs("success", {**newer_settled, "conclusion": "failure"}))
        self.assertEqual(private_lane.reconcile(reconciliation(), api), ("success", "settled"))
        self.assertFalse(any("private-deploy.yml/runs" in path for path in api.requests))


def standing_environment(**changes):
    return {"GITHUB_REPOSITORY": REPOSITORY, "PRIVATE_LANE": "new", **changes}


class Standing(unittest.TestCase):
    """private_lane.standing: whether a reconcile run the lane did not start reports a lane failure that stands."""

    def api(self, lane_runs, other_jobs=None):
        return LaneRunApi(lane_runs=lane_runs, other_jobs=other_jobs)

    def test_new_mode_reports_the_newest_run_that_decided(self):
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
            ("failed, then skipped and stopped runs", [run(9005, "skipped"), run(9004, "success"),
                                                       run(9003, "failure")], {9004: stopped}, True),
            ("failed, then settled", [run(9004, "success"), run(9003, "failure")], {9004: settled}, False),
            ("settled, then failed", [run(9004, "failure"), run(9003, "success")], {9003: settled}, True),
            ("failed, then one running past admit", [run(9004, None, "in_progress"), run(9003, "failure")],
             {9004: admit_running}, False),
            ("failed, then one queued", [run(9004, None, "queued"), run(9003, "failure")], {}, True),
            ("a failure on another branch", [{**run(9003, "failure"), "head_branch": "claude/synthetic"}], {}, False),
        ):
            with self.subTest(row=label):
                self.assertEqual(private_lane.standing(standing_environment(), self.api(lane_runs, other_jobs)),
                                 ("new", failed))

    def test_old_mode_reads_nothing_and_a_bad_value_fails(self):
        failed = [{"id": 9003, "head_branch": "main", "status": "completed", "conclusion": "failure"}]
        for value in ("old",):
            with self.subTest(value=value):
                api = self.api(failed)
                self.assertEqual(private_lane.standing(standing_environment(PRIVATE_LANE=value), api), ("old", False))
                self.assertEqual(api.requests, [])
        # Unset or empty is the default, new: it reads the lane's runs and reports the failure that stands.
        unset = {key: value for key, value in standing_environment().items() if key != "PRIVATE_LANE"}
        for environment in (standing_environment(PRIVATE_LANE=""), unset):
            with self.subTest(variable=environment.get("PRIVATE_LANE")):
                api = self.api(failed)
                self.assertEqual(private_lane.standing(environment, api), ("new", True))
                self.assertTrue(api.requests)
        for changes, code in (({"PRIVATE_LANE": "bogus"}, private_lane.MODE_INVALID),
                              ({"GITHUB_REPOSITORY": "not a repository"}, private_lane.INPUT_INVALID)):
            with self.subTest(changes=changes), self.assertRaises(Refused) as caught:
                private_lane.standing(standing_environment(**changes), self.api([]))
            self.assertEqual(str(caught.exception), code)

    def test_main_writes_the_answer_and_logs_only_fixed_words(self):
        failed = [{"id": 9003, "head_branch": "main", "status": "completed", "conclusion": "failure"}]
        self.assertEqual(Main.run_main(self, "standing", standing_environment(), api=self.api(failed)),
                         (0, "PRIVATE_LANE_STANDING mode=new failed=true\n", "failed=true\n"))
        self.assertEqual(Main.run_main(self, "standing", standing_environment(PRIVATE_LANE=""), api=self.api(failed)),
                         (0, "PRIVATE_LANE_STANDING mode=new failed=true\n", "failed=true\n"))
        self.assertEqual(Main.run_main(self, "standing", standing_environment(PRIVATE_LANE="old"),
                                       api=self.api(failed)),
                         (0, "PRIVATE_LANE_STANDING mode=old failed=false\n", "failed=false\n"))

        def refusing(path):
            raise private_source.Refused(private_source.UNAVAILABLE)

        self.assertEqual(Main.run_main(self, "standing", standing_environment(), api=refusing),
                         (1, "::error::PRIVATE_LANE_UNAVAILABLE\n", ""))
        self.assertEqual(Main.run_main(self, "standing", standing_environment(PRIVATE_LANE="bogus"), api=refusing),
                         (1, "::error::PRIVATE_LANE_MODE_INVALID\n", ""))


class RealGit(unittest.TestCase):
    def git(self, root, *arguments):
        return subprocess.run(["git", "-C", str(root), *arguments], capture_output=True, text=True,
                              check=True, env={**os.environ, "GIT_CONFIG_NOSYSTEM": "1",
                                               "GIT_CONFIG_GLOBAL": "/dev/null"}).stdout.strip()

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
