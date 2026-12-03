"""Release selection follows declared Bazel targets and preserves publication boundaries."""

import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
import urllib.error
import urllib.request
import zipfile
from functools import partial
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
    github_get,
    green_branch_runs,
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

    def test_newsletter_and_platform_keep_the_existing_paired_release(self):
        result = select(self.catalog, [release("newsletter", "image")])
        self.assertEqual({item["app"] for item in result}, {"newsletter", "platform"})
        self.assertEqual(
            select(self.catalog, [release("codex-gateway", "image")]),
            [release("codex-gateway", "image")],
        )

    def test_dispatch_selects_only_the_requested_release(self):
        self.assertEqual(select(self.catalog, [], "tasks"), [release("tasks")])
        self.assertEqual(
            {item["app"] for item in select(self.catalog, [], "website")},
            {"website", "website-relay"},
        )
        with self.assertRaises(ValueError):
            select(self.catalog, [], "unknown")

    def test_resume_does_not_build_or_publish_new_images(self):
        values = outputs(self.catalog, self.catalog, {}, resume="newsletter")
        self.assertEqual(values["platform_deploy"], "true")
        self.assertEqual(values["platform_publish"], "false")
        self.assertEqual(values["newsletter_deploy"], "false")
        self.assertEqual(values["has_artifacts"], "false")
        self.assertEqual(values["artifact_matrix"], '{"include":[]}')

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
                return {
                    "artifacts": [{"name": "worker-tasks-" + TREE, "expired": False}]
                }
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

        self.assertEqual(
            reusable_artifacts("owner/repo", "99", "a" * 40, TREE, [artifact], get), {}
        )

    def test_green_exact_revision_branch_artifact_is_reused(self):
        artifact = release("tasks")

        def get(path):
            if path.endswith("/runs/99"):
                return {"workflow_id": 7}
            if "/artifacts?" in path:
                return {
                    "artifacts": [{"name": "worker-tasks-" + TREE, "expired": False}]
                }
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
            reusable_artifacts("owner/repo", "99", "a" * 40, TREE, [artifact], get)[
                "id"
            ],
            "42",
        )

        def expired(path):
            result = get(path)
            if "artifacts" in result:
                result["artifacts"][0]["expired"] = True
            return result

        self.assertEqual(
            reusable_artifacts("owner/repo", "99", "a" * 40, TREE, [artifact], expired),
            {},
        )

    def test_worker_archives_are_named_by_tree_and_commit_stamped_artifacts_by_sha(
        self,
    ):
        sha = "a" * 40
        self.assertEqual(
            [
                artifact_name(item, sha, TREE)
                for item in self.catalog
                if item["kind"] != "website"
            ],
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
                    return {
                        "artifacts": [
                            {"name": name, "expired": False} for name in names
                        ]
                    }
                return {
                    "jobs": [
                        {"name": name, "status": "completed", "conclusion": "success"}
                        for name in ("CI gate", *map(job_name, selected))
                    ]
                }

            return get

        def reuse(names):
            return reusable_artifacts(
                "owner/repo", "99", "a" * 40, TREE, selected, get_with(names)
            )

        self.assertEqual(
            reuse(["worker-tasks-" + TREE, "newsletter-image-" + "a" * 40])["id"],
            "42",
        )
        # A run from before tree names holds only SHA-named Worker archives: main builds its own.
        self.assertEqual(
            reuse(["worker-tasks-" + "a" * 40, "newsletter-image-" + "a" * 40]), {}
        )
        self.assertEqual(
            reuse(["worker-tasks-" + TREE, "newsletter-image-" + TREE]), {}
        )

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

        self.assertEqual(
            successful_main_base(["newer", "older"], "owner/repo", "99", get), "older"
        )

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

        self.assertFalse(
            reusable_private_check("owner/repo", "99", sha, missing_private_job)
        )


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
        selected = select(
            self.catalog, affected, recipes=list(recipes), release_all=release_all
        )
        checks = recipe_checks(
            self.catalog, selected, list(recipes), release_all=release_all
        )
        return outputs(
            self.catalog, selected, {}, checks=checks, release_all=release_all
        )

    @staticmethod
    def deploying(values):
        return sorted(
            key.removesuffix("_deploy")
            for key, value in values.items()
            if key.endswith("_deploy") and value == "true"
        )

    @staticmethod
    def checked(values):
        return [item["app"] for item in json.loads(values["recipe_check_matrix"])["include"]]

    def test_recipe_only_change_releases_the_canary_and_checks_the_other_thirteen(self):
        values = self.plan([], recipes=[RECIPE])
        self.assertEqual(self.deploying(values), ["newsletter_console"])
        self.assertEqual(values["recipe_check"], "true")
        self.assertEqual(
            self.checked(values), sorted(set(WORKERS) - {"newsletter-console"})
        )
        self.assertEqual(len(self.checked(values)), 13)
        self.assertEqual(values["release_all"], "false")
        self.assertEqual(values["has_artifacts"], "true")
        self.assertEqual(
            json.loads(values["artifact_matrix"])["include"],
            [release("newsletter-console")],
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
                self.assertEqual(values["platform_publish"], "false")
                self.assertEqual(values["recipe_check"], "false")
                self.assertEqual(values["recipe_check_matrix"], '{"include":[]}')
                self.assertEqual(values["release_all"], "true")
                self.assertEqual(
                    len(json.loads(values["artifact_matrix"])["include"]), 14
                )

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

    def test_resume_publishes_no_check_and_no_release_all(self):
        values = outputs(
            self.catalog,
            self.catalog,
            {},
            resume="newsletter",
            checks=[release("links")],
            release_all=True,
        )
        self.assertEqual(self.deploying(values), ["platform"])
        self.assertEqual(values["recipe_check"], "false")
        self.assertEqual(values["recipe_check_matrix"], '{"include":[]}')
        self.assertEqual(values["release_all"], "false")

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
            {"name": "Private Bazel / Build and test pinned private sources", "status": "completed",
             "conclusion": private},
        ]
        self.archives[str(1000 + int(run_id))] = plan_zip(plan() if document is None else document)

    def get(self, path):
        self.paths.append(path)
        prefix = f"/repos/{REPOSITORY}/"
        assert path.startswith(prefix), path
        rest = path[len(prefix):]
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
        return reuse_decision(REPOSITORY, CURRENT, tree, base, self.get, self.download)

    def read_runs(self):
        return [path.rsplit("/", 1)[1] for path in self.paths if path.count("/") == 6 and "/actions/runs/" in path]


class ReuseModeTests(unittest.TestCase):
    def test_unset_or_empty_is_the_released_sha_rule_and_other_values_stop_the_run(self):
        self.assertEqual(DEFAULT_REUSE_MODE, "sha")
        self.assertEqual(reuse_mode({}), "sha")
        self.assertEqual(reuse_mode({"CI_REUSE_MODE": ""}), "sha")
        self.assertEqual(reuse_mode({"CI_REUSE_MODE": "sha"}), "sha")
        self.assertEqual(reuse_mode({"CI_REUSE_MODE": "tree"}), "tree")
        for value in ("bogus", "TREE", " tree", "tree ", "full", "none", "true"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                reuse_mode({"CI_REUSE_MODE": value})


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
        runs = green_branch_runs(REPOSITORY, CURRENT, TREE, world.get, limit=20)
        self.assertEqual([run["id"] for run in runs], ["50"])
        self.assertEqual(
            runs[0],
            {
                "id": "50",
                "url": f"https://github.com/{REPOSITORY}/actions/runs/50",
                "head_sha": "50".rjust(40, "a"),
                "plan_artifact": "1050",
                "private_check": True,
            },
        )
        read = world.read_runs()
        # The listing alone rules out main, expired, other-name and current-run artifacts: their runs are never read.
        for skipped in ("53", "55", "60"):
            self.assertNotIn(skipped, read)
        self.assertEqual(read.count(CURRENT), 1)
        # The tree is re-read from the commit, never taken from the artifact name.
        self.assertIn(f"/repos/{REPOSITORY}/git/commits/" + "51".rjust(40, "a"), world.paths)

    def test_the_newest_five_nominations_bound_the_reads(self):
        world = World()
        for run_id in range(10, 17):
            world.add(run_id, created_at=f"2026-12-01T00:00:{run_id:02d}Z")
        runs = green_branch_runs(REPOSITORY, CURRENT, TREE, world.get)
        self.assertEqual([run["id"] for run in runs], ["16", "15", "14", "13", "12"])
        self.assertEqual(sorted(set(world.read_runs()) - {CURRENT}), ["12", "13", "14", "15", "16"])

    def test_a_run_whose_private_check_did_not_pass_is_still_a_candidate_without_it(self):
        world = World()
        world.add(50, private="skipped")
        [run] = green_branch_runs(REPOSITORY, CURRENT, TREE, world.get)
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
                    reuse_decision(REPOSITORY, CURRENT, TREE, MAIN_BASE, get, download),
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
        get, download = bounded_reads(25, opener=slow_failure, download_opener=slow_failure, sleep=clock.sleep,
                                      clock=clock)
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
        for decision in (FULL, PARTIAL, releases.not_reused("NO_GREEN_TREE_RUN"),
                         releases.not_reused(REUSE_LOOKUP_FAILED)):
            for sha_private in (False, True):
                for mode in ({}, {"CI_REUSE_MODE": ""}, {"CI_REUSE_MODE": "sha"}):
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
                        decide.assert_called_once_with(REPOSITORY, CURRENT, TREE, MAIN_BASE, "get", "download")
                        self.assertEqual(shadow, {"mode": "sha", "tree": TREE, "base": MAIN_BASE, **decision})

    def test_without_shadow_only_tree_mode_looks_the_decision_up(self):
        """private-prep runs without --shadow: in sha mode it skips the lookup and keeps its outputs; tree mode,
        whose private_verified can use the decision, still looks it up."""
        for sha_private in (False, True):
            for mode in ({}, {"CI_REUSE_MODE": "sha"}):
                with self.subTest(sha_private=sha_private, mode=mode):
                    with_shadow, _, _, _, _ = self.outputs({**MAIN_PUSH, **mode}, decision=FULL, sha_private=sha_private)
                    values, shadow, _, private, decide = self.outputs(
                        {**MAIN_PUSH, **mode}, decision=FULL, sha_private=sha_private, shadow=False
                    )
                    self.assertEqual(values, with_shadow)
                    decide.assert_not_called()
                    private.assert_called_once_with(REPOSITORY, CURRENT, "d" * 40)
                    self.assertEqual(
                        shadow, {"mode": "sha", "tree": TREE, "base": MAIN_BASE, **releases.not_reused("NOT_COMPUTED")}
                    )
        values, shadow, _, _, decide = self.outputs({**MAIN_PUSH, "CI_REUSE_MODE": "tree"}, decision=FULL, shadow=False)
        decide.assert_called_once_with(REPOSITORY, CURRENT, TREE, MAIN_BASE, "get", "download")
        self.assertEqual((values["private_verified"], values["reuse_scope"]), ("true", "full"))
        self.assertEqual(shadow["reason"], "SAME_TREE_SAME_BASE")

    def test_the_existing_outputs_keep_their_values_and_order(self):
        values, _, _, _, _ = self.outputs(MAIN_PUSH, decision=FULL, base="", base_diff=1)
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
    SHADOW = {"mode": "sha", "tree": TREE, "base": MAIN_BASE, **FULL}

    def test_one_machine_readable_line_without_urls_or_branch_names(self):
        line = shadow_line(self.SHADOW)
        self.assertTrue(line.startswith("REUSE_SHADOW {"))
        self.assertNotIn("\n", line)
        data = json.loads(line.removeprefix("REUSE_SHADOW "))
        self.assertEqual(sorted(data), sorted(SHADOW_KEYS))
        self.assertEqual(
            data,
            {"mode": "sha", "tree": TREE, "base": MAIN_BASE, "scope": "full", "reason": "SAME_TREE_SAME_BASE",
             "run_id": "50", "branch_head_sha": "a" * 40},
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

    EXPECTED_KEYS = ["base", "proto_breaking", "private_verified", "reuse_scope", "reuse_run_id", "reuse_run_url"]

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
                self.assertEqual(
                    json.loads(shadow_lines[0].removeprefix("REUSE_SHADOW "))["scope"], "full"
                )
                self.assertIn("### Tree reuse decision", summary)
                self.assertIn("| full | `SAME_TREE_SAME_BASE` |", summary)

    def test_the_private_preparation_in_sha_mode_skips_the_lookup_and_the_summary(self):
        written, stdout, summary, decide = self.run_main(["baseline"], MAIN_PUSH, FULL)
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


if __name__ == "__main__":
    unittest.main()
