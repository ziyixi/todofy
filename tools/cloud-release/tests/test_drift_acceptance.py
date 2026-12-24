"""Declared configs through real provider readers; all HTTP stays in memory."""

import hashlib
import io
import json
import os
import re
import sys
import tempfile
import unittest
import urllib.error
from contextlib import redirect_stderr, redirect_stdout
from copy import deepcopy
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
import cloudflare
import control
import release_unit
from api import Api, ReleaseError
from control import ROOT, preflight, record, release_inputs

SHA = "a" * 40
# The selected source's code tree; control.source_tree is replaced, so no test needs a git checkout.
TREE = "c" * 40
# The private commit Home's receipt records (control.PRIVATE_SOURCE_APP).
PRIVATE = "e" * 40
VERSION = "a1234567-1234-4234-8234-123456789abc"
# Names two Workers gave up in some change; control.RETIRED_BINDINGS holds real ones only until their release.
RETIRED = {"home": {"OLD_BACKUPS"}, "watch": {"OLD_HOST"}}


class ProviderFixture:
    """A mutable provider response map, without substituting policy functions."""

    def __init__(self, app):
        self.app = app
        self.profile, self.resources, self.configs, self.desired = release_inputs(ROOT, app)
        self.values, self.requests, self.deployments, self.statuses = {}, [], [], {}
        self.operational = {}
        self.github_values = {}
        self.fault = None
        self.fault_once = False
        self.fault_status = 500
        account, zone = self.resources["account_id"], self.resources["zone_id"]
        domains, routes = [], []
        for config in self.configs:
            base = "/accounts/" + account + "/workers/scripts/" + config["name"]
            wanted, bindings = self.desired[config["name"]], []
            for item in wanted["bindings"]:
                if item.get("optional"):
                    continue
                binding = {"name": item["name"], "type": item["type"]}
                if item["type"] == "plain_text":
                    identity = TREE if item["name"] == "BUILD_TREE" else SHA
                    value = config.get("vars", {}).get(item["name"], identity)
                    if item.get("source") == "deploy" and item["name"] not in {
                        "BUILD_SHA",
                        "BUILD_TREE",
                    }:
                        value = "false"
                        self.operational[app.upper().replace("-", "_") + "_" + item["name"]] = value
                    binding["text"] = value
                elif item["type"] == "service":
                    source = next(value for value in config["services"] if value["binding"] == item["name"])
                    binding.update({key: value for key, value in source.items() if key != "binding"})
                    binding["environment"] = source.get("environment", "production")
                elif item["type"] == "d1":
                    binding["id"] = next(
                        value["database_id"] for value in config["d1_databases"] if value["binding"] == item["name"]
                    )
                elif item["type"] == "r2_bucket":
                    binding["bucket_name"] = next(
                        value["bucket_name"] for value in config["r2_buckets"] if value["binding"] == item["name"]
                    )
                elif item["type"] == "durable_object_namespace":
                    source = next(
                        value for value in config["durable_objects"]["bindings"] if value["name"] == item["name"]
                    )
                    alias = {
                        "HomeState": "home-state",
                        "WatchState": "watch-state",
                        "MailCoordinator": "mail-coordinator",
                        "TodofyCore": "todofy-core-do",
                        "MailsortState": "mailsort-state",
                        "TaskJobs": "tasks-jobs",
                    }[source["class_name"]]
                    # A new account records no namespace before bootstrap's `finalize`; the release then checks
                    # the binding's class only, so any live id stands in.
                    stand_in = hashlib.sha256(alias.encode()).hexdigest()[:32]
                    binding["namespace_id"] = self.resources["durable_objects"].get(alias, stand_in)
                bindings.append(binding)
            self.values[base + "/deployments"] = {
                "deployments": [{"versions": [{"version_id": VERSION, "percentage": 100}]}]
            }
            self.values[base + "/versions/" + VERSION] = {"resources": {"bindings": bindings}}
            self.values[base + "/schedules"] = [{"cron": cron} for cron in wanted["crons"]]
            self.values[base + "/subdomain"] = {
                "enabled": wanted["workers_dev"],
                "previews_enabled": wanted["preview_urls"],
            }
            domains.extend({"hostname": host, "service": config["name"]} for host in wanted["custom_domains"])
            routes.extend({"pattern": route, "script": config["name"]} for route in wanted["routes"])
            for item in config.get("d1_databases", []):
                identifier = item["database_id"]
                self.values["/accounts/" + account + "/d1/database/" + identifier] = {"uuid": identifier}
                directory = (ROOT / control.WORKERS[app][self.configs.index(config)]).parent / item["migrations_dir"]
                self.applied(item, max(file.name for file in directory.glob("*.sql")))
            for item in config.get("r2_buckets", []):
                name = item["bucket_name"]
                self.values["/accounts/" + account + "/r2/buckets/" + name] = {
                    "name": name,
                    "creation_date": "2026-01-01T00:00:00Z",
                }
        self.domain_path = "/accounts/" + account + "/workers/domains"
        self.values[self.domain_path] = domains
        self.values["/zones/" + zone + "/workers/routes"] = routes
        self.cloud = Api("cloudflare", "synthetic-provider-token", opener=self)
        self.github = Api("github", "synthetic-github-token", opener=self)

    def open(self, request, timeout):
        parsed = urlsplit(request.full_url)
        path = parsed.path.removeprefix("/client/v4")
        method = request.get_method()
        self.requests.append((parsed.hostname, method, path))
        if parsed.hostname == "api.cloudflare.com":
            query = json.loads(request.data)["sql"] if method == "POST" and path.endswith("/query") else ""
            if method != "GET" and not re.fullmatch(r"SELECT [^;]+", query):
                raise AssertionError("Acceptance checks must never mutate Cloudflare")
            if path not in self.values:
                self.raise_status(request.full_url, 404)
            value = {"success": True, "result": deepcopy(self.values[path])}
        elif method == "GET" and path.endswith("/deployments"):
            value = list(reversed(self.deployments))
        elif method == "GET" and path.endswith("/statuses"):
            value = self.statuses.get(int(path.split("/")[-2]), [])
        elif method == "GET" and "/deployments/" in path:
            value = next(item for item in self.deployments if item["id"] == int(path.rsplit("/", 1)[1]))
        elif method == "GET" and path in self.github_values:
            value = self.github_values[path]
        elif method == "POST" and path.endswith("/deployments"):
            if self.fault == ("create", False):
                self.fail_write(request.full_url)
            body = json.loads(request.data)
            value = {**body, "id": len(self.deployments) + 1, "sha": body["ref"]}
            self.deployments.append(value)
            if self.fault == ("create", True):
                self.fail_write(request.full_url)
        elif method == "POST" and path.endswith("/statuses"):
            if self.fault == ("status", False):
                self.fail_write(request.full_url)
            value = json.loads(request.data)
            self.statuses[int(path.split("/")[-2])] = [value]
            if self.fault == ("status", True):
                self.fail_write(request.full_url)
        else:
            raise AssertionError("Unexpected provider operation")
        return io.BytesIO(json.dumps(value).encode())

    def applied(self, database, *names):
        """The database's newest applied migration, as D1 answers preflight's one read-only query."""
        path = "/accounts/" + self.resources["account_id"] + "/d1/database/" + database["database_id"] + "/query"
        self.values[path] = [{"results": [{"name": name} for name in names], "success": True, "meta": {}}]

    def serve(self, version, **texts):
        """Every Worker of the app now serves `version`: its live bindings with these plain-text values changed."""
        for config in self.configs:
            base = "/accounts/" + config["account_id"] + "/workers/scripts/" + config["name"]
            bindings = deepcopy(self.bindings(config["name"]))
            for item in bindings:
                if item["name"] in texts:
                    item["text"] = texts[item["name"]]
            self.values[base + "/versions/" + version] = {"resources": {"bindings": bindings}}
            self.values[base + "/deployments"]["deployments"][0]["versions"][0]["version_id"] = version

    def fail_write(self, url):
        if self.fault_once:
            self.fault = None
        if self.fault_status is None:
            raise TimeoutError("synthetic-private-token /private/key")
        self.raise_status(url, self.fault_status)

    def raise_status(self, url, status):
        error = urllib.error.HTTPError(
            url,
            status,
            "synthetic-private-token /private/key 192.0.2.19",
            {},
            io.BytesIO(b"{}"),
        )
        error.close()
        raise error

    def bindings(self, script=None):
        config = self.configs[0]
        path = (
            "/accounts/"
            + config["account_id"]
            + "/workers/scripts/"
            + (script or config["name"])
            + "/versions/"
            + VERSION
        )
        return self.values[path]["resources"]["bindings"]

    def binding(self, name):
        return next(item for item in self.bindings() if item["name"] == name)

    def schedules(self):
        config = self.configs[0]
        return self.values["/accounts/" + config["account_id"] + "/workers/scripts/" + config["name"] + "/schedules"]


class DriftAcceptance(unittest.TestCase):
    def setUp(self):
        tree = patch.object(control, "source_tree", return_value=TREE)
        self.source_tree = tree.start()
        self.addCleanup(tree.stop)
        # A mismatch is read again after cloudflare.READBACK_WAITS; no test waits for them.
        sleep = patch.object(cloudflare.time, "sleep")
        self.sleep = sleep.start()
        self.addCleanup(sleep.stop)

    def test_tasks_answers_the_selected_sources_code_tree(self):
        fixture = self.fixture("tasks")
        self.source_tree.assert_called_with(ROOT)
        self.assertEqual(fixture.binding("BUILD_TREE")["text"], TREE)
        self.assertNotIn("TASKS_BUILD_TREE", fixture.operational)
        fixture.binding("BUILD_TREE")["text"] = "d" * 40
        change = {"script": "tasks", "field": "BUILD_TREE", "reason": "BUILD_IDENTITY_CHANGED"}
        self.assertEqual(self.check(fixture, repair=False), (True, {"state": "repairable", "changes": [change]}))
        self.assert_readonly(fixture)
        with self.assertRaisesRegex(ReleaseError, "WORKER_CONFIGURATION_NOT_VERIFIED"):
            record(ROOT, "tasks", SHA, fixture.cloud, fixture.github)
        self.assertEqual(len(fixture.deployments), 1)
        fixture.binding("BUILD_TREE")["text"] = TREE
        self.assertTrue(record(ROOT, "tasks", SHA, fixture.cloud, fixture.github)["verified"])

    def test_only_a_worker_that_declares_the_tree_reads_the_source_tree(self):
        self.fixture("watch")
        self.source_tree.assert_not_called()

    def test_real_provider_api_settles_only_confirmed_receipt_writes(self):
        for stage in ("create", "status"):
            for status in (500, None):
                for committed, once in ((True, False), (False, True), (False, False)):
                    with self.subTest(stage=stage, committed=committed, once=once, status=status):
                        self.check_write(stage, committed, once, status)
            with self.subTest(refused=stage):
                self.check_write(stage, False, False, 403)

    def check_write(self, stage, committed, once, status):
        fixture = ProviderFixture("tasks")
        fixture.fault = (stage, committed)
        fixture.fault_status = status
        fixture.fault_once = once
        output = io.StringIO()
        with patch.dict(os.environ, {"GITHUB_RUN_ID": "1"}), redirect_stdout(output):
            if committed or once:
                self.assertTrue(record(ROOT, "tasks", SHA, fixture.cloud, fixture.github)["verified"])
                self.assertEqual(len(fixture.deployments), 1)
                self.assertEqual(fixture.statuses[1][0]["state"], "success")
            else:
                reason = "PROVIDER_HTTP_403" if status == 403 else "DEPLOYMENT_" + stage.upper() + "_UNCONFIRMED"
                with self.assertRaisesRegex(ReleaseError, reason):
                    record(ROOT, "tasks", SHA, fixture.cloud, fixture.github)
        self.assertTrue(all(method == "GET" for host, method, _ in fixture.requests if host == "api.cloudflare.com"))
        writes = [path for host, method, path in fixture.requests if host == "api.github.com" and method == "POST"]
        tries = 1 if committed or status == 403 else 2
        self.assertEqual(sum(path.endswith("/deployments") for path in writes), tries if stage == "create" else 1)
        want_status = tries if stage == "status" else int(once or committed)
        self.assertEqual(sum(path.endswith("/statuses") for path in writes), want_status)
        rows = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertTrue(any(row.get("phase") == stage and row.get("http_status") == status for row in rows))
        for forbidden in ("synthetic-private-token", "/private/key", "192.0.2.19", "https://", "/accounts/"):
            self.assertNotIn(forbidden, output.getvalue())

    def test_lost_create_never_picks_between_two_receipts_or_overwrites_a_rejection(self):
        fixture = self.fixture("watch")
        fixture.fault = ("create", False)
        fixture.fault_status = None
        fixture.statuses[1] = [{"state": "failure"}]
        for reason in ("DEPLOYMENT_STATUS_REJECTED", "DEPLOYMENT_CREATE_UNCONFIRMED"):
            fixture.requests.clear()
            with self.assertRaisesRegex(ReleaseError, reason), redirect_stdout(io.StringIO()):
                record(ROOT, "watch", SHA, fixture.cloud, fixture.github)
            self.assertEqual(sum(method == "POST" for _, method, _ in fixture.requests), 1)
            fixture.deployments.append({**fixture.deployments[0], "id": 2})

    def on_main(self, fixture, main_sha, conclusion):
        """GitHub's answers for a saved receipt whose source is behind `main_sha` on main: its CI gate passed, whatever
        the whole run concluded."""
        prefix = "/repos/" + fixture.profile["repository"]
        fixture.github_values = {
            prefix + "/git/ref/heads/main": {"object": {"sha": main_sha}},
            prefix + "/compare/" + SHA + "..." + main_sha: {"status": "ahead", "merge_base_commit": {"sha": SHA}},
            prefix + "/actions/workflows/ci.yml/runs": {
                "workflow_runs": [
                    {
                        "id": 7,
                        "head_sha": SHA,
                        "head_branch": "main",
                        "event": "push",
                        "status": "completed",
                        "conclusion": conclusion,
                    }
                ]
            },
            prefix + "/actions/runs/7/jobs": {
                "total_count": 1,
                "jobs": [{"id": 8, "name": "CI gate", "status": "completed", "conclusion": "success"}],
            },
        }

    def test_record_only_cli_adopts_exact_receipt_without_application_commands(self):
        fixture = self.fixture("tasks")
        fixture.statuses[1] = []
        main_sha = "b" * 40
        self.on_main(fixture, main_sha, "failure")
        with (
            patch.dict(os.environ, {"GITHUB_REF": "refs/heads/main", "GITHUB_SHA": main_sha}),
            patch.object(
                control,
                "Api",
                side_effect=lambda provider, token: fixture.github if provider == "github" else fixture.cloud,
            ),
            patch.object(
                sys,
                "argv",
                [
                    "control.py",
                    "record",
                    "--record-only",
                    "--app",
                    "tasks",
                    "--source-sha",
                    SHA,
                    "--source-root",
                    str(ROOT),
                    "--expected-main-sha",
                    main_sha,
                    "--deployment-id",
                    "1",
                ],
            ),
            patch(
                "subprocess.run",
                side_effect=AssertionError("record-only must not run application commands"),
            ) as commands,
            redirect_stdout(io.StringIO()),
        ):
            self.assertEqual(control.main(), 0)
            first_requests = list(fixture.requests)
            fixture.requests.clear()
            self.assertEqual(control.main(), 0)
        commands.assert_not_called()
        self.assertEqual(len(fixture.deployments), 1)
        self.assertEqual(
            [path for host, method, path in first_requests if method == "POST"],
            ["/repos/" + fixture.profile["repository"] + "/deployments/1/statuses"],
        )
        self.assertTrue(all(method == "GET" for _, method, _ in fixture.requests))

    def test_home_receipt_names_the_private_commit_it_registered(self):
        fixture = self.fixture("dashboard")
        self.assertEqual(fixture.deployments[0]["payload"]["private_sha"], PRIVATE)
        self.assertNotIn("private_sha", self.fixture("watch").deployments[0]["payload"])
        # A new Home receipt needs the commit; no other receipt takes one. Both fail before any provider read.
        for app, value in (
            ("dashboard", None),
            ("dashboard", ""),
            ("dashboard", PRIVATE.upper()),
            ("dashboard", PRIVATE[:39]),
            ("dashboard", 7),
            ("watch", PRIVATE),
        ):
            fixture = ProviderFixture(app)
            with (
                self.subTest(app=app, value=value),
                self.assertRaisesRegex(ReleaseError, "^RELEASE_PRIVATE_SOURCE_INVALID$"),
            ):
                record(ROOT, app, SHA, fixture.cloud, fixture.github, private_sha=value)
            self.assertEqual(fixture.requests, [])

    def run_record_cli(self, fixture, arguments, environment):
        output = io.StringIO()
        with (
            patch.dict(os.environ, {"GITHUB_REF": "refs/heads/main", **environment}),
            patch.object(
                control,
                "Api",
                side_effect=lambda provider, token: fixture.github if provider == "github" else fixture.cloud,
            ),
            patch.object(
                sys, "argv", ["control.py", "record", *arguments, "--source-sha", SHA, "--source-root", str(ROOT)]
            ),
            redirect_stdout(output),
        ):
            code = control.main()
        return code, output.getvalue()

    def test_home_record_cli_takes_the_private_commit_from_the_release_step(self):
        fixture = self.fixture("dashboard")
        other = "f" * 40
        code, _ = self.run_record_cli(fixture, ["--app", "dashboard"], {"RELEASE_PRIVATE_SOURCE": other})
        self.assertEqual(code, 0)
        self.assertEqual(fixture.deployments[-1]["payload"]["private_sha"], other)
        for app, value in (("dashboard", ""), ("dashboard", "synthetic-private-value"), ("watch", other)):
            fixture = ProviderFixture(app)
            with self.subTest(app=app, value=value):
                code, output = self.run_record_cli(fixture, ["--app", app], {"RELEASE_PRIVATE_SOURCE": value})
                self.assertEqual(
                    (code, output), (1, json.dumps({"error_code": "RELEASE_PRIVATE_SOURCE_INVALID"}) + "\n")
                )
                self.assertEqual(fixture.deployments, [])
        # Other apps record exactly what they did before when the step left it empty.
        fixture = ProviderFixture("watch")
        code, _ = self.run_record_cli(fixture, ["--app", "watch"], {"RELEASE_PRIVATE_SOURCE": ""})
        self.assertEqual(code, 0)
        self.assertNotIn("private_sha", fixture.deployments[-1]["payload"])

    def test_home_receipt_completion_copies_the_saved_private_commit(self):
        """A receipt-only run completes Home's saved receipt with the commit it recorded, and one from before that
        record without it; a stray release-step value changes neither."""
        for saved in (PRIVATE, None):
            fixture = self.fixture("dashboard")
            if saved is None:
                del fixture.deployments[0]["payload"]["private_sha"]
            fixture.statuses[1] = []
            main_sha = "b" * 40
            self.on_main(fixture, main_sha, "success")
            payload = deepcopy(fixture.deployments[0]["payload"])
            with self.subTest(saved=saved):
                code, _ = self.run_record_cli(
                    fixture,
                    ["--record-only", "--app", "dashboard", "--expected-main-sha", main_sha, "--deployment-id", "1"],
                    {"GITHUB_SHA": main_sha, "RELEASE_PRIVATE_SOURCE": "f" * 40},
                )
                self.assertEqual(code, 0)
                self.assertEqual(len(fixture.deployments), 1)
                self.assertEqual(fixture.deployments[0]["payload"], payload)
                self.assertEqual(fixture.statuses[1][0]["state"], "success")

    def test_resume_rejects_wrong_receipt_identity_or_proof_without_any_write(self):
        for changed in ("sha", "config_hash", "version_id", "failure", "app"):
            fixture = self.fixture("tasks")
            fixture.statuses[1] = []
            saved = fixture.deployments[0]
            if changed == "sha":
                saved["sha"] = "b" * 40
            elif changed == "failure":
                fixture.statuses[1] = [{"state": "failure"}]
            elif changed == "app":
                saved["task"] = "deploy:watch"
            else:
                saved["payload"]["workers"][0][changed] = "synthetic-private-proof"
            fixture.requests.clear()
            with self.subTest(changed=changed), self.assertRaises(ReleaseError):
                record(ROOT, "tasks", SHA, fixture.cloud, fixture.github, resume_id=1)
            self.assert_readonly(fixture)

    def test_new_live_version_cannot_adopt_an_older_pending_receipt(self):
        fixture = self.fixture("tasks")
        fixture.statuses[1] = []
        base = "/accounts/" + fixture.resources["account_id"] + "/workers/scripts/tasks"
        newer = "b1234567-1234-4234-8234-123456789abc"
        fixture.values[base + "/versions/" + newer] = deepcopy(fixture.values[base + "/versions/" + VERSION])
        fixture.values[base + "/deployments"]["deployments"][0]["versions"][0]["version_id"] = newer
        with self.assertRaisesRegex(ReleaseError, "DEPLOYMENT_EVIDENCE_MISMATCH"):
            record(ROOT, "tasks", SHA, fixture.cloud, fixture.github, resume_id=1)
        self.assert_readonly(fixture)

    def fixture(self, app="watch"):
        fixture = ProviderFixture(app)
        environment = {
            "GITHUB_REPOSITORY": fixture.profile["repository"],
            "GITHUB_RUN_ID": "1",
            **fixture.operational,
        }
        active = patch.dict(os.environ, environment)
        active.start()
        self.addCleanup(active.stop)
        record(
            ROOT,
            app,
            SHA,
            fixture.cloud,
            fixture.github,
            private_sha=PRIVATE if app == control.PRIVATE_SOURCE_APP else None,
        )
        fixture.requests.clear()
        return fixture

    def check(self, fixture, *, repair=True, check_only=False):
        """Whether the preflight asks for a release, and the decision it prints."""
        output = io.StringIO()
        with redirect_stdout(output):
            required = preflight(ROOT, fixture.app, SHA, repair, fixture.cloud, fixture.github, check_only)
        return required, json.loads(output.getvalue())

    def refused(self, fixture, *, repair=True):
        """The changes a preflight that needs a person prints before it stops; it writes nothing."""
        output = io.StringIO()
        with redirect_stdout(output), self.assertRaisesRegex(ReleaseError, "REPAIR_MANUAL_REQUIRED"):
            preflight(ROOT, fixture.app, SHA, repair, fixture.cloud, fixture.github)
        self.assert_readonly(fixture)
        return json.loads(output.getvalue())["changes"]

    def assert_readonly(self, fixture):
        self.assertTrue(fixture.requests)
        self.assertTrue(all(method == "GET" for _, method, _ in fixture.requests))

    def test_clean_last_good_is_readonly_and_never_requests_redeployment(self):
        for app in ("watch", "dashboard", "newsletter-console", "todofy"):
            with self.subTest(app=app):
                fixture = self.fixture(app)
                for check_only in (True, False):
                    required, result = self.check(fixture, check_only=check_only)
                    self.assertFalse(required)
                    self.assertEqual(result, {"state": "clean", "changes": []})
                self.assert_readonly(fixture)
                self.assertEqual(len(fixture.deployments), 1)

    def test_the_recipe_check_passes_over_an_application_without_a_verified_release(self):
        """Its storage comes with a later infrastructure apply, and `main` must not stay red until then."""
        fixture = self.fixture()
        fixture.values = {path: value for path, value in fixture.values.items() if "/r2/buckets/" not in path}
        for state in ("failure", "success"):
            fixture.statuses[1] = [{"state": state}]
            with self.subTest(newest=state), patch("cloudflare.time.sleep"):
                if state == "failure":
                    checked = self.check(fixture, repair=False, check_only=True)
                    self.assertEqual(checked, (False, {"state": "unreleased", "changes": []}))
                # Its own first release still needs the storage, and so does the check of a released one.
                with self.assertRaisesRegex(ReleaseError, "PROVIDER_HTTP_404"):
                    self.check(fixture, repair=False, check_only=state == "success")
        self.assert_readonly(fixture)

    def test_a_worker_requires_its_own_manifest(self):
        with (
            tempfile.TemporaryDirectory() as directory,
            self.assertRaisesRegex(ReleaseError, "^WORKER_SECRETS_UNDECLARED$"),
        ):
            control.secret_manifest(Path(directory), "watch")
        # A Worker name is a file name only: a name that is not a plain Worker name reads nothing.
        for name in ("../worker-secrets", "secrets/watch", "WATCH", "", "watch.json"):
            with self.subTest(name=name), self.assertRaisesRegex(ReleaseError, "^WORKER_SECRETS_UNDECLARED$"):
                control.secret_manifest(ROOT, name)
        self.assertEqual(
            control.secret_manifest(ROOT, "watch"),
            json.loads((ROOT / "tools/cloud-config/secrets/watch.json").read_text()),
        )

    def test_a_retired_secret_may_stay_live_by_its_exact_name_and_is_never_required(self):
        """Its own retired names: control.RETIRED_SECRETS loses a name once no Worker holds it."""
        with patch.dict(control.RETIRED_SECRETS, {"todofy-core": ("OLD_KEY", "OLDER_KEY")}, clear=True):
            fixture = self.fixture("todofy")
            binding = next(item for item in fixture.desired["todofy-core"]["bindings"] if item["name"] == "OLD_KEY")
            self.assertEqual(binding, {"name": "OLD_KEY", "type": "secret_text", "optional": True})
            for live, gone in (([], "OLDER_KEY OLD_KEY"), (["OLD_KEY"], "OLDER_KEY"), (["OLDER_KEY"], "")):
                fixture.bindings("todofy-core").extend({"name": name, "type": "secret_text"} for name in live)
                with redirect_stderr(io.StringIO()) as said:
                    self.assertEqual(self.check(fixture, repair=False)[1], {"state": "clean", "changes": []})
                self.assertEqual(said.getvalue(), f"RETIRED_SECRETS_GONE todofy-core {gone}\n" if gone else "")
            fixture.bindings("todofy-core").append({"name": "OLD_KEY_EXTRA", "type": "secret_text"})
            self.refused(fixture, repair=False)

    def test_no_manifest_or_configuration_still_names_a_retired_secret(self):
        workers = {config["name"]: config for app in control.WORKERS for config in release_inputs(ROOT, app)[2]}
        for worker, names in control.RETIRED_SECRETS.items():
            with self.subTest(worker=worker):
                manifest = control.secret_manifest(ROOT, worker)
                self.assertFalse(set(names) & {*manifest["required"], *manifest["optional"]})
                self.assertFalse(set(names) & set(workers[worker].get("vars", {})))

    def test_cron_service_and_domain_drift_are_detected_before_publishing(self):
        fixture = self.fixture()
        original = deepcopy(fixture.values)
        fixture.schedules().append({"cron": "* * * * *"})
        fixture.binding("BACKUP_COPIES")["props"] = {"app": "synthetic-private-source"}
        fixture.values[fixture.domain_path] = []
        required, result = self.check(fixture, check_only=True)
        self.assertFalse(required)
        self.assertEqual(result["state"], "repairable")
        self.assertEqual(
            {item["reason"] for item in result["changes"]},
            {
                "SCHEDULE_CHANGED",
                "BINDING_TARGET_CHANGED",
                "CUSTOM_DOMAIN_CHANGED",
            },
        )
        self.assertNotIn("synthetic-private-source", json.dumps(result))
        self.assert_readonly(fixture)
        self.assertTrue(self.check(fixture)[0])
        # Simulate the existing Wrangler publisher, then exercise the real readback recorder.
        fixture.values = original
        base = "/accounts/" + fixture.resources["account_id"] + "/workers/scripts/" + fixture.configs[0]["name"]
        published_version = "b1234567-1234-4234-8234-123456789abc"
        fixture.values[base + "/versions/" + published_version] = deepcopy(
            fixture.values[base + "/versions/" + VERSION]
        )
        fixture.values[base + "/deployments"]["deployments"][0]["versions"][0]["version_id"] = published_version
        proof = record(ROOT, fixture.app, SHA, fixture.cloud, fixture.github)
        self.assertTrue(proof["verified"])
        self.assertFalse(self.check(fixture)[0])
        self.assertEqual(fixture.deployments[-1]["sha"], SHA)
        self.assertEqual(
            fixture.deployments[-1]["payload"]["workers"][0]["version_id"],
            published_version,
        )
        self.assertEqual(fixture.statuses[proof["deployment_id"]][0]["state"], "success")

    def test_a_deployment_read_that_lags_is_read_again_before_it_fails(self):
        """For a few seconds after a deploy Cloudflare can still answer with the version it served before: the record
        reads again after 5 and 10 s and passes once this commit's version answers; a mismatch that stays fails after
        the last wait, and nothing is recorded."""
        fixture = self.fixture()
        base = "/accounts/" + fixture.configs[0]["account_id"] + "/workers/scripts/" + fixture.configs[0]["name"]
        previous = "b1234567-1234-4234-8234-123456789abc"
        fixture.values[base + "/versions/" + previous] = deepcopy(fixture.values[base + "/versions/" + VERSION])
        next(
            item
            for item in fixture.values[base + "/versions/" + previous]["resources"]["bindings"]
            if item["name"] == "BUILD_SHA"
        )["text"] = "b" * 40
        served = fixture.values[base + "/deployments"]
        fixture.values[base + "/deployments"] = {
            "deployments": [{"versions": [{"version_id": previous, "percentage": 100}]}]
        }

        def settle(seconds):
            if self.sleep.call_count == 2:
                fixture.values[base + "/deployments"] = served

        self.sleep.side_effect = settle
        proof = record(ROOT, fixture.app, SHA, fixture.cloud, fixture.github)
        self.assertTrue(proof["verified"])
        self.assertEqual([call.args for call in self.sleep.call_args_list], [(5,), (10,)])
        self.assertEqual(fixture.deployments[-1]["payload"]["workers"][0]["version_id"], VERSION)
        recorded = len(fixture.deployments)
        self.sleep.reset_mock(side_effect=True)
        fixture.values[base + "/deployments"] = {
            "deployments": [{"versions": [{"version_id": previous, "percentage": 100}]}]
        }
        with self.assertRaisesRegex(ReleaseError, "WORKER_CONFIGURATION_NOT_VERIFIED"):
            record(ROOT, fixture.app, SHA, fixture.cloud, fixture.github)
        self.assertEqual([call.args for call in self.sleep.call_args_list], [(5,), (10,), (15,), (30,), (30,)])
        self.assertEqual(len(fixture.deployments), recorded)

    def test_a_new_version_that_answers_404_is_read_again_before_it_fails(self):
        """Right after a deploy Cloudflare can answer the read of the new version, or of the bucket, with 404 (12-10:
        Home's receipt): the record reads again after 5 s and passes once it answers; a 404 that stays fails after the
        last wait with the provider's code, and nothing is recorded."""
        fixture = self.fixture()
        base = "/accounts/" + fixture.configs[0]["account_id"] + "/workers/scripts/" + fixture.configs[0]["name"]
        bucket = next(path for path in fixture.values if "/r2/buckets/" in path)
        held = {path: fixture.values.pop(path) for path in (base + "/versions/" + VERSION, bucket)}

        def settle(seconds):
            fixture.values.update(held)

        self.sleep.side_effect = settle
        proof = record(ROOT, fixture.app, SHA, fixture.cloud, fixture.github)
        self.assertTrue(proof["verified"])
        self.assertEqual([call.args for call in self.sleep.call_args_list], [(5,)])
        recorded = len(fixture.deployments)
        self.sleep.reset_mock(side_effect=True)
        del fixture.values[base + "/versions/" + VERSION]
        with (
            redirect_stdout(io.StringIO()),
            self.assertRaisesRegex(ReleaseError, "PROVIDER_HTTP_404"),
        ):
            record(ROOT, fixture.app, SHA, fixture.cloud, fixture.github)
        self.assertEqual([call.args for call in self.sleep.call_args_list], [(5,), (10,), (15,), (30,), (30,)])
        self.assertEqual(len(fixture.deployments), recorded)

    def test_bad_physical_readback_cannot_create_a_successful_deployment(self):
        fixture = self.fixture()
        fixture.binding("BACKUP_COPIES")["service"] = "another-worker"
        with self.assertRaisesRegex(ReleaseError, "WORKER_CONFIGURATION_NOT_VERIFIED"):
            record(ROOT, fixture.app, SHA, fixture.cloud, fixture.github)
        self.assertEqual(len(fixture.deployments), 1)
        self.assert_readonly(fixture)

    def test_stateful_secret_and_operational_changes_require_manual_action(self):
        fixture = self.fixture("mail-hero")
        original = deepcopy(fixture.values)
        for field, change in (
            ("DB", {"id": "11111111-2222-4333-8444-555555555555"}),
            ("MAIL_STORE", {"bucket_name": "synthetic-other-bucket"}),
            ("COORDINATOR", {"namespace_id": "0" * 32}),
            ("FORCE_SEND_PAUSED", {"text": "true"}),
            ("CREDENTIAL_KEY", None),
        ):
            with self.subTest(field=field):
                fixture.values = deepcopy(original)
                if change is None:
                    fixture.bindings().remove(fixture.binding(field))
                else:
                    fixture.binding(field).update(change)
                self.refused(fixture)
        self.assert_readonly(fixture)
        self.assertEqual(len(fixture.deployments), 1)

    def test_a_stand_in_is_replaced_by_the_first_release_which_brings_the_secrets(self):
        """The release of a Worker that calls a new one uploads a stand-in without bindings (12-22: the first
        release of Money stopped at its missing owner secret, and Home waited behind it)."""
        fixture = self.fixture("mail-hero")
        kept = deepcopy(fixture.binding("DB"))
        fixture.bindings().clear()
        required, result = self.check(fixture, repair=False)
        self.assertTrue(required)
        self.assertEqual(result["state"], "repairable")
        self.assertIn(
            {"script": "mail-hero", "field": "CREDENTIAL_KEY", "reason": "FIRST_DEPLOYMENT"}, result["changes"]
        )
        self.assertNotIn("SECRET_MISSING", [change["reason"] for change in result["changes"]])
        self.assert_readonly(fixture)
        # A Worker that holds any of its bindings was released: a secret it lost is a person's to restore.
        fixture.bindings().append(kept)
        missing = {"script": "mail-hero", "field": "CREDENTIAL_KEY", "reason": "SECRET_MISSING"}
        self.assertIn(missing, self.refused(fixture, repair=False))
        # A repair restores an accepted release, so it never takes the Worker for a new one.
        fixture.bindings().clear()
        output = io.StringIO()
        with redirect_stdout(output), self.assertRaisesRegex(ReleaseError, "REPAIR_MANUAL_REQUIRED"):
            preflight(ROOT, fixture.app, SHA, True, fixture.cloud, fixture.github)
        self.assertIn(missing, json.loads(output.getvalue())["changes"])

    def test_same_bucket_name_recreated_later_is_not_the_accepted_store(self):
        fixture = self.fixture("mail-hero")
        bucket = fixture.configs[0]["r2_buckets"][0]["bucket_name"]
        fixture.values["/accounts/" + fixture.resources["account_id"] + "/r2/buckets/" + bucket]["creation_date"] = (
            "2026-10-04T00:00:00Z"
        )
        with self.assertRaisesRegex(ReleaseError, "PERSISTENT_RESOURCE_IDENTITY_CHANGED"):
            self.check(fixture)
        self.assert_readonly(fixture)

    def test_owner_operational_update_is_allowed_only_in_normal_publication(self):
        fixture = self.fixture("mail-hero")
        fixture.binding("FORCE_SEND_PAUSED")["text"] = "true"
        self.refused(fixture)
        change = {"script": "mail-hero", "field": "FORCE_SEND_PAUSED", "reason": "OPERATIONAL_RELEASE_UPDATE"}
        self.assertEqual(self.check(fixture, repair=False), (True, {"state": "repairable", "changes": [change]}))
        self.assert_readonly(fixture)
        with self.assertRaisesRegex(ReleaseError, "WORKER_CONFIGURATION_NOT_VERIFIED"):
            record(ROOT, fixture.app, SHA, fixture.cloud, fixture.github)
        self.assertEqual(len(fixture.deployments), 1)
        fixture.binding("FORCE_SEND_PAUSED")["text"] = "false"
        self.assertTrue(record(ROOT, fixture.app, SHA, fixture.cloud, fixture.github)["verified"])

    def test_a_repair_never_puts_older_code_over_a_database_a_kept_release_migrated(self):
        """A release that migrated D1 and failed a check stays live and writes no receipt, so the daily repair selects
        the commit before it. Its code may not read the new schema: the repair stops. The same drift without a newer
        migration is still repaired."""
        newer = "b1234567-1234-4234-8234-123456789abc"
        for app, script in (("tasks", "tasks"), ("todofy", "todofy-core")):
            fixture = self.fixture(app)
            fixture.serve(newer, BUILD_SHA="d" * 40, BUILD_TREE="f" * 40)
            with self.subTest(app=app):
                required, result = self.check(fixture)
                self.assertTrue(required)
                self.assertEqual(result["state"], "repairable")
                fixture.applied(fixture.configs[0]["d1_databases"][0], "9999_synthetic_newer.sql")
                for check_only in (True, False):
                    output = io.StringIO()
                    with (
                        redirect_stdout(output),
                        self.assertRaisesRegex(ReleaseError, "^REPAIR_MANUAL_REQUIRED$"),
                    ):
                        preflight(ROOT, app, SHA, True, fixture.cloud, fixture.github, check_only)
                    result = json.loads(output.getvalue())
                    self.assertEqual(result["state"], "manual_required")
                    self.assertIn({"script": script, "field": "DB", "reason": "D1_AHEAD_OF_SOURCE"}, result["changes"])
                    self.assertNotIn("9999", output.getvalue())
                # The next release of the newer commit is what fixes it forward; it is never held here.
                with redirect_stdout(io.StringIO()):
                    self.assertTrue(preflight(ROOT, app, SHA, False, fixture.cloud, fixture.github))
                fixture.applied(fixture.configs[0]["d1_databases"][0])
                self.assertTrue(self.check(fixture)[0])
                fixture.applied(fixture.configs[0]["d1_databases"][0], "../escape.sql")
                with self.assertRaisesRegex(ReleaseError, "^D1_MIGRATIONS_INVALID$"):
                    self.check(fixture)

    def test_a_repair_of_the_code_that_already_serves_reads_no_database(self):
        fixture = self.fixture("tasks")
        fixture.applied(fixture.configs[0]["d1_databases"][0], "9999_synthetic_newer.sql")
        fixture.schedules().append({"cron": "* * * * *"})
        self.assertTrue(self.check(fixture)[0])
        self.assert_readonly(fixture)

    def test_a_closed_passkey_window_verifies_however_the_variable_says_closed(self):
        """Home's deploy wrapper sends `closed` for an unset, empty or past registration window, so the release that
        carries it verifies, and the daily comparison is clean."""
        fixture = self.fixture("dashboard")
        window = fixture.binding("PASSKEY_REGISTRATION_UNTIL")
        now = datetime.now(UTC).replace(microsecond=0, tzinfo=None)
        past, ahead = ((now + timedelta(hours=hours)).isoformat() + "Z" for hours in (-30, 1))

        def verifies():
            with redirect_stdout(io.StringIO()):
                self.assertTrue(preflight(ROOT, "dashboard", SHA, False, fixture.cloud, fixture.github))
            record(ROOT, "dashboard", SHA, fixture.cloud, fixture.github, private_sha=PRIVATE)
            self.assertEqual(self.check(fixture), (False, {"state": "clean", "changes": []}))

        # An instant already past also matches itself: the release that opened the window sent it.
        for variable, live in (("closed", "closed"), ("", "closed"), (past, "closed"), (past, past), (ahead, ahead)):
            with self.subTest(variable=variable, live=live):
                window["text"] = live
                with patch.dict(os.environ, {"DASHBOARD_PASSKEY_REGISTRATION_UNTIL": variable}):
                    verifies()
        with patch.dict(os.environ):
            del os.environ["DASHBOARD_PASSKEY_REGISTRATION_UNTIL"]
            window["text"] = "closed"
            verifies()
        recorded = len(fixture.deployments)
        for variable, live in (("closed", past), ("closed", ahead), (ahead, "closed"), (past, ahead), ("", ahead)):
            with self.subTest(variable=variable, live=live):
                window["text"] = live
                with (
                    patch.dict(os.environ, {"DASHBOARD_PASSKEY_REGISTRATION_UNTIL": variable}),
                    self.assertRaisesRegex(ReleaseError, "^WORKER_CONFIGURATION_NOT_VERIFIED$"),
                ):
                    record(ROOT, "dashboard", SHA, fixture.cloud, fixture.github, private_sha=PRIVATE)
        self.assertEqual(len(fixture.deployments), recorded)

    def test_only_an_explicit_change_can_move_a_named_host_on_release(self):
        fixture = self.fixture()
        domains = fixture.values[fixture.domain_path]
        domains[0]["service"] = "other-worker"
        domains.append({"hostname": "old.example.com", "service": "watch"})
        original = release_unit.read

        def read(path):
            result = original(path)
            if path == ROOT / "watch/app.toml":
                result["workers"][0]["release"].update(
                    take_hosts=["worker:" + domains[0]["hostname"]], remove_hosts=["old.example.com"]
                )
            return result

        with patch.object(release_unit, "read", read):
            self.assertTrue(self.check(fixture, repair=False)[0])
            self.assert_readonly(fixture)
            self.refused(fixture, repair=True)
            with self.assertRaisesRegex(ReleaseError, "WORKER_ROUTES_NOT_VERIFIED"):
                record(ROOT, "watch", SHA, fixture.cloud, fixture.github)
            domains.append({"hostname": "second.example.com", "service": "watch"})
            self.refused(fixture, repair=False)

    def test_a_route_takeover_requires_its_exact_kind_and_pattern(self):
        fixture = self.fixture()
        zone = fixture.resources["zone_id"]
        name = "new.example.com/*"
        fixture.values["/zones/" + zone + "/workers/routes"] = [{"pattern": name, "script": "other"}]
        desired = {**fixture.desired["watch"], "routes": [name]}
        for take, reason in (
            ("worker:" + name, "ROUTE_OWNERSHIP_CONFLICT"),
            ("route:other.example.com/*", "ROUTE_OWNERSHIP_CONFLICT"),
            ("route:" + name, "ZONE_ROUTE_CHANGED"),
        ):
            changes = cloudflare.routes_differences(
                fixture.cloud, fixture.resources["account_id"], zone, "watch", desired, take=(take,)
            )
            self.assertEqual(changes, [{"field": "routes", "reason": reason}])

    def test_a_worker_cannot_release_away_its_final_route(self):
        fixture = self.fixture()
        zone = fixture.resources["zone_id"]
        name = "old.example.com/*"
        fixture.values["/zones/" + zone + "/workers/routes"] = [{"pattern": name, "script": "watch"}]
        differences = cloudflare.routes_differences(
            fixture.cloud, fixture.resources["account_id"], zone, "watch", fixture.desired["watch"], remove=(name,)
        )
        self.assertIn({"field": "routes", "reason": "ROUTE_REMOVAL_REQUIRED"}, differences)

    def test_a_hostname_another_worker_holds_and_an_undeclared_route_are_kept_for_a_person(self):
        fixture = self.fixture()
        routes = "/zones/" + fixture.resources["zone_id"] + "/workers/routes"
        held = {"hostname": fixture.values[fixture.domain_path][0]["hostname"], "service": "external-worker"}
        for path, value, change in (
            (fixture.domain_path, held, {"field": "domains", "reason": "DOMAIN_OWNERSHIP_CONFLICT"}),
            (
                routes,
                {"pattern": "undeclared.example.invalid/*", "script": "watch"},
                {"field": "routes", "reason": "ROUTE_REMOVAL_REQUIRED"},
            ),
        ):
            with self.subTest(change=change):
                fixture = self.fixture()
                fixture.values[path] = [value]
                before = deepcopy(fixture.values)
                self.assertEqual(self.refused(fixture), [{"script": "watch", **change}])
                self.assertEqual(fixture.values, before)

    @patch.dict(control.RETIRED_BINDINGS, RETIRED)
    def test_a_retirement_does_not_allow_other_names_scripts_or_repairs(self):
        for app, script, repair, name, kind in (
            ("website-relay", "ziyixi-notion-publish", False, "NOTION_TOKEN", "secret_text"),
            ("dashboard", "home", False, "OLD_BACKUPS_EXTRA", "r2_bucket"),
            ("dashboard", "home", False, "old_backups", "r2_bucket"),
            ("dashboard", "home", True, "OLD_BACKUPS", "r2_bucket"),
            ("watch", "watch", False, "OLD_BACKUPS", "r2_bucket"),
            ("todofy", "todofy", False, "OLD_HOST", "plain_text"),
            ("dashboard", "home", False, "RETIRED_API_KEY", "secret_text"),
        ):
            with self.subTest(script=script, repair=repair, name=name):
                fixture = self.fixture(app)
                fixture.bindings(script).append({"name": name, "type": kind})
                self.assertEqual(
                    self.refused(fixture, repair=repair),
                    [{"script": script, "field": name, "reason": "BINDING_UNDECLARED"}],
                )

    def test_a_retired_binding_is_one_its_worker_no_longer_declares(self):
        declared = {}
        for app in control.WORKERS:
            _, _, _, desired = release_inputs(ROOT, app)
            declared |= {script: {item["name"] for item in wanted["bindings"]} for script, wanted in desired.items()}
        for script, names in control.RETIRED_BINDINGS.items():
            with self.subTest(script=script):
                self.assertFalse(names & declared[script])

    @patch.dict(control.RETIRED_BINDINGS, RETIRED)
    def test_a_normal_release_moves_a_worker_to_the_new_name_of_a_binding(self):
        """The live version before the rename: each Worker has the old name and lacks the new one, if there is one."""
        for app, script, new, old in (
            ("dashboard", "home", "BACKUPS", {"name": "OLD_BACKUPS", "type": "r2_bucket", "bucket_name": "old"}),
            ("watch", "watch", None, {"name": "OLD_HOST", "type": "plain_text", "text": "old"}),
        ):
            with self.subTest(script=script):
                fixture = self.fixture(app)
                bindings = fixture.bindings(script)
                bindings[:] = [item for item in bindings if item["name"] != new]
                bindings.append(old)
                required, result = self.check(fixture, repair=False)
                self.assertTrue(required)
                self.assertEqual(result["state"], "repairable")
                reasons = {(item["script"], item["field"], item["reason"]) for item in result["changes"]}
                self.assertIn((script, old["name"], "RETIRED_BINDING"), reasons)
                if new is not None:
                    self.assertIn((script, new, "BINDING_MISSING"), reasons)
                self.assertNotIn('"old"', json.dumps(result))
                self.assert_readonly(fixture)


if __name__ == "__main__":
    unittest.main()
