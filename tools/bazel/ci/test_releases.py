"""Release selection follows declared Bazel targets and preserves publication boundaries."""

import contextlib
import datetime as dt
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
import urllib.error
import urllib.request
import zipfile
from functools import partial
from pathlib import Path
from typing import ClassVar
from unittest import mock

import releases
from releases import (
    DEFAULT_REUSE_MODE,
    REUSE_LOOKUP_FAILED,
    SHADOW_KEYS,
    AnonymousRedirect,
    artifact_name,
    baseline_outputs,
    bounded_reads,
    branch_runs,
    github_get,
    job_name,
    outputs,
    recipe_checks,
    report_shadow,
    reusable_artifacts,
    reusable_private_check,
    reuse_decision,
    reuse_mode,
    run_jobs,
    select,
    shadow_line,
    successful_main_base,
)


def http_error(code):
    return urllib.error.HTTPError("https://api.example.com/x", code, "synthetic", {}, io.BytesIO(b"{}"))


class Opener:
    """Serve scripted outcomes in order: an exception to raise or a JSON body to return."""

    def __init__(self, *outcomes):
        self.outcomes = list(outcomes)
        self.requests = []

    def __call__(self, request, timeout):
        self.requests.append((request.get_method(), request.full_url, timeout))
        outcome = self.outcomes[min(len(self.requests), len(self.outcomes)) - 1]
        if isinstance(outcome, BaseException):
            raise outcome
        return io.BytesIO(outcome)


TREE = "c" * 40


def release(app, kind="worker", target=None):
    return {"app": app, "kind": kind, "target": target or f"//{app}:{app}"}


def worker_batch(*workers):
    """The artifact matrix's one entry for the Worker archives (releases.artifact_matrix)."""
    return {
        "app": "selected",
        "apps": [item["app"] for item in workers],
        "builds": [{"app": item["app"], "target": item["target"]} for item in workers],
        "kind": "worker",
    }


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.catalog = [
            release("tasks"),
            release("recall"),
            release("recall", "extension"),
            release("website", "website"),
            release("website-relay"),
            release("newsletter", "image"),
            release("platform", "image"),
            release("codex-gateway", "image"),
        ]

    def test_worker_and_extension_remain_independent(self):
        extension = self.catalog[2]
        values = outputs(self.catalog, select(self.catalog, [extension]), {})
        self.assertEqual(values["recall_extension_publish"], "true")
        self.assertEqual(values["recall_deploy"], "false")
        self.assertEqual(values["tasks_deploy"], "false")

    def test_each_vps_service_releases_alone(self):
        for app in ("newsletter", "platform", "codex-gateway"):
            with self.subTest(app=app):
                self.assertEqual(select(self.catalog, [release(app, "image")]), [release(app, "image")])

    def test_dispatch_selects_only_the_requested_release(self):
        self.assertEqual(select(self.catalog, [], "tasks"), [release("tasks")])
        self.assertEqual(select(self.catalog, [], "website"), [release("website", "website")])
        with self.assertRaises(ValueError):
            select(self.catalog, [], "unknown")

    def test_reused_artifacts_do_not_skip_deployment_selection(self):
        values = outputs(
            self.catalog,
            [release("tasks")],
            {"id": "42", "url": "https://example.test/run"},
        )
        self.assertEqual(values["tasks_deploy"], "true")
        self.assertEqual(values["has_artifacts"], "false")
        self.assertEqual(values["artifact_run_id"], "42")

    def test_missing_or_skipped_artifact_job_is_not_reused(self):
        artifact = release("tasks")

        def get(path):
            if path.endswith("/runs/99"):
                return {"workflow_id": 7}
            if "/workflows/7/runs?" in path:
                return {
                    "workflow_runs": [
                        {
                            "id": 42,
                            "head_sha": "a" * 40,
                            "head_branch": "codex/test",
                            "event": "push",
                            "workflow_id": 7,
                            "conclusion": "success",
                            "html_url": "https://example.test/run",
                        }
                    ]
                }
            if "/artifacts?" in path:
                return {"artifacts": [{"name": "worker-tasks-" + TREE, "expired": False}]}
            return {
                "jobs": [
                    {"name": "CI gate", "status": "completed", "conclusion": "success"},
                    {
                        "name": job_name(artifact),
                        "status": "completed",
                        "conclusion": "skipped",
                    },
                ]
            }

        self.assertEqual(reusable_artifacts("owner/repo", "99", "a" * 40, TREE, [artifact], get=get), {})

    def test_green_exact_revision_branch_artifact_is_reused(self):
        artifact = release("tasks")

        def get(path):
            if path.endswith("/runs/99"):
                return {"workflow_id": 7}
            if "/artifacts?" in path:
                return {"artifacts": [{"name": "worker-tasks-" + TREE, "expired": False}]}
            if "/workflows/7/runs?" in path:
                return {
                    "workflow_runs": [
                        {
                            "id": 41,
                            "head_sha": "b" * 40,
                            "head_branch": "codex/old",
                            "event": "push",
                            "workflow_id": 7,
                            "conclusion": "success",
                            "html_url": "https://example.test/old",
                        },
                        {
                            "id": 42,
                            "head_sha": "a" * 40,
                            "head_branch": "codex/test",
                            "event": "push",
                            "workflow_id": 7,
                            "conclusion": "success",
                            "html_url": "https://example.test/run",
                        },
                    ]
                }
            return {
                "jobs": [
                    {"name": name, "status": "completed", "conclusion": "success"}
                    for name in ("CI gate", job_name(artifact))
                ]
            }

        self.assertEqual(
            reusable_artifacts("owner/repo", "99", "a" * 40, TREE, [artifact], get=get)["id"],
            "42",
        )

        def expired(path):
            result = get(path)
            if "artifacts" in result:
                result["artifacts"][0]["expired"] = True
            return result

        self.assertEqual(
            reusable_artifacts("owner/repo", "99", "a" * 40, TREE, [artifact], get=expired),
            {},
        )

    def test_worker_archives_are_named_by_tree_and_commit_stamped_artifacts_by_sha(
        self,
    ):
        sha = "a" * 40
        self.assertEqual(
            [artifact_name(item, sha, TREE) for item in self.catalog if item["kind"] != "website"],
            [
                "worker-tasks-" + TREE,
                "worker-recall-" + TREE,
                "recall-extensions-" + sha,
                "worker-website-relay-" + TREE,
                "newsletter-image-" + sha,
                "platform-image-" + sha,
                "codex-gateway-image-" + sha,
            ],
        )

    def test_exact_sha_reuse_needs_the_tree_named_worker_and_sha_named_image(self):
        selected = [release("tasks"), release("newsletter", "image")]

        def get_with(names):
            def get(path):
                if path.endswith("/runs/99"):
                    return {"workflow_id": 7}
                if "/workflows/7/runs?" in path:
                    return {
                        "workflow_runs": [
                            {
                                "id": 42,
                                "head_sha": "a" * 40,
                                "head_branch": "codex/test",
                                "event": "push",
                                "workflow_id": 7,
                                "conclusion": "success",
                                "html_url": "https://example.test/run",
                            }
                        ]
                    }
                if "/artifacts?" in path:
                    return {"artifacts": [{"name": name, "expired": False} for name in names]}
                return {
                    "jobs": [
                        {"name": name, "status": "completed", "conclusion": "success"}
                        for name in ("CI gate", *map(job_name, selected))
                    ]
                }

            return get

        def reuse(names):
            return reusable_artifacts("owner/repo", "99", "a" * 40, TREE, selected, get=get_with(names))

        self.assertEqual(
            reuse(["worker-tasks-" + TREE, "newsletter-image-" + "a" * 40])["id"],
            "42",
        )
        # A run from before tree names holds only SHA-named Worker archives: main builds its own.
        self.assertEqual(reuse(["worker-tasks-" + "a" * 40, "newsletter-image-" + "a" * 40]), {})
        self.assertEqual(reuse(["worker-tasks-" + TREE, "newsletter-image-" + TREE]), {})

    def test_failed_publish_remains_in_the_cumulative_main_diff(self):
        def get(path):
            if path.endswith("/runs/99"):
                return {"workflow_id": 7}
            return {
                "workflow_runs": [
                    {
                        "id": 41,
                        "head_sha": "older",
                        "head_branch": "main",
                        "event": "push",
                        "workflow_id": 7,
                        "conclusion": "success",
                    },
                    {
                        "id": 42,
                        "head_sha": "newer",
                        "head_branch": "main",
                        "event": "push",
                        "workflow_id": 7,
                        "conclusion": "failure",
                    },
                ]
            }

        self.assertEqual(successful_main_base(["newer", "older"], "owner/repo", "99", get), "older")

    def test_reusable_private_check_accepts_only_green_exact_sha_branch_run(self):
        sha = "a" * 40

        def get(path):
            if path.endswith("/runs/99"):
                return {"workflow_id": 7}
            if "/workflows/7/runs?" in path:
                return {
                    "workflow_runs": [
                        {
                            "id": 41,
                            "head_sha": "b" * 40,
                            "head_branch": "feat/old",
                            "event": "push",
                            "workflow_id": 7,
                            "conclusion": "success",
                        },
                        {
                            "id": 99,
                            "head_sha": sha,
                            "head_branch": "main",
                            "event": "push",
                            "workflow_id": 7,
                            "conclusion": "success",
                        },
                        {
                            "id": 42,
                            "head_sha": sha,
                            "head_branch": "feat/ready",
                            "event": "push",
                            "workflow_id": 7,
                            "conclusion": "success",
                        },
                    ]
                }
            return {
                "jobs": [
                    {"name": "CI gate", "status": "completed", "conclusion": "success"},
                    {
                        "name": "Private Bazel / Build and test pinned private sources",
                        "status": "completed",
                        "conclusion": "success",
                    },
                ]
            }

        self.assertTrue(reusable_private_check("owner/repo", "99", sha, get))

        def missing_private_job(path):
            data = get(path)
            if "jobs" in data:
                data["jobs"][1]["conclusion"] = "skipped"
            return data

        self.assertFalse(reusable_private_check("owner/repo", "99", sha, missing_private_job))


WORKERS = (
    "dashboard",
    "fleet",
    "links",
    "mail-hero",
    "mailsort",
    "model-router",
    "newsletter-console",
    "personal-mcp",
    "recall",
    "storage",
    "tasks",
    "todofy",
    "watch",
    "website-relay",
)
RECIPE = {
    "kind": "worker",
    "target": "//tools/cloud-release:worker_recipe",
    "users": sorted(WORKERS),
    "canary": "newsletter-console",
}


class RecipeSelectionTests(unittest.TestCase):
    """A changed shared recipe really releases its canary and checks its other users; Release-All releases them all."""

    def setUp(self):
        self.catalog = [
            *(release(app) for app in WORKERS),
            release("recall", "extension"),
            release("website", "website"),
            release("newsletter", "image"),
            release("platform", "image"),
            release("codex-gateway", "image"),
        ]

    def plan(self, affected, *, recipes=(), release_all=False):
        selected = select(self.catalog, affected, recipes=list(recipes), release_all=release_all)
        checks = recipe_checks(self.catalog, selected, list(recipes), release_all=release_all)
        return outputs(self.catalog, selected, {}, checks=checks, release_all=release_all)

    @staticmethod
    def deploying(values):
        return sorted(
            key.removesuffix("_deploy") for key, value in values.items() if key.endswith("_deploy") and value == "true"
        )

    @staticmethod
    def checked(values):
        return [item["app"] for item in json.loads(values["recipe_check_matrix"])["include"]]

    def test_recipe_only_change_releases_the_canary_and_checks_the_other_thirteen(self):
        values = self.plan([], recipes=[RECIPE])
        self.assertEqual(self.deploying(values), ["newsletter_console"])
        self.assertEqual(values["recipe_check"], "true")
        self.assertEqual(self.checked(values), sorted(set(WORKERS) - {"newsletter-console"}))
        self.assertEqual(len(self.checked(values)), 13)
        self.assertEqual(values["release_all"], "false")
        self.assertEqual(values["has_artifacts"], "true")
        self.assertEqual(
            json.loads(values["artifact_matrix"])["include"],
            [worker_batch(release("newsletter-console"))],
        )

    def test_recipe_and_app_change_release_both_and_check_the_other_twelve(self):
        values = self.plan([release("links")], recipes=[RECIPE])
        self.assertEqual(self.deploying(values), ["links", "newsletter_console"])
        self.assertEqual(
            self.checked(values),
            sorted(set(WORKERS) - {"links", "newsletter-console"}),
        )
        self.assertEqual(len(self.checked(values)), 12)

    def test_a_changed_canary_alone_checks_nothing(self):
        values = self.plan([release("newsletter-console")])
        self.assertEqual(self.deploying(values), ["newsletter_console"])
        self.assertEqual(values["recipe_check"], "false")
        self.assertEqual(values["recipe_check_matrix"], '{"include":[]}')

    def test_release_all_releases_every_worker_and_checks_none(self):
        for recipes in ([], [RECIPE]):
            with self.subTest(recipes=bool(recipes)):
                values = self.plan([], recipes=recipes, release_all=True)
                self.assertEqual(
                    self.deploying(values),
                    sorted(app.replace("-", "_") for app in WORKERS),
                )
                self.assertEqual(values["recall_extension_publish"], "false")
                self.assertEqual(values["platform_deploy"], "false")
                self.assertEqual(values["recipe_check"], "false")
                self.assertEqual(values["recipe_check_matrix"], '{"include":[]}')
                self.assertEqual(values["release_all"], "true")
                # One job builds all fourteen archives.
                (entry,) = json.loads(values["artifact_matrix"])["include"]
                self.assertEqual(entry, worker_batch(*(release(app) for app in sorted(WORKERS))))
                self.assertEqual(len(entry["apps"]), 14)

    def test_dispatch_ignores_recipes_and_release_all(self):
        for requested, expected in (
            ("all", {item["app"] for item in self.catalog}),
            ("both", {"todofy", "mail-hero"}),
            ("links", {"links"}),
        ):
            with self.subTest(requested=requested):
                plain = select(self.catalog, [], requested)
                self.assertEqual(
                    select(
                        self.catalog,
                        [],
                        requested,
                        recipes=[RECIPE],
                        release_all=True,
                    ),
                    plain,
                )
                self.assertEqual({item["app"] for item in plain}, expected)

    def select_command(self, plan, *args):
        with tempfile.TemporaryDirectory() as temporary:
            path = os.path.join(temporary, "plan.json")
            with open(path, "w", encoding="utf-8") as handle:
                json.dump(plan, handle)
            env = {
                key: value
                for key, value in os.environ.items()
                if key not in {"GITHUB_OUTPUT", "GITHUB_EVENT_NAME", "GITHUB_REF"}
            }
            result = subprocess.run(
                [sys.executable, releases.__file__, "select", "--plan", path, *args],
                env={**env, "GITHUB_EVENT_NAME": "pull_request"},
                capture_output=True,
                text=True,
                check=True,
            )
        return dict(line.split("=", 1) for line in result.stdout.splitlines())

    def test_select_command_applies_the_plan_recipes_only_on_a_push(self):
        plan = {
            "tree": TREE,
            "release_catalog": self.catalog,
            "releases": [release("links")],
            "recipes": [RECIPE],
            "release_all": False,
        }
        pushed = self.select_command(plan)
        self.assertEqual(self.deploying(pushed), ["links", "newsletter_console"])
        self.assertEqual(len(self.checked(pushed)), 12)
        dispatched = self.select_command(plan, "--app", "links")
        self.assertEqual(self.deploying(dispatched), ["links"])
        self.assertEqual(dispatched["recipe_check"], "false")
        everything = self.select_command({**plan, "release_all": True})
        self.assertEqual(len(self.deploying(everything)), 14)
        self.assertEqual(everything["release_all"], "true")
        self.assertEqual(everything["recipe_check"], "false")


@mock.patch.dict(os.environ, {"GH_TOKEN": "synthetic-token", "GITHUB_API_URL": "https://api.example.com"})
class GitHubReadRetryTests(unittest.TestCase):
    def read(self, opener):
        sleeps = []
        return partial(github_get, opener=opener, sleep=sleeps.append), sleeps

    def test_server_error_then_success_retries_the_same_get(self):
        opener = Opener(http_error(502), b'{"workflow_id": 7}')
        get, sleeps = self.read(opener)
        self.assertEqual(get("/repos/owner/repo/actions/runs/1"), {"workflow_id": 7})
        self.assertEqual(sleeps, [2])
        self.assertEqual(
            opener.requests,
            [("GET", "https://api.example.com/repos/owner/repo/actions/runs/1", 20)] * 2,
        )

    def test_lost_connections_and_timeouts_are_retried(self):
        for failure in (
            urllib.error.URLError("synthetic"),
            TimeoutError("synthetic"),
            ConnectionResetError("synthetic"),
        ):
            with self.subTest(failure=type(failure).__name__):
                opener = Opener(failure, http_error(504), b"{}")
                get, sleeps = self.read(opener)
                self.assertEqual(get("/x"), {})
                self.assertEqual(sleeps, [2, 5])
                self.assertEqual(len(opener.requests), 3)

    def test_client_errors_are_not_retried(self):
        for code in (403, 404):
            with self.subTest(code=code):
                opener = Opener(http_error(code), b"{}")
                get, sleeps = self.read(opener)
                with self.assertRaises(urllib.error.HTTPError) as raised:
                    get("/x")
                self.assertEqual(raised.exception.code, code)
                self.assertEqual(len(opener.requests), 1)
                self.assertEqual(sleeps, [])

    def test_exhaustion_raises_and_the_main_base_still_fails_closed(self):
        opener = Opener(http_error(502))
        get, sleeps = self.read(opener)
        with self.assertRaises(urllib.error.HTTPError) as raised:
            get("/x")
        self.assertEqual(raised.exception.code, 502)
        self.assertEqual(len(opener.requests), 3)
        self.assertEqual(sleeps, [2, 5])

        opener = Opener(urllib.error.URLError("synthetic"))
        get, _ = self.read(opener)
        with self.assertRaises(urllib.error.URLError):
            successful_main_base(["a" * 40], "owner/repo", "99", get)
        self.assertEqual(len(opener.requests), 3)


class JobListingTests(unittest.TestCase):
    def listing(self, total):
        jobs = [
            {"name": f"Bazel (group {index})", "status": "completed", "conclusion": "success"}
            for index in range(total - 1)
        ] + [{"name": "CI gate", "status": "completed", "conclusion": "success"}]
        paths = []

        def get(path):
            paths.append(path)
            if path.endswith("/runs/99"):
                return {"workflow_id": 7}
            if "/workflows/7/runs?" in path:
                return {
                    "workflow_runs": [
                        {
                            "id": 42,
                            "head_sha": "a" * 40,
                            "head_branch": "feature/ready",
                            "event": "push",
                            "workflow_id": 7,
                            "conclusion": "success",
                        }
                    ]
                }
            page = int(path.rsplit("&page=", 1)[1])
            return {"total_count": total, "jobs": jobs[(page - 1) * 50 : page * 50]}

        return get, paths

    def test_jobs_are_paged_at_fifty_until_total_count(self):
        for total in (49, 50, 120):
            with self.subTest(total=total):
                get, paths = self.listing(total)
                jobs = run_jobs("owner/repo", 42, get)
                self.assertEqual(len(jobs), total)
                pages = -(-total // 50)
                self.assertEqual(
                    paths,
                    [
                        f"/repos/owner/repo/actions/runs/42/jobs?filter=latest&per_page=50&page={page}"
                        for page in range(1, pages + 1)
                    ],
                )

    def test_private_reuse_sees_required_jobs_beyond_the_first_page(self):
        get, paths = self.listing(120)

        def with_private(path):
            data = get(path)
            if "/jobs?" in path and "&page=3" in path:
                data["jobs"] = data["jobs"] + [
                    {
                        "name": "Private Bazel / Build and test pinned private sources",
                        "status": "completed",
                        "conclusion": "success",
                    }
                ]
            return data

        self.assertTrue(reusable_private_check("owner/repo", "99", "a" * 40, with_private))
        self.assertTrue(all("per_page=100" not in path for path in paths if "/jobs?" in path))


MAIN_BASE = "b" * 40
OTHER_BASE = "e" * 40
OTHER_TREE = "f" * 40
REPOSITORY = "owner/repo"
CURRENT = "99"


def plan_zip(plan):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as bundle:
        bundle.writestr("bazel-plan.json", json.dumps(plan))
    return buffer.getvalue()


def plan(base=MAIN_BASE, tree=TREE, **extra):
    return {"tree": tree, "base": base, "groups": {}, "releases": [], "main_always": [], **extra}


class World:
    """GitHub as the reuse lookup reads it: the current main run, branch runs nominated by their plan artifact,
    their commits' trees, latest jobs and plan archives. A path nobody scripted is a test failure."""

    def __init__(self):
        self.listing = []
        self.runs = {CURRENT: {"workflow_id": 7}}
        self.trees = {}
        self.jobs = {}
        self.archives = {}
        self.paths = []
        self.downloads = []

    def add(
        self,
        run_id,
        *,
        sha=None,
        tree=TREE,
        branch="feature/ready",
        listed_branch=None,
        workflow=7,
        event="push",
        conclusion="success",
        gate="success",
        private="success",
        expired=False,
        name=None,
        document=None,
        created_at=None,
    ):
        run_id = str(run_id)
        sha = sha or run_id.rjust(40, "a")
        self.listing.append(
            {
                "id": 1000 + int(run_id),
                "name": name or "bazel-plan-" + TREE,
                "expired": expired,
                "created_at": created_at or f"2026-12-01T00:{int(run_id) % 60:02d}:00Z",
                "workflow_run": {"id": int(run_id), "head_branch": listed_branch or branch, "head_sha": sha},
            }
        )
        self.runs[run_id] = {
            "id": int(run_id),
            "workflow_id": workflow,
            "event": event,
            "conclusion": conclusion,
            "head_branch": branch,
            "head_sha": sha,
            "html_url": f"https://github.com/{REPOSITORY}/actions/runs/{run_id}",
        }
        self.trees[sha] = tree
        self.jobs[run_id] = [
            {"name": "CI gate", "status": "completed", "conclusion": gate},
            {
                "name": "Private Bazel / Build and test pinned private sources",
                "status": "completed",
                "conclusion": private,
            },
        ]
        self.archives[str(1000 + int(run_id))] = plan_zip(plan() if document is None else document)

    def get(self, path):
        self.paths.append(path)
        prefix = f"/repos/{REPOSITORY}/"
        assert path.startswith(prefix), path
        rest = path[len(prefix) :]
        if rest == f"actions/artifacts?name=bazel-plan-{TREE}&per_page=100":
            return {"total_count": len(self.listing), "artifacts": self.listing}
        if rest.startswith("git/commits/"):
            return {"sha": rest.rsplit("/", 1)[1], "tree": {"sha": self.trees[rest.rsplit("/", 1)[1]]}}
        if rest.startswith("actions/runs/") and "/jobs?filter=latest&per_page=50&page=1" in rest:
            jobs = self.jobs[rest.split("/")[2]]
            return {"total_count": len(jobs), "jobs": jobs}
        if rest.startswith("actions/runs/") and rest.count("/") == 2:
            return self.runs[rest.rsplit("/", 1)[1]]
        raise AssertionError("unscripted read " + path)

    def download(self, path):
        self.downloads.append(path)
        artifact = path.removeprefix(f"/repos/{REPOSITORY}/actions/artifacts/").removesuffix("/zip")
        return self.archives[artifact]

    def decide(self, base=MAIN_BASE, tree=TREE):
        return reuse_decision(REPOSITORY, CURRENT, tree, base, get=self.get, download=self.download)

    def read_runs(self):
        return [path.rsplit("/", 1)[1] for path in self.paths if path.count("/") == 6 and "/actions/runs/" in path]


class ReuseModeTests(unittest.TestCase):
    def test_unset_or_empty_is_tree_sha_is_the_rollback_and_other_values_stop_the_run(self):
        """Tree reuse is the default since the switch; `sha` restores the exact-SHA rule."""
        self.assertEqual(DEFAULT_REUSE_MODE, "tree")
        self.assertEqual(reuse_mode({}), "tree")
        self.assertEqual(reuse_mode({"CI_REUSE_MODE": ""}), "tree")
        self.assertEqual(reuse_mode({"CI_REUSE_MODE": "sha"}), "sha")
        self.assertEqual(reuse_mode({"CI_REUSE_MODE": "tree"}), "tree")
        for value in ("bogus", "TREE", " tree", "tree ", "full", "none", "true", "SHA", "sha\n"):
            with self.subTest(value=value), self.assertRaises(ValueError) as raised:
                reuse_mode({"CI_REUSE_MODE": value})
            # One fixed code and message, whatever the value: the variable is never echoed.
            self.assertIsInstance(raised.exception, releases.ReuseModeError)
            self.assertEqual(
                str(raised.exception),
                "REUSE_MODE_INVALID: CI_REUSE_MODE must be 'sha' or 'tree' (unset means 'tree')",
            )


class GreenBranchRunTests(unittest.TestCase):
    def test_only_proven_green_branch_runs_of_this_workflow_and_tree_are_candidates(self):
        world = World()
        world.add(50)
        # Forged: the artifact is named after this tree, but the branch commit has another tree.
        world.add(51, tree=OTHER_TREE)
        world.add(52, workflow=8)
        world.add(53, branch="main")
        world.add(54, listed_branch="feature/x", branch="main")
        world.add(55, expired=True)
        world.add(56, gate="failure")
        world.add(57, event="workflow_dispatch")
        world.add(58, conclusion="failure")
        world.add(59, gate="skipped")
        world.add(int(CURRENT))
        world.add(60, name="bazel-plan-" + OTHER_TREE)
        world.runs[CURRENT] = {"workflow_id": 7}
        runs = branch_runs(REPOSITORY, CURRENT, TREE, world.get, limit=20)
        self.assertEqual([run["id"] for run in runs], ["50"])
        self.assertEqual(
            runs[0],
            {
                "id": "50",
                "url": f"https://github.com/{REPOSITORY}/actions/runs/50",
                "head_sha": "50".rjust(40, "a"),
                "plan_artifact": "1050",
                "private_check": True,
                "green": True,
                "passed": {"CI gate", "Private Bazel / Build and test pinned private sources"},
            },
        )
        read = world.read_runs()
        # The listing alone rules out main, expired, other-name and current-run artifacts: their runs are never read.
        for skipped in ("53", "55", "60"):
            self.assertNotIn(skipped, read)
        self.assertEqual(read.count(CURRENT), 1)
        # The tree is re-read from the commit, never taken from the artifact name.
        self.assertIn(f"/repos/{REPOSITORY}/git/commits/" + "51".rjust(40, "a"), world.paths)

    def test_a_red_or_cancelled_run_is_a_candidate_only_when_asked_and_names_its_passed_jobs(self):
        world = World()
        world.add(50, conclusion="failure", gate="failure")
        world.add(51, conclusion="cancelled", gate="cancelled", private="cancelled")
        world.add(52, conclusion=None, gate="skipped", private="skipped")
        # Still not proven: another workflow, main, another tree and a dispatch.
        world.add(53, workflow=8)
        world.add(54, listed_branch="feature/x", branch="main")
        world.add(55, tree=OTHER_TREE)
        world.add(56, event="workflow_dispatch")
        self.assertEqual(branch_runs(REPOSITORY, CURRENT, TREE, world.get, limit=20), [])
        runs = branch_runs(REPOSITORY, CURRENT, TREE, world.get, limit=20, green=False)
        self.assertEqual(
            {run["id"]: run["passed"] for run in runs},
            {"50": {"Private Bazel / Build and test pinned private sources"}, "51": set(), "52": set()},
        )
        self.assertFalse(any(run["green"] for run in runs))

    def test_the_newest_five_nominations_bound_the_reads(self):
        world = World()
        for run_id in range(10, 17):
            world.add(run_id, created_at=f"2026-12-01T00:00:{run_id:02d}Z")
        runs = branch_runs(REPOSITORY, CURRENT, TREE, world.get)
        self.assertEqual([run["id"] for run in runs], ["16", "15", "14", "13", "12"])
        self.assertEqual(sorted(set(world.read_runs()) - {CURRENT}), ["12", "13", "14", "15", "16"])

    def test_a_run_whose_private_check_did_not_pass_is_still_a_candidate_without_it(self):
        world = World()
        world.add(50, private="skipped")
        [run] = branch_runs(REPOSITORY, CURRENT, TREE, world.get)
        self.assertFalse(run["private_check"])


class ReuseDecisionTests(unittest.TestCase):
    def test_same_base_is_full_and_another_base_is_partial(self):
        world = World()
        world.add(50, document=plan(base=MAIN_BASE))
        decision = world.decide()
        self.assertEqual(
            decision,
            {
                "scope": "full",
                "reason": "SAME_TREE_SAME_BASE",
                "run_id": "50",
                "run_url": f"https://github.com/{REPOSITORY}/actions/runs/50",
                "branch_head_sha": "50".rjust(40, "a"),
                "private_check": True,
            },
        )
        self.assertEqual(world.downloads, [f"/repos/{REPOSITORY}/actions/artifacts/1050/zip"])
        partial_scope = world.decide(base=OTHER_BASE)
        self.assertEqual((partial_scope["scope"], partial_scope["reason"]), ("partial", "SAME_TREE_OTHER_BASE"))

    def test_the_newest_full_run_wins_over_a_newer_partial_one(self):
        """Stacked branches after a failed main run: the newest same-tree run has another base, an older one main's."""
        world = World()
        world.add(60, document=plan(base=OTHER_BASE), created_at="2026-12-01T00:10:00Z")
        world.add(50, document=plan(base=MAIN_BASE), created_at="2026-12-01T00:05:00Z")
        world.add(40, document=plan(base=MAIN_BASE), created_at="2026-12-01T00:01:00Z")
        decision = world.decide()
        self.assertEqual(
            (decision["scope"], decision["reason"], decision["run_id"]), ("full", "SAME_TREE_SAME_BASE", "50")
        )
        # Plans are read newest first and only until the first full one.
        zips = [f"/repos/{REPOSITORY}/actions/artifacts/{artifact}/zip" for artifact in (1060, 1050, 1040)]
        self.assertEqual(world.downloads, zips[:2])

        # Without a full plan the newest partial run is named, after every plan was read.
        world.downloads.clear()
        decision = world.decide(base="9" * 40)
        self.assertEqual(
            (decision["scope"], decision["reason"], decision["run_id"]), ("partial", "SAME_TREE_OTHER_BASE", "60")
        )
        self.assertEqual(world.downloads, zips)

        # A decision is never made on part of the candidates: a plan that cannot be read fails the lookup.
        world.archives["1040"] = b"not a zip"
        self.assertEqual(world.decide(base="9" * 40), releases.not_reused(REUSE_LOOKUP_FAILED))

    def test_plans_without_this_tree_or_main_always_are_skipped(self):
        legacy = plan()
        del legacy["main_always"]
        for unusable in (legacy, plan(tree=OTHER_TREE), plan(main_always=None), ["not", "a", "plan"]):
            with self.subTest(plan=unusable):
                world = World()
                world.add(50, document=unusable)
                self.assertEqual(world.decide(), {**releases.not_reused("NO_USABLE_PLAN")})
                world.add(49, document=plan(base=OTHER_BASE), created_at="2026-11-30T00:00:00Z")
                decision = world.decide()
                self.assertEqual((decision["scope"], decision["run_id"]), ("partial", "49"))

    def test_no_green_run_of_this_tree_is_scope_none(self):
        world = World()
        world.add(51, tree=OTHER_TREE)
        self.assertEqual(world.decide(), releases.not_reused("NO_GREEN_TREE_RUN"))
        self.assertEqual(world.downloads, [])

    def test_every_lookup_error_is_scope_none_never_an_exception(self):
        def failing(error):
            def read(path):
                raise error

            return read

        world = World()
        world.add(50)
        for get, download in (
            (failing(http_error(502)), world.download),
            (failing(http_error(403)), world.download),
            (failing(urllib.error.URLError("synthetic")), world.download),
            (failing(TimeoutError("budget")), world.download),
            (failing(KeyError("GH_TOKEN")), world.download),
            (world.get, failing(http_error(404))),
            (world.get, failing(urllib.error.URLError("synthetic"))),
            (world.get, lambda path: b"not a zip"),
            (world.get, lambda path: plan_zip(plan())[:-20]),
            (lambda path: {"unexpected": "shape"}, world.download),
        ):
            with self.subTest(get=get, download=download):
                self.assertEqual(
                    reuse_decision(REPOSITORY, CURRENT, TREE, MAIN_BASE, get=get, download=download),
                    releases.not_reused(REUSE_LOOKUP_FAILED),
                )
        for tree in ("", "c" * 39, "C" * 40):
            with self.subTest(tree=tree):
                self.assertEqual(world.decide(tree=tree), releases.not_reused(REUSE_LOOKUP_FAILED))


class Clock:
    """Monotonic time that only requests and sleeps advance."""

    def __init__(self):
        self.now = 1000.0
        self.sleeps = []

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += seconds


@mock.patch.dict(os.environ, {"GH_TOKEN": "synthetic-token", "GITHUB_API_URL": "https://api.example.com"})
class BoundedReadTests(unittest.TestCase):
    def test_the_lookup_budget_bounds_every_attempt_and_wait(self):
        clock = Clock()

        def slow_failure(request, timeout):
            timeouts.append(timeout)
            clock.now += 10
            raise http_error(502)

        timeouts = []
        get, download = bounded_reads(
            25, opener=slow_failure, download_opener=slow_failure, sleep=clock.sleep, clock=clock
        )
        with self.assertRaises(TimeoutError):
            get("/x")
        # 0-10 s, wait 2, 12-22 s with a 13 s timeout; the 5 s wait would pass the budget.
        self.assertEqual(timeouts, [20, 13])
        self.assertEqual(clock.sleeps, [2])
        # The downloader shares the budget: one attempt in the last 3 s, then no wait past the deadline.
        with self.assertRaises(TimeoutError):
            download("/y")
        self.assertEqual(timeouts, [20, 13, 3])
        # Once it is spent, nothing more is requested.
        with self.assertRaises(TimeoutError):
            get("/z")
        self.assertEqual((timeouts, clock.sleeps), ([20, 13, 3], [2]))

    def test_reads_within_the_budget_retry_like_every_read(self):
        clock = Clock()
        opener = Opener(http_error(502), b'{"workflow_id": 7}')
        get, _ = bounded_reads(25, opener=opener, sleep=clock.sleep, clock=clock)
        self.assertEqual(get("/repos/owner/repo/actions/runs/1"), {"workflow_id": 7})
        self.assertEqual(clock.sleeps, [2])
        self.assertEqual([timeout for _, _, timeout in opener.requests], [20, 20])

    def test_downloads_are_size_bounded(self):
        clock = Clock()
        downloads = Opener(b"x" * 11, b"x" * 10)
        _, download = bounded_reads(25, download_opener=downloads, sleep=clock.sleep, clock=clock)
        with mock.patch.object(releases, "PLAN_ZIP_MAX_BYTES", 10):
            with self.assertRaises(ValueError):
                download("/repos/owner/repo/actions/artifacts/1/zip")
            self.assertEqual(download("/repos/owner/repo/actions/artifacts/1/zip"), b"x" * 10)

    def test_artifact_redirects_never_carry_the_token(self):
        request = urllib.request.Request(
            "https://api.example.com/repos/owner/repo/actions/artifacts/1/zip",
            headers={"Authorization": "Bearer synthetic-token", "Accept": "application/vnd.github+json"},
        )
        redirected = AnonymousRedirect().redirect_request(
            request, None, 302, "Found", {}, "https://storage.example.net/blob?signature=synthetic"
        )
        self.assertIsNone(redirected.get_header("Authorization"))
        self.assertEqual(redirected.full_url, "https://storage.example.net/blob?signature=synthetic")


def git_answers(base_diff=0, tree=TREE):
    def run(command, **kwargs):
        if command[:2] == ["git", "diff"]:
            return subprocess.CompletedProcess(command, base_diff)
        if command[:2] == ["git", "rev-parse"]:
            return subprocess.CompletedProcess(command, 0, tree + "\n", "")
        raise AssertionError(command)

    return run


MAIN_PUSH = {
    "GITHUB_EVENT_NAME": "push",
    "GITHUB_REF": "refs/heads/main",
    "GITHUB_SHA": "d" * 40,
    "GITHUB_REPOSITORY": REPOSITORY,
    "GITHUB_RUN_ID": CURRENT,
}
BRANCH_PUSH = {**MAIN_PUSH, "GITHUB_REF": "refs/heads/feature/ready"}
DISPATCH = {**MAIN_PUSH, "GITHUB_EVENT_NAME": "workflow_dispatch"}
FULL = {
    "scope": "full",
    "reason": "SAME_TREE_SAME_BASE",
    "run_id": "50",
    "run_url": f"https://github.com/{REPOSITORY}/actions/runs/50",
    "branch_head_sha": "a" * 40,
    "private_check": True,
}
PARTIAL = {**FULL, "scope": "partial", "reason": "SAME_TREE_OTHER_BASE"}


class BaselineOutputTests(unittest.TestCase):
    def outputs(self, env, *, decision=None, sha_private=False, base=MAIN_BASE, base_diff=0, shadow=True):
        with (
            mock.patch.object(releases, "baseline", return_value=base) as resolve,
            mock.patch.object(releases.subprocess, "run", side_effect=git_answers(base_diff)),
            mock.patch.object(releases, "reusable_private_check", return_value=sha_private) as private,
            mock.patch.object(releases, "bounded_reads", return_value=("get", "download")),
            mock.patch.object(releases, "reuse_decision", return_value=decision) as decide,
        ):
            values, report = baseline_outputs(env, shadow=shadow)
        return values, report, resolve, private, decide

    def test_sha_mode_keeps_the_released_outputs_whatever_the_tree_decision(self):
        for decision in (
            FULL,
            PARTIAL,
            releases.not_reused("NO_GREEN_TREE_RUN"),
            releases.not_reused(REUSE_LOOKUP_FAILED),
        ):
            for sha_private in (False, True):
                for mode in ({"CI_REUSE_MODE": "sha"},):
                    with self.subTest(decision=decision["reason"], sha_private=sha_private, mode=mode):
                        values, shadow, _, private, decide = self.outputs(
                            {**MAIN_PUSH, **mode}, decision=decision, sha_private=sha_private
                        )
                        self.assertEqual(
                            values,
                            {
                                "base": MAIN_BASE,
                                "proto_breaking": "false",
                                "private_verified": str(sha_private).lower(),
                                "reuse_scope": "none",
                                "reuse_run_id": "",
                                "reuse_run_url": "",
                            },
                        )
                        private.assert_called_once_with(REPOSITORY, CURRENT, "d" * 40)
                        decide.assert_called_once_with(
                            REPOSITORY, CURRENT, TREE, MAIN_BASE, get="get", download="download"
                        )
                        self.assertEqual(shadow, {"mode": "sha", "tree": TREE, "base": MAIN_BASE, **decision})

    def test_without_shadow_only_tree_mode_looks_the_decision_up(self):
        """private-prep runs without --shadow: in sha mode it skips the lookup and keeps its outputs; tree mode,
        whose private_verified can use the decision, still looks it up."""
        for sha_private in (False, True):
            for mode in ({"CI_REUSE_MODE": "sha"},):
                with self.subTest(sha_private=sha_private, mode=mode):
                    with_shadow, _, _, _, _ = self.outputs(
                        {**MAIN_PUSH, **mode}, decision=FULL, sha_private=sha_private
                    )
                    values, shadow, _, private, decide = self.outputs(
                        {**MAIN_PUSH, **mode}, decision=FULL, sha_private=sha_private, shadow=False
                    )
                    self.assertEqual(values, with_shadow)
                    decide.assert_not_called()
                    private.assert_called_once_with(REPOSITORY, CURRENT, "d" * 40)
                    self.assertEqual(
                        shadow, {"mode": "sha", "tree": TREE, "base": MAIN_BASE, **releases.not_reused("NOT_COMPUTED")}
                    )
        for mode in ({}, {"CI_REUSE_MODE": ""}, {"CI_REUSE_MODE": "tree"}):
            with self.subTest(mode=mode):
                values, shadow, _, _, decide = self.outputs({**MAIN_PUSH, **mode}, decision=FULL, shadow=False)
                decide.assert_called_once_with(REPOSITORY, CURRENT, TREE, MAIN_BASE, get="get", download="download")
                self.assertEqual((values["private_verified"], values["reuse_scope"]), ("true", "full"))
                self.assertEqual(shadow["reason"], "SAME_TREE_SAME_BASE")

    def test_the_existing_outputs_keep_their_values_and_order(self):
        values, _, _, _, _ = self.outputs({**MAIN_PUSH, "CI_REUSE_MODE": "sha"}, decision=FULL, base="", base_diff=1)
        self.assertEqual(
            list(values.items())[:3], [("base", ""), ("proto_breaking", "true"), ("private_verified", "false")]
        )
        values, _, _, _, _ = self.outputs(MAIN_PUSH, decision=FULL, base_diff=1)
        self.assertEqual(values["proto_breaking"], "true")

    def test_branches_and_dispatches_always_emit_scope_none_without_a_lookup(self):
        for env in (BRANCH_PUSH, DISPATCH):
            for mode in ("sha", "tree"):
                with self.subTest(env=env["GITHUB_REF"] + env["GITHUB_EVENT_NAME"], mode=mode):
                    values, shadow, _, private, decide = self.outputs({**env, "CI_REUSE_MODE": mode})
                    self.assertEqual(
                        {key: values[key] for key in ("reuse_scope", "reuse_run_id", "reuse_run_url")},
                        {"reuse_scope": "none", "reuse_run_id": "", "reuse_run_url": ""},
                    )
                    self.assertEqual(values["private_verified"], "false")
                    self.assertEqual((shadow["scope"], shadow["reason"]), ("none", "NOT_MAIN_PUSH"))
                    private.assert_not_called()
                    decide.assert_not_called()

    def test_tree_mode_carries_the_decision_and_full_scope_verifies_the_private_check(self):
        tree = {**MAIN_PUSH, "CI_REUSE_MODE": "tree"}
        values, shadow, _, _, _ = self.outputs(tree, decision=FULL)
        self.assertEqual(
            {key: values[key] for key in ("private_verified", "reuse_scope", "reuse_run_id", "reuse_run_url")},
            {
                "private_verified": "true",
                "reuse_scope": "full",
                "reuse_run_id": "50",
                "reuse_run_url": f"https://github.com/{REPOSITORY}/actions/runs/50",
            },
        )
        self.assertEqual(shadow["mode"], "tree")
        for decision, sha_private, expected in (
            (PARTIAL, False, "false"),
            ({**FULL, "private_check": False}, False, "false"),
            (PARTIAL, True, "true"),
            (releases.not_reused(REUSE_LOOKUP_FAILED), True, "true"),
        ):
            with self.subTest(decision=decision["scope"], private_check=decision["private_check"]):
                values, _, _, _, _ = self.outputs(tree, decision=decision, sha_private=sha_private)
                self.assertEqual(values["private_verified"], expected)
                self.assertEqual(values["reuse_scope"], decision["scope"])

    def test_an_invalid_mode_fails_before_any_read(self):
        with self.assertRaises(ValueError):
            self.outputs({**MAIN_PUSH, "CI_REUSE_MODE": "bogus"})
        with mock.patch.object(releases, "baseline") as resolve, self.assertRaises(ValueError):
            baseline_outputs({**MAIN_PUSH, "CI_REUSE_MODE": "bogus"})
        resolve.assert_not_called()

    @mock.patch.dict(os.environ, {"GH_TOKEN": "synthetic-token", "GITHUB_API_URL": "https://api.example.com"})
    def test_a_failed_lookup_leaves_the_outputs_and_the_run_alone(self):
        def unreachable(request, timeout):
            raise urllib.error.URLError("synthetic")

        reads = partial(bounded_reads, 25, opener=unreachable, download_opener=unreachable, sleep=lambda _: None)
        for mode in ("sha", "tree"):
            with (
                self.subTest(mode=mode),
                mock.patch.object(releases, "baseline", return_value=MAIN_BASE),
                mock.patch.object(releases.subprocess, "run", side_effect=git_answers()),
                mock.patch.object(releases, "reusable_private_check", return_value=False),
                mock.patch.object(releases, "bounded_reads", reads),
            ):
                values, shadow = baseline_outputs({**MAIN_PUSH, "CI_REUSE_MODE": mode}, shadow=True)
                self.assertEqual(values["reuse_scope"], "none")
                self.assertEqual(shadow["reason"], REUSE_LOOKUP_FAILED)


class ShadowReportTests(unittest.TestCase):
    SHADOW: ClassVar[dict[str, object]] = {"mode": "sha", "tree": TREE, "base": MAIN_BASE, **FULL}

    def test_one_machine_readable_line_without_urls_or_branch_names(self):
        line = shadow_line(self.SHADOW)
        self.assertTrue(line.startswith("REUSE_SHADOW {"))
        self.assertNotIn("\n", line)
        data = json.loads(line.removeprefix("REUSE_SHADOW "))
        self.assertEqual(sorted(data), sorted(SHADOW_KEYS))
        self.assertEqual(
            data,
            {
                "mode": "sha",
                "tree": TREE,
                "base": MAIN_BASE,
                "scope": "full",
                "reason": "SAME_TREE_SAME_BASE",
                "run_id": "50",
                "branch_head_sha": "a" * 40,
            },
        )
        self.assertNotIn("http", line)

    def test_main_pushes_add_a_step_summary_and_nothing_can_fail_the_step(self):
        with tempfile.TemporaryDirectory() as directory:
            summary = os.path.join(directory, "summary.md")
            stream = io.StringIO()
            report_shadow(self.SHADOW, summary, stream)
            self.assertEqual(stream.getvalue(), shadow_line(self.SHADOW) + "\n")
            with open(summary, encoding="utf-8") as handle:
                text = handle.read()
            self.assertIn("### Tree reuse decision", text)
            self.assertIn("| full | `SAME_TREE_SAME_BASE` |", text)
            self.assertIn("Shadow only", text)

            for reason in ("NOT_MAIN_PUSH", "NOT_COMPUTED"):
                skipped = {**self.SHADOW, **releases.not_reused(reason)}
                stream = io.StringIO()
                report_shadow(skipped, os.path.join(directory, reason + ".md"), stream)
                self.assertEqual(stream.getvalue().count("REUSE_SHADOW "), 1)
                self.assertFalse(os.path.exists(os.path.join(directory, reason + ".md")))

            # An unwritable summary is skipped; the log line still went out.
            stream = io.StringIO()
            report_shadow(self.SHADOW, directory, stream)
            self.assertEqual(stream.getvalue().count("REUSE_SHADOW "), 1)


class BaselineCommandTests(unittest.TestCase):
    """`releases.py baseline` as the workflow runs it: GITHUB_OUTPUT, one REUSE_SHADOW line and the step summary."""

    EXPECTED_KEYS: ClassVar[list[str]] = [
        "base",
        "proto_breaking",
        "private_verified",
        "reuse_scope",
        "reuse_run_id",
        "reuse_run_url",
    ]

    def run_main(self, argv, env, decision):
        with tempfile.TemporaryDirectory() as directory:
            output = os.path.join(directory, "output")
            summary = os.path.join(directory, "summary.md")
            stdout = io.StringIO()
            with (
                mock.patch.dict(os.environ, {**env, "GITHUB_OUTPUT": output, "GITHUB_STEP_SUMMARY": summary}),
                mock.patch.object(releases, "baseline", return_value=MAIN_BASE),
                mock.patch.object(releases.subprocess, "run", side_effect=git_answers()),
                mock.patch.object(releases, "reusable_private_check", return_value=False),
                mock.patch.object(releases, "bounded_reads", return_value=("get", "download")),
                mock.patch.object(releases, "reuse_decision", return_value=decision) as decide,
                contextlib.redirect_stdout(stdout),
            ):
                releases.main(argv)
            with open(output, encoding="utf-8") as handle:
                written = handle.read()
            text = ""
            if os.path.exists(summary):
                with open(summary, encoding="utf-8") as handle:
                    text = handle.read()
        return written, stdout.getvalue(), text, decide

    def test_the_changes_step_writes_outputs_one_shadow_line_and_the_summary(self):
        for mode, scope in (("sha", "none"), ("tree", "full")):
            with self.subTest(mode=mode):
                written, stdout, summary, decide = self.run_main(
                    ["baseline", "--shadow"], {**MAIN_PUSH, "CI_REUSE_MODE": mode}, FULL
                )
                decide.assert_called_once()
                lines = written.splitlines()
                self.assertEqual([line.split("=", 1)[0] for line in lines], self.EXPECTED_KEYS)
                self.assertIn("reuse_scope=" + scope, lines)
                self.assertIn("private_verified=" + ("true" if mode == "tree" else "false"), lines)
                shadow_lines = [line for line in stdout.splitlines() if line.startswith("REUSE_SHADOW ")]
                self.assertEqual(len(shadow_lines), 1)
                self.assertEqual(json.loads(shadow_lines[0].removeprefix("REUSE_SHADOW "))["scope"], "full")
                self.assertIn("### Tree reuse decision", summary)
                self.assertIn("| full | `SAME_TREE_SAME_BASE` |", summary)

    def test_the_private_preparation_in_sha_mode_skips_the_lookup_and_the_summary(self):
        written, stdout, summary, decide = self.run_main(["baseline"], {**MAIN_PUSH, "CI_REUSE_MODE": "sha"}, FULL)
        decide.assert_not_called()
        self.assertEqual(
            written.splitlines(),
            [
                "base=" + MAIN_BASE,
                "proto_breaking=false",
                "private_verified=false",
                "reuse_scope=none",
                "reuse_run_id=",
                "reuse_run_url=",
            ],
        )
        self.assertEqual(stdout.count("REUSE_SHADOW "), 1)
        self.assertIn('"reason":"NOT_COMPUTED"', stdout)
        self.assertEqual(summary, "")

    def test_the_script_itself_runs_the_baseline_on_a_branch_push_without_reads(self):
        """No mocks: the real entry point, outside any repository, on a branch push (no GitHub read)."""
        with tempfile.TemporaryDirectory() as directory:
            output = os.path.join(directory, "output")
            summary = os.path.join(directory, "summary.md")
            env = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "GIT_CEILING_DIRECTORIES": os.path.dirname(directory),
                **BRANCH_PUSH,
                "GITHUB_OUTPUT": output,
                "GITHUB_STEP_SUMMARY": summary,
            }
            result = subprocess.run(
                [sys.executable, releases.__file__, "baseline", "--shadow"],
                cwd=directory,
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            with open(output, encoding="utf-8") as handle:
                written = handle.read().splitlines()
            self.assertEqual([line.split("=", 1)[0] for line in written], self.EXPECTED_KEYS)
            self.assertIn("reuse_scope=none", written)
            shadow_lines = [line for line in result.stdout.splitlines() if line.startswith("REUSE_SHADOW ")]
            self.assertEqual(len(shadow_lines), 1)
            self.assertEqual(json.loads(shadow_lines[0].removeprefix("REUSE_SHADOW "))["reason"], "NOT_MAIN_PUSH")
            self.assertFalse(os.path.exists(summary))

            env["CI_REUSE_MODE"] = "bogus"
            result = subprocess.run(
                [sys.executable, releases.__file__, "baseline", "--shadow"],
                cwd=directory,
                env=env,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("CI_REUSE_MODE must be", result.stderr)


MAIN_SHA = MAIN_PUSH["GITHUB_SHA"]
REUSE_RUN = "50"
REUSE_URL = f"https://github.com/{REPOSITORY}/actions/runs/{REUSE_RUN}"
TREE_CATALOG = [
    release("tasks"),
    release("recall"),
    release("recall", "extension"),
    release("website", "website"),
    release("website-relay"),
    release("newsletter", "image"),
    release("platform", "image"),
    release("codex-gateway", "image"),
]
# Two Workers, two images, the extension and the Website (which has no artifact).
TREE_SELECTED = select(
    TREE_CATALOG,
    [
        release("tasks"),
        release("recall"),
        release("newsletter", "image"),
        release("platform", "image"),
        release("recall", "extension"),
        release("website", "website"),
    ],
)
TREE_ARTIFACTS = [item for item in TREE_SELECTED if item["kind"] != "website"]


class ArtifactWorld(World):
    """The reused branch run as `releases.py select` re-reads it: run record, commit tree, jobs and artifacts."""

    def __init__(self, *, sha="a" * 40, failed=(), expired=(), missing=(), expiring=(), named_sha=None, **run):
        """`expiring` artifacts have 23 hours left; the others 6 days. `named_sha` names the commit-stamped
        artifacts with another commit than the run's head (a branch run's own ci.yml can name them anything)."""
        super().__init__()
        self.now = dt.datetime.now(dt.UTC)
        self.add(int(REUSE_RUN), sha=sha, **run)
        # One job per name: the Worker archives share one, which fails when any of its builds does.
        conclusions = {}
        for item in TREE_ARTIFACTS:
            failure = item["app"] + "/" + item["kind"] in failed
            conclusions[job_name(item)] = "failure" if failure else conclusions.get(job_name(item), "success")
        self.jobs[REUSE_RUN] += [
            {"name": name, "status": "completed", "conclusion": conclusion} for name, conclusion in conclusions.items()
        ]
        self.artifacts = [
            {
                "name": artifact_name(item, named_sha or sha, TREE),
                "expired": item["app"] + "/" + item["kind"] in expired,
                "expires_at": (
                    self.now
                    + (dt.timedelta(hours=23) if item["app"] + "/" + item["kind"] in expiring else dt.timedelta(days=6))
                ).strftime("%Y-%m-%dT%H:%M:%SZ"),
            }
            for item in TREE_ARTIFACTS
            if item["app"] + "/" + item["kind"] not in missing
        ]

    def get(self, path):
        if path == f"/repos/{REPOSITORY}/actions/runs/{REUSE_RUN}/artifacts?per_page=100":
            self.paths.append(path)
            return {"total_count": len(self.artifacts), "artifacts": self.artifacts}
        return super().get(path)

    def reuse(self, sha=MAIN_SHA, artifacts=TREE_ARTIFACTS, run=REUSE_RUN, now=None):
        return releases.tree_reusable_artifacts(
            REPOSITORY, CURRENT, run, sha, TREE, artifacts=artifacts, get=self.get, now=now or self.now
        )


def built(values):
    """The (kind, app) archives the artifact matrix builds; one entry builds every selected Worker."""
    return sorted(
        (item["kind"], app)
        for item in json.loads(values["artifact_matrix"])["include"]
        for app in (item["apps"] if item["kind"] == "worker" else [item["app"]])
    )


def run_ids(values):
    return {key: values[key] for key in ("artifact_run_id", "image_artifact_run_id", "extension_artifact_run_id")}


class TreeArtifactReuseTests(unittest.TestCase):
    """Tree mode: Worker archives from the reused run all or nothing; images and the extension only from this commit."""

    def outputs(self, reused):
        return outputs(TREE_CATALOG, TREE_SELECTED, {}, tree_reuse=reused)

    def test_another_commit_of_the_tree_supplies_only_the_worker_archives(self):
        world = ArtifactWorld(sha="a" * 40)
        reused = world.reuse()
        self.assertEqual(reused, {"worker": {"id": REUSE_RUN, "url": REUSE_URL}})
        values = self.outputs(reused)
        self.assertEqual(
            run_ids(values),
            {"artifact_run_id": REUSE_RUN, "image_artifact_run_id": "", "extension_artifact_run_id": ""},
        )
        self.assertEqual((values["artifact_run_url"], values["extension_artifact_run_url"]), (REUSE_URL, ""))
        # Main builds the commit-stamped images and extension itself; no Worker archive is rebuilt.
        self.assertEqual(built(values), [("extension", "recall"), ("image", "newsletter"), ("image", "platform")])
        self.assertEqual((values["has_artifacts"], values["artifacts_reused"]), ("true", "true"))
        # Deployment selection never depends on reuse.
        for key in (
            "tasks_deploy",
            "recall_deploy",
            "newsletter_deploy",
            "platform_deploy",
            "recall_extension_publish",
            "website_deploy",
        ):
            self.assertEqual(values[key], "true", key)
        # The tree is re-read from the commit and the gate from the run's jobs, never trusted from the decision.
        self.assertIn(f"/repos/{REPOSITORY}/git/commits/" + "a" * 40, world.paths)

    def test_the_same_commit_supplies_every_kind_and_main_builds_nothing(self):
        world = ArtifactWorld(sha=MAIN_SHA)
        reused = world.reuse()
        self.assertEqual(set(reused), {"worker", "image", "extension"})
        values = self.outputs(reused)
        self.assertEqual(run_ids(values), dict.fromkeys(run_ids(values), REUSE_RUN))
        self.assertEqual(values["extension_artifact_run_url"], REUSE_URL)
        self.assertEqual((built(values), values["has_artifacts"]), ([], "false"))

    def test_one_failed_build_or_one_expired_or_missing_archive_rebuilds_every_worker(self):
        for case in ({"failed": ("tasks/worker",)}, {"expired": ("recall/worker",)}, {"missing": ("tasks/worker",)}):
            with self.subTest(case=case):
                world = ArtifactWorld(sha=MAIN_SHA, **case)
                reused = world.reuse()
                self.assertNotIn("worker", reused)
                self.assertEqual(set(reused), {"image", "extension"})
                values = self.outputs(reused)
                self.assertEqual(built(values), [("worker", "recall"), ("worker", "tasks")])
                self.assertEqual(values["artifact_run_id"], "")
                self.assertEqual(values["image_artifact_run_id"], REUSE_RUN)

    def test_an_archive_with_less_than_a_day_left_rebuilds_its_kind(self):
        """A re-run of a failed main deploy reuses the Changes outputs and downloads the archives again, so a reused
        artifact must outlive the margin: one Worker archive with 23 hours left rebuilds every Worker on main."""
        self.assertEqual(releases.REUSE_ARTIFACT_MARGIN, dt.timedelta(hours=24))
        world = ArtifactWorld(sha=MAIN_SHA, expiring=("recall/worker",))
        reused = world.reuse()
        self.assertEqual(set(reused), {"image", "extension"})
        values = self.outputs(reused)
        self.assertEqual(built(values), [("worker", "recall"), ("worker", "tasks")])
        self.assertEqual(values["artifact_run_id"], "")
        # The margin applies to the commit-stamped kinds as well.
        self.assertEqual(
            set(ArtifactWorld(sha=MAIN_SHA, expiring=("newsletter/image",)).reuse()), {"worker", "extension"}
        )
        # With every archive 6 days from expiry, a day later they still qualify; five and a half days later they do not.
        world = ArtifactWorld(sha=MAIN_SHA)
        self.assertEqual(set(world.reuse(now=world.now + dt.timedelta(days=1))), {"worker", "image", "extension"})
        self.assertEqual(world.reuse(now=world.now + dt.timedelta(days=5, hours=12)), {})

    def test_an_archive_without_a_readable_expiry_is_not_reused(self):
        for value in (None, "", "soon", "2026-13-40T00:00:00Z", "2099-01-01T00:00:00", 1893456000):
            with self.subTest(expires_at=value):
                world = ArtifactWorld(sha=MAIN_SHA)
                for item in world.artifacts:
                    if item["name"].startswith("worker-tasks-"):
                        if value is None:
                            del item["expires_at"]
                        else:
                            item["expires_at"] = value
                self.assertEqual(set(world.reuse()), {"image", "extension"})
        self.assertTrue(releases.expires_after("2099-01-01T00:00:00+00:00", dt.datetime.now(dt.UTC)))
        self.assertFalse(releases.expires_after("2000-01-01T00:00:00Z", dt.datetime.now(dt.UTC)))

    def test_commit_stamped_artifacts_of_main_sha_in_another_commits_run_are_not_reused(self):
        """A branch run of this tree at another commit may list artifacts named after main's SHA (its own ci.yml
        names them); images and the extension still come only from a run whose head is this commit."""
        world = ArtifactWorld(sha="a" * 40, named_sha=MAIN_SHA)
        names = {item["name"] for item in world.artifacts}
        self.assertTrue({"newsletter-image-" + MAIN_SHA, "recall-extensions-" + MAIN_SHA} <= names)
        reused = world.reuse()
        self.assertEqual(reused, {"worker": {"id": REUSE_RUN, "url": REUSE_URL}})
        values = self.outputs(reused)
        self.assertEqual(
            run_ids(values),
            {"artifact_run_id": REUSE_RUN, "image_artifact_run_id": "", "extension_artifact_run_id": ""},
        )
        self.assertEqual(values["extension_artifact_run_url"], "")
        self.assertEqual(built(values), [("extension", "recall"), ("image", "newsletter"), ("image", "platform")])

    def test_images_and_the_extension_are_each_all_or_nothing_too(self):
        for case, kept in (
            ({"failed": ("platform/image",)}, {"worker", "extension"}),
            ({"expired": ("newsletter/image",)}, {"worker", "extension"}),
            ({"missing": ("recall/extension",)}, {"worker", "image"}),
        ):
            with self.subTest(case=case):
                reused = ArtifactWorld(sha=MAIN_SHA, **case).reuse()
                self.assertEqual(set(reused), kept)
                values = self.outputs(reused)
                self.assertEqual(values["image_artifact_run_id"] == REUSE_RUN, "image" in kept)
                self.assertEqual(values["extension_artifact_run_id"] == REUSE_RUN, "extension" in kept)
                # A main-built kind is in the matrix with all its members.
                for kind in {"worker", "image", "extension"} - kept:
                    self.assertTrue(any(item[0] == kind for item in built(values)))

    def test_an_unproven_run_supplies_nothing(self):
        for name, run in (
            ("another workflow", {"workflow": 8}),
            ("failed run", {"conclusion": "failure"}),
            ("main", {"branch": "main"}),
            ("dispatch", {"event": "workflow_dispatch"}),
            ("another tree", {"tree": OTHER_TREE}),
            ("gate failed", {"gate": "failure"}),
            ("gate skipped", {"gate": "skipped"}),
        ):
            with self.subTest(case=name):
                self.assertEqual(ArtifactWorld(sha=MAIN_SHA, **run).reuse(), {})
        world = ArtifactWorld(sha=MAIN_SHA)
        for run in ("", "abc", CURRENT):
            with self.subTest(run=run):
                self.assertEqual(world.reuse(run=run), {})
        self.assertEqual(world.reuse(artifacts=[]), {})

    def test_a_failed_artifact_lookup_builds_every_artifact_on_main(self):
        def failing(path):
            raise urllib.error.URLError("synthetic")

        stdout = io.StringIO()
        with (
            mock.patch.dict(os.environ, MAIN_PUSH),
            mock.patch.object(releases, "bounded_reads", return_value=(failing, None)),
            contextlib.redirect_stdout(stdout),
        ):
            self.assertEqual(releases.tree_artifacts(REUSE_RUN, TREE, TREE_ARTIFACTS), {})
        self.assertEqual(stdout.getvalue(), "REUSE_ARTIFACTS_LOOKUP_FAILED: main builds every selected artifact\n")
        values = self.outputs({})
        self.assertEqual(built(values), sorted((item["kind"], item["app"]) for item in TREE_ARTIFACTS))
        self.assertEqual(run_ids(values), dict.fromkeys(run_ids(values), ""))
        self.assertEqual((values["has_artifacts"], values["artifacts_reused"]), ("true", "false"))

    def test_tree_reuse_never_mixes_with_the_exact_sha_run(self):
        with self.assertRaises(ValueError):
            outputs(TREE_CATALOG, TREE_SELECTED, {"id": "42", "url": "u"}, tree_reuse={})
        with self.assertRaises(ValueError):
            outputs(TREE_CATALOG, TREE_SELECTED, {}, tree_reuse={"website": {"id": "1", "url": "u"}})


# `releases.py select` before tree reuse, recorded from the exact-SHA implementation for TREE_SELECTED without reuse
# and with exact-SHA run 42. In sha mode these lines must stay byte-identical; three run IDs follow them. The matrix
# has since built every selected Worker in one entry (releases.artifact_matrix), the only change to these lines.
EXACT_SHA_BEFORE = {
    "": (
        "tasks_deploy=true\nrecall_deploy=true\nwebsite_deploy=true\nwebsite_relay_deploy=false\nnewsletter_deploy=true\n"
        "platform_deploy=true\ncodex_gateway_deploy=false\nrecall_extension_publish=true\n"
        "artifact_run_id=\nartifact_run_url=\nartifacts_reused=false\nhas_artifacts=true\n"
        'artifact_matrix={"include":[{"app":"recall","kind":"extension","target":"//recall:recall"},'
        '{"app":"newsletter","kind":"image","target":"//newsletter:newsletter"},'
        '{"app":"platform","kind":"image","target":"//platform:platform"},'
        '{"app":"selected","apps":["recall","tasks"],"builds":[{"app":"recall","target":"//recall:recall"},'
        '{"app":"tasks","target":"//tasks:tasks"}],"kind":"worker"}]}\n'
        'recipe_check=false\nrecipe_check_matrix={"include":[]}\nrelease_all=false\n'
    ),
    "42": (
        "tasks_deploy=true\nrecall_deploy=true\nwebsite_deploy=true\nwebsite_relay_deploy=false\nnewsletter_deploy=true\n"
        "platform_deploy=true\ncodex_gateway_deploy=false\nrecall_extension_publish=true\n"
        "artifact_run_id=42\nartifact_run_url=https://github.com/owner/repo/actions/runs/42\nartifacts_reused=true\n"
        "has_artifacts=false\n"
        'artifact_matrix={"include":[{"app":"recall","kind":"extension","target":"//recall:recall"},'
        '{"app":"newsletter","kind":"image","target":"//newsletter:newsletter"},'
        '{"app":"platform","kind":"image","target":"//platform:platform"},'
        '{"app":"selected","apps":["recall","tasks"],"builds":[{"app":"recall","target":"//recall:recall"},'
        '{"app":"tasks","target":"//tasks:tasks"}],"kind":"worker"}]}\n'
        'recipe_check=false\nrecipe_check_matrix={"include":[]}\nrelease_all=false\n'
    ),
}


class SelectCommandReuseTests(unittest.TestCase):
    """`releases.py select` as ci.yml runs it on a main push, with and without the baseline's reuse run."""

    PLAN: ClassVar[dict[str, object]] = {
        "tree": TREE,
        "release_catalog": TREE_CATALOG,
        "releases": [
            release("tasks"),
            release("recall"),
            release("newsletter", "image"),
            release("platform", "image"),
            release("recall", "extension"),
            release("website", "website"),
        ],
        "recipes": [],
        "release_all": False,
    }

    def run_select(self, *args, exact=None, world=None):
        with tempfile.TemporaryDirectory() as directory:
            plan_path = os.path.join(directory, "plan.json")
            output = os.path.join(directory, "output")
            with open(plan_path, "w", encoding="utf-8") as handle:
                json.dump(self.PLAN, handle)
            stdout = io.StringIO()
            with (
                mock.patch.dict(os.environ, {**MAIN_PUSH, "GITHUB_OUTPUT": output}),
                mock.patch.object(releases, "reusable_artifacts", return_value=exact or {}) as sha_rule,
                mock.patch.object(releases, "bounded_reads", return_value=((world or ArtifactWorld()).get, None)),
                contextlib.redirect_stdout(stdout),
            ):
                releases.main(["select", "--plan", plan_path, "--app", "", *args])
            with open(output, encoding="utf-8") as handle:
                return handle.read(), sha_rule

    def test_without_a_reuse_run_the_exact_sha_outputs_are_byte_identical(self):
        """sha mode (and tree mode without a decision): the released rule, its outputs unchanged, then three IDs."""
        for run_id, args in (("", ()), ("", ("--reuse-run", "")), ("42", ()), ("42", ("--reuse-run", ""))):
            with self.subTest(run=run_id, args=args):
                exact = (
                    {"id": run_id, "url": f"https://github.com/{REPOSITORY}/actions/runs/{run_id}"} if run_id else {}
                )
                written, sha_rule = self.run_select(*args, exact=exact)
                sha_rule.assert_called_once_with(REPOSITORY, CURRENT, MAIN_SHA, TREE, TREE_ARTIFACTS, get=github_get)
                before = EXACT_SHA_BEFORE[run_id]
                self.assertTrue(written.startswith(before), written)
                url = exact.get("url", "")
                self.assertEqual(
                    written[len(before) :],
                    f"image_artifact_run_id={run_id}\nextension_artifact_run_id={run_id}\n"
                    f"extension_artifact_run_url={url}\n",
                )

    def test_a_reuse_run_applies_the_tree_rule_instead(self):
        written, sha_rule = self.run_select("--reuse-run", REUSE_RUN, world=ArtifactWorld(sha="a" * 40))
        sha_rule.assert_not_called()
        values = dict(line.split("=", 1) for line in written.splitlines())
        self.assertEqual(
            run_ids(values),
            {"artifact_run_id": REUSE_RUN, "image_artifact_run_id": "", "extension_artifact_run_id": ""},
        )
        self.assertEqual(built(values), [("extension", "recall"), ("image", "newsletter"), ("image", "platform")])

    def test_the_reuse_run_argument_is_checked(self):
        for argv in (
            ["select", "--plan", "p.json", "--reuse-run", "50; true"],
            ["select", "--plan", "p.json", "--reuse-run", "-1"],
            ["baseline", "--reuse-run", "50"],
            ["select", "--plan", "p.json", "--verified-plan", "v.json"],
        ):
            with self.subTest(argv=argv), contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as raised:
                    releases.main(argv)
                self.assertEqual(raised.exception.code, 2)


class VerifiedPlanTests(unittest.TestCase):
    """The Changes baseline hands plan.py exactly the branch plan its tree decision verified."""

    def test_the_decision_keeps_every_usable_plan_it_read(self):
        world = World()
        world.add(60, document=plan(base=OTHER_BASE), created_at="2026-12-01T00:10:00Z")
        world.add(
            50,
            document=plan(base=MAIN_BASE, groups={"cpu": ["//a:cpu"]}, main_always=["//a:cpu"]),
            created_at="2026-12-01T00:05:00Z",
        )
        documents = {}
        decision = reuse_decision(
            REPOSITORY, CURRENT, TREE, MAIN_BASE, get=world.get, download=world.download, documents=documents
        )
        self.assertEqual((decision["scope"], decision["run_id"]), ("full", "50"))
        self.assertEqual(
            documents,
            {
                "60": plan(base=OTHER_BASE),
                "50": plan(base=MAIN_BASE, groups={"cpu": ["//a:cpu"]}, main_always=["//a:cpu"]),
            },
        )
        # Unusable plans are never kept.
        world = World()
        world.add(50, document=plan(tree=OTHER_TREE))
        documents = {}
        reuse_decision(
            REPOSITORY, CURRENT, TREE, MAIN_BASE, get=world.get, download=world.download, documents=documents
        )
        self.assertEqual(documents, {})

    def run_main(self, env, decision, document=None, argv=("baseline", "--shadow"), merged=None):
        def decide(*args, get, download, documents=None):
            if documents is not None and document is not None:
                documents[decision["run_id"]] = document
            return decision

        with tempfile.TemporaryDirectory() as directory:
            target = os.path.join(directory, "verified-plan.json")
            with (
                mock.patch.dict(
                    os.environ, {**env, "GITHUB_OUTPUT": os.path.join(directory, "output"), "GITHUB_STEP_SUMMARY": ""}
                ),
                mock.patch.object(releases, "baseline", return_value=MAIN_BASE),
                mock.patch.object(releases.subprocess, "run", side_effect=git_answers()),
                mock.patch.object(releases, "reusable_private_check", return_value=False),
                mock.patch.object(releases, "bounded_reads", return_value=("get", "download")),
                mock.patch.object(releases, "reuse_decision", side_effect=decide) as called,
                mock.patch.object(releases, "merged_decision", return_value=merged) as self.merged_lookup,
                contextlib.redirect_stdout(io.StringIO()),
            ):
                releases.main([*argv, "--verified-plan", target])
            written = None
            if os.path.exists(target):
                with open(target, encoding="utf-8") as handle:
                    written = json.load(handle)
        return written, called

    def test_tree_mode_writes_the_verified_plan_of_a_full_or_partial_decision(self):
        document = plan(groups={"cpu": ["//a:cpu"], "node-1": ["//a:node"]}, main_always=["//a:cpu"])
        for env in (MAIN_PUSH, {**MAIN_PUSH, "CI_REUSE_MODE": "tree"}):
            for decision in (FULL, PARTIAL):
                with self.subTest(mode=env.get("CI_REUSE_MODE"), scope=decision["scope"]):
                    written, called = self.run_main(env, {**decision, "run_id": "50"}, document)
                    self.assertEqual(written, document)
                    self.assertIn("documents", called.call_args.kwargs)

    def test_scope_none_sha_mode_and_branches_write_nothing(self):
        document = plan()
        written, _ = self.run_main(MAIN_PUSH, releases.not_reused("NO_GREEN_TREE_RUN"), document)
        self.assertIsNone(written)
        # sha mode makes the shadow lookup exactly as before (no plan kept) and acts on nothing.
        written, called = self.run_main({**MAIN_PUSH, "CI_REUSE_MODE": "sha"}, FULL, document)
        self.assertIsNone(written)
        called.assert_called_once_with(REPOSITORY, CURRENT, TREE, MAIN_BASE, get="get", download="download")
        written, called = self.run_main(BRANCH_PUSH, FULL, document)
        self.assertIsNone(written)
        called.assert_not_called()

    def test_a_reuse_decision_without_its_plan_stops_the_step(self):
        with self.assertRaisesRegex(RuntimeError, "no verified plan"):
            self.run_main(MAIN_PUSH, FULL, None)

    def test_merged_scope_writes_every_head_with_its_run_and_plan(self):
        """Only a tree-mode main push without a green run of its tree looks for merged scope; the plan step then
        reads each head, newest first, with the run and plan that proved it."""
        heads = [
            {"head": "1" * 40, "run_id": "71", "run_url": "https://github.com/o/r/actions/runs/71", "plan": plan()},
            {"head": "2" * 40, "run_id": "72", "run_url": "https://github.com/o/r/actions/runs/72", "plan": plan()},
        ]
        merged = {
            "scope": "merged",
            "reason": releases.MERGED_ONTO_NEWER_MAIN,
            "run_id": "71",
            "run_url": heads[0]["run_url"],
            "branch_head_sha": "1" * 40,
            "private_check": False,
            "merged": heads,
        }
        for reason in ("NO_GREEN_TREE_RUN", "NO_USABLE_PLAN"):
            with self.subTest(reason=reason):
                written, _ = self.run_main(MAIN_PUSH, releases.not_reused(reason), merged=merged)
                self.merged_lookup.assert_called_once_with(mock.ANY, MAIN_BASE)
                self.assertEqual(written, [{key: head[key] for key in ("head", "run_id", "plan")} for head in heads])
        # A lookup that found nothing keeps scope none; a failed tree lookup, a tree decision, sha mode and a branch
        # never look.
        written, _ = self.run_main(MAIN_PUSH, releases.not_reused("NO_GREEN_TREE_RUN"), merged=None)
        self.assertIsNone(written)
        for env, decision in (
            (MAIN_PUSH, releases.not_reused(REUSE_LOOKUP_FAILED)),
            (MAIN_PUSH, {**PARTIAL, "run_id": "50"}),
            ({**MAIN_PUSH, "CI_REUSE_MODE": "sha"}, releases.not_reused("NO_GREEN_TREE_RUN")),
            (BRANCH_PUSH, releases.not_reused("NO_GREEN_TREE_RUN")),
        ):
            with self.subTest(env=env.get("CI_REUSE_MODE", env["GITHUB_REF"]), reason=decision["reason"]):
                self.run_main(env, decision, plan(), merged=merged)
                self.merged_lookup.assert_not_called()

    def test_a_merged_decision_without_its_heads_stops_the_step(self):
        values = {"reuse_scope": "merged", "reuse_run_id": "71"}
        head = {"head": "1" * 40, "run_id": "70", "run_url": "", "plan": plan()}
        for merged in ((), [head]):
            with self.subTest(merged=merged), self.assertRaisesRegex(RuntimeError, "no verified heads"):
                releases.write_verified_plan(Path(os.devnull), values, {}, merged)

    def test_an_invalid_mode_stops_with_the_fixed_code_and_never_echoes_the_value(self):
        with tempfile.TemporaryDirectory() as directory:
            result = subprocess.run(
                [sys.executable, releases.__file__, "baseline", "--shadow"],
                cwd=directory,
                env={
                    "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                    **MAIN_PUSH,
                    "CI_REUSE_MODE": "zz-unknown-value",
                    "GITHUB_OUTPUT": os.path.join(directory, "output"),
                },
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(result.returncode, 2)
            self.assertIn("::error::REUSE_MODE_INVALID: ", result.stderr)
            self.assertNotIn("zz-unknown-value", result.stderr + result.stdout)
            self.assertNotIn("Traceback", result.stderr)
            self.assertFalse(os.path.exists(os.path.join(directory, "output")))


EMPTY_FULL_PLAN = plan(
    groups={"node-1": ["//a:node_test"], "python": ["//a:python_test"]},
    check_roots=["//a:check"],
    release_catalog=[release("tasks"), release("website", "website")],
    recipes=[],
    # The branch's own trailer; main reads its own range.
    release_all=True,
)
FULL_VALUES = {
    "base": MAIN_BASE,
    "proto_breaking": "false",
    "private_verified": "true",
    "reuse_scope": "full",
    "reuse_run_id": "50",
    "reuse_run_url": f"https://github.com/{REPOSITORY}/actions/runs/50",
}
TREE_REPORT = {"mode": "tree", "tree": TREE, "base": MAIN_BASE, **FULL}


class FastLaneTests(unittest.TestCase):
    """The Changes baseline takes the fast lane only when every condition holds; any doubt is the normal path."""

    def decide(
        self,
        *,
        env=MAIN_PUSH,
        values=FULL_VALUES,
        report=TREE_REPORT,
        document=EMPTY_FULL_PLAN,
        hit="true",
        trailer=False,
    ):
        documents = {} if document is None else {"50": document}
        with mock.patch.object(releases.plan, "release_all", return_value=trailer) as release_all:
            return releases.fast_lane(env, values, report, documents, hit), release_all

    def test_an_empty_full_plan_with_the_exact_repository_cache_takes_the_fast_lane(self):
        reason, release_all = self.decide()
        self.assertEqual(reason, "")
        self.assertEqual(releases.fast_lane_line(reason), "REUSE_FAST_LANE=true")
        # Release-All is read over main's own range, from the same base the plan step uses.
        release_all.assert_called_once_with(MAIN_BASE)

    def test_sha_mode_branch_pushes_dispatches_other_scopes_and_cache_misses_keep_the_normal_path(self):
        for name, kwargs, expected in (
            ("branch push", {"env": BRANCH_PUSH}, "NOT_MAIN_PUSH"),
            ("dispatch", {"env": DISPATCH}, "NOT_MAIN_PUSH"),
            ("sha mode", {"report": {**TREE_REPORT, "mode": "sha"}}, "SHA_MODE"),
            ("partial", {"values": {**FULL_VALUES, "reuse_scope": "partial"}}, "SCOPE_NOT_FULL"),
            ("none", {"values": {**FULL_VALUES, "reuse_scope": "none", "reuse_run_id": ""}}, "SCOPE_NOT_FULL"),
            ("restore-key match", {"hit": "false"}, "REPOSITORY_CACHE_MISS"),
            ("probe skipped", {"hit": ""}, "REPOSITORY_CACHE_MISS"),
            ("not exactly true", {"hit": "True"}, "REPOSITORY_CACHE_MISS"),
            ("trailing space", {"hit": "true "}, "REPOSITORY_CACHE_MISS"),
        ):
            with self.subTest(case=name):
                reason, release_all = self.decide(**kwargs)
                self.assertEqual(reason, expected)
                self.assertEqual(releases.fast_lane_line(reason), "REUSE_FAST_LANE=false reason=" + expected)
                # Decided before any Git read.
                release_all.assert_not_called()

    def test_a_plan_with_anything_to_run_or_release_on_main_keeps_the_normal_path(self):
        recipe = {
            "kind": "worker",
            "target": "//tools/cloud-release:worker_recipe",
            "users": ["tasks"],
            "canary": "tasks",
        }
        for name, changes, trailer, expected in (
            ("check", {"groups": {"cpu": ["//a:cpu_test"]}, "main_always": ["//a:cpu_test"]}, False, "PLAN_HAS_CHECKS"),
            ("main_always leaf", {"main_always": ["//a:clock_test"]}, False, "PLAN_HAS_MAIN_ALWAYS"),
            ("recipe check", {"recipes": [recipe]}, False, "PLAN_HAS_RECIPES"),
            ("release all", {}, True, "PLAN_RELEASE_ALL"),
            ("worker artifact", {"releases": [release("tasks")]}, False, "PLAN_HAS_ARTIFACTS"),
            ("image artifact", {"releases": [release("newsletter", "image")]}, False, "PLAN_HAS_ARTIFACTS"),
            ("extension artifact", {"releases": [release("recall", "extension")]}, False, "PLAN_HAS_ARTIFACTS"),
            ("release", {"releases": [release("website", "website")]}, False, "PLAN_HAS_RELEASES"),
        ):
            with self.subTest(case=name):
                reason, _ = self.decide(document={**EMPTY_FULL_PLAN, **changes}, trailer=trailer)
                self.assertEqual(reason, expected)

    def test_any_doubt_about_the_verified_plan_keeps_the_normal_path(self):
        for name, document in (
            ("no plan", None),
            ("no recipes", {key: value for key, value in EMPTY_FULL_PLAN.items() if key != "recipes"}),
            ("no main_always", {key: value for key, value in EMPTY_FULL_PLAN.items() if key != "main_always"}),
            ("another tree", {**EMPTY_FULL_PLAN, "tree": OTHER_TREE}),
            ("another base", {**EMPTY_FULL_PLAN, "base": OTHER_BASE}),
            ("not a plan", ["not", "a", "plan"]),
        ):
            with self.subTest(case=name):
                reason, _ = self.decide(document=document)
                self.assertEqual(reason, "FAST_LANE_CHECK_FAILED")
        with mock.patch.object(releases.plan, "release_all", side_effect=subprocess.CalledProcessError(128, "git")):
            self.assertEqual(
                releases.fast_lane(MAIN_PUSH, FULL_VALUES, TREE_REPORT, {"50": EMPTY_FULL_PLAN}, "true"),
                "FAST_LANE_CHECK_FAILED",
            )

    def run_main(self, env, decision, document, *extra):
        def decide(*args, get, download, documents=None):
            if documents is not None and document is not None:
                documents[decision["run_id"]] = document
            return decision

        with tempfile.TemporaryDirectory() as directory:
            output = os.path.join(directory, "output")
            target = os.path.join(directory, "verified-plan.json")
            stdout = io.StringIO()
            with (
                mock.patch.dict(os.environ, {**env, "GITHUB_OUTPUT": output, "GITHUB_STEP_SUMMARY": ""}),
                mock.patch.object(releases, "baseline", return_value=MAIN_BASE),
                mock.patch.object(releases.subprocess, "run", side_effect=git_answers()),
                mock.patch.object(releases, "reusable_private_check", return_value=False),
                mock.patch.object(releases, "bounded_reads", return_value=("get", "download")),
                mock.patch.object(releases, "reuse_decision", side_effect=decide),
                mock.patch.object(releases.plan, "release_all", return_value=False),
                contextlib.redirect_stdout(stdout),
            ):
                releases.main(["baseline", "--shadow", "--verified-plan", target, *extra])
            with open(output, encoding="utf-8") as handle:
                written = handle.read().splitlines()
            verified = None
            if os.path.exists(target):
                with open(target, encoding="utf-8") as handle:
                    verified = json.load(handle)
        return written, stdout.getvalue(), verified

    def test_the_changes_baseline_adds_fast_lane_after_the_unchanged_outputs_and_logs_one_line(self):
        expected, _ = BaselineOutputTests().outputs({**MAIN_PUSH, "CI_REUSE_MODE": "tree"}, decision=FULL)[:2]
        previous = [key + "=" + value for key, value in expected.items()]
        for name, env, extra, fast in (
            ("fast lane", MAIN_PUSH, ("--repository-cache-hit", "true"), "true"),
            ("cache miss", MAIN_PUSH, ("--repository-cache-hit", "false"), "false"),
            ("probe skipped", MAIN_PUSH, ("--repository-cache-hit", ""), "false"),
            ("no probe value", MAIN_PUSH, (), "false"),
            ("sha mode", {**MAIN_PUSH, "CI_REUSE_MODE": "sha"}, ("--repository-cache-hit", "true"), "false"),
        ):
            with self.subTest(case=name):
                written, stdout, verified = self.run_main(env, FULL, EMPTY_FULL_PLAN, *extra)
                if env.get("CI_REUSE_MODE") == "sha":
                    self.assertEqual(written[3:6], ["reuse_scope=none", "reuse_run_id=", "reuse_run_url="])
                    self.assertIsNone(verified)
                else:
                    # The released outputs keep their values and order whatever the fast lane decides.
                    self.assertEqual(written[:-2], previous)
                    self.assertEqual(verified, EMPTY_FULL_PLAN)
                self.assertEqual(written[-2:], ["fast_lane=" + fast, "verified_ancestor="])
                self.assertEqual(
                    [line.split("=", 1)[0] for line in written],
                    [*BaselineCommandTests.EXPECTED_KEYS, "fast_lane", "verified_ancestor"],
                )
                self.assertIn("INCREMENTAL none reason=NOT_BRANCH_PUSH", stdout.splitlines())
                lines = [line for line in stdout.splitlines() if line.startswith("REUSE_FAST_LANE=")]
                self.assertEqual(len(lines), 1)
                self.assertRegex(lines[0], r"^REUSE_FAST_LANE=(true|false reason=[A-Z_]+)$")
                self.assertEqual(lines[0] == "REUSE_FAST_LANE=true", fast == "true")
                self.assertEqual(stdout.count("REUSE_SHADOW "), 1)

    def test_a_branch_push_writes_its_earlier_runs_and_names_the_green_one(self):
        nearest = {"head": "1" * 40, "run_id": "71", "plan": plan(groups={"python": ["//a:two_test"]})}
        green = {**nearest, "head": "2" * 40}
        for found, output, line in (
            (
                ({"nearest": nearest, "green": green}, "run=71"),
                "2" * 40,
                "INCREMENTAL ancestor=" + "1" * 40 + " run=71",
            ),
            (({"nearest": nearest, "green": None}, "run=71"), "", "INCREMENTAL ancestor=" + "1" * 40 + " run=71"),
            ((None, "NO_PROVEN_ANCESTOR"), "", "INCREMENTAL none reason=NO_PROVEN_ANCESTOR"),
        ):
            with (
                self.subTest(output=output, line=line),
                mock.patch.object(releases, "earlier_runs", return_value=found) as looked,
            ):
                written, stdout, verified = self.run_main(BRANCH_PUSH, releases.not_reused("NOT_MAIN_PUSH"), None)
                looked.assert_called_once_with(os.environ, "get", "download")
                self.assertEqual(written[-1], "verified_ancestor=" + output)
                self.assertEqual(verified, found[0])
                self.assertIn(line, stdout.splitlines())

    def test_only_the_changes_baseline_decides_the_fast_lane(self):
        """private-prep runs the baseline without --verified-plan: no fast_lane output and no line, as before."""
        with tempfile.TemporaryDirectory() as directory:
            output = os.path.join(directory, "output")
            stdout = io.StringIO()
            with (
                mock.patch.dict(os.environ, {**MAIN_PUSH, "GITHUB_OUTPUT": output, "GITHUB_STEP_SUMMARY": ""}),
                mock.patch.object(releases, "baseline", return_value=MAIN_BASE),
                mock.patch.object(releases.subprocess, "run", side_effect=git_answers()),
                mock.patch.object(releases, "reusable_private_check", return_value=False),
                mock.patch.object(releases, "bounded_reads", return_value=("get", "download")),
                mock.patch.object(releases, "reuse_decision", return_value=FULL),
                mock.patch.object(releases, "fast_lane") as decide,
                contextlib.redirect_stdout(stdout),
            ):
                releases.main(["baseline"])
            with open(output, encoding="utf-8") as handle:
                written = handle.read().splitlines()
        decide.assert_not_called()
        self.assertEqual([line.split("=", 1)[0] for line in written], BaselineCommandTests.EXPECTED_KEYS)
        self.assertNotIn("REUSE_FAST_LANE", stdout.getvalue())
        for argv in (
            ["baseline", "--repository-cache-hit", "true"],
            ["select", "--plan", "p.json", "--repository-cache-hit", "true"],
        ):
            with self.subTest(argv=argv), contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as raised:
                    releases.main(argv)
                self.assertEqual(raised.exception.code, 2)

    def test_the_script_itself_reports_no_fast_lane_on_a_branch_push(self):
        """No mocks: the real entry point (which imports the planner) on a branch push, as the Changes step runs it."""
        with tempfile.TemporaryDirectory() as directory:
            output = os.path.join(directory, "output")
            result = subprocess.run(
                [
                    sys.executable,
                    releases.__file__,
                    "baseline",
                    "--shadow",
                    "--verified-plan",
                    os.path.join(directory, "verified-plan.json"),
                    "--repository-cache-hit",
                    "",
                ],
                cwd=directory,
                env={
                    "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                    "GIT_CEILING_DIRECTORIES": os.path.dirname(directory),
                    **BRANCH_PUSH,
                    "GITHUB_OUTPUT": output,
                },
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            with open(output, encoding="utf-8") as handle:
                written = handle.read().splitlines()
        self.assertEqual(written[-2:], ["fast_lane=false", "verified_ancestor="])
        self.assertIn("reuse_scope=none", written)
        self.assertEqual(
            [line for line in result.stdout.splitlines() if line.startswith("REUSE_FAST_LANE=")],
            ["REUSE_FAST_LANE=false reason=NOT_MAIN_PUSH"],
        )
        # Outside a Git checkout the ancestry cannot be read: a full plan, never a failed step.
        self.assertIn("INCREMENTAL none reason=LOOKUP_FAILED", result.stdout.splitlines())


class EarlierRunTests(unittest.TestCase):
    """A branch push names its nearest first-parent ancestors off main: whose run proved a leaf, and whose is green."""

    COMMITS: ClassVar[list[str]] = ["1" * 40, "2" * 40, "3" * 40, "4" * 40, "5" * 40]
    GROUPS: ClassVar[dict[str, list[str]]] = {"node-1": ["//a:one_test"], "python": ["//a:two_test"]}

    @staticmethod
    def tree(commit):
        return "c" + commit[1:]

    def document(self, commit, **changes):
        shape = {"check_roots": [], "release_catalog": [], "recipes": [], "groups": self.GROUPS}
        return plan(**{"tree": self.tree(commit), **shape, **changes})

    def find(self, env=BRANCH_PUSH, *, passed=None, documents=None, commits=None, fails_at=None):
        """`passed` names the groups whose job passed in a commit's run (a run that passed all of them is green), and
        `documents` that run's plan, its usual one unless given. Reading the commit `fails_at` fails."""
        passed = {self.tree(commit): groups for commit, groups in (passed or {}).items()}
        documents = {self.tree(commit): document for commit, document in (documents or {}).items()}
        listed = "\n".join(self.COMMITS if commits is None else commits) + "\n"

        def git(command, **kwargs):
            self.assertEqual(
                command,
                [
                    "git",
                    "rev-list",
                    "--first-parent",
                    "--max-count=20",
                    env["GITHUB_SHA"] + "^",
                    "--not",
                    "origin/main",
                ],
            )
            return subprocess.CompletedProcess(command, 0, stdout=listed, stderr="")

        def runs(repository, run_id, tree, get, *, green):
            self.assertEqual((repository, run_id, get), (REPOSITORY, CURRENT, "get"))
            if fails_at is not None and tree == self.tree(fails_at):
                raise urllib.error.URLError("down")
            if tree not in passed:
                return []
            whole = set(passed[tree]) == set(self.GROUPS)
            if green and not whole:
                return []
            jobs = {f"Bazel ({group})" for group in passed[tree]} | {"Changes"}
            return [{"id": tree[-2:], "plan_artifact": tree, "green": whole, "passed": jobs}]

        def read(repository, artifact, download):
            return documents.get(artifact) or self.document(artifact.replace("c", artifact[1], 1))

        with (
            mock.patch.object(releases.subprocess, "run", side_effect=git),
            mock.patch.object(releases, "source_tree", side_effect=self.tree),
            mock.patch.object(releases, "branch_runs", side_effect=runs) as listed_runs,
            mock.patch.object(releases, "branch_plan", side_effect=read),
        ):
            found = releases.earlier_runs(
                {**env, "GITHUB_REPOSITORY": REPOSITORY, "GITHUB_RUN_ID": CURRENT}, "get", "download"
            )
        return found, [(call.args[2], call.kwargs["green"]) for call in listed_runs.call_args_list]

    def run_of(self, commit, groups=None):
        document = self.document(commit) if groups is None else self.document(commit, groups=groups)
        return {"head": commit, "run_id": commit[-2:], "plan": document}

    def test_a_green_run_nearest_stands_for_both(self):
        first = self.COMMITS[0]
        (earlier, reason), read = self.find(passed={first: ["node-1", "python"]})
        self.assertEqual(earlier, {"nearest": self.run_of(first), "green": self.run_of(first)})
        self.assertEqual(reason, f"run=11 groups=2/2 green={first}")
        self.assertEqual(read, [(self.tree(first), False)])

    def test_a_red_or_cancelled_run_counts_with_its_passed_groups_only(self):
        first, second, third, fourth = self.COMMITS[:4]
        (earlier, reason), read = self.find(
            # The first run was cancelled before a group ended, and the second has no push plan.
            passed={first: [], second: ["python"], third: ["python"], fourth: ["node-1", "python"]},
            documents={second: {"not": "a plan"}},
        )
        self.assertEqual(
            earlier, {"nearest": self.run_of(third, {"python": ["//a:two_test"]}), "green": self.run_of(fourth)}
        )
        self.assertEqual(reason, f"run=33 groups=1/2 green={fourth}")
        # Once a run proved a leaf, only a green one is still looked for.
        self.assertEqual(read, [(self.tree(commit), commit == fourth) for commit in (first, second, third, fourth)])

    def test_no_green_run_leaves_the_releases_unproven(self):
        first = self.COMMITS[0]
        (earlier, reason), _ = self.find(passed={first: ["python"]})
        self.assertEqual((earlier["nearest"]["head"], earlier["green"]), (first, None))
        self.assertEqual(reason, "run=11 groups=1/2 green=none")

    def test_a_run_that_passed_nothing_still_names_what_the_run_before_it_proved(self):
        first = self.COMMITS[0]
        document = self.document(first, proven=["//a:three_test"])
        (earlier, reason), _ = self.find(passed={first: []}, documents={first: document})
        self.assertEqual(earlier["nearest"]["plan"]["groups"], {})
        self.assertEqual(earlier["nearest"]["plan"]["proven"], ["//a:three_test"])
        self.assertEqual(reason, "run=11 groups=0/2 green=none")

    def test_no_earlier_run_means_a_full_plan(self):
        third = self.COMMITS[2]
        cases = {
            "main push": ({"env": MAIN_PUSH}, "NOT_BRANCH_PUSH"),
            "dispatch": ({"env": {**BRANCH_PUSH, "GITHUB_EVENT_NAME": "workflow_dispatch"}}, "NOT_BRANCH_PUSH"),
            "first push": ({"commits": []}, "NO_BRANCH_ANCESTOR"),
            "no run": ({}, "NO_PROVEN_ANCESTOR"),
            "another tree's plan": (
                {"passed": {third: ["python"]}, "documents": {third: self.document(third, tree="e" * 40)}},
                "NO_PROVEN_ANCESTOR",
            ),
            "lookup failed": ({"fails_at": self.COMMITS[1]}, "LOOKUP_FAILED"),
        }
        for name, (arguments, reason) in cases.items():
            with self.subTest(case=name):
                found, _ = self.find(**arguments)
                self.assertEqual(found, (None, reason))

    def test_a_lookup_that_fails_later_keeps_the_nearest_run(self):
        first, second = self.COMMITS[:2]
        (earlier, _), _ = self.find(passed={first: ["python"]}, fails_at=second)
        self.assertEqual((earlier["nearest"]["head"], earlier["green"]), (first, None))

    def test_only_the_nearest_ancestors_are_read(self):
        limit = releases.INCREMENTAL_COMMITS
        commits = [f"{index:040x}" for index in range(1, limit + 2)]
        for index, expected in ((limit - 1, True), (limit, False)):
            commit = commits[index]
            (earlier, _), read = self.find(
                passed={commit: ["python"]}, documents={commit: self.document(commit)}, commits=commits
            )
            with self.subTest(ancestor=index + 1):
                self.assertEqual(earlier is not None, expected)
                self.assertEqual(len(read), limit)


class PrivateAncestorTests(unittest.TestCase):
    """A branch push names its nearest earlier commit whose run passed the private tests, though the run may be red."""

    COMMITS: ClassVar[list[str]] = ["1" * 40, "2" * 40]

    @staticmethod
    def jobs(plan="success", shards=("success", "success"), check="success", **extra):
        names = {releases.PRIVATE_PLAN: plan, releases.PRIVATE_CHECK: check, **extra}
        names |= {f"{releases.PRIVATE_SHARDS}{index}": result for index, result in enumerate(shards)}
        return [
            {"name": name, "status": "completed" if result else "in_progress", "conclusion": result}
            for name, result in names.items()
        ]

    def test_private_tests_passed(self):
        placeholder = ("skipped",)
        for name, jobs, expected in (
            ("sharded", self.jobs(), True),
            ("no shards", self.jobs(shards=placeholder), True),
            # The pinned commit is not on the private main yet: the pin job and the check that gathers it fail.
            ("only the pin failed", self.jobs(check="failure"), True),
            ("a shard failed", self.jobs(shards=("success", "failure"), check="failure"), False),
            ("a shard was cancelled", self.jobs(shards=("success", "cancelled"), check="failure"), False),
            ("the plan failed", self.jobs(plan="failure", shards=placeholder, check="failure"), False),
            ("cancelled before the shards were listed", self.jobs(shards=(), check="cancelled"), False),
            ("no shard listed", self.jobs(shards=()), False),
            ("still running", self.jobs(shards=("success", None), check=None), False),
            ("no private access", [], False),
            ("a listing cut short", self.jobs() * 200, False),
        ):
            with self.subTest(name):
                self.assertIs(releases.private_tests_passed(jobs), expected)

    def answers(self, runs, *, error=None, pulls=None):
        """GitHub's answers and the list of reads: `runs` lists each commit's runs as (run fields, jobs), `pulls` each
        main commit's pull requests."""
        reads = []

        def get(path):
            reads.append(path)
            if error is not None:
                raise error
            if path == f"/repos/{REPOSITORY}/actions/runs/{CURRENT}":
                return {"workflow_id": 7}
            if path.endswith("/pulls"):
                return pulls[path.split("/")[-2]]
            if "/workflows/7/runs?" in path:
                sha = re.search(r"head_sha=([0-9a-f]{40})", path)[1]
                return {
                    "workflow_runs": [
                        {
                            "id": f"{sha[0]}{index}",
                            "workflow_id": 7,
                            "event": "push",
                            "head_sha": sha,
                            "head_branch": "x",
                        }
                        | fields
                        for index, (fields, _) in enumerate(runs.get(sha, []))
                    ]
                }
            run = re.search(r"/actions/runs/(\d+)/jobs", path)[1]
            jobs = runs[run[0] * 40][int(run[1:])][1]
            return {"jobs": jobs, "total_count": len(jobs)}

        return get, reads

    def find(self, runs, *, env=BRANCH_PUSH, commits=None, error=None):
        get, reads = self.answers(runs, error=error)
        with mock.patch.object(
            releases, "branch_ancestors", return_value=self.COMMITS if commits is None else commits
        ) as ancestors:
            found = releases.private_ancestor({**env, "GITHUB_REPOSITORY": REPOSITORY, "GITHUB_RUN_ID": CURRENT}, get)
        return found, reads, ancestors

    def test_the_nearest_commit_whose_private_tests_passed(self):
        first, second = self.COMMITS
        failed = self.jobs(shards=("failure",), check="failure")
        found, _, _ = self.find({first: [({}, failed)], second: [({}, self.jobs(check="failure"))]})
        self.assertEqual(found, (second, "run=20"))
        found, _, _ = self.find({first: [({}, failed), ({}, self.jobs())], second: [({}, self.jobs())]})
        self.assertEqual(found, (first, "run=11"))

    def test_another_workflow_event_commit_or_main_proves_nothing(self):
        first = self.COMMITS[0]
        for fields in (
            {"workflow_id": 8},
            {"event": "workflow_dispatch"},
            {"head_sha": "9" * 40},
            {"head_branch": "main"},
            {"head_branch": None},
        ):
            with self.subTest(fields=fields):
                self.assertEqual(self.find({first: [(fields, self.jobs())]})[0], ("", "NO_GREEN_ANCESTOR"))

    def test_no_ancestor_means_a_full_plan(self):
        self.assertEqual(self.find({}, commits=[])[0], ("", "NO_BRANCH_ANCESTOR"))
        self.assertEqual(self.find({}, error=urllib.error.URLError("down"))[0], ("", "LOOKUP_FAILED"))
        found, reads, ancestors = self.find({}, env=MAIN_PUSH)
        self.assertEqual((found, reads), (("", "NOT_BRANCH_PUSH"), []))
        ancestors.assert_not_called()

    def merged(self, runs, pulls, *, env=MAIN_PUSH, verified="false", error=None, left_later=()):
        get, reads = self.answers(runs, error=error, pulls=pulls)

        def planned(_number, head, main, base):
            self.assertEqual((main, base), (env["GITHUB_SHA"], "b" * 40))
            return head not in left_later

        with (
            mock.patch.object(releases, "merged_commits", return_value=list(pulls)) as commits,
            mock.patch.object(releases, "planned_since", side_effect=planned),
            contextlib.redirect_stdout(io.StringIO()) as printed,
        ):
            heads = releases.private_merged(
                {"CI_REUSE_MODE": "tree", **env, "GITHUB_REPOSITORY": REPOSITORY, "GITHUB_RUN_ID": CURRENT},
                {"base": "b" * 40, "private_verified": verified},
                get,
            )
        if commits.called:
            commits.assert_called_once_with(env["GITHUB_SHA"], "b" * 40)
        return heads, printed.getvalue(), reads

    def test_a_main_push_names_the_merged_heads_whose_private_tests_passed(self):
        commits = ["a" * 40, "c" * 40, "d" * 40, "e" * 40]
        heads = ["1" * 40, "2" * 40, "3" * 40]
        pulls = {
            commit: [MergedScopeTests.pull(commit, number, head)]
            for number, (commit, head) in enumerate(zip(commits, heads, strict=False), 1)
        } | {commits[3]: []}
        runs = {
            heads[0]: [({}, self.jobs(check="failure"))],
            heads[1]: [({}, self.jobs(shards=("failure",), check="failure"))],
            heads[2]: [({}, self.jobs())],
        }
        found, printed, _ = self.merged(runs, pulls)
        self.assertEqual(found, [heads[0], heads[2]])
        self.assertEqual(printed, "PRIVATE_MERGED_HEADS commits=4 heads=2 lookup=complete\n")
        found, printed, _ = self.merged(runs, pulls, error=urllib.error.URLError("down"))
        self.assertEqual((found, printed), ([], "PRIVATE_MERGED_HEADS commits=4 heads=0 lookup=LOOKUP_FAILED\n"))
        found, printed, _ = self.merged(runs, pulls, left_later=[heads[0]])
        self.assertEqual((found, printed), ([heads[2]], "PRIVATE_MERGED_HEADS commits=4 heads=1 lookup=complete\n"))
        for name, options in (
            ("a branch push", {"env": BRANCH_PUSH}),
            ("sha mode", {"env": {**MAIN_PUSH, "CI_REUSE_MODE": "sha"}}),
            ("already verified", {"verified": "true"}),
        ):
            with self.subTest(name):
                self.assertEqual(self.merged(runs, pulls, **options), ([], "", []))

    def test_a_head_that_left_main_after_the_base_did_not_plan_what_main_changed_before(self):
        with tempfile.TemporaryDirectory() as directory, contextlib.chdir(directory):

            def git(*arguments):
                return subprocess.run(
                    ["git", "-c", "user.name=CI", "-c", "user.email=ci@example.invalid", *arguments],
                    check=True,
                    capture_output=True,
                    text=True,
                ).stdout.strip()

            def commit(file, *start):
                if start:
                    git("checkout", "--quiet", "--detach", *start)
                Path(file).write_text(file)
                git("add", file)
                git("commit", "--quiet", "-m", file)
                return git("rev-parse", "HEAD")

            git("init", "--quiet", "--initial-branch=main")
            before = commit("before")
            base = commit("base")
            # The run of this commit never judged it: a newer push replaced it, or it failed.
            later = commit("later")
            main = commit("newest")
            heads = {name: commit(name, start) for name, start in (("x", before), ("y", base), ("z", later))}
            self.assertEqual(
                [name for name, head in heads.items() if releases.planned_since(1, head, main, base)], ["x", "y"]
            )
            # Without a green main run every private leaf is selected, and no head's run planned them all.
            self.assertFalse(releases.planned_since(1, heads["x"], main, ""))
            # A head that is not here and has no pull ref is left out.
            self.assertFalse(releases.planned_since(1, "9" * 40, main, base))

    def test_only_the_private_preparation_asks(self):
        values = {"base": "b" * 40}
        for flags, expected in (((), []), (("--private-ancestor",), ["PRIVATE_INCREMENTAL ancestor=x run=1"])):
            with (
                self.subTest(flags=flags),
                mock.patch.object(releases, "baseline_outputs", return_value=(values, {})),
                mock.patch.object(releases, "report_shadow"),
                mock.patch.object(releases, "private_ancestor", return_value=("x", "run=1")),
                mock.patch.object(releases, "private_merged", return_value=["y", "z"]),
                mock.patch.object(releases, "write_outputs") as written,
                contextlib.redirect_stdout(io.StringIO()) as printed,
            ):
                releases.main(["baseline", *flags])
            self.assertEqual(printed.getvalue().splitlines(), expected)
            private = {"private_ancestor": "x", "private_merged": "y z"} if flags else {}
            written.assert_called_once_with({**values, **private})


class MergedScopeTests(unittest.TestCase):
    """A main push without a green run of its tree reads the pull requests merged since its base for green runs at
    their heads (merged scope); every doubt only leaves a head out."""

    COMMITS: ClassVar[list[str]] = ["1" * 40, "2" * 40, "3" * 40, "4" * 40]

    @staticmethod
    def pull(commit, number, head, *, base="main", merged_at="2026-12-15T07:00:00Z"):
        return {
            "number": number,
            "merge_commit_sha": commit,
            "merged_at": merged_at,
            "base": {"ref": base},
            "head": {"sha": head},
        }

    def lookup(self, pulls, *, green, documents, fetched=None, failing=None):
        """merged_heads over COMMITS: `pulls` answers each commit's associated pull requests, `green` maps a head's
        tree to its runs' plan artifacts, `documents` maps artifacts to plans, `fetched` lists the heads git has."""
        reads = []

        def get(path):
            reads.append(path)
            commit = path.removeprefix(f"/repos/{REPOSITORY}/commits/").removesuffix("/pulls")
            if commit == failing:
                raise urllib.error.URLError("synthetic")
            return pulls.get(commit, [])

        def runs(repository, run_id, tree, get_):
            self.assertEqual((repository, run_id, get_), (REPOSITORY, CURRENT, get))
            return [
                {"id": artifact[-2:], "url": "u" + artifact[-2:], "plan_artifact": artifact}
                for artifact in green.get(tree, [])
            ]

        def fetch(number, head):
            fetches.append((number, head))
            return fetched is None or head in fetched

        fetches = []
        with (
            mock.patch.object(releases, "tree_of", side_effect=lambda repository, head, get_: "c" + head[1:]),
            mock.patch.object(releases, "branch_runs", side_effect=runs),
            mock.patch.object(
                releases, "branch_plan", side_effect=lambda repository, artifact, download: documents[artifact]
            ),
            contextlib.redirect_stdout(io.StringIO()) as stdout,
        ):
            heads = releases.merged_heads(REPOSITORY, CURRENT, self.COMMITS, get=get, download="download", fetch=fetch)
        return heads, reads, fetches, stdout.getvalue()

    @staticmethod
    def push_plan(tree):
        return plan(tree=tree, check_roots=[], release_catalog=[], recipes=[])

    def test_each_merged_pull_request_head_with_a_green_push_plan_newest_first(self):
        first, second, fourth = "a" * 40, "b" * 40, "e" * 40
        pulls = {
            self.COMMITS[0]: [self.pull(self.COMMITS[0], 11, first)],
            # A pull request whose head is also in another one's history: only the merge of this commit counts.
            self.COMMITS[1]: [self.pull("9" * 40, 9, "9" * 40), self.pull(self.COMMITS[1], 12, second)],
            # A direct push: no pull request merged it.
            self.COMMITS[2]: [],
            self.COMMITS[3]: [self.pull(self.COMMITS[3], 14, fourth)],
        }
        green = {"c" + first[1:]: ["artifact-01"], "c" + second[1:]: ["artifact-02", "artifact-03"]}
        documents = {
            "artifact-01": self.push_plan("c" + first[1:]),
            # The newer run's plan is unreadable, so the older one of the same tree proves the head.
            "artifact-02": {"not": "a plan"},
            "artifact-03": self.push_plan("c" + second[1:]),
        }
        heads, reads, fetches, stdout = self.lookup(pulls, green=green, documents=documents)
        self.assertEqual(
            [(head["head"], head["run_id"], head["run_url"]) for head in heads],
            [(first, "01", "u01"), (second, "03", "u03")],
        )
        self.assertEqual(heads[1]["plan"], documents["artifact-03"])
        self.assertEqual(reads, [f"/repos/{REPOSITORY}/commits/{commit}/pulls" for commit in self.COMMITS])
        self.assertEqual(fetches, [(11, first), (12, second)])
        self.assertEqual(stdout, "MERGED_HEADS commits=4 heads=2 lookup=complete\n")

    def test_doubtful_pull_requests_and_heads_are_left_out(self):
        head = "a" * 40
        tree = "c" + head[1:]
        cases = {
            "merged elsewhere": ({"base": "release"}, {tree: ["artifact-01"]}, None),
            "not merged": ({"merged_at": None}, {tree: ["artifact-01"]}, None),
            "no green run": ({}, {}, None),
            "another tree's plan": ({}, {tree: ["artifact-09"]}, None),
            "head not fetched": ({}, {tree: ["artifact-01"]}, set()),
        }
        documents = {"artifact-01": self.push_plan(tree), "artifact-09": self.push_plan("f" * 40)}
        for name, (overrides, green, fetched) in cases.items():
            with self.subTest(case=name):
                pulls = {self.COMMITS[0]: [self.pull(self.COMMITS[0], 11, head, **overrides)]}
                heads, _, _, _ = self.lookup(pulls, green=green, documents=documents, fetched=fetched)
                self.assertEqual(heads, [])

    def test_a_failed_read_keeps_the_heads_found_before_it(self):
        first = "a" * 40
        pulls = {self.COMMITS[0]: [self.pull(self.COMMITS[0], 11, first)]}
        heads, reads, _, stdout = self.lookup(
            pulls,
            green={"c" + first[1:]: ["artifact-01"]},
            documents={"artifact-01": self.push_plan("c" + first[1:])},
            failing=self.COMMITS[1],
        )
        self.assertEqual([head["head"] for head in heads], [first])
        self.assertEqual(len(reads), 2)
        self.assertEqual(stdout, "MERGED_HEADS commits=4 heads=1 lookup=LOOKUP_FAILED\n")

    def test_the_commits_are_mains_newest_first_parents_since_the_base(self):
        with tempfile.TemporaryDirectory() as directory, contextlib.chdir(directory):

            def git(*arguments):
                return subprocess.run(
                    ["git", "-c", "user.name=CI", "-c", "user.email=ci@example.invalid", *arguments],
                    check=True,
                    capture_output=True,
                    text=True,
                ).stdout.strip()

            git("init", "--quiet", "--initial-branch=main")
            commits = []
            for number in range(7):
                Path("file").write_text(str(number))
                git("add", "file")
                git("commit", "--quiet", "-m", f"change {number} (#{number})")
                commits.append(git("rev-parse", "HEAD"))
            head = commits[-1]
            self.assertEqual(releases.merged_commits(head, commits[4]), commits[:4:-1])
            self.assertEqual(releases.merged_commits(head, ""), commits[: -releases.MERGED_PULLS - 1 : -1])
            self.assertEqual(releases.merged_commits(head, head), [])

    def test_a_merged_head_is_fetched_from_its_pull_ref(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def git(cwd, *arguments):
                return subprocess.run(
                    ["git", "-c", "user.name=CI", "-c", "user.email=ci@example.invalid", *arguments],
                    cwd=cwd,
                    check=True,
                    capture_output=True,
                    text=True,
                ).stdout.strip()

            origin = root / "origin"
            origin.mkdir()
            git(origin, "init", "--quiet", "--initial-branch=main")
            (origin / "file").write_text("main")
            git(origin, "add", "file")
            git(origin, "commit", "--quiet", "-m", "main")
            git(root, "clone", "--quiet", str(origin), "clone")
            # The pull request's branch is gone; only its pull ref keeps the head.
            git(origin, "checkout", "--quiet", "-b", "feature")
            (origin / "file").write_text("feature")
            git(origin, "commit", "--quiet", "-am", "feature")
            head = git(origin, "rev-parse", "HEAD")
            git(origin, "update-ref", "refs/pull/7/head", head)
            git(origin, "checkout", "--quiet", "main")
            git(origin, "branch", "--quiet", "-D", "feature")
            with contextlib.chdir(root / "clone"):
                self.assertFalse(releases.fetch_pull_head(8, head))
                self.assertTrue(releases.fetch_pull_head(7, head))
                # Already local: no fetch at all.
                with mock.patch.object(releases.subprocess, "run", wraps=subprocess.run) as ran:
                    self.assertTrue(releases.fetch_pull_head(7, head))
                self.assertEqual([call.args[0][:2] for call in ran.call_args_list], [["git", "cat-file"]])

    def test_the_decision_names_the_newest_head_and_keeps_every_head(self):
        heads = [
            {"head": "1" * 40, "run_id": "71", "run_url": "u71", "plan": plan()},
            {"head": "2" * 40, "run_id": "72", "run_url": "u72", "plan": plan()},
        ]
        with (
            mock.patch.object(releases, "merged_commits", return_value=self.COMMITS) as listed,
            mock.patch.object(releases, "bounded_reads", return_value=("get", "download")),
            mock.patch.object(releases, "merged_heads", return_value=heads) as looked_up,
        ):
            decision = releases.merged_decision(MAIN_PUSH, MAIN_BASE)
        listed.assert_called_once_with("d" * 40, MAIN_BASE)
        looked_up.assert_called_once_with(REPOSITORY, CURRENT, self.COMMITS, get="get", download="download")
        self.assertEqual(
            decision,
            {
                "scope": "merged",
                "reason": "MERGED_ONTO_NEWER_MAIN",
                "run_id": "71",
                "run_url": "u71",
                "branch_head_sha": "1" * 40,
                "private_check": False,
                "merged": heads,
            },
        )
        with (
            mock.patch.object(releases, "merged_commits", return_value=[]),
            mock.patch.object(releases, "merged_heads", return_value=[]),
        ):
            self.assertIsNone(releases.merged_decision(MAIN_PUSH, MAIN_BASE))
        with (
            mock.patch.object(releases, "merged_commits", side_effect=subprocess.CalledProcessError(128, "git")),
            mock.patch.object(releases, "merged_heads") as never,
        ):
            self.assertIsNone(releases.merged_decision(MAIN_PUSH, MAIN_BASE))
        never.assert_not_called()


if __name__ == "__main__":
    unittest.main()
