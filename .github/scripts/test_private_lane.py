"""The private lane's shadow decisions: what select proceeds with, Home's input comparison and the shadow report."""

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


class FakeApi:
    """GitHub's answers: main's head, the triggering CI run, the CI runs on main and the Private operations runs by
    state, the private release records (with statuses, comparisons over ORDER and gitlinks) and Home's receipts."""

    def __init__(self, *, run=None, ci_runs=None, ops_runs=None, main=SOURCE, main_ref=None, records=None,
                 receipts=None, statuses=None, failures=None):
        self.run = ci_run() if run is None else run
        self.ci_runs = [listed(RUN_NUMBER, "completed", identifier=int(RUN_ID))] if ci_runs is None else ci_runs
        self.ops_runs = ops_runs or []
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

    def test_the_mode_is_old_until_a_later_change_flips_the_default(self):
        self.assertEqual(private_lane.DEFAULT_MODE, "old")
        self.assertEqual(private_lane.MODES, ("old", "new"))
        self.assertEqual(self.select(workflow_run())["mode"], "old")
        self.assertEqual(self.select(dispatch())["mode"], "old")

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
        # A dispatch has no CI run: Home's current receipt is both.
        values = self.select(dispatch())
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
        # A dispatch on main reads the same lock.
        values = self.select(dispatch(), FakeApi(ops_runs=[listed(12, "in_progress", event="workflow_dispatch")]))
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
        for environment in (workflow_run(), dispatch()):
            with self.subTest(event=environment["GITHUB_EVENT_NAME"]):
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
        values = self.select(dispatch())
        self.assertEqual((values["proceed"], values["reason"], values["shadow_base"], values["old_release"]),
                         ("true", "ready", SOURCE, "false"))
        # Calibration: from P1, the old path has released since (SOURCE's release).
        values = self.select(dispatch(LANE_CALIBRATE_BASE=P1))
        self.assertEqual((values["shadow_base"], values["old_release"]), (P1, "true"))
        api = FakeApi(records=[private_record(3, P3, EARLIER)])
        values = self.select(dispatch(LANE_CALIBRATE_BASE=P3), api)
        self.assertEqual((values["shadow_base"], values["old_release"]), (P3, "false"))
        # compare_with replaces the released private commit as the lane's Home input; force_home is passed on.
        values = self.select(dispatch(LANE_COMPARE_WITH=OLDER, LANE_FORCE_HOME="true"))
        self.assertEqual((values["home_revision"], values["force_home"], values["released_private"]),
                         (OLDER, "true", A4))
        # A dispatch on main while a CI push run is in flight waits for it.
        api = FakeApi(ci_runs=[listed(3, "queued")])
        self.assertEqual(self.select(dispatch(), api)["reason"], "ci_busy")
        self.assertFalse(api.read("/actions/runs/"))

    def test_a_dispatch_on_another_ref_is_a_rehearsal_that_never_reads_ci(self):
        api = FakeApi(ci_runs=[listed(3, "queued")], ops_runs=[listed(12, "queued", event="workflow_dispatch")])
        values = self.select(dispatch(GITHUB_REF="refs/heads/claude/synthetic"), api)
        self.assertEqual((values["proceed"], values["reason"]), ("true", "rehearsal"))
        self.assertFalse(api.read("/actions/"))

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
        environment = {"LANE_HOME_REVISION": A4, "LANE_HOME_BEFORE": A3, "LANE_FORCE_HOME": "false",
                       "RUNNER_TEMP": "/nonexistent"}
        self.assertEqual(self.run_main("home-plan", environment), (0, "", "compare=true\n"))
        self.assertEqual(self.run_main("home-plan", {**environment, "LANE_HOME_BEFORE": A4}),
                         (0, "", "compare=false\n"))
        self.assertEqual(self.run_main("home-compare", {**environment, "LANE_HOME_BEFORE": ""}),
                         (0, "PRIVATE_LANE_HOME redeploy=true\n", "redeploy=true\n"))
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
