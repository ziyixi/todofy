"""desired.py folds main's green CI plans into the commit each release unit should run, and judges production."""

import base64
import email.message
import hashlib
import http.client
import io
import json
import tempfile
import unittest
import zipfile
from contextlib import redirect_stdout
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import ClassVar
from unittest import mock

import desired
import history
import state
from api import ReleaseError

REPO = "owner/cloud"
BASE = "/repos/owner/cloud"
NOW = datetime(2026, 12, 15, 12, 0, tzinfo=UTC)
KNOWN = {"tasks", "todofy", "ui", "platform", "codex-gateway", "website", "newsletter-console", "dashboard"}
S0, S1, S2, S3 = ("0" * 39 + str(n) for n in range(4))
T1, T2, T3 = ("e" * 39 + str(n) for n in range(1, 4))
PIN = "f" * 40  # the private commit each test tree pins
INFRA = "9" * 40  # the `infra/` tree each of them holds
CATALOG = [
    {"app": "codex-gateway", "kind": "image", "target": "//codex-gateway:codex-gateway"},
    {"app": "newsletter", "kind": "image", "target": "//newsletter:newsletter"},
    {"app": "newsletter-console", "kind": "worker", "target": "//newsletter-console:newsletter-console"},
    {"app": "platform", "kind": "image", "target": "//platform:platform"},
    {"app": "recall", "kind": "extension", "target": "//recall:extension"},
    {"app": "tasks", "kind": "worker", "target": "//tasks:tasks"},
    {"app": "todofy", "kind": "worker", "target": "//todofy:todofy"},
    {"app": "website", "kind": "website", "target": "//website:website"},
]
RECIPE = {
    "kind": "worker",
    "target": "//tools/cloud-release:worker_recipe",
    "users": ["tasks", "todofy"],
    "canary": "newsletter-console",
}


def plan(base: str, tree: str, apps: list[str], *, recipes: list | None = None, release_all: bool = False) -> dict:
    return {
        "base": base,
        "tree": tree,
        "release_catalog": CATALOG,
        "releases": [item for item in CATALOG if item["app"] in apps],
        "recipes": recipes or [],
        "release_all": release_all,
    }


def run(identifier: int, source: str, tree: str) -> dict:
    return {"id": identifier, "source": source, "tree": tree, "run": "https://run/" + str(identifier)}


def chain(pairs: dict[tuple[str, str], bool]) -> desired.Ancestry:
    """Ancestry over S0 < S1 < S2 < S3 unless a pair says otherwise."""
    order = [S0, S1, S2, S3]

    def ancestor(older: str, newer: str) -> bool:
        if (older, newer) in pairs:
            return pairs[(older, newer)]
        return older in order and newer in order and order.index(older) <= order.index(newer)

    return ancestor


class Config(unittest.TestCase):
    def test_the_repository_file_is_valid(self):
        config = desired.load_config(desired.CONFIG.read_text(), set(state.units()) | {"website"}, NOW)
        self.assertEqual(config.controller, "on")
        # A hold is allowed (load_config refuses a wrong one), but it moves nothing back.
        self.assertEqual([hold.unit for hold in config.holds if hold.source], [])

    def test_a_hold_freezes_or_rolls_one_known_unit_for_at_most_thirty_days(self):
        text = 'controller = "shadow"\n[[hold]]\nunit = "tasks"\nuntil = "2026-12-20T00:00:00Z"\nwhy = " w "\n'
        [hold] = desired.load_config(text, KNOWN, NOW).holds
        self.assertEqual(hold.record(), {"unit": "tasks", "until": "2026-12-20T00:00:00Z", "why": "w"})
        rollback = desired.load_config(text + f'source = "{S1}"\n', KNOWN, NOW).holds[0]
        self.assertEqual(rollback.record()["source"], S1)
        cases = {
            'controller = "off"\n': "DEPLOY_CONFIG_INVALID",
            'controller = "shadow"\nother = 1\n': "DEPLOY_CONFIG_INVALID",
            "controller = \n": "DEPLOY_CONFIG_INVALID",
            text.replace("tasks", "nope"): "DEPLOY_HOLD_UNIT_UNKNOWN",
            text.replace("tasks", "dashboard"): "DEPLOY_HOLD_UNIT_UNCONTROLLED",
            text.replace("shadow", "on") + f'source = "{S1}"\n': "DEPLOY_HOLD_ROLLBACK_UNSUPPORTED",
            text.replace("2026-12-20T00:00:00Z", "tomorrow"): "DEPLOY_HOLD_UNTIL_INVALID",
            text.replace("2026-12-20", "2027-02-20"): "DEPLOY_HOLD_TOO_LONG",
            text.replace('" w "', '""'): "DEPLOY_HOLD_WHY_INVALID",
            text + 'source = "main"\n': "DEPLOY_HOLD_SOURCE_INVALID",
            text + "extra = 1\n": "DEPLOY_HOLD_INVALID",
            text + text.split("\n", 1)[1]: "DEPLOY_HOLD_DUPLICATE",
            text.replace("tasks", "private:0123456789abcdef")
            + f'source = "{S1}"\n': "DEPLOY_HOLD_ROLLBACK_UNSUPPORTED",
            text.replace("tasks", "private:nothex"): "DEPLOY_HOLD_UNIT_UNKNOWN",
        }
        for body, code in cases.items():
            with self.subTest(code=code), self.assertRaisesRegex(desired.DesiredError, code):
                desired.load_config(body, KNOWN, NOW)
        opaque_text = (
            'controller = "on"\n[[hold]]\nunit = "private:0123456789abcdef"\n'
            'until = "2026-12-20T00:00:00Z"\nwhy = "Pause private sub-unit during maintenance"\n'
        )
        [private_hold] = desired.load_config(opaque_text, KNOWN, NOW).holds
        self.assertEqual(
            private_hold.record(),
            {
                "unit": "private:0123456789abcdef",
                "until": "2026-12-20T00:00:00Z",
                "why": "Pause private sub-unit during maintenance",
            },
        )

    def test_a_busy_time_is_checked_here_though_only_the_release_reads_it(self):
        text = (
            'controller = "on"\n[[busy]]\nunit = "tasks"\ntimes = "tasks-backups/busy-times.json"\n'
            'before_minutes = 10\nafter_minutes = 10\nwhy = "w"\n'
        )
        self.assertEqual(desired.load_config(text, KNOWN, NOW), desired.Config("on", ()))
        for body, code in (
            (text.replace("after_minutes = 10", "after_minutes = 90"), "DEPLOY_BUSY_MINUTES_INVALID"),
            (text.replace('"tasks"', '"nope"'), "DEPLOY_BUSY_UNIT_UNKNOWN"),
            # The private lane releases Home too, and a VPS service has a release of its own.
            (text.replace('"tasks"', '"dashboard"'), "DEPLOY_BUSY_UNIT_UNKNOWN"),
            (text.replace('"tasks"', '"platform"'), "DEPLOY_BUSY_UNIT_UNKNOWN"),
        ):
            with self.subTest(code=code), self.assertRaisesRegex(desired.DesiredError, code):
                desired.load_config(body, KNOWN | {"platform"}, NOW)


class Plans(unittest.TestCase):
    def test_units_are_receipt_units(self):
        self.assertEqual(desired.unit_of({"kind": "image", "app": "newsletter"}), ("newsletter", "vps"))
        self.assertEqual(desired.unit_of({"kind": "image", "app": "codex-gateway"}), ("codex-gateway", "vps"))
        self.assertEqual(desired.unit_of({"kind": "extension", "app": "recall"}), ("recall-extension", "extension"))
        self.assertEqual(desired.unit_of({"kind": "website", "app": "website"}), ("website", "website"))
        self.assertEqual(desired.unit_of({"kind": "worker", "app": "tasks"}), ("tasks", "worker"))
        for item in ({"kind": "image", "app": "other"}, {"kind": "other", "app": "tasks"}):
            with self.subTest(item=item), self.assertRaises(desired.DesiredError):
                desired.unit_of(item)

    def test_a_plan_releases_what_ci_selects(self):
        self.assertEqual(
            desired.plan_units(plan(S0, T1, ["tasks", "newsletter"])), ({"tasks": "worker", "newsletter": "vps"}, set())
        )
        released, checks = desired.plan_units(plan(S0, T1, ["website"], recipes=[RECIPE]))
        self.assertEqual(released, {"website": "website", "newsletter-console": "worker"})
        self.assertEqual(checks, {"tasks", "todofy"})
        released, checks = desired.plan_units(plan(S0, T1, [], recipes=[RECIPE], release_all=True))
        self.assertEqual(set(released), {"newsletter-console", "tasks", "todofy"})
        self.assertEqual(checks, set())
        with self.assertRaisesRegex(desired.DesiredError, "DEPLOY_PLAN_INVALID"):
            desired.plan_units({"releases": []})

    def test_an_older_plan_may_release_a_service_main_no_longer_has(self):
        """Its run may turn green after the change that removes the service: the units beside it still count."""
        older = plan(S0, T1, ["tasks"])
        gone = {"app": "gone-service", "kind": "image", "target": "//gone-service:gone-service"}
        older["release_catalog"], older["releases"] = [*CATALOG, gone], [*older["releases"], gone]
        with redirect_stdout(io.StringIO()) as said:
            self.assertEqual(desired.plan_units(older), ({"tasks": "worker"}, set()))
        self.assertEqual(said.getvalue(), "DEPLOY_PLAN_IMAGE_RETIRED gone-service\n")


class Fold(unittest.TestCase):
    PREVIOUS: ClassVar[dict] = {
        "format": desired.FORMAT,
        "green": run(10, S0, T1),
        "units": {
            "tasks": {"kind": "worker", "source": S0, "run": None},
            "todofy": {"kind": "worker", "source": S0, "run": None},
            "newsletter": {"kind": "vps", "source": S0, "run": None},
        },
    }

    def test_each_green_run_moves_the_units_its_plan_releases(self):
        plans = {11: plan(S0, T1, ["tasks"]), 12: plan(S1, T2, ["newsletter"], recipes=[RECIPE])}
        found, events, folded = desired.fold(
            self.PREVIOUS, [run(9, S0, T1), run(11, S1, T1), run(12, S2, T2)], lambda r: plans[r["id"]], chain({})
        )
        self.assertEqual((events, folded), ([], 2))
        self.assertEqual(found["green"], run(12, S2, T2))
        self.assertEqual(
            found["units"]["tasks"],
            {"kind": "worker", "source": S1, "run": "https://run/11", "check": {"source": S2, "run": "https://run/12"}},
        )
        self.assertEqual(found["units"]["newsletter"]["source"], S2)
        self.assertEqual(found["units"]["newsletter-console"]["source"], S2)
        self.assertEqual(found["units"]["todofy"]["source"], S0)
        self.assertEqual(self.PREVIOUS["units"]["tasks"]["source"], S0)

    def test_a_plan_from_an_older_base_still_chains(self):
        found, events, _ = desired.fold(
            self.PREVIOUS | {"green": run(10, S1, T1)}, [run(11, S2, T2)], lambda _: plan(S0, T2, ["todofy"]), chain({})
        )
        self.assertEqual(events, [])
        self.assertEqual(found["units"]["todofy"]["source"], S2)
        self.assertEqual(found["units"]["tasks"]["source"], S0)

    def test_a_gap_in_the_chain_moves_every_unit(self):
        found, events, _ = desired.fold(
            self.PREVIOUS, [run(11, S2, T2)], lambda _: plan(S1, T2, ["tasks"]), chain({(S1, S0): False})
        )
        self.assertEqual(events, ["DEPLOY_DESIRED_CHAIN_RESET run=11"])
        self.assertEqual({entry["source"] for entry in found["units"].values()}, {S2})

    def test_a_run_off_the_folded_line_is_skipped_and_the_fold_is_bounded(self):
        found, events, folded = desired.fold(
            self.PREVIOUS, [run(11, S3, T3)], lambda _: self.fail("read"), chain({(S0, S3): False})
        )
        self.assertEqual((events, folded, found["green"]["id"]), (["DEPLOY_DESIRED_SKIPPED run=11"], 0, 10))
        runs = [run(11 + n, S1, T1) for n in range(desired.FOLD_MAX + 3)]
        _, _, folded = desired.fold(self.PREVIOUS, runs, lambda _: plan(S0, T1, []), chain({}))
        self.assertEqual(folded, desired.FOLD_MAX)


class Judge(unittest.TestCase):
    DESIRED: ClassVar[dict] = {
        "units": {"tasks": {"source": S2}, "todofy": {"source": S1}, "recall-extension": {"source": S2}}
    }

    def verdicts(self, observed: dict, holds: tuple = ()) -> dict:
        found = desired.judge(self.DESIRED, observed, holds, chain({}), NOW)
        return {unit: verdict["state"] for unit, verdict in found.items()}

    def test_a_unit_runs_its_desired_commit_or_a_newer_one(self):
        observed = {
            "tasks": {"source": S1},
            "todofy": {"source": S2},
            "ui": {"source": S0},
            "website": {"state": "none"},
            "private": {"source": S3},
        }
        self.assertEqual(
            self.verdicts(observed),
            {
                "recall-extension": "untracked",
                "tasks": "due",
                "todofy": "converged",
                "ui": "converged",
                "website": "unknown",
            },
        )

    def test_the_private_application_is_judged_once_it_has_a_desired_commit(self):
        wanted = {"units": self.DESIRED["units"] | {"private": {"kind": "private", "source": S2}}}
        for running, verdict in ((S1, "due"), (S2, "converged"), (S3, "converged"), (None, "unknown")):
            with self.subTest(running=running):
                observed = {"private": {"source": running} if running else {"state": "none"}}
                found = desired.judge(wanted, observed, (), chain({}), NOW)["private"]
                self.assertEqual(found, {"state": verdict, "desired": S2, "observed": running})

    def test_mixed_private_receipt_waits_seven_rounds_then_clears_on_the_same_commit(self):
        opaque = "a" * 16
        wanted = {"units": {"private": {"source": S2}, "dashboard": {"source": S2}}}
        units = {opaque: {"action": "deferred", "source": S1}, "b" * 16: {"action": "released", "source": S2}}
        receipt = {"source": S2, "private_units": units}
        observed = {"private": receipt, "dashboard": {"source": S2}}
        for hour in range(7):
            now = NOW + timedelta(hours=hour)
            verdicts = desired.judge(wanted, observed, (), chain({}), now)
            self.assertEqual(verdicts["private"]["state"], "due")
            self.assertEqual(verdicts["dashboard"]["state"], "converged")
            self.assertEqual(desired.lane_failure(desired.failures({}, hour, None, {}, verdicts), receipt), {})
        failed = {"private": {"source": S2, "count": 1, "at": "2026-12-15T12:00:00Z", "run": 80}}
        carried = desired.failures({"failures": failed}, 81, None, {"private": "success"}, verdicts)
        self.assertEqual(carried, failed)
        delayed, kept, _ = desired.quarantine(dict(verdicts), carried, NOW)
        self.assertEqual(delayed["private"]["retry_at"], "2026-12-15T12:50:00Z")
        self.assertEqual(kept, failed)
        units[opaque] = {"action": "released", "source": S2}
        self.assertEqual(desired.judge(wanted, observed, (), chain({}), now)["private"]["state"], "converged")

    def test_only_a_current_hold_on_the_same_private_unit_suppresses_replay(self):
        opaque = "a" * 16
        wanted = {"units": {"private": {"source": S2}}}
        active = desired.Hold("private:" + opaque, NOW + timedelta(hours=1), "wait")
        other = desired.Hold("private:" + "b" * 16, active.until, "wait")
        for action in ("held", "deferred"):
            units = {opaque: {"action": action, "hold_until": "2026-12-16T00:00:00Z"}}
            observed = {"private": {"source": S2, "private_units": units}}
            for holds, now, expected in (
                ((active,), NOW, "converged"),
                ((other,), NOW, "due"),
                ((active,), active.until, "due"),
                ((), NOW, "due"),
            ):
                self.assertEqual(desired.judge(wanted, observed, holds, chain({}), now)["private"]["state"], expected)

    def test_a_hold_keeps_a_unit_or_rolls_it_back_until_it_expires(self):
        observed = {"tasks": {"source": S1}, "todofy": {"source": S2}}
        freeze = desired.Hold("tasks", datetime(2026, 12, 16, tzinfo=UTC), "w")
        rollback = desired.Hold("todofy", datetime(2026, 12, 16, tzinfo=UTC), "w", S0)
        expired = desired.Hold("tasks", datetime(2026, 12, 14, tzinfo=UTC), "w")
        self.assertEqual(self.verdicts(observed, (freeze, rollback))["tasks"], "held")
        found = desired.judge(self.DESIRED, observed, (rollback,), chain({}), NOW)["todofy"]
        self.assertEqual(found, {"state": "due", "desired": S0, "observed": S2})
        self.assertEqual(self.verdicts(observed, (expired,))["tasks"], "due")


class Dispatch(unittest.TestCase):
    DESIRED: ClassVar[dict] = {
        "dispatch": 20,
        "units": {"tasks": {"kind": "worker", "source": S1, "run": None}, "todofy": {"kind": "worker", "source": S3}},
    }

    def test_a_dispatch_releases_the_units_it_built_again_from_its_commit_or_a_newer_desired_one(self):
        runs = [
            run(19, S2, T2) | {"created": "2026-12-15T09:00:00Z"},
            run(21, S2, T2) | {"created": "2026-12-15T10:00:00Z"},
            run(22, S2, T2) | {"created": None},
        ]
        named = {21: ["tasks", "todofy", "mailsort"], 22: []}
        found, events = desired.follow_dispatches(self.DESIRED, runs, lambda r: named[r["id"]], chain({}))
        self.assertEqual(events, ["DEPLOY_DESIRED_DISPATCH run=21 units=3", "DEPLOY_DESIRED_DISPATCH run=22 units=0"])
        self.assertEqual(found["dispatch"], 22)
        after = {"after": "2026-12-15T10:00:00Z"}
        self.assertEqual(found["units"]["tasks"], {"kind": "worker", "source": S2, "run": "https://run/21"} | after)
        # todofy should already run a newer commit: the dispatch keeps it and asks only for a fresh release.
        self.assertEqual(found["units"]["todofy"], {"kind": "worker", "source": S3, "run": None} | after)
        self.assertEqual(found["units"]["mailsort"]["source"], S2)
        self.assertEqual(self.DESIRED["dispatch"], 20)

    def test_a_unit_named_by_a_dispatch_is_due_until_a_release_verified_after_it(self):
        units = {"tasks": {"source": S1, "after": "2026-12-15T10:00:00Z"}}
        for verified, state_ in (
            (None, "due"),
            ("2026-12-15T09:59:59Z", "due"),
            ("2026-12-15T10:00:00Z", "converged"),
            ("2026-12-15T10:30:00Z", "converged"),
        ):
            observed = {"tasks": {"source": S1} | ({"verified_at": verified} if verified else {})}
            with self.subTest(verified=verified):
                found = desired.judge({"units": units}, observed, (), chain({}), NOW)
                self.assertEqual(found["tasks"]["state"], state_)

    def test_the_units_of_a_dispatch_are_the_known_worker_archives_it_uploaded(self):
        api = FakeApi(
            {
                f"{BASE}/actions/runs/21/artifacts?per_page={desired.DISPATCH_ARTIFACTS}": {
                    "artifacts": [
                        {"name": f"worker-tasks-{T2}"},
                        {"name": f"worker-website-relay-{T2}"},
                        {"name": f"worker-todofy-{T1}"},
                        {"name": f"worker-other-{T2}"},
                        {"name": f"bazel-plan-{T2}"},
                        {"name": f"platform-image-{S2}"},
                    ]
                }
            }
        )
        found = desired.dispatched(api, REPO, run(21, S2, T2), {"tasks", "todofy", "website-relay"})
        self.assertEqual(found, ["tasks", "website-relay"])
        # A VPS image the dispatch built names its unit.
        found = desired.dispatched(api, REPO, run(21, S2, T2), {"tasks", "platform"})
        self.assertEqual(found, ["platform", "tasks"])
        runs = [run(21, S2, T2) | {"created": "2026-12-15T10:00:00Z"}]
        followed, _ = desired.follow_dispatches(self.DESIRED | {"units": {}}, runs, lambda _: ["platform"], chain({}))
        self.assertEqual(followed["units"]["platform"]["kind"], "vps")


def infra_apply(source: str, at: str = "2026-12-15T08:00:00Z") -> dict:
    """A successful "Infra apply" dispatch."""
    return {
        "head_sha": source,
        "event": "workflow_dispatch",
        "status": "completed",
        "conclusion": "success",
        "updated_at": at,
        "html_url": "https://run/apply",
    }


def infra_runs(applies: list[dict], reconciles: list[dict] | None = None) -> dict[str, object]:
    base = f"{BASE}/actions/workflows"
    return {
        f"{base}/infra-apply.yml/runs?branch=main&per_page={state.RUN_PAGE}": {"workflow_runs": applies},
        f"{base}/personal-cloud-reconcile.yml/runs?branch=main&per_page={state.RECONCILE_PAGE}": {
            "workflow_runs": reconciles or []
        },
    }


class FakeApi:
    def __init__(self, answers: dict[str, object]) -> None:
        entries = [
            {"path": "private", "type": "commit", "sha": PIN},
            {"path": "infra", "type": "tree", "sha": INFRA},
        ]
        trees = {f"{BASE}/git/trees/{tree}": {"tree": entries} for tree in (T1, T2, T3)}
        # The infrastructure runs the newest commit by a reviewed apply, and no reconcile found drift.
        self.answers = trees | infra_runs([infra_apply(S3)]) | answers
        self.writes: list[tuple[str, str, object]] = []

    def call(self, path: str, *, method: str = "GET", body: object = None) -> object:
        if method != "GET":
            self.writes.append((method, path, body))
            return {"sha": "2" * 40}
        if path.startswith(BASE + "/compare/"):
            older, newer = path.split("/compare/")[1].split("?")[0].split("...")
            return {"status": "ahead" if chain({})(older, newer) else "behind"}
        answer = self.answers.get(path, ReleaseError("PROVIDER_HTTP_404"))
        if isinstance(answer, Exception):
            raise answer
        return answer


def runs_answer(
    runs: list[dict], dispatches: tuple[dict, ...] | list[dict] = (), recent: tuple[dict, ...] = ()
) -> dict:
    """The green runs as the status-filtered list has them, and the newest runs unfiltered (`recent`, apart from a run
    still in progress)."""
    unfiltered = f"{BASE}/actions/workflows/ci.yml/runs?branch=main&event={{}}&per_page={desired.RECENT_PAGE}"
    running = {"id": 98, "head_sha": S3, "head_branch": "main", "event": "push", "status": "in_progress"}

    def page(event: str, found: list[dict]) -> tuple[str, dict]:
        path = (
            f"{BASE}/actions/workflows/ci.yml/runs?branch=main&event={event}&status=success"
            f"&per_page={desired.GREEN_PAGE}"
        )
        return path, {
            "workflow_runs": [
                {
                    "id": item["id"],
                    "head_sha": item["source"],
                    "head_commit": {"tree_id": item["tree"]},
                    "head_branch": "main",
                    "event": event,
                    "conclusion": "success",
                    "html_url": item["run"],
                    "created_at": item.get("created"),
                }
                for item in reversed(found)
            ]
            + [{"id": 99, "head_sha": S3, "head_branch": "main", "event": event, "conclusion": "success"}]
        }

    _, newest = page("push", list(recent))
    return dict([page("push", runs), page("workflow_dispatch", list(dispatches))]) | {
        unfiltered.format("push"): {"workflow_runs": [running, *newest["workflow_runs"]]},
        unfiltered.format("workflow_dispatch"): {"workflow_runs": []},
    }


def zipped(document: dict) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as bundle:
        bundle.writestr("bazel-plan.json", json.dumps(document))
    return buffer.getvalue()


def branch(files: dict[str, str]) -> dict[str, object]:
    answers: dict[str, object] = {
        f"{BASE}/git/ref/heads/deploy-state": {"object": {"sha": "a" * 40}},
        f"{BASE}/git/commits/{'a' * 40}": {"tree": {"sha": "b" * 40}},
        f"{BASE}/git/trees/{'b' * 40}?recursive=1": {
            "tree": [{"path": path, "type": "blob", "sha": state.blob_sha(text)} for path, text in files.items()]
        },
    }
    for text in files.values():
        answers[f"{BASE}/git/blobs/{state.blob_sha(text)}"] = {"content": base64.b64encode(text.encode()).decode()}
    return answers


class Record(unittest.TestCase):
    CONFIG = desired.Config("shadow", ())
    OBSERVED: ClassVar[dict] = {
        "units": {
            "tasks": {"kind": "worker", "source": S1},
            "todofy": {"kind": "worker", "source": S0},
            "private": {"source": S1},
        }
    }

    def test_the_first_record_starts_from_what_runs(self):
        api = FakeApi(runs_answer([run(10, S0, T1), run(11, S1, T1)]) | branch({"releases.json": "{}\n"}))
        with mock.patch.object(state, "releases", return_value=self.OBSERVED):
            found, events, folded = desired.record(api, REPO, self.CONFIG, lambda _: self.fail("read"), NOW)
        self.assertEqual(events, ["DEPLOY_DESIRED_INITIALIZED run=11"])
        self.assertEqual((folded, found["dispatch"]), (0, 0))
        self.assertEqual(found["green"], run(11, S1, T1))
        self.assertEqual(set(found["units"]), {"tasks", "todofy", "private", "infra"})
        self.assertEqual(
            found["units"]["private"], {"kind": "private", "source": S1, "gitlink": PIN, "run": "https://run/11"}
        )
        self.assertEqual(
            {unit: verdict["state"] for unit, verdict in found["convergence"].items()},
            {"infra": "converged", "private": "converged", "tasks": "converged", "todofy": "converged"},
        )

    def test_a_later_record_folds_the_newer_green_plans(self):
        previous = desired.initial(self.OBSERVED["units"], run(10, S1, T1)) | {"format": desired.FORMAT}
        answers = runs_answer([run(10, S1, T1), run(11, S2, T2)]) | branch({"desired.json": state.render(previous)})
        answers[f"{BASE}/actions/runs/11/artifacts?name=bazel-plan-{T2}"] = {"artifacts": [{"id": 5}]}
        api = FakeApi(answers)
        archives = {f"{BASE}/actions/artifacts/5/zip": zipped(plan(S1, T2, ["todofy"]))}
        with mock.patch.object(state, "releases", return_value=self.OBSERVED):
            found, events, folded = desired.record(api, REPO, self.CONFIG, archives.__getitem__, NOW)
        self.assertEqual((folded, found["units"]["todofy"]["source"]), (1, S2))
        # The private application should run the newest green commit; it runs the one the lane last settled (S1).
        self.assertEqual(
            events,
            [
                f"DEPLOY_DESIRED_DUE private desired={S2[:12]} observed={S1[:12]}",
                f"DEPLOY_DESIRED_DUE todofy desired={S2[:12]} observed={S0[:12]}",
            ],
        )
        self.assertEqual(
            desired.summary(found, folded),
            f"DEPLOY_DESIRED controller=shadow green={S2[:12]} folded=1 units=4 due=2 held=0 unknown=0 failed=0",
        )

    def test_a_green_run_the_filtered_list_does_not_show_yet_is_read_from_the_newest_runs(self):
        found = desired.green_runs(
            FakeApi(runs_answer([run(10, S1, T1)], recent=(run(11, S2, T2), run(10, S1, T1)))), REPO
        )
        self.assertEqual([item["id"] for item in found], [10, 11])

    def test_dispatches_before_the_first_followed_one_are_history_and_later_ones_are_followed(self):
        previous = desired.initial(self.OBSERVED["units"], run(10, S1, T1))
        dispatches = [run(12, S1, T1) | {"created": "2026-12-15T10:00:00Z"}]
        answers = runs_answer([run(10, S1, T1)], dispatches) | branch({"desired.json": state.render(previous)})
        with mock.patch.object(state, "releases", return_value=self.OBSERVED):
            found, events, _ = desired.record(FakeApi(answers), REPO, self.CONFIG, lambda _: b"", NOW)
        self.assertEqual((found["dispatch"], events), (12, []))
        previous["dispatch"] = 11
        answers |= branch({"desired.json": state.render(previous)})
        answers[f"{BASE}/actions/runs/12/artifacts?per_page={desired.DISPATCH_ARTIFACTS}"] = {
            "artifacts": [{"name": f"worker-todofy-{T1}"}]
        }
        with mock.patch.object(state, "releases", return_value=self.OBSERVED):
            found, events, _ = desired.record(FakeApi(answers), REPO, self.CONFIG, lambda _: b"", NOW)
        self.assertEqual(found["dispatch"], 12)
        self.assertEqual(found["units"]["todofy"]["source"], S1)
        self.assertEqual(
            events,
            [
                "DEPLOY_DESIRED_DISPATCH run=12 units=1",
                f"DEPLOY_DESIRED_DUE todofy desired={S1[:12]} observed={S0[:12]}",
            ],
        )

    def test_an_expired_or_unreadable_plan_stops_the_record(self):
        previous = desired.initial(self.OBSERVED["units"], run(10, S1, T1))
        answers = runs_answer([run(11, S2, T2)]) | branch({"desired.json": state.render(previous)})
        answers[f"{BASE}/actions/runs/11/artifacts?name=bazel-plan-{T2}"] = {"artifacts": [{"id": 5, "expired": True}]}
        with (
            mock.patch.object(state, "releases", return_value=self.OBSERVED),
            self.assertRaisesRegex(desired.DesiredError, "DEPLOY_PLAN_MISSING"),
        ):
            desired.record(FakeApi(answers), REPO, self.CONFIG, lambda _: b"", NOW)
        answers[f"{BASE}/actions/runs/11/artifacts?name=bazel-plan-{T2}"] = {"artifacts": [{"id": 5}]}
        with (
            mock.patch.object(state, "releases", return_value=self.OBSERVED),
            self.assertRaisesRegex(desired.DesiredError, "DEPLOY_PLAN_UNREADABLE"),
        ):
            desired.record(FakeApi(answers), REPO, self.CONFIG, lambda _: b"not a zip", NOW)

    def test_another_format_on_the_branch_starts_again(self):
        api = FakeApi(branch({"desired.json": state.render({"format": "other"})}))
        self.assertIsNone(desired.read_previous(api, REPO))
        broken = FakeApi(branch({"desired.json": state.render({"format": desired.FORMAT, "green": {}})}))
        with self.assertRaisesRegex(desired.DesiredError, "DEPLOY_DESIRED_UNREADABLE"):
            desired.read_previous(broken, REPO)


class Quarantine(unittest.TestCase):
    """A release whose check failed (and whose Workers went back) is not tried again from the same commit until its
    backoff ends; a newer desired commit, or a successful release, ends it."""

    ENDED = "2026-12-15T10:17:00Z"

    def previous(self, failures: dict | None = None) -> dict:
        return {
            "run": 500,
            "convergence": {
                "tasks": {"state": "due", "desired": S2, "observed": S1},
                "todofy": {"state": "due", "desired": S1, "observed": S0},
            },
            **({"failures": failures} if failures is not None else {}),
        }

    def jobs_api(self, jobs: list[tuple[str, str]], status: str = "completed") -> FakeApi:
        return FakeApi(
            {
                f"{BASE}/actions/runs/500": {"id": 500, "status": status, "updated_at": self.ENDED},
                f"{BASE}/actions/runs/500/jobs?per_page=100": {
                    "jobs": [{"name": name, "conclusion": conclusion} for name, conclusion in jobs]
                },
            }
        )

    def test_the_previous_records_run_tells_each_units_release_job(self):
        api = self.jobs_api([("tasks deploy", "success"), ("tasks deploy / tasks production release", "failure")])
        found = desired.last_attempts(api, REPO, self.previous(), {"tasks", "todofy"})
        self.assertEqual(found, (500, self.ENDED, {"tasks": "failure"}))
        self.assertEqual(desired.last_attempts(api, REPO, {}, {"tasks"}), (None, None, {}))
        running = self.jobs_api([], status="in_progress")
        self.assertEqual(desired.last_attempts(running, REPO, self.previous(), {"tasks"}), (None, None, {}))

    def test_failures_count_per_commit_once_per_run_and_end_with_a_success(self):
        first = desired.failures(self.previous(), 500, self.ENDED, {"tasks": "failure", "todofy": "skipped"}, {})
        self.assertEqual(first, {"tasks": {"source": S2, "count": 1, "at": self.ENDED, "run": 500}})
        again = desired.failures(self.previous(first), 500, self.ENDED, {"tasks": "failure"}, {})
        self.assertEqual(again["tasks"]["count"], 1)
        second = desired.failures(self.previous(first), 501, "2026-12-15T11:17:00Z", {"tasks": "timed_out"}, {})
        self.assertEqual(second["tasks"] | {}, {"source": S2, "count": 2, "at": "2026-12-15T11:17:00Z", "run": 501})
        self.assertEqual(desired.failures(self.previous(second), 502, self.ENDED, {"tasks": "skipped"}, {}), second)
        self.assertEqual(desired.failures(self.previous(second), 502, self.ENDED, {"tasks": "cancelled"}, {}), second)
        self.assertEqual(desired.failures(self.previous(second), 502, self.ENDED, {"tasks": "success"}, {}), {})
        broken = {"tasks": {"source": "not a commit", "count": 1, "at": self.ENDED, "run": 1}}
        self.assertEqual(desired.failures(self.previous(broken), None, None, {}, {}), {})

    def test_a_release_that_waited_out_a_busy_time_ends_no_failure(self):
        """Its job succeeds and releases nothing: the unit is still due to run the commit that failed."""
        failed = {"tasks": {"source": S2, "count": 4, "at": self.ENDED, "run": 501}}
        after = [self.previous(failed), 502, self.ENDED, {"tasks": "success"}]
        for state_ in ("due", "unknown"):
            waited = {"tasks": {"state": state_, "desired": S2, "observed": S1}}
            self.assertEqual(desired.failures(*after, waited), failed)
        released = {"tasks": {"state": "converged", "desired": S2, "observed": S2}}
        self.assertEqual(desired.failures(*after, released), {})
        newer = {"tasks": {"state": "due", "desired": S3, "observed": S1}}
        self.assertEqual(desired.failures(*after, newer), {})

    def test_each_failed_private_lane_run_counts_once_per_source(self):
        def lane(source: str, run_id: int, state_: str = "failure", at: str = "2026-12-15T10:20:00Z") -> dict:
            return {"source": S1, "unverified": {"source": source, "state": state_, "ended_at": at, "run_id": run_id}}

        first = desired.lane_failure({}, lane(S2, 700))
        self.assertEqual(first, {"private": {"source": S2, "count": 1, "at": "2026-12-15T10:20:00Z", "run": 700}})
        self.assertEqual(desired.lane_failure(first, lane(S2, 700)), first)
        self.assertEqual(desired.lane_failure(first, lane(S2, 701))["private"]["count"], 2)
        self.assertEqual(desired.lane_failure(first, lane(S3, 702))["private"]["count"], 1)
        for observed in ({"source": S1}, lane(S2, 703, "in_progress"), lane(S2, 704, at="not a time")):
            with self.subTest(observed=observed):
                self.assertEqual(desired.lane_failure(first, observed), first)
        # The lane's failure waits out the same backoff as a release job's, then Deploy starts the lane again.
        verdicts = {"private": {"state": "due", "desired": S2, "observed": S1}}
        found, _, _ = desired.quarantine(verdicts, first, datetime(2026, 12, 15, 10, 40, tzinfo=UTC))
        self.assertEqual((found["private"]["state"], found["private"]["retry_at"]), ("failed", "2026-12-15T11:10:00Z"))

    def test_a_release_after_a_failed_one_is_the_second_attempt_whichever_record_comes_first(self):
        due = {"tasks": {"state": "due", "desired": S2, "observed": S1}}
        # Deploy run 1 released S2 and failed, leaving no receipt; the next record counts it while S2 is still due.
        first = {"convergence": due}
        found = desired.failures(first, 1, self.ENDED, {"tasks": "failure"}, due)
        _, kept, _ = desired.quarantine(dict(due), found, NOW)
        second = {"convergence": due, "failures": kept, "retried": desired.retried(first, found, due)}
        self.assertEqual(second["retried"], {})
        live = {"tasks": {"source": S2, "verified_at": "2026-12-15T11:30:00Z"}}
        # Run 2 released it. The record after that may come before Deploy state's: the failure is gone by then, and
        # another commit may be wanted already.
        for wanted in (S2, S3):
            now = {"tasks": {"state": "converged" if wanted == S2 else "due", "desired": wanted, "observed": S2}}
            found = desired.failures(second, 2, "2026-12-15T11:31:00Z", {"tasks": "success"}, now)
            third = {
                "failures": desired.quarantine(dict(now), found, NOW)[1],
                "retried": desired.retried(second, found, now),
            }
            self.assertEqual(third["failures"], {})
            for document in (second, third):
                with self.subTest(wanted=wanted, failures=len(document["failures"])):
                    text = json.dumps(document)
                    blob = {"content": base64.b64encode(text.encode()).decode()}
                    api = FakeApi({f"{BASE}/git/blobs/{state.blob_sha(text)}": blob})
                    attempts = history.attempts(api, REPO, {desired.FILE: state.blob_sha(text)})
                    kept = history.extend(FakeApi({}), REPO, {}, live, NOW, retries=attempts)
                    self.assertEqual(kept[S2]["attempts"], {"tasks": 2})
        # It stays while the unit runs that commit, and goes with it.
        self.assertEqual(desired.retried(third, {}, now), third["retried"])
        runs_next = {"tasks": {"state": "converged", "desired": S3, "observed": S3}}
        self.assertEqual(desired.retried(third, {}, runs_next), {})
        # Entries of another shape are dropped, so they stop no record.
        for broken in ([], {"tasks": None}, {"tasks": {"attempt": 2}}, {"tasks": {"source": S2, "attempt": "2"}}):
            self.assertEqual(desired.retried({"retried": broken}, {}, now), {})

    def test_the_private_entry_is_the_newest_green_commit_and_its_pin(self):
        green = run(11, S2, T2)
        asked: list[str] = []
        found = desired.private_unit({"green": green, "units": {}}, lambda tree: asked.append(tree) or PIN)
        self.assertEqual(found, {"kind": "private", "source": S2, "gitlink": PIN, "run": green["run"]})
        self.assertEqual(desired.private_unit({"green": green, "units": {"private": found}}, asked.append), found)
        self.assertEqual(asked, [T2])

    def test_a_failed_unit_waits_one_then_two_hours_and_never_more_than_a_day(self):
        verdicts = {"tasks": {"state": "due", "desired": S2, "observed": S1}}
        entry = {"source": S2, "count": 1, "at": "2026-12-15T10:17:00Z", "run": 500}
        found, kept, events = desired.quarantine(
            dict(verdicts), {"tasks": entry}, datetime(2026, 12, 15, 10, 40, tzinfo=UTC)
        )
        self.assertEqual(
            found["tasks"],
            {
                "state": "failed",
                "desired": S2,
                "observed": S1,
                "failures": 1,
                "failed_at": "2026-12-15T10:17:00Z",
                "retry_at": "2026-12-15T11:07:00Z",
            },
        )
        self.assertEqual(kept, {"tasks": entry})
        self.assertEqual(
            events,
            [f"DEPLOY_RELEASE_FAILED tasks source={S2[:12]} failures=1 retry_at=2026-12-15T11:07:00Z run=500"],
        )
        # The next hourly run (11:17) retries; a second failure waits two hours, the tenth a day.
        found, _, events = desired.quarantine(
            dict(verdicts), {"tasks": entry}, datetime(2026, 12, 15, 11, 17, tzinfo=UTC)
        )
        self.assertEqual(
            (found["tasks"]["state"], events), ("due", [f"DEPLOY_RELEASE_RETRY tasks source={S2[:12]} failures=1"])
        )
        self.assertEqual(desired.retry_at(entry | {"count": 2}), datetime(2026, 12, 15, 12, 7, tzinfo=UTC))
        self.assertEqual(desired.retry_at(entry | {"count": 10}), datetime(2026, 12, 16, 10, 7, tzinfo=UTC))

    def test_a_newer_desired_commit_or_a_converged_unit_drops_the_failure(self):
        entry = {"source": S2, "count": 3, "at": "2026-12-15T10:17:00Z", "run": 500}
        for verdict in (
            {"state": "due", "desired": S3, "observed": S1},
            {"state": "converged", "desired": S2, "observed": S2},
            {"state": "held", "desired": S1, "observed": S1},
        ):
            with self.subTest(verdict=verdict):
                found, kept, events = desired.quarantine({"tasks": dict(verdict)}, {"tasks": entry}, NOW)
                self.assertEqual((found["tasks"], kept, events), (verdict, {}, []))

    def test_a_failed_unit_is_not_released_and_the_record_names_it(self):
        failed = {"tasks": {"state": "failed", "desired": S2, "observed": S1, "failures": 1}}
        record = {"controller": "on", "units": {"tasks": {"source": S2}}, "convergence": failed}
        outputs, events = desired.release_plan(FakeApi({}), REPO, record, {"tasks"})
        self.assertEqual((outputs["tasks_deploy"], events), ("failed", []))
        self.assertIsNone(desired.releasing_run(outputs, "500"))
        self.assertIn("failed=1", desired.summary(record | {"green": {"source": S2}}, 0))


class ReleasePlan(unittest.TestCase):
    UNITS: ClassVar[set[str]] = {"tasks", "todofy", "dashboard"}

    @staticmethod
    def desired(controller: str) -> dict:
        return {
            "controller": controller,
            "convergence": {
                "tasks": {"state": "due", "desired": S2, "observed": S1},
                "todofy": {"state": "converged", "desired": S1, "observed": S2},
                "dashboard": {"state": "unknown", "desired": S2, "observed": None},
                "ui": {"state": "due", "desired": S2, "observed": S1},
            },
        }

    @staticmethod
    def answers(home: list[dict]) -> dict[str, object]:
        artifacts = f"actions/artifacts?name=worker-{{}}-{T2}&per_page={desired.ARTIFACT_PAGE}"
        return {
            f"{BASE}/git/commits/{S2}": {"tree": {"sha": T2}},
            f"{BASE}/git/trees/{T2}": {"tree": [{"path": "private", "type": "commit", "sha": S3}]},
            f"{BASE}/" + artifacts.format("tasks"): {
                "artifacts": [
                    {"workflow_run": {"id": 50, "head_branch": "topic"}},
                    {"workflow_run": {"id": 40, "head_branch": "main"}},
                    {"workflow_run": {"id": 60, "head_branch": "main"}, "expired": True},
                ]
            },
            f"{BASE}/" + artifacts.format("dashboard"): {"artifacts": home},
        }

    def test_the_controller_releases_each_due_unit_from_the_run_that_kept_its_archive(self):
        api = FakeApi(self.answers([{"workflow_run": {"id": 51, "head_branch": "topic"}}]))
        outputs, events = desired.release_plan(api, REPO, self.desired("on"), self.UNITS)
        self.assertEqual(
            {key: value for key, value in outputs.items() if not key.endswith("_image")},
            {
                "tasks_deploy": "true",
                "tasks_source": S2,
                "tasks_run": "40",
                "todofy_deploy": "false",
                "todofy_source": "",
                "todofy_run": "",
                "dashboard_deploy": "true",
                "dashboard_source": S2,
                "dashboard_run": "51",
                "dashboard_gitlink": S3,
                "platform_gitlink": "",
                "unreleased": "|dashboard|",
            },
        )
        self.assertEqual({outputs[key] for key in outputs if key.endswith("_image")}, {""})
        self.assertEqual(
            events,
            [f"DEPLOY_RELEASE dashboard source={S2[:12]} run=51", f"DEPLOY_RELEASE tasks source={S2[:12]} run=40"],
        )

    def test_an_expired_archive_leaves_the_unit_due_and_says_so(self):
        outputs, events = desired.release_plan(FakeApi(self.answers([])), REPO, self.desired("on"), self.UNITS)
        self.assertEqual((outputs["dashboard_deploy"], outputs["dashboard_gitlink"]), ("false", ""))
        self.assertIn(f"DEPLOY_ARTIFACT_MISSING dashboard source={S2[:12]}", events)

    def test_shadow_releases_nothing_and_reads_nothing(self):
        outputs, events = desired.release_plan(FakeApi({}), REPO, self.desired("shadow"), self.UNITS)
        self.assertEqual(
            {key: value for key, value in outputs.items() if value},
            {
                "tasks_deploy": "false",
                "todofy_deploy": "false",
                "dashboard_deploy": "false",
                "unreleased": "|dashboard|",
            },
        )
        self.assertEqual(events, [])

    def test_a_vps_unit_releases_its_pinned_image_while_the_deploy_variable_allows_it(self):
        image = f"ghcr.io/owner/cloud-platform@sha256:{'2' * 64}"
        found = {
            "controller": "on",
            "units": {
                "platform": {"kind": "vps", "source": S2, "image": image},
                "codex-gateway": {"kind": "vps", "source": S2},
                "website": {"kind": "website", "source": S2},
            },
            "convergence": {
                unit: {"state": "due", "desired": S2, "observed": S1}
                for unit in ("platform", "codex-gateway", "website")
            },
        }
        api = FakeApi(self.answers([]))
        units = {"platform", "codex-gateway", "website"}
        outputs, events = desired.release_plan(api, REPO, found, units, vps_enabled=True)
        self.assertEqual(
            {key: value for key, value in outputs.items() if value},
            {
                "platform_deploy": "true",
                "platform_source": S2,
                "platform_image": image,
                "platform_gitlink": S3,
                "codex_gateway_deploy": "false",
                "website_deploy": "true",
                "website_source": S2,
            },
        )
        self.assertEqual(
            events,
            [
                f"DEPLOY_IMAGE_UNPINNED codex-gateway source={S2[:12]}",
                f"DEPLOY_RELEASE platform source={S2[:12]}",
                f"DEPLOY_RELEASE website source={S2[:12]}",
            ],
        )
        outputs, events = desired.release_plan(api, REPO, found, {"platform"}, vps_enabled=False)
        self.assertEqual((outputs["platform_deploy"], outputs["platform_image"]), ("false", ""))
        self.assertEqual(events, ["DEPLOY_VPS_DISABLED platform"])

    def test_a_private_application_behind_starts_the_private_lane(self):
        found = {
            "controller": "on",
            "units": {"private": {"kind": "private", "source": S2, "gitlink": PIN}},
            "convergence": {"private": {"state": "due", "desired": S2, "observed": S1}},
        }
        outputs, events = desired.release_plan(FakeApi({}), REPO, found, {"private"})
        self.assertEqual(
            {key: value for key, value in outputs.items() if key.startswith("private_")},
            {"private_deploy": "true", "private_source": S2, "private_run": ""},
        )
        self.assertEqual(events, [f"DEPLOY_RELEASE private source={S2[:12]}"])
        found["convergence"]["private"]["state"] = "converged"
        outputs, _ = desired.release_plan(FakeApi({}), REPO, found, {"private"})
        self.assertEqual(outputs["private_deploy"], "false")

    def test_infra_is_applied_from_the_newest_green_commit_not_from_the_one_that_changed_it(self):
        """The plan compares every Worker's configuration of the same checkout, so an older one would not fit."""
        found = {
            "controller": "on",
            "green": {"source": S3},
            "units": {"infra": {"kind": "infra", "source": S2, "tree": INFRA}},
            "convergence": {"infra": {"state": "due", "desired": S2, "observed": S1}},
        }
        outputs, events = desired.release_plan(FakeApi({}), REPO, found, {"infra"})
        self.assertEqual((outputs["infra_deploy"], outputs["infra_source"]), ("true", S3))
        self.assertEqual(events, [f"DEPLOY_RELEASE infra source={S3[:12]}"])
        self.assertEqual(desired.releasing_run(outputs, "500"), 500)
        found["convergence"]["infra"]["state"] = "converged"
        outputs, _ = desired.release_plan(FakeApi({}), REPO, found, {"infra"})
        self.assertEqual((outputs["infra_deploy"], outputs["infra_source"]), ("false", ""))

    def test_every_unit_but_the_browser_extension_is_released_from_here(self):
        self.assertEqual(
            {desired.kind_of(unit) for unit in set(state.units()) | {"website", "private", "infra"}},
            {"worker", "vps", "website", "private", "infra"},
        )
        self.assertEqual(desired.kind_of("codex-gateway"), "vps")


class Images(unittest.TestCase):
    NEWSLETTER = f"ghcr.io/owner/cloud-newsletter@sha256:{'1' * 64}"
    PLATFORM = f"ghcr.io/owner/cloud-platform@sha256:{'2' * 64}"

    def test_each_vps_unit_gets_the_image_of_its_commit_once(self):
        asked: list[tuple[str, str]] = []

        def find(service: str, source: str) -> str:
            asked.append((service, source))
            if service == "codex-gateway":
                raise desired.DesiredError("DEPLOY_IMAGE_MISSING")
            return {"newsletter": self.NEWSLETTER, "platform": self.PLATFORM}[service]

        found = {
            "units": {
                "newsletter": {"kind": "vps", "source": S1},
                "platform": {"kind": "vps", "source": S2},
                "codex-gateway": {"kind": "vps", "source": S1, "image": "ghcr.io/x/y-other@sha256:" + "3" * 64},
                "tasks": {"kind": "worker", "source": S2},
            }
        }
        events = desired.attach_images(found, find)
        self.assertEqual(found["units"]["newsletter"]["image"], self.NEWSLETTER)
        self.assertEqual(found["units"]["platform"], {"kind": "vps", "source": S2, "image": self.PLATFORM})
        self.assertNotIn("image", found["units"]["codex-gateway"])
        self.assertEqual(events, [f"DEPLOY_IMAGE_MISSING codex-gateway source={S1[:12]}"])
        self.assertEqual(asked, [("codex-gateway", S1), ("newsletter", S1), ("platform", S2)])
        # Pinned images stay; nothing is looked up again.
        asked.clear()
        self.assertEqual(len(desired.attach_images(found, find)), 1)
        self.assertEqual(asked, [("codex-gateway", S1)])

    def test_an_image_is_its_tag_pinned_by_digest_once_its_provenance_checks_out(self):
        digest = "sha256:" + "4" * 64
        checked: list[tuple[str, str, str]] = []
        with mock.patch.object(desired, "registry_digest", return_value=digest) as lookup:
            find = desired.registry_images("Owner/Cloud", lambda *args: checked.append(args) or True)
            self.assertEqual(find("platform", S2), f"ghcr.io/owner/cloud-platform@{digest}")
            lookup.assert_called_once_with("owner/cloud-platform", "service-" + S2)
            self.assertEqual(checked, [("Owner/Cloud", f"ghcr.io/owner/cloud-platform@{digest}", S2)])
            # A service whose app.toml names the platform's package has its own tags there.
            lookup.reset_mock()
            self.assertEqual(find("books-convert", S1), f"ghcr.io/owner/cloud-platform@{digest}")
            lookup.assert_called_once_with("owner/cloud-platform", "books-convert-" + S1)
            self.assertTrue(desired.pinned(f"ghcr.io/owner/cloud-platform@{digest}", "books-convert"))
            self.assertFalse(desired.pinned(f"ghcr.io/owner/cloud-platform@{digest}", "newsletter"))
            refused = desired.registry_images("owner/cloud", lambda *_: False)
            with self.assertRaisesRegex(desired.DesiredError, "DEPLOY_IMAGE_UNVERIFIED"):
                refused("platform", S2)

    def test_the_registry_answers_a_manifest_s_digest_or_a_fixed_code(self):
        class Answer(io.BytesIO):
            def __init__(self, body: bytes = b"", headers: dict | None = None) -> None:
                super().__init__(body)
                self.headers = headers or {}

        def opener(answers: list[Answer | Exception]):
            def open_(request: object, timeout: int) -> Answer:
                answer = answers.pop(0)
                if isinstance(answer, Exception):
                    raise answer
                return answer

            return open_

        def token() -> Answer:
            return Answer(json.dumps({"token": "t"}).encode())

        body = json.dumps({"layers": [{"digest": "sha256:" + "1" * 64, "size": 9}]}).encode()
        digest = "sha256:" + hashlib.sha256(body).hexdigest()
        for headers in ({"Docker-Content-Digest": digest}, {}):
            with self.subTest(headers=headers):
                found = desired.registry_digest(
                    "o/c-platform", "service-x", opener([token(), Answer(body, headers=headers)])
                )
                self.assertEqual(found, digest)
        # The longest manifest taken: the body padded with JSON whitespace to exactly the cap.
        longest = body + b" " * (desired.MAX_REGISTRY_BYTES - len(body))
        found = desired.registry_digest("o/c-platform", "service-x", opener([token(), Answer(longest)]))
        self.assertEqual(found, "sha256:" + hashlib.sha256(longest).hexdigest())

        class Cut(Answer):
            def read(self, size: int | None = -1) -> bytes:
                raise http.client.IncompleteRead(b"{", 10)

        missing = desired.urllib.error.HTTPError("u", 404, "missing", email.message.Message(), None)
        cases: dict[str, list[Answer | Exception]] = {
            "DEPLOY_IMAGE_MISSING": [token(), missing],
            "DEPLOY_IMAGE_UNREADABLE": [Answer(b"not json")],
        }
        for code, answers in cases.items():
            with self.subTest(code=code), self.assertRaisesRegex(desired.DesiredError, code):
                desired.registry_digest("o/c-platform", "service-x", opener(answers))
        # A digest the body is not, a body that is not a manifest object, an answer cut short (http.client's own
        # exception, not an OSError), or one byte past the cap: still a manifest object once read, so only the length
        # refuses it.
        for answer in (
            Answer(body, headers={"Docker-Content-Digest": "md5:1"}),
            Answer(body, headers={"Docker-Content-Digest": "sha256:" + "5" * 64}),
            Answer(b"[]"),
            Cut(body),
            Answer(longest + b" "),
        ):
            with (
                self.subTest(answer=answer.getvalue()[:20]),
                self.assertRaisesRegex(desired.DesiredError, "DEPLOY_IMAGE_UNREADABLE"),
            ):
                desired.registry_digest("o/c-platform", "service-x", opener([token(), answer]))

    def test_the_pull_token_goes_to_the_registry_alone(self):
        class Answer(io.BytesIO):
            def __init__(self, body: bytes) -> None:
                super().__init__(body)
                self.headers: dict[str, str] = {}

        requests: list[desired.urllib.request.Request] = []
        tokens: list[str] = []

        def opener(request: desired.urllib.request.Request | str, timeout: int) -> Answer:
            answer = Answer(b'{"token": "t"}' if isinstance(request, str) else b"blob")
            if isinstance(request, str):
                tokens.append(request)
            else:
                requests.append(request)
            return answer

        pull = desired.registry_objects("o/c-platform", opener)
        self.assertEqual(pull("blobs", "sha256:1"), b"blob")
        self.assertEqual(pull("manifests", "sha256:2"), b"blob")
        self.assertEqual(len(tokens), 1)
        [request, manifest] = requests
        self.assertNotIn("Accept", request.headers)
        self.assertEqual(manifest.headers["Accept"], desired.MANIFESTS)
        self.assertEqual(request.full_url, "https://ghcr.io/v2/o/c-platform/blobs/sha256:1")
        # A blob's answer is a redirect to another host, which gets the plain headers only.
        self.assertEqual(
            (request.unredirected_hdrs["Authorization"], "Authorization" in request.headers), ("Bearer t", False)
        )

    def test_provenance_is_main_ci_s_build_of_the_commit(self):
        with mock.patch.object(desired.subprocess, "run") as run_:
            run_.return_value.returncode = 0
            self.assertTrue(desired.attested("o/c", "ghcr.io/o/c-platform@sha256:" + "6" * 64, S2))
            command = run_.call_args.args[0]
            self.assertEqual(
                command[:4], ["gh", "attestation", "verify", "oci://ghcr.io/o/c-platform@sha256:" + "6" * 64]
            )
            self.assertEqual(
                command[4:],
                [
                    "--repo",
                    "o/c",
                    "--signer-workflow",
                    "o/c/.github/workflows/ci.yml",
                    "--source-ref",
                    "refs/heads/main",
                    "--source-digest",
                    S2,
                ],
            )
            run_.return_value.returncode = 1
            self.assertFalse(desired.attested("o/c", "image", S2))
            run_.side_effect = OSError
            self.assertFalse(desired.attested("o/c", "image", S2))


class Main(unittest.TestCase):
    def test_a_repository_is_required_and_a_record_keeps_the_observed_files(self):
        self.assertEqual(desired.main([], {"GITHUB_REPOSITORY": "not a repository", "GITHUB_TOKEN": "t"}), 2)
        api = FakeApi(runs_answer([run(10, S0, T1)]) | branch({"releases.json": "{}\n", "old.json": "{}\n"}))
        with (
            mock.patch.object(desired, "Api", return_value=api),
            mock.patch.object(state, "releases", return_value=Record.OBSERVED),
        ):
            output = Path(tempfile.mkdtemp()) / "output"
            environ = {"GITHUB_REPOSITORY": REPO, "GITHUB_TOKEN": "t", "GITHUB_SHA": S0, "GITHUB_RUN_ID": "777"}
            code = desired.main(["--publish", "--github-output", str(output)], environ, lambda _: b"")
        self.assertEqual(code, 0)
        [tree, _, _] = api.writes
        self.assertEqual([entry["path"] for entry in tree[2]["tree"]], ["desired.json", "releases.json"])
        record = json.loads(tree[2]["tree"][0]["content"])
        self.assertEqual(("run" in record, record["failures"], record["retried"]), (False, {}, {}))
        self.assertIn("failed=\n", output.read_text())

    def test_a_run_names_itself_only_when_it_releases(self):
        self.assertEqual(desired.releasing_run({"tasks_deploy": "true", "todofy_deploy": "false"}, "777"), 777)
        self.assertIsNone(desired.releasing_run({"tasks_deploy": "false", "tasks_source": "true"}, "777"))
        self.assertIsNone(desired.releasing_run({"tasks_deploy": "true"}, ""))
        self.assertIsNone(desired.releasing_run({"tasks_deploy": "true"}, "07"))


if __name__ == "__main__":
    unittest.main()
