"""Release selection follows declared Bazel targets and preserves publication boundaries."""

import io
import os
import unittest
import urllib.error
from functools import partial
from unittest import mock

from releases import (
    artifact_name,
    github_get,
    job_name,
    outputs,
    reusable_artifacts,
    reusable_private_check,
    run_jobs,
    select,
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


if __name__ == "__main__":
    unittest.main()
