"""desired.py folds main's green CI plans into the commit each release unit should run, and judges production."""

import base64
import io
import json
import unittest
import zipfile
from datetime import UTC, datetime
from unittest import mock

import desired
import state
from api import ReleaseError

REPO = "owner/cloud"
BASE = "/repos/owner/cloud"
NOW = datetime(2026, 12, 15, 12, 0, tzinfo=UTC)
KNOWN = {"tasks", "todofy", "ui", "platform", "codex-gateway", "website", "newsletter-console"}
S0, S1, S2, S3 = ("0" * 39 + str(n) for n in range(4))
T1, T2, T3 = ("e" * 39 + str(n) for n in range(1, 4))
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
        self.assertEqual(config.controller, "shadow")
        self.assertEqual(config.holds, ())

    def test_a_hold_freezes_or_rolls_one_known_unit_for_at_most_thirty_days(self):
        text = 'controller = "shadow"\n[[hold]]\nunit = "tasks"\nuntil = "2026-12-20T00:00:00Z"\nwhy = " w "\n'
        [hold] = desired.load_config(text, KNOWN, NOW).holds
        self.assertEqual(hold.record(), {"unit": "tasks", "until": "2026-12-20T00:00:00Z", "why": "w"})
        rollback = desired.load_config(text + f'source = "{S1}"\n', KNOWN, NOW).holds[0]
        self.assertEqual(rollback.record()["source"], S1)
        cases = {
            'controller = "on"\n': "DEPLOY_CONFIG_INVALID",
            'controller = "shadow"\nother = 1\n': "DEPLOY_CONFIG_INVALID",
            "controller = \n": "DEPLOY_CONFIG_INVALID",
            text.replace("tasks", "nope"): "DEPLOY_HOLD_UNIT_UNKNOWN",
            text.replace("2026-12-20T00:00:00Z", "tomorrow"): "DEPLOY_HOLD_UNTIL_INVALID",
            text.replace("2026-12-20", "2027-02-20"): "DEPLOY_HOLD_TOO_LONG",
            text.replace('" w "', '""'): "DEPLOY_HOLD_WHY_INVALID",
            text + 'source = "main"\n': "DEPLOY_HOLD_SOURCE_INVALID",
            text + "extra = 1\n": "DEPLOY_HOLD_INVALID",
            text + text.split("\n", 1)[1]: "DEPLOY_HOLD_DUPLICATE",
        }
        for body, code in cases.items():
            with self.subTest(code=code), self.assertRaisesRegex(desired.DesiredError, code):
                desired.load_config(body, KNOWN, NOW)


class Plans(unittest.TestCase):
    def test_units_are_receipt_units(self):
        self.assertEqual(desired.unit_of({"kind": "image", "app": "newsletter"}), ("platform", "vps"))
        self.assertEqual(desired.unit_of({"kind": "image", "app": "kv-store"}), ("kv-store", "vps"))
        self.assertEqual(desired.unit_of({"kind": "extension", "app": "recall"}), ("recall-extension", "extension"))
        self.assertEqual(desired.unit_of({"kind": "website", "app": "website"}), ("website", "website"))
        self.assertEqual(desired.unit_of({"kind": "worker", "app": "tasks"}), ("tasks", "worker"))
        for item in ({"kind": "image", "app": "other"}, {"kind": "other", "app": "tasks"}):
            with self.subTest(item=item), self.assertRaises(desired.DesiredError):
                desired.unit_of(item)

    def test_a_plan_releases_what_ci_selects(self):
        self.assertEqual(
            desired.plan_units(plan(S0, T1, ["tasks", "newsletter"])), ({"tasks": "worker", "platform": "vps"}, set())
        )
        released, checks = desired.plan_units(plan(S0, T1, ["website"], recipes=[RECIPE]))
        self.assertEqual(released, {"website": "website", "newsletter-console": "worker"})
        self.assertEqual(checks, {"tasks", "todofy"})
        released, checks = desired.plan_units(plan(S0, T1, [], recipes=[RECIPE], release_all=True))
        self.assertEqual(set(released), {"newsletter-console", "tasks", "todofy"})
        self.assertEqual(checks, set())
        with self.assertRaisesRegex(desired.DesiredError, "DEPLOY_PLAN_INVALID"):
            desired.plan_units({"releases": []})


class Fold(unittest.TestCase):
    PREVIOUS = {  # noqa: RUF012
        "format": desired.FORMAT,
        "green": run(10, S0, T1),
        "units": {
            "tasks": {"kind": "worker", "source": S0, "run": None},
            "todofy": {"kind": "worker", "source": S0, "run": None},
            "platform": {"kind": "vps", "source": S0, "run": None},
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
        self.assertEqual(found["units"]["platform"]["source"], S2)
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
    DESIRED = {"units": {"tasks": {"source": S2}, "todofy": {"source": S1}, "recall-extension": {"source": S2}}}  # noqa: RUF012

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

    def test_a_hold_keeps_a_unit_or_rolls_it_back_until_it_expires(self):
        observed = {"tasks": {"source": S1}, "todofy": {"source": S2}}
        freeze = desired.Hold("tasks", datetime(2026, 12, 16, tzinfo=UTC), "w")
        rollback = desired.Hold("todofy", datetime(2026, 12, 16, tzinfo=UTC), "w", S0)
        expired = desired.Hold("tasks", datetime(2026, 12, 14, tzinfo=UTC), "w")
        self.assertEqual(self.verdicts(observed, (freeze, rollback))["tasks"], "held")
        found = desired.judge(self.DESIRED, observed, (rollback,), chain({}), NOW)["todofy"]
        self.assertEqual(found, {"state": "due", "desired": S0, "observed": S2})
        self.assertEqual(self.verdicts(observed, (expired,))["tasks"], "due")


class FakeApi:
    def __init__(self, answers: dict[str, object]) -> None:
        self.answers = answers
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


def runs_answer(runs: list[dict]) -> dict:
    path = f"{BASE}/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page={desired.GREEN_PAGE}"
    return {
        path: {
            "workflow_runs": [
                {
                    "id": item["id"],
                    "head_sha": item["source"],
                    "head_commit": {"tree_id": item["tree"]},
                    "head_branch": "main",
                    "event": "push",
                    "conclusion": "success",
                    "html_url": item["run"],
                }
                for item in reversed(runs)
            ]
            + [{"id": 99, "head_sha": S3, "head_branch": "main", "event": "push", "conclusion": "success"}]
        }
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
    OBSERVED = {  # noqa: RUF012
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
        self.assertEqual(folded, 0)
        self.assertEqual(found["green"], run(11, S1, T1))
        self.assertEqual(set(found["units"]), {"tasks", "todofy"})
        self.assertEqual(
            {unit: verdict["state"] for unit, verdict in found["convergence"].items()},
            {"tasks": "converged", "todofy": "converged"},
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
        self.assertEqual(events, [f"DEPLOY_DESIRED_DUE todofy desired={S2[:12]} observed={S0[:12]}"])
        self.assertEqual(
            desired.summary(found, folded),
            f"DEPLOY_DESIRED controller=shadow green={S2[:12]} folded=1 units=2 due=1 held=0 unknown=0",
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


class Main(unittest.TestCase):
    def test_a_repository_is_required_and_a_record_keeps_the_observed_files(self):
        self.assertEqual(desired.main([], {"GITHUB_REPOSITORY": "not a repository", "GITHUB_TOKEN": "t"}), 2)
        api = FakeApi(runs_answer([run(10, S0, T1)]) | branch({"releases.json": "{}\n", "old.json": "{}\n"}))
        with (
            mock.patch.object(desired, "Api", return_value=api),
            mock.patch.object(state, "releases", return_value=Record.OBSERVED),
        ):
            code = desired.main(
                ["--publish"], {"GITHUB_REPOSITORY": REPO, "GITHUB_TOKEN": "t", "GITHUB_SHA": S0}, lambda _: b""
            )
        self.assertEqual(code, 0)
        [tree, _, _] = api.writes
        self.assertEqual([entry["path"] for entry in tree[2]["tree"]], ["desired.json", "releases.json"])


if __name__ == "__main__":
    unittest.main()
