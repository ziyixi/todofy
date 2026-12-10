"""The clean-host drill's parts, offline: its fakes speak the real backup clients' protocol, its bundle copy still
loads, and its synthetic inputs pass the installer's own checks. The drill itself runs only on a disposable machine."""

import datetime as dt
import gzip
import hashlib
import json
import sqlite3
import sys
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).absolute().parents[4]
sys.path.insert(0, str(ROOT / "tools/vps-bootstrap"))
sys.path.insert(0, str(ROOT / "tools/vps-bootstrap/drill"))
sys.path.insert(0, str(ROOT / "platform/src"))

import clean_host
import cluster
import fake_storage
import prepare
import prepare_drill
import registry
import rows
from personal_cloud.backup.export import BackupError, PartStore, run_export
from personal_cloud.backup.recovery import StorageReader, recover
from personal_cloud.backup.upload import UploadStore, storage_key

import config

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
        manifest = run_export({"newsletter": database}, PartStore(self.base / "parts"), started=NOW, work=self.base / "work")
        (table,) = [table for table in manifest["tables"] if table["table"] == rows.TABLE]
        decoded = []
        for part in table["parts"]:
            decoded.extend(json.loads(line) for line in gzip.decompress((self.base / "parts" / part["key"]).read_bytes()).splitlines())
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
        listed = sorted({key.split("/")[1] for key in fake_storage.Storage(storage_root, "k").keys()})
        self.assertEqual(listed, ["2026-12-08T080000Z", "2026-12-09T080000Z", "2026-12-10T070000Z"])
        key = storage_key("d" * 64)
        storage = fake_storage.Storage(storage_root, key)
        origin = self.serve_storage(storage)
        target = self.base / "disk" / "newsletter.sqlite3"
        target.parent.mkdir()
        (self.base / "restore-work").mkdir()
        result = recover({"newsletter": target}, lambda: StorageReader(origin, key), self.base / "restore-work")
        self.assertEqual(result["outcome"], "restored")
        self.assertEqual(result["backup"], expected["backup"])
        found = rows.database_rows(target)
        self.assertEqual((len(found), rows.digest(found)), (expected["rows"], expected["digest"]))
        self.assertEqual(recover({"newsletter": target}, lambda: StorageReader(origin, key), self.base)["outcome"], "current")
        with self.assertRaisesRegex(BackupError, "list_refused"):
            StorageReader(origin, "sto_" + "x" * 43).keys("backups/")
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
        manifest = json.dumps({"mediaType": registry.OCI_MANIFEST, "config": {"digest": "sha256:" + hashlib.sha256(config_blob).hexdigest()}}).encode()
        digest = layout(self.base / "platform", {"config": config_blob}, manifest)
        other = layout(self.base / "newsletter", {}, b'{"mediaType":"application/vnd.oci.image.index.v1+json"}')
        self.assertEqual(registry.layout_digest(self.base / "platform"), digest)
        pulls = {}
        layouts = registry.Layouts({"ziyixi/todofy-platform": self.base / "platform", "ziyixi/todofy-newsletter": self.base / "newsletter"})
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

    def test_the_drill_bundle_still_loads_and_only_its_cronjobs_change(self):
        source = self.base / "bundle"
        prepare.prepare(ROOT, SHA, IMAGES, source)
        target = self.base / "drill-bundle"
        manifest = clean_host.patch_bundle(source, target, 8790)
        self.assertEqual(config.load_bundle(target), manifest)
        original = config.read_json(source / "runtime.json")["items"]
        patched = config.read_json(target / "runtime.json")["items"]
        self.assertEqual(
            [item for item in patched if item["kind"] != "CronJob"],
            [item for item in original if item["kind"] != "CronJob"],
        )
        cronjobs = [item for item in patched if item["kind"] == "CronJob"]
        self.assertGreaterEqual(len(cronjobs), 3)
        self.assertTrue(all(item["spec"]["suspend"] is True for item in cronjobs))
        job = cluster.restore_job({"items": patched}, "personal-cloud")
        pod = job["spec"]["template"]["spec"]
        self.assertTrue(pod["hostNetwork"])
        environment = {item["name"]: item.get("value") for item in pod["containers"][0]["env"]}
        self.assertEqual(environment["STORAGE_ORIGIN"], "http://127.0.0.1:8790")
        self.assertEqual(environment["RESTORE_DATABASES"], "newsletter")
        self.assertEqual(
            json.loads(clean_host.mirrors(list(IMAGES.values()), 5055)),
            {"mirrors": {"ghcr.io": {"endpoint": ["http://127.0.0.1:5055"]}}},
        )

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
        self.assertTrue(all(url.endswith(".invalid") for url in urls))
        images = json.loads((work / "images.json").read_text())
        self.assertEqual(images["platform"]["repository"], "ghcr.io/ziyixi/todofy-platform")
        self.assertEqual(
            images["platform"]["reference"], "ghcr.io/ziyixi/todofy-platform@" + registry.layout_digest(layouts["platform"])
        )
        self.assertEqual(json.loads((work / "expected.json").read_text()), expected)
        with self.assertRaisesRegex(ValueError, "work_not_empty"):
            prepare_drill.prepare(work, layouts["newsletter"], layouts["platform"], ROOT)
        second = self.base / "second"
        prepare_drill.prepare(second, layouts["newsletter"], layouts["platform"], ROOT)
        self.assertNotEqual((second / "storage.key").read_text(), (work / "storage.key").read_text())


if __name__ == "__main__":
    unittest.main()
