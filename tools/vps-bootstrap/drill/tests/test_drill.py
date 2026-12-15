"""The clean-host drill's parts, offline: its fakes speak the real backup and Router clients' protocols, its bundle copy
still loads, and its synthetic inputs pass the installer's own checks. The drill itself runs only on a disposable
machine."""

import asyncio
import contextlib
import datetime as dt
import fcntl
import gzip
import hashlib
import io
import json
import os
import socket
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from collections.abc import Callable
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).absolute().parents[4] / "tools/vps-bootstrap"))
sys.path.insert(0, str(Path(__file__).absolute().parents[4] / "tools/vps-bootstrap/drill"))
sys.path.insert(0, str(Path(__file__).absolute().parents[4] / "platform/src"))
sys.path.insert(0, str(Path(__file__).absolute().parents[4] / "packages/py-jobkit/src"))
sys.path.insert(0, str(Path(__file__).absolute().parents[4] / "platform/checks"))

import admission
import admission_drill
import binaries
import clean_host
import cluster
import connector_bridge
import connector_health
import converge
import converge_agent
import fake_router
import fake_storage
import jobkit
import model_router_client as models
import node_address
import pre_ab_host
import prepare
import prepare_drill
import registry
import rows
from jobkit import StorageObjects
from personal_cloud.backup.export import BackupError, PartStore, run_export
from personal_cloud.backup.recovery import recover
from personal_cloud.backup.upload import UploadStore, storage_key
from personal_cloud.deployment import connector as daemon_bridge

import config

ROOT = Path(__file__).absolute().parents[4]

SHA = "a" * 40
IMAGES = {
    "newsletter": "ghcr.io/ziyixi/todofy-newsletter@sha256:" + "b" * 64,
    "platform": "ghcr.io/ziyixi/todofy-platform@sha256:" + "c" * 64,
}
NOW = dt.datetime(2026, 12, 10, 8, 0, 0, tzinfo=dt.UTC)


def layout(directory: Path, files: dict[str, bytes], manifest: bytes) -> str:
    """A minimal OCI layout: its blobs and one manifest; answers the manifest's digest."""
    blobs = directory / "blobs" / "sha256"
    blobs.mkdir(parents=True)
    for data in (*files.values(), manifest):
        (blobs / hashlib.sha256(data).hexdigest()).write_bytes(data)
    digest = "sha256:" + hashlib.sha256(manifest).hexdigest()
    (directory / "index.json").write_text(json.dumps({"schemaVersion": 2, "manifests": [{"digest": digest}]}))
    return digest


def get(url: str, method: str = "GET") -> tuple[int, dict, bytes]:
    try:
        with urllib.request.urlopen(urllib.request.Request(url, method=method), timeout=10) as response:
            return response.status, dict(response.headers), response.read()
    except urllib.error.HTTPError as error:
        with error:
            return error.code, dict(error.headers), error.read()


class BridgeSystemd:
    """systemd as the bridge case meets it, with the helper unit's start limit: a trigger while the watch runs starts
    the helper, which answers at once from the request file; a start past `burst` since the last reset-failed is
    refused (start-limit-hit) and fails the watch, and only reset-failed and a start bring it back."""

    def __init__(self, request: Path, status: Path) -> None:
        self.request, self.status = request, status
        self.starts = self.refused = 0
        self.watch, self.result = "active", "success"
        self.calls: list[str] = []

    def run(self, argv: list[str], **_options: object) -> subprocess.CompletedProcess:
        verb, unit = argv[1], argv[-1]
        self.calls.append(verb)
        output = ""
        if verb == "reset-failed":
            self.starts, self.result = 0, "success"
            self.watch = "inactive" if self.watch == "failed" else self.watch
        elif verb == "start":
            self.watch = "active"
        elif verb == "is-active":
            output = self.watch if unit == connector_bridge.WATCH else "inactive"
        elif verb == "show":
            output = self.result
        return subprocess.CompletedProcess(argv, 0, output + "\n", "")

    def trigger(self) -> None:
        self.calls.append("trigger")
        if self.watch != "active":
            return
        self.starts += 1
        if self.starts > connector_bridge.start_limit_burst():
            self.watch, self.result, self.refused = "failed", "start-limit-hit", self.refused + 1
            return
        code = "REQUEST_INVALID" if self.request.read_bytes() == connector_bridge.INVALID else "REQUEST_OTHER"
        self.status.write_text(json.dumps({"code": code, "state": "refused"}))


class DrillTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name).resolve()

    def serve_storage(self, storage):
        server = fake_storage.serve(storage, 0)
        self.addCleanup(server.shutdown)
        return "http://127.0.0.1:" + str(server.server_address[1])

    def test_drill_rows_digest_the_same_from_a_database_and_from_its_backup_parts(self):
        database = self.base / "newsletter.sqlite3"
        connection = sqlite3.connect(database)
        with connection:
            connection.execute(rows.SCHEMA)
            connection.executemany(f"INSERT INTO {rows.TABLE} VALUES (?, ?, ?, ?)", rows.synthetic(30, b"seed"))
        connection.close()
        self.assertEqual(rows.synthetic(30, b"seed"), rows.synthetic(30, b"seed"))
        self.assertNotEqual(rows.synthetic(30, b"seed"), rows.synthetic(30, b"other"))
        (self.base / "work").mkdir()
        manifest = run_export(
            {"newsletter": database}, PartStore(self.base / "parts"), started=NOW, work=self.base / "work"
        )
        (table,) = [table for table in manifest["tables"] if table["table"] == rows.TABLE]
        decoded = []
        for part in table["parts"]:
            decoded.extend(
                json.loads(line)
                for line in gzip.decompress((self.base / "parts" / part["key"]).read_bytes()).splitlines()
            )
        from_database = rows.database_rows(database)
        self.assertEqual(len(from_database), 30)
        self.assertEqual(rows.digest(decoded), rows.digest(from_database))
        self.assertIn(None, [row[4] for row in from_database])
        self.assertIn({"blob"}, [set(row[4]) for row in from_database if row[4] is not None])

    def test_the_restore_reads_the_newest_complete_backup_from_the_fake_storage(self):
        storage_root = self.base / "storage"
        storage_root.mkdir()
        expected = prepare_drill.backups(self.base, storage_root, NOW)
        self.assertEqual(expected["backup"], "2026-12-09T080000Z")
        listed = sorted({key.split("/")[1] for key in fake_storage.Storage(storage_root, "k").object_keys()})
        self.assertEqual(listed, ["2026-12-08T080000Z", "2026-12-09T080000Z", "2026-12-10T070000Z"])
        key = storage_key("d" * 64)
        storage = fake_storage.Storage(storage_root, key)
        origin = self.serve_storage(storage)
        target = self.base / "disk" / "newsletter.sqlite3"
        target.parent.mkdir()
        (self.base / "restore-work").mkdir()
        result = recover({"newsletter": target}, lambda: StorageObjects(origin, key), self.base / "restore-work")
        self.assertEqual(result["outcome"], "restored")
        self.assertEqual(result["backup"], expected["backup"])
        found = rows.database_rows(target)
        self.assertEqual((len(found), rows.digest(found)), (expected["rows"], expected["digest"]))
        self.assertEqual(
            recover({"newsletter": target}, lambda: StorageObjects(origin, key), self.base)["outcome"], "current"
        )
        with self.assertRaisesRegex(BackupError, "list_refused"):
            StorageObjects(origin, "sto_" + "x" * 43).keys("backups/")
        self.assertGreater(storage.counts["refused"], 0)

    def test_the_backup_job_writes_through_the_fake_storage_create_only(self):
        key = storage_key("d" * 64)
        storage_root = self.base / "storage"
        storage_root.mkdir()
        storage = fake_storage.Storage(storage_root, key)
        origin = self.serve_storage(storage)
        database = self.base / "newsletter.sqlite3"
        connection = sqlite3.connect(database)
        with connection:
            connection.execute(rows.SCHEMA)
            connection.executemany(f"INSERT INTO {rows.TABLE} VALUES (?, ?, ?, ?)", rows.synthetic(50, b"seed"))
        connection.close()
        (self.base / "work").mkdir()
        store = UploadStore(origin, key, sleep=lambda _: None)
        manifest = run_export({"newsletter": database}, store, started=NOW, work=self.base / "work")
        self.assertEqual(store.objects, 2)
        self.assertEqual(clean_host.manifests(storage), {"backups/2026-12-10T080000Z/manifest.json"})
        self.assertEqual(json.loads(storage.read("backups/2026-12-10T080000Z/manifest.json")), manifest)
        # The same bytes again are the same object; other bytes under a held key, or another key, are refused.
        (part,) = manifest["tables"][0]["parts"]
        again = UploadStore(origin, key, sleep=lambda _: None)
        again.put(part["key"], storage.read(part["key"]))
        again.flush()
        self.assertEqual(again.objects, 1)
        for bearer, data in ((key, b"other bytes"), ("sto_wrong", storage.read(part["key"]))):
            refused = UploadStore(origin, bearer, sleep=lambda _: None)
            refused.put(part["key"], data)
            with self.assertRaisesRegex(BackupError, "upload_refused"):
                refused.flush()

    def test_the_registry_serves_each_layout_by_digest_only_under_its_repository(self):
        config_blob = b'{"architecture":"amd64"}'
        manifest = json.dumps(
            {
                "mediaType": registry.OCI_MANIFEST,
                "config": {"digest": "sha256:" + hashlib.sha256(config_blob).hexdigest()},
            }
        ).encode()
        digest = layout(self.base / "platform", {"config": config_blob}, manifest)
        other = layout(self.base / "newsletter", {}, b'{"mediaType":"application/vnd.oci.image.index.v1+json"}')
        self.assertEqual(registry.layout_digest(self.base / "platform"), digest)
        pulls = {}
        layouts = registry.Layouts(
            {"ziyixi/todofy-platform": self.base / "platform", "ziyixi/todofy-newsletter": self.base / "newsletter"}
        )
        server = registry.serve(layouts, 0, pulls)
        self.addCleanup(server.shutdown)
        origin = "http://127.0.0.1:" + str(server.server_address[1])
        status, headers, body = get(origin + "/v2/")
        self.assertEqual((status, headers["Docker-Distribution-API-Version"]), (200, "registry/2.0"))
        status, headers, body = get(origin + "/v2/ziyixi/todofy-platform/manifests/" + digest + "?ns=ghcr.io")
        self.assertEqual((status, body), (200, manifest))
        self.assertEqual((headers["Content-Type"], headers["Docker-Content-Digest"]), (registry.OCI_MANIFEST, digest))
        status, headers, body = get(origin + "/v2/ziyixi/todofy-newsletter/manifests/" + other, "HEAD")
        self.assertEqual((status, body, headers["Content-Type"]), (200, b"", "application/vnd.oci.image.index.v1+json"))
        blob = "sha256:" + hashlib.sha256(config_blob).hexdigest()
        status, headers, body = get(origin + "/v2/ziyixi/todofy-platform/blobs/" + blob)
        self.assertEqual((status, body, headers["Content-Length"]), (200, config_blob, str(len(config_blob))))
        for path in (
            "/v2/ziyixi/todofy-newsletter/blobs/" + blob,
            "/v2/ziyixi/unknown/manifests/" + digest,
            "/v2/ziyixi/todofy-platform/manifests/latest",
            "/v2/ziyixi/todofy-platform/blobs/sha256:../../index.json",
        ):
            self.assertEqual(get(origin + path)[0], 404, path)
        self.assertEqual(pulls, {"ziyixi/todofy-platform": 1})

    def test_the_router_answers_the_real_model_client_through_the_runs_own_ca(self):
        paths = fake_router.certificates(self.base / "router", "127.0.0.1")
        router = fake_router.Router("drill-token", ["model-a", "model-b"])
        server = fake_router.serve(router, "127.0.0.1", 0, paths["certificate"], paths["key"])
        self.addCleanup(server.shutdown)
        origin = "https://127.0.0.1:" + str(server.server_address[1])
        # The default context, as Newsletter's client makes it from SSL_CERT_FILE: strict X.509 checks included.
        context = ssl.create_default_context(cafile=paths["ca"])

        def client(token: str) -> models.ModelClient:
            async def transport(call: models.HttpCall) -> models.HttpResult:
                request = urllib.request.Request(
                    origin + call.path, method=call.method, headers={"authorization": "Bearer " + token}
                )

                def send() -> models.HttpResult:
                    try:
                        with urllib.request.urlopen(request, context=context, timeout=10) as response:
                            return models.HttpResult(response.status, response.read())
                    except urllib.error.HTTPError as error:
                        with error:
                            return models.HttpResult(error.code, error.read())

                return await asyncio.to_thread(send)

            return models.ModelClient(transport)

        catalog = asyncio.run(client("drill-token").list_models())
        self.assertEqual(
            [(model.id, model.kind, model.configured) for model in catalog.models],
            [("model-a", "text", True), ("model-b", "text", True)],
        )
        with self.assertRaises(models.ModelRouterError) as refused:
            asyncio.run(client("other-token").list_models())
        self.assertEqual(refused.exception.code, "UNAUTHENTICATED")
        self.assertEqual(router.counts, {"lists": 1, "refused": 1})
        # Nothing but the run's CA vouches for it.
        with self.assertRaises(urllib.error.URLError):
            urllib.request.urlopen(origin + fake_router.PATH, context=ssl.create_default_context(), timeout=10)
        self.assertEqual((paths["key"].stat().st_mode & 0o777), 0o600)

    def test_an_error_no_check_names_reports_the_step_it_broke_and_its_type_only(self):
        self.assertEqual(clean_host.unexpected_code("inputs"), "DRILL_INPUTS_FAILED")
        self.assertEqual(len(set(clean_host.STEPS)), len(clean_host.STEPS))
        for step in clean_host.STEPS:
            self.assertRegex(clean_host.unexpected_code(step), r"^DRILL_[A-Z_]+_FAILED$")
        # A run whose inputs are missing: the first step's code and the error's type, never its message (a path).
        missing = self.base / "no-such-work"
        output = io.StringIO()
        argv = ["clean_host.py", "--work", str(missing), "--bundle", str(missing), "--agent-inputs", str(missing)]
        with (
            patch.object(sys, "argv", argv),
            patch.object(os, "geteuid", return_value=0),
            contextlib.redirect_stdout(output),
        ):
            self.assertEqual(clean_host.main(), 1)
        last = json.loads(output.getvalue().splitlines()[-1])
        failed = {"event": "clean_host_drill", "status": "failed", "code": "DRILL_INPUTS_FAILED"}
        self.assertEqual({key: last[key] for key in (*failed, "error")}, {**failed, "error": "FileNotFoundError"})
        self.assertEqual(set(last), {*failed, "error", "at"})
        self.assertNotIn("no-such-work", output.getvalue())
        with self.assertRaises(clean_host.DrillError):
            clean_host.Phases().enter("elsewhere")

    def test_the_drill_bundle_still_loads_and_only_its_cronjobs_trust_and_storage_origin_change(self):
        source = self.base / "bundle"
        prepare.prepare(ROOT, SHA, IMAGES, source)
        target = self.base / "drill-bundle"
        origin = "https://" + node_address.ADDRESS
        manifest = clean_host.patch_bundle(source, target, origin, "synthetic CA\n")
        self.assertEqual(config.load_bundle(target), manifest)
        original = config.read_json(source / "runtime.json")
        runtime = config.read_json(target / "runtime.json")
        patched = runtime["items"]

        def unchanged(items):
            return [
                item
                for item in items
                if item["kind"] != "CronJob"
                and (item["kind"], item["metadata"]["name"])
                not in {("Deployment", "newsletter"), ("Deployment", "platform-services-tunnel")}
            ]

        self.assertEqual(unchanged(patched), unchanged(original["items"]))
        mount = {"name": clean_host.CA_VOLUME, "mountPath": clean_host.CA_MOUNT, "readOnly": True}
        volume = {"name": clean_host.CA_VOLUME, "configMap": {"name": clean_host.CA_CONFIG_MAP}}
        backup = [
            item for item in patched if item["kind"] == "CronJob" and item["metadata"]["name"] == "platform-backup"
        ]
        backup_before = [
            item
            for item in original["items"]
            if item["kind"] == "CronJob" and item["metadata"]["name"] == "platform-backup"
        ]
        pairs = (
            (clean_host.newsletter_pod(original), clean_host.newsletter_pod(runtime)),
            (
                backup_before[0]["spec"]["jobTemplate"]["spec"]["template"]["spec"],
                backup[0]["spec"]["jobTemplate"]["spec"]["template"]["spec"],
            ),
        )
        for before, after in pairs:
            (container,) = after["containers"]
            self.assertIn({"name": "SSL_CERT_FILE", "value": clean_host.CA_MOUNT + "/ca.pem"}, container["env"])
            self.assertEqual(len(container["env"]), len(before["containers"][0]["env"]) + 1)
            self.assertIn(mount, container["volumeMounts"])
            self.assertIn(volume, after["volumes"])
            self.assertEqual(len(after["volumes"]), len(before.get("volumes", [])) + 1)
            # Nothing the admission policy judges changes: the pod keeps the host's namespaces closed.
            self.assertEqual(after["securityContext"], before["securityContext"])
            self.assertNotIn("hostNetwork", after)
        models_wanted = clean_host.router_models(runtime)
        self.assertEqual(len(models_wanted), 2)
        self.assertTrue(all(model for model in models_wanted))
        cronjobs = [item for item in patched if item["kind"] == "CronJob"]
        self.assertGreaterEqual(len(cronjobs), 3)
        self.assertTrue(all(item["spec"]["suspend"] is True for item in cronjobs))
        tunnels = [
            item
            for item in patched
            if item["kind"] == "Deployment" and item["metadata"]["name"] == "platform-services-tunnel"
        ]
        self.assertEqual(len(tunnels), 1)
        self.assertEqual(tunnels[0]["spec"]["replicas"], 0)
        job = cluster.restore_job({"items": patched}, "personal-cloud")
        pod = job["spec"]["template"]["spec"]
        self.assertNotIn("hostNetwork", pod)
        environment = {item["name"]: item.get("value") for item in pod["containers"][0]["env"]}
        self.assertEqual(environment["STORAGE_ORIGIN"], origin)
        self.assertEqual(environment["SSL_CERT_FILE"], clean_host.CA_MOUNT + "/ca.pem")
        self.assertEqual(environment["RESTORE_DATABASES"], "newsletter")
        self.assertRegex(origin, jobkit.ORIGIN)
        # The foundation adds the CA's ConfigMap in the namespace, last; nothing else changes.
        foundation = config.read_json(target / "foundation.json")["items"]
        self.assertEqual(foundation[:-1], config.read_json(source / "foundation.json")["items"])
        self.assertEqual(
            foundation[-1],
            {
                "apiVersion": "v1",
                "kind": "ConfigMap",
                "metadata": {"name": clean_host.CA_CONFIG_MAP, "namespace": manifest["profile"]["namespace"]},
                "data": {"ca.pem": "synthetic CA\n"},
            },
        )
        self.assertEqual(
            {
                name
                for name in manifest["files"]
                if manifest["files"][name] != config.load_bundle(source)["files"][name]
            },
            {"runtime.json", "foundation.json"},
        )
        self.assertEqual(
            json.loads(clean_host.mirrors(list(IMAGES.values()), 5055)),
            {"mirrors": {"ghcr.io": {"endpoint": ["http://127.0.0.1:5055"]}}},
        )

    def test_the_drill_bundle_s_workloads_and_install_jobs_are_admitted(self):
        """Every pod the drill runs keeps to the platform namespace's admission policy, which the install applies."""
        source = self.base / "bundle"
        prepare.prepare(ROOT, SHA, IMAGES, source)
        target = self.base / "drill-bundle"
        manifest = clean_host.patch_bundle(source, target, "https://" + node_address.ADDRESS, "synthetic CA\n")
        policy = admission.load()
        runtime = config.read_json(target / "runtime.json")["items"]
        foundation = config.read_json(target / "foundation.json")["items"]
        kinds = [item["kind"] for item in foundation]
        self.assertLess(kinds.index("ValidatingAdmissionPolicyBinding"), kinds.index("ConfigMap"))
        self.assertEqual(policy.namespace, manifest["profile"]["namespace"])
        self.assertEqual(admission.refused(policy, runtime), [])
        restore = cluster.restore_job({"items": runtime}, policy.namespace)
        self.assertEqual(admission.denials(policy, restore), [])
        pods = admission_drill.template_pods(runtime, policy.namespace)
        self.assertEqual(len(pods), len([item for item in runtime if item["kind"] in {"Deployment", "CronJob"}]))
        for pod in pods:
            self.assertEqual(admission.denials(policy, pod), [], pod["metadata"]["name"])
            self.assertLessEqual(len(pod["metadata"]["name"]), 63)

    def test_no_drill_pod_reports_to_the_profiles_fleet_host(self):
        """The admission phase starts an observer Job: its report goes to a reserved name, never to Fleet."""
        source = self.base / "bundle"
        prepare.prepare(ROOT, SHA, IMAGES, source)
        target = self.base / "drill-bundle"
        manifest = clean_host.patch_bundle(source, target, "https://" + node_address.ADDRESS, "synthetic CA\n")
        fleet_host = manifest["profile"]["fleet_host"]
        self.assertTrue(fleet_host)
        runtime = config.read_json(target / "runtime.json")["items"]
        containers = [
            container
            for pod in admission_drill.template_pods(runtime, manifest["profile"]["namespace"])
            for container in (*pod["spec"]["containers"], *pod["spec"].get("initContainers", []))
        ]
        variables = [item for container in containers for item in container.get("env", [])]
        self.assertFalse([item["name"] for item in variables if fleet_host in item.get("value", "")])
        # Nothing reads the URL the install writes into the Fleet settings Secret.
        keys = [item.get("valueFrom", {}).get("secretKeyRef", {}).get("key") for item in variables]
        self.assertNotIn("FLEET_REPORT_URL", keys)
        sources = [
            item.get("secretRef", {}).get("name") for container in containers for item in container.get("envFrom", [])
        ]
        self.assertNotIn("fleet-observer-settings", sources)
        urls = [item["value"] for item in variables if item["name"] == "FLEET_REPORT_URL"]
        self.assertEqual(urls, [clean_host.FLEET_REPORT_URL])
        self.assertRegex(urls[0], r"^https://[a-z]+\.invalid/api/internal/fleet/v1/receipt$")
        # Only the observer's own environment changes.
        original = config.read_json(source / "runtime.json")["items"]

        def observer(items):
            return [
                item for item in items if (item["kind"], item["metadata"]["name"]) == ("CronJob", "platform-observer")
            ]

        before, after = observer(original), observer(runtime)
        self.assertEqual(len(after), 1)
        for item in (*before, *after):
            for container in item["spec"]["jobTemplate"]["spec"]["template"]["spec"]["containers"]:
                container["env"] = [entry for entry in container["env"] if entry["name"] != "FLEET_REPORT_URL"]
            item["spec"].pop("suspend")
        self.assertEqual(after, before)

    def test_the_fake_storage_answers_over_https_with_the_runs_certificate(self):
        paths = fake_router.certificates(self.base / "router", "127.0.0.1")
        key = storage_key("d" * 64)
        storage_root = self.base / "storage"
        storage_root.mkdir()
        storage = fake_storage.Storage(storage_root, key)
        server = fake_storage.serve(storage, 0, (paths["certificate"], paths["key"]))
        self.addCleanup(server.shutdown)
        self.assertEqual(server.server_address[0], "0.0.0.0")
        url = "https://127.0.0.1:" + str(server.server_address[1]) + "/api/storage/v1/list"
        body = json.dumps({"prefix": "backups/", "cursor": "", "page_size": 10}).encode()
        request = urllib.request.Request(url, data=body, method="POST", headers={"authorization": "Bearer " + key})
        # The backup pod's client: the default context, from SSL_CERT_FILE alone.
        with patch.dict(os.environ, {"SSL_CERT_FILE": str(paths["ca"])}):
            context = ssl.create_default_context()
        with urllib.request.urlopen(request, context=context, timeout=10) as response:
            self.assertEqual((response.status, json.loads(response.read())["objects"]), (200, []))
        with self.assertRaises(urllib.error.URLError):
            urllib.request.urlopen(request, context=ssl.create_default_context(), timeout=10)
        self.assertEqual(storage.counts["lists"], 1)

    def test_the_admission_phase_reads_kubectl_answers_and_fails_closed(self):
        def completed(code=0, stdout=b"", stderr=b""):
            return subprocess.CompletedProcess([], code, stdout, stderr)

        denied = b"... denied request: ADMISSION_RUN_AS_NON_ROOT: every container runs with runAsNonRoot true\n"
        self.assertEqual(admission_drill.answer(completed()), "")
        self.assertEqual(admission_drill.answer(completed(1, stderr=denied)), "ADMISSION_RUN_AS_NON_ROOT")
        with self.assertRaisesRegex(admission_drill.AdmissionDrillError, "ADMISSION_DRILL_UNEXPECTED_ERROR"):
            admission_drill.answer(completed(1, stderr=b'serviceaccount "x" not found'))
        stream = (
            json.dumps({"kind": "Deployment", "metadata": {"name": "a"}})
            + "\n"
            + json.dumps({"kind": "List", "items": [{"kind": "CronJob", "metadata": {"name": "b"}}]})
        )
        self.assertEqual([item["kind"] for item in admission_drill.documents(stream)], ["Deployment", "CronJob"])
        self.assertFalse(admission_drill.started({"status": {"containerStatuses": [{"state": {"waiting": {}}}]}}))
        self.assertTrue(admission_drill.started({"status": {"containerStatuses": [{"state": {"running": {}}}]}}))
        self.assertTrue(admission_drill.started({"status": {"initContainerStatuses": [{"state": {"running": {}}}]}}))
        self.assertFalse(admission_drill.started({"status": {"phase": "Pending"}}))
        self.assertTrue(
            admission_drill.started(
                {"status": {"containerStatuses": [{"state": {"terminated": {"startedAt": "2026-12-15T00:00:00Z"}}}]}}
            )
        )
        calls = []

        def kubectl(*args, stdin=None):
            calls.append(args)
            if args[-3:] == ("get", "cronjobs", "-o") or args[-4:-1] == ("get", "cronjobs", "-o"):
                names = ("platform-backup", "platform-observer", "newsletter-daily")
                return completed(
                    stdout=json.dumps({"items": [{"metadata": {"name": name}} for name in names]}).encode()
                )
            if "pods" in args:
                pod = {"status": {"containerStatuses": [{"state": {"running": {}}}]}}
                return completed(stdout=json.dumps({"items": [pod]}).encode())
            return completed()

        self.assertEqual(
            admission_drill.cronjob_pods(kubectl, "personal-cloud"), ["newsletter-daily", "platform-observer"]
        )
        created = [call for call in calls if "create" in call]
        self.assertEqual(
            created,
            [
                (
                    "-n",
                    "personal-cloud",
                    "create",
                    "job",
                    "newsletter-daily-admission",
                    "--from=cronjob/newsletter-daily",
                ),
                (
                    "-n",
                    "personal-cloud",
                    "create",
                    "job",
                    "platform-observer-admission",
                    "--from=cronjob/platform-observer",
                ),
            ],
        )
        self.assertEqual(len([call for call in calls if "delete" in call]), 2)

        def never(*args, stdin=None):
            if "cronjobs" in args:
                return completed(
                    stdout=json.dumps(
                        {"items": [{"metadata": {"name": "platform-backup"}}, {"metadata": {"name": "x"}}]}
                    ).encode()
                )
            if "pods" in args:
                return completed(stdout=b'{"items": []}')
            return completed()

        clock = iter(range(0, 10_000, 100))
        with self.assertRaisesRegex(admission_drill.AdmissionDrillError, "ADMISSION_CRONJOB_POD_NOT_STARTED"):
            admission_drill.cronjob_pods(never, "personal-cloud", clock=lambda: next(clock), sleep=lambda _: None)

    def test_the_admission_phase_reads_every_kind_the_policy_judges_and_applies_a_later_policy_as_released(self):
        self.assertEqual(set(admission_drill.KINDS), set(admission.RESOURCES) - {"Pod"})
        self.assertEqual(admission_drill.DELIVERY_MANAGER, cluster.DELIVERY_MANAGER)
        written = admission.documents(admission.DIRECTORY)["ValidatingAdmissionPolicy"]
        calls = []

        def kubectl(*args, stdin=None, code=0):
            calls.append((args, stdin))
            if args[:2] == ("create", "--dry-run=client"):
                return subprocess.CompletedProcess(args, 0, json.dumps(written).encode(), b"")
            return subprocess.CompletedProcess(args, code, b"", b"conflict" if code else b"")

        admission_drill.delivery(kubectl)
        (read, _), (apply, body) = calls
        self.assertTrue(read[-1].endswith("/platform/k3s/admission/policy.yaml"), read)
        self.assertEqual(
            apply,
            ("apply", "--server-side", "--field-manager=personal-cloud-actions", "--dry-run=server", "-f", "-"),
        )
        # Only the host port allowlist differs from the policy as written.
        changed = {**written, "spec": {**written["spec"]}}
        changed["spec"]["variables"] = [
            {**item, "expression": "[]"} if item["name"] == "hostPorts" else item
            for item in written["spec"]["variables"]
        ]
        self.assertNotEqual(changed, written)
        self.assertEqual(json.loads(body), changed)

        def conflicted(*args, stdin=None):
            return kubectl(*args, stdin=stdin, code=0 if args[0] == "create" else 1)

        with self.assertRaisesRegex(admission_drill.AdmissionDrillError, "ADMISSION_DELIVERY_CONFLICT"):
            admission_drill.delivery(conflicted)

    def test_the_converge_case_watches_every_path_converge_may_change(self):
        bundle = self.base / "bundle"
        prepare.prepare(ROOT, SHA, IMAGES, bundle)
        flags = dict.fromkeys(("k3s", "connector", "compat", "layout", "units", "policy"), False)
        before = converge.Host(slot=None, outdated_units=frozenset(cluster.SLOT_UNITS), **flags)
        changed = converge.changed_files(bundle, before)
        # The drill's host keeps the parent of converge's directories (the upgrade control directory's).
        created = [path for path in converge.directories() if path != converge.STATE.parent]
        watched = pre_ab_host.watched()
        links = [pre_ab_host.WANTS / unit for unit in converge.CONNECTOR_UNITS]
        lock = converge.host.HOST_LOCK
        # The host agent's files and directories, which a converge installs and a failing one takes back, and the
        # links the arm (never converge) writes for its units.
        agent = [*converge_agent.AGENT_FILES, *(path for path, *_ in converge_agent.LAYOUT)]
        agent_links = [pre_ab_host.WANTS / unit for unit in pre_ab_host.AGENT_ENABLED]
        for path in (*changed, *created, converge.recover.CONVERGE_MARKER, converge.STATE, lock, *links, *agent):
            with self.subTest(path=str(path)):
                self.assertTrue(any(path == item or item in path.parents for item in watched))
        for path in agent_links:
            self.assertIn(path, watched)
        self.assertEqual(pre_ab_host.AGENT_CONTROL, converge_agent.CONTROL)
        self.assertEqual(pre_ab_host.AGENT_UNITS, converge_agent.UNITS)
        for unit in converge_agent.UNITS:
            installs = (
                "\nWantedBy=multi-user.target\n" in (ROOT / "tools/vps-bootstrap/host-agent/units" / unit).read_text()
            )
            self.assertEqual(installs, unit in pre_ab_host.AGENT_ENABLED, unit)
        # The links `systemctl enable` writes for the connector units (every one installs into multi-user.target).
        self.assertEqual(pre_ab_host.WANTS, cluster.SYSTEMD / "multi-user.target.wants")
        for name in (pre_ab_host.LEGACY, *pre_ab_host.SLOT_UNITS[:2]):
            self.assertIn("\nWantedBy=multi-user.target\n", (bundle / "units" / name).read_text())
        self.assertEqual(pre_ab_host.STATE, converge.STATE)
        self.assertEqual(pre_ab_host.UNITS, converge.CONNECTOR_UNITS)
        # The mocks read the paths converge.py writes: the active-slot marker and the single unit's file.
        self.assertEqual(pre_ab_host.BASE / "active-slot", connector_health.ACTIVE_SLOT_FILE)
        self.assertEqual(pre_ab_host.SYSTEMD / pre_ab_host.LEGACY, converge.single_unit_path())
        self.assertEqual(pre_ab_host.SLOT_UNITS, cluster.SLOT_UNITS)
        self.assertEqual((pre_ab_host.SYSTEMD, pre_ab_host.CONTROL), (cluster.SYSTEMD, cluster.UPGRADE_CONTROL))
        # The drill's single unit is the one converge.py accepts: as an install before the slots wrote it.
        self.assertEqual(pre_ab_host.COMPAT, binaries.CONNECTOR)
        self.assertEqual(
            pre_ab_host.legacy_unit(bundle),
            cluster.unit_text(bundle, pre_ab_host.LEGACY, str(binaries.CONNECTOR)),
        )

    def test_the_converge_case_fingerprint_sees_each_kind_of_change(self):
        directory = self.base / "host"
        directory.mkdir()
        (directory / "file").write_bytes(b"original")
        states = {"cloudflared-platform.service": "enabled/active"}
        paths = [directory, self.base / "absent"]

        def fingerprint():
            return pre_ab_host.fingerprint(paths, lambda unit: states.get(unit, "disabled/inactive"))

        original = fingerprint()
        self.assertEqual(fingerprint(), original)
        self.assertIsNone(original["paths"][str(self.base / "absent")])
        (directory / "link").symlink_to("/etc/systemd/system/cloudflared-platform.service")
        template = "/etc/systemd/system/cloudflared-platform@.service"
        changes = (
            lambda: (directory / "file").write_bytes(b"changed"),
            lambda: (directory / "file").chmod(0o600),
            lambda: (directory / "slots").mkdir(),
            lambda: (self.base / "absent").write_bytes(b""),
            lambda: states.update({"cloudflared-platform@a.service": "enabled/active"}),
            # A link changed to another target (`systemctl enable` and `disable` write links).
            lambda: (directory / "link").unlink() or (directory / "link").symlink_to(template),
        )
        for change in changes:
            before = fingerprint()
            change()
            self.assertNotEqual(fingerprint(), before)
        # Owner and group, as the rollback puts them back.
        stat = Path.stat

        def owned_by_another(path, *, follow_symlinks=True):
            values = list(stat(path, follow_symlinks=follow_symlinks))
            values[4] += path == directory / "file"
            return os.stat_result(values)

        before = fingerprint()
        with patch.object(Path, "stat", owned_by_another):
            self.assertNotEqual(fingerprint(), before)

    def test_the_converge_case_reads_converge_s_result_and_progress(self):
        lines = [
            '{"event": "vps_host_converge", "phase": "originals", "status": "kept"}',
            '{"event": "vps_host_converge", "phase": "connector", "status": "slot_a_healthy"}',
            "not json",
            '{"event": "vps_host_converge", "status": "rolled_back", "error_code": "CONVERGE_SLOT_READY_NOT_200"}',
        ]
        self.assertEqual(
            pre_ab_host.final(lines),
            {"event": "vps_host_converge", "status": "rolled_back", "error_code": "CONVERGE_SLOT_READY_NOT_200"},
        )
        self.assertEqual(pre_ab_host.final(lines[:3]), {})
        self.assertEqual(pre_ab_host.progress(lines), ["slot_a_healthy"])
        script = Path("/var/lib/clean-host-drill-converge/healthy.py")
        drop_in = pre_ab_host.slot_drop_in(script)
        self.assertTrue(drop_in.endswith("ExecStart=\nExecStart=/usr/bin/python3 -E -s " + str(script) + "\n"))
        # Slot a's drop-in has the template drop-in's file name, so systemd reads only it for slot a: it must set
        # Type=simple itself (the slot unit is Type=notify, and a mock never reports ready to systemd), and keep a
        # crashed mock in its auto-restart while converge.py checks it.
        self.assertEqual(clean_host.DROP_IN.name, clean_host.TEMPLATE_DROP_IN.name)
        self.assertIn("\nType=simple\n", clean_host.TEMPLATE_DROP_IN_TEXT)
        self.assertIn("\nType=simple\n", drop_in)
        self.assertIn("\nRestartSec=120\n", drop_in)
        bundle = Path("/srv/bundle")
        self.assertEqual(
            pre_ab_host.converge_argv(bundle),
            [
                "/usr/bin/python3",
                "-E",
                "-s",
                "/srv/bundle/installer/converge.py",
                "--installed-bundle",
                "/srv/bundle",
                "--bundle",
                "/srv/bundle",
            ],
        )
        self.assertEqual(
            pre_ab_host.converge_argv(bundle, "--rollback")[3:], ["/srv/bundle/installer/converge.py", "--rollback"]
        )

    def test_the_converge_case_s_mocks_fail_the_slot_health_check_where_the_drill_says(self):
        active, single = self.base / "active-slot", self.base / "cloudflared-platform.service"
        for failure in (None, *pre_ab_host.FAILURES):
            with self.subTest(failure=failure):
                single.write_text("[Unit]\n")
                active.unlink(missing_ok=True)
                process, health = self.mock_slot(pre_ab_host.mock_connector(failure, active=active, single=single))
                # Before the marker names slot a: only the mock that never gets ready fails the first check.
                self.assertEqual(health(), (False, "READY_NOT_200") if failure == "never" else (True, "OK"))
                active.write_text("a\n")
                self.assertEqual(health(), (True, "OK") if failure in {None, "retired"} else (False, "READY_NOT_200"))
                single.unlink()
                if failure == "retired":
                    # A crash, which the slot's Restart=on-failure restarts: converge.py sees it restarting.
                    self.assertEqual(process.wait(timeout=10), 1)
                else:
                    time.sleep(0.2)
                    self.assertIsNone(process.poll())

    def test_the_cut_off_run_fails_the_drill_when_its_first_health_check_never_passes(self):
        for name, code in (("silent", "import time; time.sleep(60)"), ("ended", 'print(\'{"phase": "ended"}\')')):
            argv = [sys.executable, "-c", code]
            with self.subTest(run=name):
                started = time.monotonic()
                echoed = io.StringIO()
                with (
                    patch.object(pre_ab_host, "converge_argv", lambda bundle, argv=argv: argv),
                    patch.object(pre_ab_host, "CONVERGE_TIMEOUT", 1),
                    contextlib.redirect_stdout(echoed),
                    self.assertRaisesRegex(pre_ab_host.ConvergeDrillError, "CONVERGE_DRILL_NOT_CUT_OFF"),
                ):
                    pre_ab_host.cut_off(Path("/srv/bundle"))
                self.assertLess(time.monotonic() - started, 30)
                # The run's own lines are echoed even though the drill failed there.
                self.assertEqual(echoed.getvalue(), '{"phase": "ended"}\n' if name == "ended" else "\n")

    def test_the_converge_case_reads_k3s_s_run_as_converge_py_does(self):
        # The drill runs converge.py's own reader in the bundle's installer directory; here in this checkout's, with
        # systemd's answer simulated (an argv other than converge.py's own gets none).
        invocation = "0123456789abcdef" * 2
        argv = ["/usr/bin/systemctl", "show", "--property=InvocationID", "--property=ActiveState", "k3s.service"]
        shown = f"ActiveState=active\nInvocationID={invocation}\n".encode()
        simulated = (
            "import converge, subprocess\n"
            "converge.command = lambda argv, **options: subprocess.CompletedProcess(\n"
            f"    argv, 0, {shown!r} if argv == {argv!r} else b'', b''\n"
            ")\n"
        )
        read = subprocess.run(
            [sys.executable, "-B", "-E", "-s", "-c", simulated + pre_ab_host.K3S_RUN],
            cwd=ROOT / "tools/vps-bootstrap",
            capture_output=True,
            text=True,
            timeout=60,
            check=False,
        )
        self.assertEqual((read.returncode, json.loads(read.stdout)), (0, [invocation, "active"]))
        with patch.object(pre_ab_host.subprocess, "run", return_value=read) as run:
            self.assertEqual(pre_ab_host.k3s_run(Path("/srv/bundle")), (invocation, "active"))
        self.assertEqual(run.call_args.args[0][:4], ["/usr/bin/python3", "-E", "-s", "-c"])
        self.assertEqual(run.call_args.kwargs["cwd"], Path("/srv/bundle/installer"))
        # A daemon-reload keeps the invocation and the restart replaces it; anything else fails the drill.
        first, new = (invocation, "active"), ("f" * 32, "active")
        for name, reads, code in (
            ("new", [first, first, new], None),
            ("kept_by_restart", [first, first, first], "CONVERGE_DRILL_K3S_INVOCATION_NOT_NEW"),
            ("changed_by_reload", [first, new, new], "CONVERGE_DRILL_K3S_INVOCATION_CHANGED"),
            ("none", [("", "inactive")], "CONVERGE_DRILL_K3S_RUN_UNREADABLE"),
        ):
            with (
                self.subTest(reads=name),
                patch.object(pre_ab_host, "k3s_run", side_effect=reads),
                patch.object(pre_ab_host, "systemctl", return_value=""),
                patch.object(pre_ab_host.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)),
            ):
                if code is None:
                    self.assertEqual(pre_ab_host.k3s_invocations(Path("/srv/bundle")), "new_after_restart")
                else:
                    with self.assertRaisesRegex(pre_ab_host.ConvergeDrillError, code):
                        pre_ab_host.k3s_invocations(Path("/srv/bundle"))

    def test_the_bridge_case_speaks_the_host_s_and_the_daemon_s_protocol(self):
        self.assertEqual(
            (connector_bridge.CONTROL, connector_bridge.DAEMON_UID, connector_bridge.PROTOCOL),
            (cluster.UPGRADE_CONTROL, cluster.DAEMON_UID, cluster.PROTOCOL),
        )
        self.assertEqual(connector_bridge.PROTOCOL, daemon_bridge.PROTOCOL)
        self.assertEqual(connector_bridge.BASE, binaries.CONNECTOR.parent)
        self.assertEqual(pre_ab_host.HELPER, cluster.HELPER)
        self.assertIn(connector_bridge.HELPER_UNIT, cluster.SLOT_UNITS)
        self.assertEqual(clean_host.DROP_IN.name, connector_bridge.DROP_IN.name)
        # The daemon's user is the release daemon's (the host gives it the request directory).
        manifest = (ROOT / "platform/k3s/newsletter/platform-runtime.yaml").read_text()
        self.assertEqual(manifest.count("runAsUser:"), 1)
        self.assertIn(f"\n        runAsUser: {cluster.DAEMON_UID}\n", manifest)
        value = connector_bridge.request("2027.1.1", "0" * 64)
        self.assertEqual(daemon_bridge.parse_request(connector_bridge.encode(value)), value)
        self.assertEqual(connector_bridge.encode(value), daemon_bridge.encode(value))
        # Written as the daemon writes it: its user's, 0600, one link, replaced in one rename.
        request = self.base / "request.json"
        with patch.object(connector_bridge, "REQUEST", request), patch.object(connector_bridge.os, "chown") as chown:
            connector_bridge.write(value)
        self.assertEqual(json.loads(request.read_bytes()), value)
        details = request.stat()
        self.assertEqual((details.st_mode & 0o777, details.st_nlink), (0o600, 1))
        self.assertEqual(chown.call_args.args[1:], (cluster.DAEMON_UID, cluster.DAEMON_UID))
        self.assertEqual(sorted(path.name for path in self.base.iterdir()), ["request.json"])

    def bridge_systemd(self) -> "BridgeSystemd":
        """The bundle's helper unit and its start limit, with request and status files here."""
        bundle = self.base / "bundle"
        prepare.prepare(ROOT, SHA, IMAGES, bundle)
        units = self.base / "systemd"
        units.mkdir()
        unit = (bundle / "units" / connector_bridge.HELPER_UNIT).read_bytes()
        (units / connector_bridge.HELPER_UNIT).write_bytes(unit)
        fake = BridgeSystemd(self.base / "request.json", self.base / "status.json")
        for name, value in (("SYSTEMD", units), ("REQUEST", fake.request), ("STATUS", fake.status)):
            self.enterContext(patch.object(connector_bridge, name, value))
        self.enterContext(patch.object(connector_bridge.subprocess, "run", fake.run))
        self.enterContext(patch.object(connector_bridge.os, "chown"))
        self.enterContext(patch.object(connector_bridge.time, "sleep"))
        write = connector_bridge.write

        def written(value: dict | bytes, *, owner: int = connector_bridge.DAEMON_UID) -> None:
            write(value, owner=owner)
            fake.trigger()

        self.enterContext(patch.object(connector_bridge, "write", written))
        return fake

    def test_the_bridge_case_runs_into_the_helper_s_start_limit_only_on_purpose(self):
        fake = self.bridge_systemd()
        burst = connector_bridge.start_limit_burst()
        # The unit's limit leaves room for two releases in a row, each written at most 1 + MAX_NUDGES times.
        self.assertEqual(burst, 6)
        self.assertLessEqual(2 * (1 + daemon_bridge.MAX_NUDGES), burst)
        # Every case starts the helper from a fresh count: reset-failed before its trigger.
        found = connector_bridge.answer(lambda: connector_bridge.write(connector_bridge.INVALID), lambda _: True, "X")
        self.assertEqual(found, {"code": "REQUEST_INVALID", "state": "refused"})
        self.assertEqual(fake.calls[:2], ["reset-failed", "is-active"])
        self.assertLess(fake.calls.index("reset-failed"), fake.calls.index("trigger"))
        # Case 7: `burst` starts answer, the next fails the watch, and the owner's recovery brings it back.
        fake.calls.clear()
        result = connector_bridge.start_limit()
        self.assertEqual(result, {"burst": burst, "next": "start-limit-hit", "recovered": "reset-failed"})
        self.assertEqual(fake.refused, 1)
        self.assertEqual(fake.calls.count("trigger"), burst + 2)
        self.assertEqual((fake.watch, fake.starts), ("active", 1))

    def test_the_busy_host_case_holds_what_converge_and_the_helper_hold(self):
        # The drill holds the very lock and makes the very directory the helper checks (its fixed configuration, pinned
        # by main_test.go to the same paths host.py and converge.py name).
        self.assertEqual(connector_bridge.HOST_LOCK, converge.host.HOST_LOCK)
        self.assertEqual(connector_bridge.CONVERGE_STATE, converge.STATE)
        lock, state = self.base / "host.lock", self.base / "converge"
        lock.write_bytes(b"")
        self.enterContext(patch.object(connector_bridge, "HOST_LOCK", lock))
        self.enterContext(patch.object(connector_bridge, "CONVERGE_STATE", state))
        self.enterContext(patch.object(connector_bridge, "helper_files", lambda: {"history": "unchanged"}))
        held: list[tuple[bool, bool]] = []

        def answer(trigger: Callable[[], None], done: Callable[[dict], bool], code: str) -> dict:
            # The helper meets the lock taken, or converge's directory, and answers busy; free, it answers the request.
            trigger()
            taken = not self.lock_takable(lock)
            held.append((taken, state.exists()))
            busy = {"code": "HOST_BUSY", "request_id": "", "state": "refused"}
            found = (
                busy if taken or state.exists() else {"code": "ALREADY_ACTIVE", "request_id": "r", "state": "committed"}
            )
            self.assertTrue(done(found), code)
            return found

        self.enterContext(patch.object(connector_bridge, "answer", answer))
        self.enterContext(patch.object(connector_bridge, "write", lambda value: None))
        self.enterContext(patch.object(connector_bridge, "unit_result", lambda unit: "success"))
        found = connector_bridge.host_busy({"request_id": "r"})
        self.assertEqual(found["code"], "ALREADY_ACTIVE")
        self.assertEqual(held, [(True, False), (False, True), (False, False)])
        self.assertFalse(state.exists())
        # A busy answer is a quiet refusal: a helper unit that ended `failed` (exit-code) fails the drill.
        with (
            patch.object(connector_bridge, "unit_result", lambda unit: "exit-code"),
            self.assertRaisesRegex(connector_bridge.BridgeDrillError, "BRIDGE_DRILL_BUSY_UNIT_FAILED_LOCK"),
        ):
            connector_bridge.host_busy({"request_id": "r"})
        # A busy answer that names a request, or a helper file that changed, fails the drill.
        with (
            patch.object(connector_bridge, "answer", lambda *_: {"code": "HOST_BUSY", "request_id": "r"}),
            self.assertRaisesRegex(connector_bridge.BridgeDrillError, "BRIDGE_DRILL_BUSY_ANSWER_LOCK"),
        ):
            connector_bridge.host_busy({"request_id": "r"})
        files = iter([{"history": "before"}, {"history": "after"}])
        with (
            patch.object(connector_bridge, "helper_files", lambda: next(files)),
            self.assertRaisesRegex(connector_bridge.BridgeDrillError, "BRIDGE_DRILL_BUSY_CHANGED_LOCK"),
        ):
            connector_bridge.host_busy({"request_id": "r"})
        # A directory left from elsewhere is never taken over.
        state.mkdir()
        with self.assertRaisesRegex(connector_bridge.BridgeDrillError, "BRIDGE_DRILL_CONVERGE_STATE_LEFT"):
            connector_bridge.host_busy({"request_id": "r"})

    def lock_takable(self, lock: Path) -> bool:
        descriptor = os.open(lock, os.O_RDONLY)
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return False
        finally:
            os.close(descriptor)
        return True

    def test_the_busy_converge_case_runs_converge_while_the_drill_holds_the_lock(self):
        # The code converge answers when another party holds the lock (converge.held).
        self.assertIn(f'"{connector_bridge.CONVERGE_BUSY}"', Path(converge.__file__).read_text())
        lock = self.base / "host.lock"
        lock.write_bytes(b"")
        self.enterContext(patch.object(connector_bridge, "HOST_LOCK", lock))
        refused = {"event": "vps_host_converge", "status": "refused", "error_code": "CONVERGE_HOST_BUSY"}
        taken: list[bool] = []

        def run(bundle: Path) -> tuple[dict, list[str]]:
            taken.append(not self.lock_takable(lock))
            return refused, []

        with (
            patch.object(pre_ab_host, "watched", list),
            patch.object(pre_ab_host, "fingerprint", side_effect=[{"a": 1}, {"a": 1}]),
            patch.object(pre_ab_host, "converge", side_effect=run),
        ):
            self.assertEqual(connector_bridge.converge_busy(Path("/srv/bundle")), "CONVERGE_HOST_BUSY")
        # Converge ran while the lock was held, and the drill let it go after.
        self.assertEqual(taken, [True])
        self.assertTrue(self.lock_takable(lock))
        for result, after, code in (
            ({**refused, "status": "converged"}, {"a": 1}, "BRIDGE_DRILL_CONVERGE_BUSY_NOT_REFUSED"),
            (refused, {"a": 2}, "BRIDGE_DRILL_CONVERGE_BUSY_CHANGED_THE_HOST"),
        ):
            with (
                self.subTest(code=code),
                patch.object(pre_ab_host, "watched", list),
                patch.object(pre_ab_host, "fingerprint", side_effect=[{"a": 1}, after]),
                patch.object(pre_ab_host, "converge", return_value=(result, [])),
                self.assertRaisesRegex(connector_bridge.BridgeDrillError, code),
            ):
                connector_bridge.converge_busy(Path("/srv/bundle"))
        self.assertTrue(self.lock_takable(lock))

    def test_the_older_pin_case_wants_converge_s_refusal_and_an_unchanged_host(self):
        refused = {"event": "vps_host_converge", "status": "refused", "error_code": connector_bridge.OLDER_PIN}
        self.assertEqual(converge.HISTORY_CODES["DOWNGRADE"], connector_bridge.OLDER_PIN)
        with (
            patch.object(pre_ab_host, "watched", list),
            patch.object(pre_ab_host, "fingerprint", side_effect=[{"a": 1}, {"a": 1}]),
            patch.object(pre_ab_host, "converge", return_value=(refused, [])) as run,
        ):
            self.assertEqual(connector_bridge.older_pin_refused(Path("/srv/bundle")), connector_bridge.OLDER_PIN)
        run.assert_called_once_with(Path("/srv/bundle"))
        for result, after, code in (
            ({**refused, "status": "converged"}, {"a": 1}, "BRIDGE_DRILL_CONVERGE_NOT_REFUSED"),
            (refused, {"a": 2}, "BRIDGE_DRILL_CONVERGE_CHANGED_THE_HOST"),
        ):
            with (
                self.subTest(code=code),
                patch.object(pre_ab_host, "watched", list),
                patch.object(pre_ab_host, "fingerprint", side_effect=[{"a": 1}, after]),
                patch.object(pre_ab_host, "converge", return_value=(result, [])),
                self.assertRaisesRegex(connector_bridge.BridgeDrillError, code),
            ):
                connector_bridge.older_pin_refused(Path("/srv/bundle"))

    def test_the_confirmed_case_starts_from_a_fresh_count_too(self):
        events: list[str] = []
        pending = {"request_id": "r", "state": "pending", "phase": "confirming", "nonce": "n", "root_nonce": "f" * 32}
        statuses = iter([pending, {**pending, "state": "committed", "phase": "", "root_nonce": ""}])
        with (
            patch.object(connector_bridge, "fresh", lambda: events.append("fresh")),
            patch.object(connector_bridge, "write", lambda value: events.append("write")),
            patch.object(connector_bridge, "STATUS", self.base / "status.json"),
            patch.object(connector_bridge, "status", lambda: next(statuses)),
            patch.object(connector_bridge, "is_active", lambda unit: "inactive"),
        ):
            found = connector_bridge.run({"request_id": "r", "nonce": "n", "confirm": ""}, confirm=True)
        self.assertEqual((found["state"], events), ("committed", ["fresh", "write", "write"]))

    def test_the_bridge_case_s_builds_rise_above_the_pin_and_answer_the_gate_as_chosen(self):
        pinned = json.loads((ROOT / "platform/versions.json").read_text())["cloudflared"]["version"]
        versions = connector_bridge.later_versions(pinned, 4)
        key = [tuple(map(int, item.split("."))) for item in [pinned, *versions]]
        self.assertEqual(key, sorted(set(key)))
        for version in versions:
            self.assertRegex(version, r"^20\d{2}\.\d{1,2}\.\d{1,2}$")
        _, healthy = self.mock_slot(connector_bridge.mock(versions[0], ready=200))
        self.assertEqual(healthy(), (True, "OK"))
        _, failing = self.mock_slot(connector_bridge.mock(versions[2], ready=503))
        self.assertEqual(failing(), (False, "READY_NOT_200"))
        self.assertNotEqual(
            connector_bridge.mock(versions[0], ready=200), connector_bridge.mock(versions[1], ready=200)
        )

    def mock_slot(self, script: bytes) -> tuple[subprocess.Popen, Callable[[], tuple[bool, str]]]:
        """A mock connector run as slot `a` would run it, and the upgrade helper's health check against it."""
        path = self.base / "mock.py"
        path.write_bytes(script)
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        environment = {**os.environ, "METRICS_ADDR": "127.0.0.1:" + str(port)}
        process = subprocess.Popen([sys.executable, "-E", "-s", str(path)], env=environment)
        self.addCleanup(process.wait, timeout=10)
        self.addCleanup(process.kill)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            with socket.socket() as client:
                if client.connect_ex(("127.0.0.1", port)) == 0:
                    break
            time.sleep(0.05)

        def http_get(url):
            status, _, body = get(url.replace(":2001/", ":" + str(port) + "/"))
            return status, body.decode()

        def health() -> tuple[bool, str]:
            return connector_health.wait_slot_healthy("a", timeout=0.3, poll_interval=0.1, http_get_fn=http_get)

        return process, health

    def test_prepared_inputs_are_private_synthetic_and_accepted_by_the_installer(self):
        layouts = {}
        for name in ("newsletter", "platform"):
            layout(self.base / name, {}, json.dumps({"mediaType": registry.OCI_MANIFEST, "name": name}).encode())
            layouts[name] = self.base / name
        work = self.base / "work"
        expected = prepare_drill.prepare(work, layouts["newsletter"], layouts["platform"], ROOT)
        for name in ("credentials.json", "storage.key"):
            self.assertEqual((work / name).stat().st_mode & 0o777, 0o600, name)
        private = config.credentials(work / "credentials.json", prepare.allowed_keys(ROOT))
        self.assertEqual((work / "storage.key").read_text(), storage_key(private["fleet_key"]))
        urls = [value for value in private["newsletter_env"].values() if value.startswith("https://")]
        self.assertEqual(len(urls), 2)
        router = private["newsletter_env"]["NEWSLETTER_MODEL_ROUTER_URL"]
        self.assertEqual(clean_host.router_origin(router), (node_address.ADDRESS, 8443))
        self.assertTrue(all(url.endswith(".invalid") for url in urls if url != router))
        images = json.loads((work / "images.json").read_text())
        self.assertEqual(images["platform"]["repository"], "ghcr.io/ziyixi/todofy-platform")
        self.assertEqual(
            images["platform"]["reference"],
            "ghcr.io/ziyixi/todofy-platform@" + registry.layout_digest(layouts["platform"]),
        )
        self.assertEqual(json.loads((work / "expected.json").read_text()), expected)
        with self.assertRaisesRegex(ValueError, "work_not_empty"):
            prepare_drill.prepare(work, layouts["newsletter"], layouts["platform"], ROOT)
        second = self.base / "second"
        prepare_drill.prepare(second, layouts["newsletter"], layouts["platform"], ROOT)
        self.assertNotEqual((second / "storage.key").read_text(), (work / "storage.key").read_text())


class FailureReportTests(unittest.TestCase):
    def test_an_input_or_host_error_names_its_class_and_frames_but_not_its_message(self) -> None:
        def read_input() -> None:
            raise KeyError("a-secret-looking-value")

        try:
            read_input()
        except KeyError as error:
            report = clean_host.where(error)
        self.assertEqual(report["error"], "KeyError")
        self.assertTrue(report["at"][-1].startswith("test_drill.py:"))
        self.assertTrue(report["at"][-1].endswith(":read_input"))
        self.assertNotIn("a-secret-looking-value", json.dumps(report))


if __name__ == "__main__":
    unittest.main()
