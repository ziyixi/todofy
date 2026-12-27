"""The clean-host drill's parts, offline: its fakes speak the real backup and Router clients' protocols, its bundle copy
still loads, and its synthetic inputs pass the installer's own checks. The drill itself runs only on a disposable
machine."""

import asyncio
import contextlib
import errno
import gzip
import hashlib
import io
import json
import os
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).absolute().parents[4] / "tools/vps-bootstrap"))
sys.path.insert(0, str(Path(__file__).absolute().parents[4] / "tools/vps-bootstrap/drill"))
sys.path.insert(0, str(Path(__file__).absolute().parents[4] / "packages/py-jobkit/src"))
sys.path.insert(0, str(Path(__file__).absolute().parents[4] / "platform/checks"))

import admission
import admission_drill
import clean_host
import cluster
import fake_router
import fake_storage
import flux_drill
import jobkit
import model_router_client as models
import newsletter_settings
import node_address
import prepare
import prepare_drill
import registry
import rows
import services_drill
import verdict
from jobkit import JobError, StorageObjects, storage_key

import config

ROOT = Path(__file__).absolute().parents[4]

SHA = "a" * 40
IMAGES = {
    "newsletter": "ghcr.io/ziyixi/todofy-newsletter@sha256:" + "b" * 64,
    "platform": "ghcr.io/ziyixi/todofy-platform@sha256:" + "c" * 64,
}
REPORT_KEY = "d" * 64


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


class DrillTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        """One bundle for all of them, since rendering it takes most of a second: no test writes to it."""
        temporary = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temporary.cleanup)
        cls.bundle = Path(temporary.name).resolve() / "bundle"
        prepare.prepare(ROOT, SHA, IMAGES, cls.bundle)
        cls.settings = Path(temporary.name).resolve() / "settings"
        (cls.settings / "policy").mkdir(parents=True)
        (cls.settings / "models.yaml").write_text("synthetic: true\n")
        (cls.settings / "policy/rules.md").write_text("Synthetic rules\n")

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name).resolve()

    def serve_storage(self):
        """A new fake Storage, its key and its origin."""
        root = self.base / "storage"
        root.mkdir()
        storage = fake_storage.Storage(root, storage_key(REPORT_KEY, prepare_drill.STORAGE_INFO))
        server = fake_storage.serve(storage)
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return storage, "http://127.0.0.1:" + str(server.server_address[1])

    def drill_database(self, count):
        database = self.base / "newsletter.sqlite3"
        connection = sqlite3.connect(database)
        with connection:
            connection.execute(rows.SCHEMA)
            connection.executemany(f"INSERT INTO {rows.TABLE} VALUES (?, ?, ?, ?)", rows.synthetic(count, b"seed"))
        connection.close()
        return database

    def test_drill_rows_digest_the_same_from_a_database_and_from_its_backup_parts(self):
        self.assertEqual(rows.synthetic(30, b"seed"), rows.synthetic(30, b"seed"))
        self.assertNotEqual(rows.synthetic(30, b"seed"), rows.synthetic(30, b"other"))
        database = self.drill_database(30)
        storage, origin = self.serve_storage()
        manifest = json.loads(
            storage.read(prepare_drill.back_up(storage, REPORT_KEY, origin, {"newsletter": database}))
        )
        (table,) = [table for table in manifest["tables"] if table["table"] == rows.TABLE]
        decoded = []
        for part in table["parts"]:
            decoded.extend(json.loads(line) for line in gzip.decompress(storage.read(part["key"])).splitlines())
        from_database = rows.database_rows(database)
        self.assertEqual(len(from_database), 30)
        self.assertEqual(rows.digest(decoded), rows.digest(from_database))
        self.assertIn(None, [row[4] for row in from_database])
        self.assertIn({"blob"}, [set(row[4]) for row in from_database if row[4] is not None])

    def test_the_restore_reads_the_newest_complete_backup_from_the_fake_storage(self):
        storage, origin = self.serve_storage()
        expected = prepare_drill.backups(self.base, storage, REPORT_KEY)
        listed = sorted({key.split("/")[1] for key in storage.object_keys()})
        self.assertEqual((len(listed), listed[1]), (3, expected["backup"]))
        target = self.base / "disk" / "newsletter.sqlite3"
        target.parent.mkdir()

        def restore():
            done = prepare_drill.platform(
                ["restore"], REPORT_KEY, origin, {"newsletter": target}, RESTORE_DATABASES="newsletter"
            )
            self.assertEqual(done.returncode, 0, done.stderr)
            return json.loads(done.stdout.splitlines()[-1])

        result = restore()
        self.assertEqual((result["outcome"], result["backup"]), ("restored", expected["backup"]))
        found = rows.database_rows(target)
        self.assertEqual((len(found), rows.digest(found)), (expected["rows"], expected["digest"]))
        self.assertEqual(restore()["outcome"], "current")
        with self.assertRaisesRegex(JobError, "list_refused"):
            StorageObjects(origin, "sto_" + "x" * 43).keys("backups/")
        self.assertGreater(storage.counts["refused"], 0)

    def test_the_backup_job_writes_through_the_fake_storage_create_only(self):
        storage, origin = self.serve_storage()
        manifest = prepare_drill.back_up(storage, REPORT_KEY, origin, {"newsletter": self.drill_database(50)})
        self.assertEqual(clean_host.manifests(storage), {manifest})
        self.assertEqual(len(storage.object_keys()), 2)
        # The same bytes again are the same object; other bytes under a held key, or another key, are refused.
        (part,) = [key for key in storage.object_keys() if key != manifest]
        again = StorageObjects(origin, storage.key, sleep=lambda _: None)
        again.put(part, storage.read(part))
        again.flush()
        self.assertEqual(again.objects, 1)
        for bearer, data in ((storage.key, b"other bytes"), ("sto_wrong", storage.read(part))):
            refused = StorageObjects(origin, bearer, sleep=lambda _: None)
            refused.put(part, data)
            with self.assertRaisesRegex(JobError, "upload_refused"):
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
            {
                "ziyixi/todofy-platform": [self.base / "second", self.base / "platform"],
                "ziyixi/todofy-newsletter": [self.base / "newsletter"],
            }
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
        argv = ["clean_host.py", "--work", str(missing), "--bundle", str(missing)]
        with (
            patch.object(sys, "argv", argv),
            patch.object(os, "geteuid", return_value=0),
            contextlib.redirect_stdout(output),
        ):
            self.assertEqual(clean_host.main(), 1)
        last = json.loads(output.getvalue().splitlines()[-1])
        failed = {"event": "clean_host_drill", "status": "failed", "code": "DRILL_INPUTS_FAILED"}
        named = {**failed, "error": "FileNotFoundError", "errno": "ENOENT"}
        self.assertEqual({key: last[key] for key in named}, named)
        self.assertEqual(set(last), {*named, "at"})
        self.assertNotIn("no-such-work", output.getvalue())
        with self.assertRaises(clean_host.DrillError):
            clean_host.Phases().enter("elsewhere")

    def test_a_check_refuses_the_commit_and_a_failed_install_or_a_broken_run_does_not_judge_it(self):
        for step, error, code in (
            ("services", clean_host.services_drill.ServicesDrillError("SERVICE_ENDS_AT_ITS_START"), verdict.REFUSED),
            ("flux", clean_host.flux_drill.FluxDrillError("FLUX_RELEASE_REFUSED"), verdict.REFUSED),
            ("restored_rows", clean_host.DrillError("RESTORED_ROWS_MISMATCH"), verdict.REFUSED),
            ("restored", clean_host.DrillError("STATE_NOT_RESTORED"), verdict.REFUSED),
            ("install", clean_host.DrillError("INSTALL_FAILED"), 1),
            ("services", OSError("a broken runner"), 1),
        ):

            def broken(_work, _bundle, phases, step=step, error=error):
                phases.enter(step)
                raise error

            with (
                self.subTest(step=step, error=type(error).__name__),
                patch.object(sys, "argv", ["clean_host.py", "--work", "w", "--bundle", "b"]),
                patch.object(clean_host, "drill", broken),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                self.assertEqual(clean_host.main(), code)

    def test_the_verdict_is_the_programs_exit_code_and_only_a_broken_run_waits_for_another_try(self):
        output = self.base / "output"

        def called(*arguments, **environment):
            output.write_text("")
            with (
                patch.object(sys, "argv", ["verdict.py", *arguments]),
                patch.dict(os.environ, environment),
                contextlib.redirect_stdout(io.StringIO()) as printed,
            ):
                code = verdict.main()
            return code, output.read_text(), printed.getvalue().split("::")[1:2]

        for code, answer in ((0, "passed"), (verdict.REFUSED, "refused"), (1, "broken"), (2, "broken")):
            with self.subTest(code=code):
                program = [sys.executable, "-E", "-s", "-c", f"raise SystemExit({code})"]
                ran = called("run", "--github-output", str(output), "--", *program)
                self.assertEqual(ran, (code, f"answer={answer}\n", []))
        for answer, again, code, said, line in (
            ("passed", "true", 0, "passed", []),
            ("refused", "true", 1, "refused", ["error"]),
            ("refused", "false", 1, "refused", ["error"]),
            ("broken", "true", 0, "broken", ["warning"]),
            ("broken", "false", 1, "broken", ["error"]),
            # A step before the program failed, so the program never answered.
            ("", "true", 0, "broken", ["warning"]),
            ("", "false", 1, "broken", ["error"]),
        ):
            with self.subTest(answer=answer, again=again):
                ran = called("say", "--github-output", str(output), ANSWER=answer, ANOTHER_TRY=again)
                self.assertEqual(ran, (code, f"verdict={said}\n", line))

    def test_the_host_hands_the_storage_port_of_the_node_address_alone_to_the_stand_in(self):
        rules = [" ".join(rule) for rule in clean_host.storage_redirect("10.0.0.7")]
        sent = "-d 10.0.0.7/32 -p tcp --dport 443 -j REDIRECT --to-ports 9443"
        nat = "/usr/sbin/iptables -w 5 -t nat -I "
        self.assertEqual(rules, [nat + "PREROUTING " + sent, nat + "OUTPUT " + sent])

    def test_a_port_already_taken_names_the_programs_that_listen(self):
        lines = (
            'LISTEN 0 511 0.0.0.0:443 0.0.0.0:* users:(("some-server",pid=7,fd=6))\n'
            'LISTEN 0 4096 [::]:22 [::]:* users:(("sshd",pid=5,fd=4),("systemd",pid=1,fd=9))\n'
            "LISTEN 0 4096 127.0.0.1:53 0.0.0.0:*\n"
        )
        answer = subprocess.CompletedProcess([], 0, lines, "")
        with patch.object(clean_host.subprocess, "run", return_value=answer):
            taken = clean_host.where(OSError(errno.EADDRINUSE, "in use"))
            refused = clean_host.where(PermissionError(errno.EACCES, "refused"))
        self.assertEqual(taken["errno"], "EADDRINUSE")
        self.assertEqual(taken["listeners"], ["22 sshd", "443 some-server", "53 ?"])
        self.assertEqual((refused["errno"], "listeners" in refused), ("EACCES", False))
        with patch.object(clean_host.subprocess, "run", side_effect=FileNotFoundError):
            self.assertEqual(clean_host.listeners(), [])

    def test_the_drill_bundle_still_loads_and_only_its_cronjobs_trust_and_storage_origin_change(self):
        target = self.base / "drill-bundle"
        origin = "https://" + node_address.ADDRESS
        manifest = clean_host.patch_bundle(self.bundle, target, origin, "synthetic CA\n", self.settings)
        self.assertEqual(config.load_bundle(target), manifest)
        original = config.read_json(self.bundle / "runtime.json")
        runtime = config.read_json(target / "runtime.json")
        patched = runtime["items"]

        def unchanged(items):
            return [
                item
                for item in items
                if item["kind"] != "CronJob"
                and (item["kind"], item["metadata"]["name"])
                not in {
                    ("Deployment", "newsletter"),
                    ("Deployment", "newsletter-config-sync"),
                    ("Deployment", "platform-services-tunnel"),
                }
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
        # Newsletter's Router and Todofy are those of its synthetic settings, never production's.
        asked = {item["name"] for item in pairs[0][0]["containers"][0]["env"]}
        self.assertLessEqual(clean_host.NEWSLETTER_ASKS, asked)
        self.assertLessEqual(clean_host.NEWSLETTER_ASKS, set(prepare_drill.credentials()["newsletter_env"]))
        for (before, after), dropped in zip(pairs, (clean_host.NEWSLETTER_ASKS, set()), strict=True):
            (container,) = after["containers"]
            self.assertFalse(dropped & {item["name"] for item in container["env"]})
            self.assertIn({"name": "SSL_CERT_FILE", "value": clean_host.CA_MOUNT + "/ca.pem"}, container["env"])
            self.assertEqual(len(container["env"]), len(before["containers"][0]["env"]) + 1 - len(dropped))
            self.assertIn(mount, container["volumeMounts"])
            self.assertIn(volume, after["volumes"])
            self.assertEqual(len(after["volumes"]), len(before.get("volumes", [])) + 1)
            # Nothing the admission policy judges changes: the pod keeps the host's namespaces closed.
            self.assertEqual(after["securityContext"], before["securityContext"])
            self.assertNotIn("hostNetwork", after)
        # Whatever model Newsletter's content configuration names, the Router stand-in must list it.
        self.assertIn("gpt-6.2-sol", clean_host.router_models())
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
        # The foundation adds the drill's two ConfigMaps in the namespace, last; nothing else changes.
        foundation = config.read_json(target / "foundation.json")["items"]
        self.assertEqual(foundation[:-2], config.read_json(self.bundle / "foundation.json")["items"])
        self.assertEqual(foundation[-1]["metadata"]["name"], newsletter_settings.CONFIG_MAP)
        self.assertEqual(
            foundation[-2],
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
                if manifest["files"][name] != config.load_bundle(self.bundle)["files"][name]
            },
            {"runtime.json", "foundation.json", "flux-releases.json"},
        )
        releases = config.read_json(target / "flux-releases.json")["items"]
        self.assertTrue(all(item["spec"].pop("suspend") for item in releases))
        self.assertEqual(releases, config.read_json(self.bundle / "flux-releases.json")["items"])
        self.assertEqual(
            {item["metadata"]["name"] for item in releases if item["kind"] == "Kustomization"},
            set(flux_drill.RELEASES),
        )
        self.assertEqual(
            json.loads(clean_host.mirrors(list(IMAGES.values()), 5055)),
            {"mirrors": {"ghcr.io": {"endpoint": ["http://127.0.0.1:5055"]}}},
        )

    def test_newsletter_s_settings_are_the_commit_s_and_in_place_before_the_pod_would_ask_github(self):
        target = self.base / "drill-bundle"
        clean_host.patch_bundle(self.bundle, target, "https://" + node_address.ADDRESS, "synthetic CA\n", self.settings)

        def pod(bundle: Path) -> dict:
            (found,) = (
                item["spec"]["template"]["spec"]
                for item in config.read_json(bundle / "runtime.json")["items"]
                if (item["kind"], item["metadata"]["name"]) == ("Deployment", newsletter_settings.DEPLOYMENT)
            )
            return found

        before, after = pod(self.bundle), pod(target)
        first, *own = after.pop("initContainers")
        self.assertEqual(own, before.pop("initContainers"))
        self.assertEqual(first["args"], [newsletter_settings.MOUNT + "/" + newsletter_settings.FILE])
        # The image, user, limits and volume are those of the container it runs before.
        added = {"name", "command", "args", "volumeMounts"}
        self.assertEqual(
            {name: value for name, value in first.items() if name not in added},
            {name: value for name, value in own[0].items() if name not in added},
        )
        mount = {"name": newsletter_settings.CONFIG_MAP, "mountPath": newsletter_settings.MOUNT, "readOnly": True}
        self.assertEqual(first["volumeMounts"], [*own[0]["volumeMounts"], mount])
        volume = {"name": newsletter_settings.CONFIG_MAP, "configMap": {"name": newsletter_settings.CONFIG_MAP}}
        self.assertEqual(after.pop("volumes"), [*before.pop("volumes"), volume])
        self.assertEqual(after, before)
        given = config.read_json(target / "foundation.json")["items"][-1]["data"][newsletter_settings.FILE]
        self.assertEqual(
            json.loads(given),
            {"revision": SHA, "files": {"models.yaml": "synthetic: true\n", "policy/rules.md": "Synthetic rules\n"}},
        )

    def test_the_drill_bundle_s_workloads_and_install_jobs_are_admitted(self):
        """Every pod the drill runs keeps to the platform namespace's admission policy, which the install applies."""
        target = self.base / "drill-bundle"
        origin = "https://" + node_address.ADDRESS
        manifest = clean_host.patch_bundle(self.bundle, target, origin, "synthetic CA\n", self.settings)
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
        target = self.base / "drill-bundle"
        origin = "https://" + node_address.ADDRESS
        manifest = clean_host.patch_bundle(self.bundle, target, origin, "synthetic CA\n", self.settings)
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
        self.assertFalse(clean_host.NEWSLETTER_ASKS & {item["name"] for item in variables})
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
        original = config.read_json(self.bundle / "runtime.json")["items"]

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
        key = storage_key(REPORT_KEY, prepare_drill.STORAGE_INFO)
        storage_root = self.base / "storage"
        storage_root.mkdir()
        storage = fake_storage.Storage(storage_root, key)
        server = fake_storage.serve(storage, tls=(paths["certificate"], paths["key"]))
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
        # Only the allowlist of claims differs from the policy as written.
        changed = {**written, "spec": {**written["spec"]}}
        changed["spec"]["variables"] = [
            {**item, "expression": "[]"} if item["name"] == "claims" else item for item in written["spec"]["variables"]
        ]
        self.assertNotEqual(changed, written)
        self.assertEqual(json.loads(body), changed)

        def conflicted(*args, stdin=None):
            return kubectl(*args, stdin=stdin, code=0 if args[0] == "create" else 1)

        with self.assertRaisesRegex(admission_drill.AdmissionDrillError, "ADMISSION_DELIVERY_CONFLICT"):
            admission_drill.delivery(conflicted)

    def test_the_flux_phase_applies_each_release_as_its_own_identity(self):
        applied = []

        def kubectl(*args, refuse=""):
            if "get" in args:
                items = [
                    {"kind": "Deployment", "metadata": {"name": name}, "status": {"availableReplicas": 1}}
                    for name in ("source-controller", "kustomize-controller")
                ] + [
                    {
                        "kind": "Kustomization",
                        "metadata": {"name": name},
                        "spec": {"suspend": True, "serviceAccountName": "identity-" + name},
                    }
                    for name in flux_drill.RELEASES
                ]
                return subprocess.CompletedProcess(args, 0, json.dumps({"items": items}).encode(), b"")
            identity = args[5].rsplit(":", 1)[1]
            directory = Path(args[-1])
            self.assertTrue((directory / "kustomization.yaml").is_file(), str(directory))
            if identity == "identity-settings-newsletter":
                self.assertTrue((directory / "bundle.json").is_file(), str(directory))
            applied.append((identity, str(directory)))
            refused = args[-1].endswith("/" + refuse) if refuse else False
            return subprocess.CompletedProcess(args, int(refused), b"", b"forbidden" if refused else b"")

        self.assertEqual(flux_drill.run(kubectl), {"controllers": 2, "releases": len(flux_drill.RELEASES)})
        self.assertEqual(
            [identity for identity, _ in applied], ["identity-" + name for name in sorted(flux_drill.RELEASES)]
        )
        for (identity, directory), (name, expected_rel) in zip(
            applied, sorted(flux_drill.RELEASES.items()), strict=True
        ):
            if name not in flux_drill.SETTINGS_RELEASES:
                self.assertEqual(directory, str(ROOT / expected_rel), identity)
        with (
            contextlib.redirect_stdout(io.StringIO()),
            self.assertRaisesRegex(flux_drill.FluxDrillError, "FLUX_RELEASE_REFUSED"),
        ):
            flux_drill.run(lambda *args: kubectl(*args, refuse="newsletter"))

    def test_prepared_inputs_are_private_synthetic_and_accepted_by_the_installer(self):
        layouts = {}
        for name in services_drill.admission_drill.KUSTOMIZATIONS:
            layout(self.base / name, {}, json.dumps({"mediaType": registry.OCI_MANIFEST, "name": name}).encode())
            layouts[name] = self.base / name
        work = self.base / "work"
        expected = prepare_drill.prepare(work, layouts, ROOT)
        for name in ("credentials.json", "storage.key"):
            self.assertEqual((work / name).stat().st_mode & 0o777, 0o600, name)
        private = config.credentials(work / "credentials.json", prepare.allowed_keys(ROOT))
        self.assertEqual(
            (work / "storage.key").read_text(), storage_key(private["fleet_key"], prepare_drill.STORAGE_INFO)
        )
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
        # The shelf's converter keeps its images in the platform's package.
        self.assertEqual(images["books-convert"]["repository"], images["platform"]["repository"])
        self.assertNotEqual(images["books-convert"]["reference"], images["platform"]["reference"])
        self.assertEqual(images["codex-gateway"]["repository"], "ghcr.io/ziyixi/todofy-codex-gateway")
        self.assertEqual(json.loads((work / "expected.json").read_text()), expected)
        with self.assertRaisesRegex(ValueError, "work_not_empty"):
            prepare_drill.prepare(work, layouts, ROOT)
        second = self.base / "second"
        prepare_drill.prepare(second, layouts, ROOT)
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
