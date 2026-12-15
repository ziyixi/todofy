import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
import urllib.error
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
import cloudflare
import control
from api import MAX_BYTES, Api, ReleaseError
from cloudflare import (
    binding_differences,
    deployment_version,
    routes_differences,
    verify_resources,
)
from control import WORKERS, declared_tree, operational_values, prepare, select_source
from deployments import APPS, last_good, record_success, release_units

sys.path.insert(0, str(Path(__file__).absolute().parents[2] / "service-catalog"))
from catalog import REPO, load_catalog

SHA = "a" * 40
TREE = "c" * 40
UUID = "6b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e"


class FakeApi:
    def __init__(self, results):
        self.results, self.requests = iter(results), []

    def call(self, path, **kwargs):
        self.requests.append((path, kwargs))
        result = next(self.results)
        if isinstance(result, Exception):
            raise result
        return result


class ApiMetadataTests(unittest.TestCase):
    def test_http_failure_projects_provider_method_and_status_without_private_values(
        self,
    ):
        private = "synthetic-private-token /private/path 192.0.2.19"

        class Opener:
            def open(self, request, timeout):
                error = urllib.error.HTTPError(
                    "https://private.invalid/" + private,
                    500,
                    private,
                    {"private": private},
                    io.BytesIO(private.encode()),
                )
                error.close()
                raise error

        api, output = Api("github", private, Opener()), io.StringIO()
        with (
            redirect_stdout(output),
            self.assertRaisesRegex(ReleaseError, "^PROVIDER_HTTP_500$"),
        ):
            api.call(
                "/repos/example/cloud/deployments",
                method="POST",
                body={"private": private},
            )
        self.assertEqual(
            json.loads(output.getvalue()),
            {
                "event": "release_provider_failure",
                "provider": "github",
                "method": "POST",
                "http_status": 500,
            },
        )
        self.assertNotIn(private, output.getvalue())
        self.assertNotIn("https://", output.getvalue())

    def api(self, response):
        class Opener:
            def open(self, request, timeout):
                return io.BytesIO(json.dumps(response).encode())

        return Api("cloudflare", "synthetic-token", Opener())

    def test_existing_callers_receive_result_without_metadata(self):
        response = {"success": True, "result": [{"id": "demo"}], "result_info": {"total_count": 2}}
        self.assertEqual(self.api(response).call("/accounts/demo/workers/scripts"), response["result"])

    def test_inventory_can_request_full_pagination_envelope(self):
        response = {"success": True, "result": {"buckets": []}, "result_info": {"cursor": "next"}}
        self.assertEqual(self.api(response).call("/accounts/demo/r2/buckets", include_metadata=True), response)

    def test_metadata_request_does_not_bypass_provider_success_validation(self):
        for response in [{"success": False, "result": []}, [], {"result": []}]:
            with self.subTest(response=response), self.assertRaisesRegex(ReleaseError, "CLOUDFLARE_RESPONSE_INVALID"):
                self.api(response).call("/accounts/demo/r2/buckets", include_metadata=True)

    def test_a_comparison_is_read_only_from_its_page_without_files(self):
        """GitHub lists a comparison's changed files, patches included, only on its first page, which passed MAX_BYTES
        on a day of merges: a comparison is read from its second page of one commit, and any other comparison path
        (the first page, another query) is refused before a request."""
        compare = "/repos/example/cloud/compare/" + "d" * 40 + "..." + "e" * 40
        paths = []

        class Opener:
            def open(self, request, timeout):
                paths.append(request.full_url)
                return io.BytesIO(json.dumps({"status": "ahead"}).encode())

        api = Api("github", "synthetic-token", Opener())
        self.assertEqual(api.call(compare + "?per_page=1&page=2"), {"status": "ahead"})
        self.assertEqual(paths, ["https://api.github.com" + compare + "?per_page=1&page=2"])
        for refused in (compare, compare + "?per_page=1", compare + "?per_page=1&page=1", compare + "?page=2&x=1"):
            with self.subTest(path=refused), self.assertRaisesRegex(ReleaseError, "^PROVIDER_PATH_INVALID$"):
                api.call(refused)
        self.assertEqual(len(paths), 1)

        class Large:
            def open(self, request, timeout):
                return io.BytesIO(b" " * (MAX_BYTES + 1))

        with self.assertRaisesRegex(ReleaseError, "^PROVIDER_RESPONSE_TOO_LARGE$"):
            Api("github", "synthetic-token", Large()).call(compare + "?per_page=1&page=2")


class ReleaseTests(unittest.TestCase):
    def test_record_only_requires_a_main_ancestor_and_its_green_gate(self):
        saved = {
            "id": 1,
            "sha": SHA,
            "task": "deploy:tasks",
            "environment": "production",
            "payload": {"format": "personal-cloud-release-v1"},
        }
        for conclusion in ("success", "failure", "cancelled", "skipped"):
            api = FakeApi(
                [
                    {"object": {"sha": "b" * 40}},
                    saved,
                    {"status": "ahead", "merge_base_commit": {"sha": SHA}},
                    {
                        "workflow_runs": [
                            {
                                "id": 7,
                                "head_sha": SHA,
                                "head_branch": "main",
                                "event": "push",
                                "status": "completed",
                                "conclusion": "failure",
                            }
                        ]
                    },
                    {
                        "total_count": 1,
                        "jobs": [
                            {
                                "id": 8,
                                "name": "CI gate",
                                "head_sha": SHA,
                                "status": "completed",
                                "conclusion": conclusion,
                            }
                        ],
                    },
                ]
            )
            with (
                self.subTest(conclusion=conclusion),
                patch.dict(
                    os.environ,
                    {"GITHUB_REPOSITORY": "example/cloud", "GITHUB_SHA": "b" * 40},
                ),
            ):
                if conclusion == "success":
                    self.assertEqual(
                        prepare(
                            "tasks",
                            "",
                            False,
                            api,
                            "b" * 40,
                            record_only=True,
                            deployment_id="1",
                        ),
                        SHA,
                    )
                else:
                    with self.assertRaisesRegex(ReleaseError, "RECEIPT_CI_GATE_NOT_VERIFIED"):
                        prepare(
                            "tasks",
                            "",
                            False,
                            api,
                            "b" * 40,
                            record_only=True,
                            deployment_id="1",
                        )
            self.assertTrue(all(not options or options.get("method", "GET") == "GET" for _, options in api.requests))
        api = FakeApi(
            [
                {"object": {"sha": "b" * 40}},
                saved,
                {"status": "diverged", "merge_base_commit": {"sha": "c" * 40}},
            ]
        )
        with (
            patch.dict(
                os.environ,
                {"GITHUB_REPOSITORY": "example/cloud", "GITHUB_SHA": "b" * 40},
            ),
            self.assertRaisesRegex(ReleaseError, "RECEIPT_SOURCE_NOT_MAIN"),
        ):
            prepare("tasks", "", False, api, "b" * 40, record_only=True, deployment_id="1")

    def test_home_repairs_and_receipts_select_their_recorded_private_commit(self):
        private = "c" * 40
        environment = {"GITHUB_REPOSITORY": "example/cloud", "GITHUB_SHA": "b" * 40}

        def saved(payload):
            return {
                "id": 1,
                "sha": SHA,
                "task": "deploy:dashboard",
                "environment": "production",
                "payload": {"format": "personal-cloud-release-v1", **payload},
            }

        with patch.dict(os.environ, environment):
            for payload, expected in (
                ({"private_sha": private}, private),
                ({}, ""),
                ({"private_sha": private.upper()}, ""),
                ({"private_sha": 7}, ""),
            ):
                with self.subTest(payload=payload):
                    # A repair: the last verified receipt.
                    api = FakeApi([[saved(payload)], [{"state": "success"}]])
                    self.assertEqual(
                        select_source("dashboard", "", True, api), {"source_sha": SHA, "private_sha": expected}
                    )
                    # Receipt completion: the saved receipt, after its source and gate checks.
                    with patch("control._checked_receipt_source") as checked:
                        api = FakeApi([{"object": {"sha": "b" * 40}}, saved(payload)])
                        self.assertEqual(
                            select_source("dashboard", "", False, api, "b" * 40, record_only=True, deployment_id="1"),
                            {"source_sha": SHA, "private_sha": expected},
                        )
                    checked.assert_called_once()
            # Another app never carries one, and a normal release reads the newest released source instead.
            api = FakeApi([[{**saved({"private_sha": private}), "task": "deploy:watch"}], [{"state": "success"}]])
            self.assertEqual(select_source("watch", "", True, api), {"source_sha": SHA, "private_sha": ""})
            self.assertEqual(
                select_source("dashboard", "b" * 40, False, FakeApi([])), {"source_sha": "b" * 40, "private_sha": ""}
            )

    def test_require_ci_success_needs_the_newest_completed_main_run_to_succeed(self):
        environment = {"GITHUB_REPOSITORY": "example/cloud", "GITHUB_SHA": SHA}

        def run(identifier, conclusion, **changes):
            return {
                "id": identifier,
                "head_sha": SHA,
                "head_branch": "main",
                "event": "push",
                "status": "completed",
                "conclusion": conclusion,
                **changes,
            }

        for name, runs, green in (
            ("success", [run(7, "success")], True),
            ("dispatch", [run(7, "success", event="workflow_dispatch")], True),
            ("failure", [run(7, "failure")], False),
            ("cancelled", [run(7, "cancelled")], False),
            ("newest run failed", [run(7, "success"), run(9, "failure")], False),
            ("older run failed", [run(9, "success"), run(7, "failure")], True),
            ("no run", [], False),
            # Runs that are not this source's completed main push or dispatch never count.
            (
                "other runs only",
                [
                    run(7, "success", head_sha="b" * 40),
                    run(8, "success", head_branch="feature"),
                    run(10, "success", event="pull_request"),
                    run(11, "success", status="in_progress"),
                    run(12, "success", id="12"),
                ],
                False,
            ),
            ("newer other run", [run(7, "success"), run(9, "failure", event="pull_request")], True),
        ):
            api = FakeApi([{"workflow_runs": runs}])
            with self.subTest(name=name), patch.dict(os.environ, environment):
                if green:
                    self.assertEqual(prepare("dashboard", SHA, False, api, require_ci_success=True), SHA)
                else:
                    with self.assertRaisesRegex(ReleaseError, "^RELEASE_CI_NOT_GREEN$"):
                        prepare("dashboard", SHA, False, api, require_ci_success=True)
                self.assertEqual(
                    api.requests,
                    [
                        (
                            "/repos/example/cloud/actions/workflows/ci.yml/runs?head_sha="
                            + SHA
                            + "&branch=main&status=completed&per_page=50",
                            {},
                        )
                    ],
                )
        for listing in ({}, {"workflow_runs": {}}, []):
            with (
                self.subTest(listing=listing),
                patch.dict(os.environ, environment),
                self.assertRaisesRegex(ReleaseError, "^RELEASE_CI_NOT_GREEN$"),
            ):
                prepare("dashboard", SHA, False, FakeApi([listing]), require_ci_success=True)
        # Without the option nothing is read; a repair or a receipt completion cannot ask for it.
        with patch.dict(os.environ, environment):
            api = FakeApi([])
            self.assertEqual(prepare("dashboard", SHA, False, api), SHA)
            self.assertEqual(api.requests, [])
            for repair, record_only in ((True, False), (False, True)):
                with (
                    self.subTest(repair=repair, record_only=record_only),
                    self.assertRaisesRegex(ReleaseError, "^RELEASE_MODE_INVALID$"),
                ):
                    prepare(
                        "dashboard",
                        "",
                        repair,
                        FakeApi([]),
                        "b" * 40,
                        record_only=record_only,
                        deployment_id="1" if record_only else "",
                        require_ci_success=True,
                    )

    def test_a_forward_release_takes_a_main_source_and_never_replaces_a_newer_release(self):
        """The Private lane's Home deploy names a source that may be older than its own commit: under the release lock
        the source must be on main, and the release is superseded (releases nothing) when the app's newest verified
        release is from a newer commit. CI's success at the source is checked only for a release that goes ahead."""
        head, source, older, newer = SHA, "b" * 40, "d" * 40, "e" * 40
        base = "/repos/example/cloud"
        environment = {"GITHUB_REPOSITORY": "example/cloud", "GITHUB_SHA": "f" * 40}
        main = (base + "/git/ref/heads/main", {})
        listing = (base + "/deployments?environment=production&task=deploy:dashboard&per_page=100", {})

        def compare(first, second):
            return (base + "/compare/" + first + "..." + second + "?per_page=1&page=2", {})

        def receipt(sha):
            return [[{"id": 5, "sha": sha, "payload": {"format": "personal-cloud-release-v1"}}], [{"state": "success"}]]

        statuses = (base + "/deployments/5/statuses?per_page=10", {})
        go = {"source_sha": source, "private_sha": ""}
        superseded = {**go, "superseded": True}
        cases = (
            # No verified release yet: any source on main goes ahead.
            (
                "first release",
                [{"object": {"sha": head}}, {"status": "ahead"}, []],
                go,
                [main, compare(source, head), listing],
            ),
            # The source is main's head and the app's release: no comparison is needed.
            (
                "source is head and released",
                [{"object": {"sha": source}}, *receipt(source)],
                go,
                [main, listing, statuses],
            ),
            (
                "older release",
                [{"object": {"sha": head}}, {"status": "ahead"}, *receipt(older), {"status": "ahead"}],
                go,
                [main, compare(source, head), listing, statuses, compare(older, source)],
            ),
            (
                "newer release",
                [{"object": {"sha": head}}, {"status": "ahead"}, *receipt(newer), {"status": "behind"}],
                superseded,
                [main, compare(source, head), listing, statuses, compare(newer, source)],
            ),
        )
        with patch.dict(os.environ, environment):
            for name, results, expected, requests in cases:
                with self.subTest(name=name):
                    api = FakeApi(results)
                    self.assertEqual(select_source("dashboard", source, False, api, forward=True), expected)
                    self.assertEqual(api.requests, requests)
            # CI's success is read after the forward check, and only when the release goes ahead.
            runs = {
                "workflow_runs": [
                    {
                        "id": 7,
                        "head_sha": source,
                        "head_branch": "main",
                        "event": "push",
                        "status": "completed",
                        "conclusion": "success",
                    }
                ]
            }
            api = FakeApi([{"object": {"sha": source}}, [], runs])
            self.assertEqual(prepare("dashboard", source, False, api, forward=True, require_ci_success=True), source)
            self.assertEqual(len(api.requests), 3)
            api = FakeApi([{"object": {"sha": head}}, {"status": "ahead"}, *receipt(newer), {"status": "behind"}])
            self.assertEqual(
                select_source("dashboard", source, False, api, forward=True, require_ci_success=True), superseded
            )
            self.assertEqual(len(api.requests), 5)
            # A source off main's history, or an answer that cannot be read, fails closed.
            for name, results, code in (
                ("behind main", [{"object": {"sha": head}}, {"status": "behind"}], "RELEASE_SOURCE_NOT_MAIN"),
                ("diverged", [{"object": {"sha": head}}, {"status": "diverged"}], "RELEASE_SOURCE_NOT_MAIN"),
                ("unknown comparison", [{"object": {"sha": head}}, {"status": "?"}], "RELEASE_SOURCE_NOT_VERIFIED"),
                ("no comparison", [{"object": {"sha": head}}, []], "RELEASE_SOURCE_NOT_VERIFIED"),
                ("unreadable main", [{"object": {"sha": head.upper()}}], "RELEASE_SOURCE_NOT_VERIFIED"),
                ("no main", [{}], "RELEASE_SOURCE_NOT_VERIFIED"),
                (
                    "unknown release comparison",
                    [{"object": {"sha": head}}, {"status": "ahead"}, *receipt(older), {}],
                    "RELEASE_SOURCE_NOT_VERIFIED",
                ),
                (
                    "unreadable receipts",
                    [{"object": {"sha": head}}, {"status": "ahead"}, {}],
                    "DEPLOYMENT_RECORD_INVALID",
                ),
            ):
                with self.subTest(name=name), self.assertRaisesRegex(ReleaseError, "^" + code + "$"):
                    select_source("dashboard", source, False, FakeApi(results), forward=True)
            # Without it the source must still be the caller's commit; it never combines with a repair, a receipt
            # completion or a reviewed main revision.
            with self.assertRaisesRegex(ReleaseError, "^RELEASE_SOURCE_UNCHECKED$"):
                select_source("dashboard", source, False, FakeApi([]))
            for options in ({"repair": True}, {"record_only": True, "deployment_id": "1"}, {"expected": head}):
                repair = options.pop("repair", False)
                expected_main = options.pop("expected", "")
                with self.subTest(options=options), self.assertRaisesRegex(ReleaseError, "^RELEASE_MODE_INVALID$"):
                    select_source("dashboard", "", repair, FakeApi([]), expected_main, forward=True, **options)

    def test_the_cli_writes_whether_a_forward_release_was_superseded(self):
        head, source, newer = SHA, "b" * 40, "e" * 40
        receipt = [
            [{"id": 5, "sha": newer, "payload": {"format": "personal-cloud-release-v1"}}],
            [{"state": "success"}],
        ]
        for name, results, superseded, logged in (
            (
                "superseded",
                [{"object": {"sha": head}}, {"status": "ahead"}, *receipt, {"status": "behind"}],
                "true",
                json.dumps({"event": "release_superseded", "app": "dashboard"}) + "\n",
            ),
            ("goes ahead", [{"object": {"sha": source}}, []], "false", ""),
        ):
            with self.subTest(name=name), tempfile.TemporaryDirectory() as directory:
                outputs, variables = Path(directory) / "output", Path(directory) / "env"
                printed = io.StringIO()
                with (
                    patch.dict(
                        os.environ,
                        {
                            "GITHUB_REF": "refs/heads/main",
                            "GITHUB_REPOSITORY": "example/cloud",
                            "GITHUB_SHA": "f" * 40,
                            "GITHUB_OUTPUT": str(outputs),
                            "GITHUB_ENV": str(variables),
                        },
                    ),
                    patch.object(
                        sys,
                        "argv",
                        ["control.py", "prepare", "--app", "dashboard", "--source-sha", source, "--forward"],
                    ),
                    patch("control.Api", return_value=FakeApi(results)),
                    redirect_stdout(printed),
                ):
                    self.assertEqual(control.main(), 0)
                self.assertEqual(printed.getvalue(), logged)
                self.assertEqual(outputs.read_text(), f"source_sha={source}\nprivate_sha=\nsuperseded={superseded}\n")
                self.assertEqual(variables.read_text(), f"BUILD_SOURCE_SHA={source}\n")
        # Only prepare takes it.
        for operation in ("preflight", "record", "placeholders"):
            output = io.StringIO()
            with (
                self.subTest(operation=operation),
                patch.dict(os.environ, {"GITHUB_REF": "refs/heads/main", "GITHUB_REPOSITORY": "example/cloud"}),
                patch.object(
                    sys, "argv", ["control.py", operation, "--app", "dashboard", "--source-sha", SHA, "--forward"]
                ),
                patch("control.Api", side_effect=AssertionError("no provider client")),
                redirect_stdout(output),
            ):
                self.assertEqual(control.main(), 1)
            self.assertEqual(output.getvalue(), json.dumps({"error_code": "RELEASE_MODE_INVALID"}) + "\n")

    def test_a_reconcile_comparison_that_main_moved_past_compares_nothing(self):
        """Reconcile's Worker comparison (a repair, check-only or not) names the main revision it reviewed; when main
        moved on to another commit while it waited for the app's lock, it is superseded without reading a receipt, and
        everything after the selection skips. A receipt completion, a selection that is not a repair, and an answer that
        names no commit still stop with RECONCILE_MAIN_CHANGED."""
        reviewed, newer = "b" * 40, "e" * 40
        main = ("/repos/example/cloud/git/ref/heads/main", {})
        receipt = [[{"id": 5, "sha": SHA, "payload": {"format": "personal-cloud-release-v1"}}], [{"state": "success"}]]
        with patch.dict(os.environ, {"GITHUB_REPOSITORY": "example/cloud", "GITHUB_SHA": reviewed}):
            # Main is still the reviewed revision: the last verified receipt, as before.
            api = FakeApi([{"object": {"sha": reviewed}}, *receipt])
            self.assertEqual(select_source("watch", "", True, api, reviewed), {"source_sha": SHA, "private_sha": ""})
            # Main moved on: superseded, its source the reviewed revision, and nothing else read.
            api = FakeApi([{"object": {"sha": newer}}])
            self.assertEqual(
                select_source("watch", "", True, api, reviewed),
                {"source_sha": reviewed, "private_sha": "", "superseded": True},
            )
            self.assertEqual(api.requests, [main])
            self.assertEqual(prepare("dashboard", "", True, FakeApi([{"object": {"sha": newer}}]), reviewed), reviewed)
            for name, answer, options in (
                ("receipt completion", {"object": {"sha": newer}}, {"record_only": True, "deployment_id": "1"}),
                ("not a repair", {"object": {"sha": newer}}, {"repair": False}),
                ("upper-case commit", {"object": {"sha": newer.upper()}}, {}),
                ("short commit", {"object": {"sha": newer[:39]}}, {}),
                ("no commit", {"object": {}}, {}),
                ("null commit", {"object": {"sha": None}}, {}),
                ("object not a map", {"object": newer}, {}),
                ("no object", {}, {}),
                ("not a map", [], {}),
            ):
                repair = options.pop("repair", not options.get("record_only", False))
                api = FakeApi([answer])
                with self.subTest(name=name), self.assertRaisesRegex(ReleaseError, "^RECONCILE_MAIN_CHANGED$"):
                    select_source("watch", "", repair, api, reviewed, **options)
                self.assertEqual(api.requests, [main])

    def test_the_cli_writes_whether_a_reconcile_comparison_was_superseded(self):
        reviewed, newer = "b" * 40, "e" * 40
        receipt = [[{"id": 5, "sha": SHA, "payload": {"format": "personal-cloud-release-v1"}}], [{"state": "success"}]]
        superseded = json.dumps({"event": "reconcile_superseded", "app": "{app}"}) + "\n"
        rows = (
            # (app, arguments, answers, exit code, the outputs it writes or None)
            ("watch", ["--repair"], [{"object": {"sha": newer}}], 0, f"source_sha={reviewed}\nsuperseded=true\n"),
            (
                "dashboard",
                ["--repair"],
                [{"object": {"sha": newer}}],
                0,
                f"source_sha={reviewed}\nprivate_sha=\nsuperseded=true\n",
            ),
            (
                "watch",
                ["--repair"],
                [{"object": {"sha": reviewed}}, *receipt],
                0,
                f"source_sha={SHA}\nsuperseded=false\n",
            ),
            # A receipt completion still fails, and writes nothing a later step could read.
            ("watch", ["--record-only", "--deployment-id", "1"], [{"object": {"sha": newer}}], 1, None),
        )
        for app, arguments, answers, code, written in rows:
            with (
                self.subTest(app=app, arguments=arguments, written=written),
                tempfile.TemporaryDirectory() as directory,
            ):
                outputs, variables = Path(directory) / "output", Path(directory) / "env"
                printed = io.StringIO()
                with (
                    patch.dict(
                        os.environ,
                        {
                            "GITHUB_REF": "refs/heads/main",
                            "GITHUB_REPOSITORY": "example/cloud",
                            "GITHUB_SHA": reviewed,
                            "GITHUB_OUTPUT": str(outputs),
                            "GITHUB_ENV": str(variables),
                        },
                    ),
                    patch.object(
                        sys,
                        "argv",
                        ["control.py", "prepare", "--app", app, *arguments, "--expected-main-sha", reviewed],
                    ),
                    patch("control.Api", return_value=FakeApi(answers)),
                    redirect_stdout(printed),
                ):
                    self.assertEqual(control.main(), code)
                if written is None:
                    self.assertEqual(printed.getvalue(), json.dumps({"error_code": "RECONCILE_MAIN_CHANGED"}) + "\n")
                    self.assertFalse(outputs.exists())
                    self.assertFalse(variables.exists())
                    continue
                self.assertEqual(outputs.read_text(), written)
                self.assertEqual(
                    printed.getvalue(), superseded.replace("{app}", app) if "superseded=true" in written else ""
                )
                self.assertEqual(
                    variables.read_text(), "BUILD_SOURCE_SHA=" + written.split("\n", 1)[0].split("=")[1] + "\n"
                )

    def test_require_ci_success_is_only_a_prepare_option(self):
        for operation in ("preflight", "record"):
            output = io.StringIO()
            with (
                self.subTest(operation=operation),
                patch.dict(os.environ, {"GITHUB_REF": "refs/heads/main", "GITHUB_REPOSITORY": "example/cloud"}),
                patch.object(
                    sys,
                    "argv",
                    ["control.py", operation, "--app", "dashboard", "--source-sha", SHA, "--require-ci-success"],
                ),
                patch("control.Api", side_effect=AssertionError("no provider client")),
                redirect_stdout(output),
            ):
                self.assertEqual(control.main(), 1)
            self.assertEqual(output.getvalue(), json.dumps({"error_code": "RELEASE_MODE_INVALID"}) + "\n")

    def test_the_cli_refuses_another_ref_and_contradictory_modes_before_any_provider_client(self):
        """Off main, or with modes that contradict each other, the CLI stops with its fixed code before it builds a
        GitHub or Cloudflare client, and writes no step output a later deploy step could read as a decision."""
        cases = [
            ("refs/heads/feature", ["prepare", "--source-sha", SHA], "MAIN_REQUIRED"),
            ("refs/pull/1/merge", ["preflight", "--source-sha", SHA, "--check-only"], "MAIN_REQUIRED"),
            ("refs/tags/v1", ["record", "--source-sha", SHA], "MAIN_REQUIRED"),
            (None, ["placeholders", "--source-sha", SHA], "MAIN_REQUIRED"),
            ("refs/heads/main", ["record", "--record-only", "--repair"], "RECORD_ONLY_MODE_INVALID"),
            ("refs/heads/main", ["prepare", "--record-only", "--check-only"], "RECORD_ONLY_MODE_INVALID"),
            ("refs/heads/main", ["preflight", "--record-only", "--source-sha", SHA], "RECORD_ONLY_MODE_INVALID"),
            ("refs/heads/main", ["record", "--source-sha", SHA, "--deployment-id", "5"], "RECORD_ONLY_MODE_INVALID"),
            ("refs/heads/main", ["placeholders", "--source-sha", SHA, "--repair"], "RELEASE_MODE_INVALID"),
            ("refs/heads/main", ["placeholders", "--source-sha", SHA, "--check-only"], "RELEASE_MODE_INVALID"),
            ("refs/heads/main", ["placeholders", "--source-sha", SHA, "--record-only"], "RELEASE_MODE_INVALID"),
        ]
        for ref, arguments, code in cases:
            with tempfile.TemporaryDirectory() as directory:
                outputs = Path(directory) / "output"
                environment = Path(directory) / "environment"
                env = {
                    "GITHUB_REPOSITORY": "example/cloud",
                    "GITHUB_SHA": SHA,
                    "GITHUB_OUTPUT": str(outputs),
                    "GITHUB_ENV": str(environment),
                    "GH_TOKEN": "synthetic-github-token",
                    "CLOUDFLARE_API_TOKEN": "synthetic-cloudflare-token",
                }
                if ref is not None:
                    env["GITHUB_REF"] = ref
                output = io.StringIO()
                with (
                    self.subTest(ref=ref, arguments=arguments),
                    patch.dict(os.environ, env, clear=True),
                    patch.object(sys, "argv", ["control.py", arguments[0], "--app", "watch", *arguments[1:]]),
                    patch("control.Api", side_effect=AssertionError("no provider client")),
                    redirect_stdout(output),
                ):
                    self.assertEqual(control.main(), 1)
                self.assertEqual(output.getvalue(), json.dumps({"error_code": code}) + "\n")
                self.assertFalse(outputs.exists())
                self.assertFalse(environment.exists())

    def test_record_only_reads_every_job_page_of_a_rerun_main_run(self):
        saved = {
            "id": 1,
            "sha": SHA,
            "task": "deploy:tasks",
            "environment": "production",
            "payload": {"format": "personal-cloud-release-v1"},
        }
        run = {"id": 7, "head_sha": SHA, "head_branch": "main", "event": "push", "status": "completed"}

        def job(identifier, name="Bazel (node)", conclusion="success"):
            return {"id": identifier, "name": name, "head_sha": SHA, "status": "completed", "conclusion": conclusion}

        first = [job(identifier) for identifier in range(100, 200)]
        gated = [*first[:99], job(300, "CI gate")]
        # A listing longer than MAX_JOB_PAGES full pages.
        longest = [
            {"total_count": 501, "jobs": gated},
            *(
                {"total_count": 501, "jobs": [job(1000 + 100 * page + index) for index in range(100)]}
                for page in range(1, 5)
            ),
        ]
        # The gate is the 101st job: one page alone reports it missing and fails closed.
        for pages, verified in (
            ([{"total_count": 101, "jobs": first}, {"total_count": 101, "jobs": [job(300, "CI gate")]}], True),
            (
                [{"total_count": 101, "jobs": first}, {"total_count": 101, "jobs": [job(300, "CI gate", "failure")]}],
                False,
            ),
            ([{"total_count": 101, "jobs": first}, {"total_count": 101, "jobs": []}], False),
            ([{"total_count": 101, "jobs": [*first, job(300, "CI gate")]}], True),
            # A listing short of its total fails closed even when the gate it did return succeeded.
            ([{"total_count": 101, "jobs": gated}, {"total_count": 101, "jobs": []}], False),
            (longest, False),
        ):
            api = FakeApi(
                [
                    {"object": {"sha": "b" * 40}},
                    saved,
                    {"status": "ahead", "merge_base_commit": {"sha": SHA}},
                    {"workflow_runs": [run]},
                    *pages,
                ]
            )
            with (
                self.subTest(pages=len(pages), verified=verified),
                patch.dict(os.environ, {"GITHUB_REPOSITORY": "example/cloud", "GITHUB_SHA": "b" * 40}),
            ):
                if verified:
                    self.assertEqual(
                        prepare("tasks", "", False, api, "b" * 40, record_only=True, deployment_id="1"), SHA
                    )
                else:
                    with self.assertRaisesRegex(ReleaseError, "RECEIPT_CI_GATE_NOT_VERIFIED"):
                        prepare("tasks", "", False, api, "b" * 40, record_only=True, deployment_id="1")
                listings = [path for path, _ in api.requests if "/jobs?" in path]
                self.assertEqual(
                    listings,
                    [
                        f"/repos/example/cloud/actions/runs/7/jobs?filter=latest&per_page=100&page={page}"
                        for page in range(1, len(pages) + 1)
                    ],
                )

    def test_only_latest_single_version_at_full_traffic_is_accepted(self):
        self.assertEqual(
            deployment_version({"deployments": [{"versions": [{"version_id": UUID, "percentage": 100}]}]}),
            UUID,
        )
        for versions in (
            [],
            [{"version_id": UUID, "percentage": 50}],
            [{"version_id": UUID, "percentage": 50}] * 2,
        ):
            with self.subTest(versions=versions), self.assertRaises(ReleaseError):
                deployment_version({"deployments": [{"versions": versions}]})

    def test_last_good_uses_actual_deployment_success_independently_for_each_app(self):
        records = [
            {
                "id": 3,
                "sha": "b" * 40,
                "payload": {"format": "personal-cloud-release-v1"},
            },
            {"id": 2, "sha": "c" * 40, "payload": {}},
            {"id": 1, "sha": SHA, "payload": {"format": "personal-cloud-release-v1"}},
        ]
        api = FakeApi([records, [{"state": "failure"}], [{"state": "success"}]])
        self.assertEqual(last_good(api, "example/cloud", "fleet")["sha"], SHA)
        self.assertIn("task=deploy:fleet", api.requests[0][0])
        self.assertEqual(len(api.requests), 3)

    def test_failed_or_legacy_records_never_become_repair_targets(self):
        for payload in ({}, {"format": "personal-cloud-release-v1"}):
            api = FakeApi([[{"id": 1, "sha": SHA, "payload": payload}], [{"state": "failure"}]])
            with (
                self.subTest(payload=payload),
                self.assertRaisesRegex(ReleaseError, "VERIFIED_DEPLOYMENT_MISSING"),
            ):
                last_good(api, "example/cloud", "fleet")

    def test_inactive_record_retains_its_prior_verified_success(self):
        record = {"id": 1, "sha": SHA, "payload": {"format": "personal-cloud-release-v1"}}
        api = FakeApi([[record], [{"state": "inactive"}, {"state": "success"}]])
        self.assertEqual(last_good(api, "example/cloud", "mailsort"), record)
        self.assertEqual(
            api.requests[1][0],
            "/repos/example/cloud/deployments/1/statuses?per_page=10",
        )
        self.assertEqual(len(api.requests), 2)

    def test_inactive_record_without_success_in_bounded_history_is_rejected(self):
        record = {"id": 1, "sha": SHA, "payload": {"format": "personal-cloud-release-v1"}}
        for statuses in (
            [{"state": "inactive"}],
            [{"state": "inactive"}] * 10 + [{"state": "success"}],
        ):
            with (
                self.subTest(statuses=statuses),
                self.assertRaisesRegex(ReleaseError, "VERIFIED_DEPLOYMENT_MISSING"),
            ):
                last_good(FakeApi([[record], statuses]), "example/cloud", "mailsort")

    def test_latest_failure_or_error_does_not_promote_a_prior_success(self):
        record = {"id": 1, "sha": SHA, "payload": {"format": "personal-cloud-release-v1"}}
        for state in ("failure", "error"):
            with (
                self.subTest(state=state),
                self.assertRaisesRegex(ReleaseError, "VERIFIED_DEPLOYMENT_MISSING"),
            ):
                last_good(
                    FakeApi([[record], [{"state": state}, {"state": "success"}]]),
                    "example/cloud",
                    "mailsort",
                )

    def test_document_head_cannot_replace_a_services_last_verified_sha(self):
        record = {
            "id": 1,
            "sha": SHA,
            "payload": {"format": "personal-cloud-release-v1"},
        }
        with patch.dict(os.environ, {"GITHUB_REPOSITORY": "example/cloud", "GITHUB_SHA": "b" * 40}):
            self.assertEqual(
                prepare("fleet", "", True, FakeApi([[record], [{"state": "success"}]])),
                SHA,
            )
            with self.assertRaisesRegex(ReleaseError, "REPAIR_TARGET_CHANGED"):
                prepare("fleet", "b" * 40, True, FakeApi([[record], [{"state": "success"}]]))
            with self.assertRaisesRegex(ReleaseError, "RELEASE_SOURCE_UNCHECKED"):
                prepare("fleet", SHA, False, FakeApi([]))

    def test_every_declared_worker_can_prepare_its_first_checked_release(self):
        with patch.dict(os.environ, {"GITHUB_REPOSITORY": "example/cloud", "GITHUB_SHA": SHA}):
            for app in WORKERS:
                with self.subTest(app=app):
                    api = FakeApi([])
                    self.assertEqual(prepare(app, SHA, False, api), SHA)
                    self.assertEqual(api.requests, [])
            for app in ("model_router", "model-router-extra", "unknown"):
                with self.subTest(app=app), self.assertRaisesRegex(ReleaseError, "DEPLOYMENT_IDENTITY_INVALID"):
                    prepare(app, SHA, False, FakeApi([]))

    def test_release_units_are_the_validated_catalog_workers(self):
        units = {}
        for worker in load_catalog(REPO).workers:
            units.setdefault(worker["release"], set()).add(worker["config"])
        self.assertEqual(
            {unit: set(paths) for unit, paths in WORKERS.items()},
            {unit: paths for unit, paths in units.items() if unit != "website"},
        )
        self.assertEqual(APPS, set(units) | {"platform", "codex-gateway", "kv-store"})
        # The application's root config comes first, so Todofy's receipt keeps its evidence order.
        self.assertEqual(WORKERS["todofy"], ["todofy/wrangler.toml", "todofy/gateway/wrangler.toml"])
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for app, text in (
                (
                    "demo",
                    (
                        'id = "demo"\n[[workers]]\nconfig = "demo/edge/wrangler.toml"\n'
                        '[[workers]]\nconfig = "demo/wrangler.toml"\n'
                        '[[workers]]\nconfig = "demo/relay/wrangler.toml"\nrelease = "demo-relay"\n'
                    ),
                ),
                ("image", 'id = "image"\ntarget = "vps"\n'),
            ):
                (root / app).mkdir()
                (root / app / "app.toml").write_text(text)
            self.assertEqual(
                release_units(root),
                {"demo": ["demo/wrangler.toml", "demo/edge/wrangler.toml"], "demo-relay": ["demo/relay/wrangler.toml"]},
            )

    def test_router_verification_records_the_same_release_identity(self):
        api = FakeApi([{"id": 1, "sha": SHA}, {}])
        self.assertEqual(
            record_success(
                api,
                "example/cloud",
                "model-router",
                SHA,
                evidence={"workers": []},
                run_url="https://github.com/example/cloud/actions/runs/1",
            ),
            1,
        )
        body = api.requests[0][1]["body"]
        self.assertEqual(body["task"], "deploy:model-router")
        self.assertEqual(body["ref"], SHA)
        self.assertEqual(api.requests[1][1]["body"]["state"], "success")

    def test_provider_proof_is_attached_to_exact_sha_without_auto_merge(self):
        api = FakeApi([{"id": 1, "sha": SHA}, {}])
        self.assertEqual(
            record_success(
                api,
                "example/cloud",
                "fleet",
                SHA,
                evidence={"workers": []},
                run_url="https://github.com/example/cloud/actions/runs/1",
            ),
            1,
        )
        body = api.requests[0][1]["body"]
        self.assertFalse(body["auto_merge"])
        self.assertEqual(body["ref"], SHA)
        self.assertEqual(api.requests[1][1]["body"]["state"], "success")

    def test_binding_targets_and_optional_secrets_are_checked_without_values_in_diagnostics(
        self,
    ):
        config = {
            "vars": {"PUBLIC_HOST": "fleet.example.com"},
            "d1_databases": [{"binding": "DB", "database_id": UUID}],
        }
        desired = {
            "bindings": [
                {"name": "PUBLIC_HOST", "type": "plain_text"},
                {"name": "DB", "type": "d1"},
                {"name": "OPTIONAL", "type": "secret_text", "optional": True},
            ]
        }
        bindings = [
            {
                "name": "PUBLIC_HOST",
                "type": "plain_text",
                "text": "changed.example.com",
            },
            {"name": "DB", "type": "d1", "id": "unknown"},
        ]
        changes = binding_differences(config, desired, {}, bindings, SHA)
        self.assertEqual(
            {item["reason"] for item in changes},
            {"PUBLIC_VAR_CHANGED", "STATEFUL_BINDING_CHANGED"},
        )
        self.assertNotIn("changed.example.com", json.dumps(changes))
        self.assertNotIn("unknown", json.dumps(changes))

    def test_a_missing_secret_the_deploy_writes_is_released_and_a_manifest_secret_is_manual(self):
        desired = {
            "bindings": [
                {"name": "DERIVED", "type": "secret_text", "source": "deploy"},
                {"name": "MANIFEST", "type": "secret_text"},
                {"name": "PUT_BY_OWNER", "type": "secret_text", "source": "manual"},
            ]
        }
        changes = binding_differences({}, desired, {}, [], SHA)
        self.assertEqual(
            changes,
            [
                {"field": "DERIVED", "reason": "DEPLOY_SECRET_MISSING"},
                {"field": "MANIFEST", "reason": "SECRET_MISSING"},
                {"field": "PUT_BY_OWNER", "reason": "SECRET_MISSING"},
            ],
        )
        self.assertNotIn("DEPLOY_SECRET_MISSING", control.MANUAL)
        self.assertIn("SECRET_MISSING", control.MANUAL)
        # Storage's derived key keeps `source: deploy` through release_inputs (it is outside the secret manifest),
        # while the manifest's own secrets lose it and stay manual.
        _profile, _resources, configs, inputs = control.release_inputs(REPO, "storage")
        bindings = {item["name"]: item for item in inputs[configs[0]["name"]]["bindings"]}
        self.assertEqual(
            bindings["VPS_BACKUP_KEY"], {"name": "VPS_BACKUP_KEY", "type": "secret_text", "source": "deploy"}
        )
        self.assertNotIn("source", bindings["ACCESS_OWNER"])

    def test_a_declared_code_tree_must_be_the_selected_sources_tree(self):
        identity = [
            {"name": "BUILD_SHA", "type": "plain_text", "source": "deploy"},
            {"name": "BUILD_TREE", "type": "plain_text", "source": "deploy"},
        ]
        declared = {"bindings": identity}

        def live(tree):
            return [
                {"name": "BUILD_SHA", "type": "plain_text", "text": SHA},
                {"name": "BUILD_TREE", "type": "plain_text", "text": tree},
            ]

        changed = [{"field": "BUILD_TREE", "reason": "BUILD_IDENTITY_CHANGED"}]
        self.assertEqual(binding_differences({}, declared, {}, live(TREE), SHA, tree=TREE), [])
        self.assertEqual(binding_differences({}, declared, {}, live("d" * 40), SHA, tree=TREE), changed)
        # A caller that cannot name the tree never accepts a live one.
        self.assertEqual(binding_differences({}, declared, {}, live(TREE), SHA), changed)
        missing = binding_differences({}, declared, {}, live(TREE)[:1], SHA, tree=TREE)
        self.assertIn({"field": "BUILD_TREE", "reason": "BINDING_MISSING"}, missing)
        self.assertIn(changed[0], missing)
        # A Worker that does not declare the tree is checked by its commit alone.
        commit_only = {"bindings": identity[:1]}
        self.assertEqual(binding_differences({}, commit_only, {}, live(TREE)[:1], SHA), [])
        self.assertEqual(binding_differences({}, commit_only, {}, live(TREE)[:1], SHA, tree=TREE), [])

    def test_build_identities_are_never_operational_inputs(self):
        desired = {
            "bindings": [
                {"name": "BUILD_SHA", "type": "plain_text", "source": "deploy"},
                {"name": "BUILD_TREE", "type": "plain_text", "source": "deploy"},
                {"name": "PAUSED", "type": "plain_text", "source": "deploy"},
            ]
        }
        with patch.dict(os.environ, {"TASKS_PAUSED": "false"}):
            os.environ.pop("TASKS_BUILD_SHA", None)
            os.environ.pop("TASKS_BUILD_TREE", None)
            self.assertEqual(operational_values("tasks", desired), {"PAUSED": "false"})

    def test_an_unset_switch_is_missing_unless_its_wrapper_reads_unset_as_a_value(self):
        desired = {
            "bindings": [
                {"name": "CANARY_ENABLED", "type": "plain_text", "source": "deploy"},
                {"name": "PASSKEY_RECOVERY", "type": "plain_text", "source": "deploy"},
            ]
        }
        for recovery in (None, ""):
            env = {"DASHBOARD_CANARY_ENABLED": "true"}
            if recovery is not None:
                env["DASHBOARD_PASSKEY_RECOVERY"] = recovery
            with patch.dict(os.environ, env):
                if recovery is None:
                    os.environ.pop("DASHBOARD_PASSKEY_RECOVERY", None)
                self.assertEqual(
                    operational_values("dashboard", desired), {"CANARY_ENABLED": "true", "PASSKEY_RECOVERY": "off"}
                )
        with patch.dict(os.environ, {"DASHBOARD_CANARY_ENABLED": "true", "DASHBOARD_PASSKEY_RECOVERY": "reset"}):
            self.assertEqual(operational_values("dashboard", desired)["PASSKEY_RECOVERY"], "reset")
        with (
            patch.dict(os.environ, {"DASHBOARD_CANARY_ENABLED": "", "DASHBOARD_PASSKEY_RECOVERY": "off"}),
            self.assertRaisesRegex(ReleaseError, "OPERATIONAL_INPUT_MISSING"),
        ):
            operational_values("dashboard", desired)

    def test_the_tree_is_read_from_the_source_only_when_a_worker_declares_it(self):
        configs = [{"name": "tasks"}]
        declared = {"tasks": {"bindings": [{"name": "BUILD_TREE", "type": "plain_text"}]}}
        undeclared = {"tasks": {"bindings": [{"name": "BUILD_SHA", "type": "plain_text"}]}}
        env = {
            **os.environ,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_AUTHOR_NAME": "Example",
            "GIT_AUTHOR_EMAIL": "release@example.org",
            "GIT_COMMITTER_NAME": "Example",
            "GIT_COMMITTER_EMAIL": "release@example.org",
        }
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "source"
            source.mkdir()
            self.assertIsNone(declared_tree(source, configs, undeclared))
            # Not a checkout (git stops looking above the temporary directory): no tree, no release.
            with (
                patch.dict(os.environ, {"GIT_CEILING_DIRECTORIES": directory}),
                self.assertRaisesRegex(ReleaseError, "RELEASE_SOURCE_TREE_UNAVAILABLE"),
            ):
                declared_tree(source, configs, declared)
            (source / "file").write_text("tree\n")
            for command in (
                ["init", "-q"],
                ["add", "file"],
                ["commit", "-q", "-m", "source"],
            ):
                subprocess.run(["git", "-C", str(source), *command], env=env, check=True)
            tree = subprocess.run(
                ["git", "-C", str(source), "rev-parse", "HEAD^{tree}"],
                env=env,
                check=True,
                capture_output=True,
                text=True,
            ).stdout.strip()
            self.assertRegex(tree, r"^[0-9a-f]{40}$")
            self.assertEqual(declared_tree(source, configs, declared), tree)

    def test_a_new_binding_is_only_missing_and_a_changed_target_is_stateful(self):
        config = {
            "d1_databases": [{"binding": "DB", "database_id": UUID}],
            "r2_buckets": [{"binding": "BACKUPS", "bucket_name": "synthetic-backups"}],
            "services": [{"binding": "INBOX", "service": "tasks", "entrypoint": "TaskInbox"}],
        }
        desired = {
            "bindings": [
                {"name": "DB", "type": "d1"},
                {"name": "BACKUPS", "type": "r2_bucket"},
                {"name": "INBOX", "type": "service"},
            ]
        }
        live = [{"name": "DB", "type": "d1", "id": UUID}]
        self.assertEqual(
            binding_differences(config, desired, {}, live, SHA),
            [
                {"field": "BACKUPS", "reason": "BINDING_MISSING"},
                {"field": "INBOX", "reason": "BINDING_MISSING"},
            ],
        )
        moved = [
            *live,
            {"name": "BACKUPS", "type": "r2_bucket", "bucket_name": "another-bucket"},
            {"name": "INBOX", "type": "service", "service": "tasks", "entrypoint": "TaskInbox"},
        ]
        self.assertEqual(
            binding_differences(config, desired, {}, moved, SHA),
            [{"field": "BACKUPS", "reason": "STATEFUL_BINDING_CHANGED"}],
        )

    def test_absent_database_or_bucket_stops_before_any_write(self):
        api = FakeApi([ReleaseError("PROVIDER_HTTP_404")] * 6)
        with (
            patch.object(cloudflare.time, "sleep") as sleep,
            self.assertRaisesRegex(ReleaseError, "PROVIDER_HTTP_404"),
        ):
            verify_resources(
                api,
                {"account_id": "a" * 32},
                [{"d1_databases": [{"database_id": UUID}]}],
            )
        # Read again after each of cloudflare.READBACK_WAITS (a 404 can be Cloudflare's lag after a deploy), and only
        # read.
        self.assertEqual([call.args for call in sleep.call_args_list], [(5,), (10,), (15,), (30,), (30,)])
        self.assertEqual([kwargs for _, kwargs in api.requests], [{}] * 6)

    def test_service_target_checks_source_props_and_environment_without_logging_values(
        self,
    ):
        config = {
            "services": [
                {
                    "binding": "TODOFY",
                    "service": "todofy",
                    "entrypoint": "Intents",
                    "props": {"source": "watch"},
                }
            ]
        }
        desired = {"bindings": [{"name": "TODOFY", "type": "service"}]}
        binding = {
            "name": "TODOFY",
            "type": "service",
            "service": "todofy",
            "entrypoint": "Intents",
            "environment": "production",
            "props": {"source": "watch"},
        }
        self.assertEqual(binding_differences(config, desired, {}, [binding], SHA), [])
        for changed in (
            {"props": {"source": "synthetic-private-source"}},
            {"props": {}},
            {"environment": "synthetic-private-environment"},
            {"service": "another-worker"},
            {"entrypoint": "AnotherEntrypoint"},
        ):
            with self.subTest(fields=list(changed)):
                changes = binding_differences(config, desired, {}, [{**binding, **changed}], SHA)
                self.assertEqual(changes, [{"field": "TODOFY", "reason": "BINDING_TARGET_CHANGED"}])
                self.assertNotIn("synthetic-private", json.dumps(changes))

    def test_service_default_environment_and_empty_props_have_the_same_target(self):
        config = {"services": [{"binding": "CORE", "service": "todofy-core"}]}
        desired = {"bindings": [{"name": "CORE", "type": "service"}]}
        binding = {"name": "CORE", "type": "service", "service": "todofy-core"}
        for defaults in (
            {},
            {"environment": "production", "props": {}},
            {"environment": None, "props": None},
        ):
            with self.subTest(defaults=defaults):
                self.assertEqual(
                    binding_differences(config, desired, {}, [{**binding, **defaults}], SHA),
                    [],
                )

    def test_unexposed_service_props_do_not_mean_empty_deployed_props(self):
        config = {
            "services": [
                {
                    "binding": "TODOFY",
                    "service": "todofy",
                    "entrypoint": "Intents",
                    "props": {"source": "watch"},
                }
            ]
        }
        desired = {"bindings": [{"name": "TODOFY", "type": "service"}]}
        binding = {
            "name": "TODOFY",
            "type": "service",
            "service": "todofy",
            "entrypoint": "Intents",
            "environment": "production",
        }
        self.assertEqual(binding_differences(config, desired, {}, [binding], SHA), [])
        for changed in (
            {"service": "another-worker"},
            {"entrypoint": "AnotherEntrypoint"},
            {"environment": "staging"},
            {"props": {}},
        ):
            with self.subTest(fields=list(changed)):
                self.assertEqual(
                    binding_differences(config, desired, {}, [{**binding, **changed}], SHA),
                    [{"field": "TODOFY", "reason": "BINDING_TARGET_CHANGED"}],
                )

    def test_declared_service_environment_is_compared(self):
        config = {"services": [{"binding": "CORE", "service": "todofy-core", "environment": "staging"}]}
        desired = {"bindings": [{"name": "CORE", "type": "service"}]}
        binding = {
            "name": "CORE",
            "type": "service",
            "service": "todofy-core",
            "environment": "staging",
        }
        self.assertEqual(binding_differences(config, desired, {}, [binding], SHA), [])
        self.assertEqual(
            binding_differences(config, desired, {}, [{**binding, "environment": "production"}], SHA),
            [{"field": "CORE", "reason": "BINDING_TARGET_CHANGED"}],
        )

    def test_extra_or_missing_domain_is_reported(self):
        api = FakeApi([[{"service": "fleet", "hostname": "old.example.com"}], []])
        changes = routes_differences(
            api,
            "a" * 32,
            "b" * 32,
            "fleet",
            {"custom_domains": ["fleet.example.com"], "routes": []},
        )
        self.assertEqual(changes, [{"field": "domains", "reason": "DOMAIN_REMOVAL_REQUIRED"}])


if __name__ == "__main__":
    unittest.main()
