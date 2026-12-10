"""The upload batches and the job, against a synthetic Storage that records requests: the derived key, Dropbox
content hashes, batch bounds with the manifest last and alone, bounded retries, and fixed failure codes. Synthetic
rows and keys only; no network."""

import datetime as dt
import io
import json
import sqlite3
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

import jobkit
from personal_cloud.backup import job, upload
from personal_cloud.backup.export import BackupError

ORIGIN = "https://storage.example.test"
REPORT = "0f" * 32
STARTED = dt.datetime(2026, 12, 9, 10, 40, tzinfo=dt.UTC)


class Storage:
    """Answers batches from a script of statuses (200 once the script is used up) and keeps what each carried."""

    def __init__(self, statuses=()):
        self.statuses = list(statuses)
        self.batches = []
        self.headers = []

    def __call__(self, request, *, timeout, limit):
        status = self.statuses.pop(0) if self.statuses else 200
        self.headers.append(
            {name.lower(): value for name, value in request.header_items()}
        )
        if status == 200:
            manifest = json.loads(request.get_header("X-storage-batch"))
            body = request.data
            objects, offset = {}, 0
            for entry in manifest["objects"]:
                data = body[offset : offset + entry["size_bytes"]]
                assert jobkit.content_hash(data) == entry["content_hash"]
                objects[entry["key"]] = data
                offset += entry["size_bytes"]
            assert (
                offset == len(body)
                and jobkit.content_hash(body) == manifest["content_hash"]
            )
            self.batches.append(objects)
        return jobkit.Response(status, {"retry-after": "1"} if status == 429 else {})


class UploadTests(unittest.TestCase):
    def test_the_key_is_the_one_the_storage_deploy_derives(self):
        # The same synthetic input through storage/deploy/deploy-vars.mjs vpsBackupKey.
        self.assertEqual(
            upload.storage_key(REPORT),
            "sto_2sqMF9Gj6Dwwk2_2NmsydMjRHn42_zEqPtXwd23wqrw",
        )
        for invalid in ("", "0f" * 31, "zz" * 32):
            with self.assertRaisesRegex(BackupError, "^report_key_invalid$"):
                upload.storage_key(invalid)

    def test_batches_are_bounded_and_the_manifest_goes_last_alone(self):
        storage = Storage()
        store = upload.UploadStore(
            ORIGIN, upload.storage_key(REPORT), transport=storage, sleep=lambda _: None
        )
        for index in range(40):
            store.put(
                f"backups/2026-12-09T104000Z/db/t/{index:05d}.ndjson.gz",
                b"part %d" % index,
            )
        store.put(
            "backups/2026-12-09T104000Z/big",
            b"x" * (upload.UploadStore.BATCH_BYTES - 10),
        )
        store.put("backups/2026-12-09T104000Z/manifest.json", b"{}")
        self.assertEqual([len(batch) for batch in storage.batches], [32, 8, 1, 1])
        self.assertEqual(
            list(storage.batches[-1]), ["backups/2026-12-09T104000Z/manifest.json"]
        )
        self.assertEqual((store.objects, store.batches), (42, 4))
        sent = storage.headers[0]
        self.assertEqual(sent["authorization"], "Bearer " + upload.storage_key(REPORT))
        self.assertEqual(sent["user-agent"], jobkit.USER_AGENT)
        self.assertEqual(sent["content-type"], "application/octet-stream")

    def test_retryable_answers_send_the_same_batch_again_a_bounded_number_of_times(
        self,
    ):
        storage = Storage([503, 429, 0])
        slept = []
        store = upload.UploadStore(
            ORIGIN, "sto_" + "k" * 43, transport=storage, sleep=slept.append
        )
        store.put("backups/2026-12-09T104000Z/manifest.json", b"{}")
        self.assertEqual((len(storage.batches), slept), (1, [4, 1, 16]))
        refused = upload.UploadStore(
            ORIGIN,
            "sto_" + "k" * 43,
            transport=Storage([503] * 4),
            sleep=lambda _: None,
        )
        with self.assertRaisesRegex(BackupError, "^upload_refused$"):
            refused.put("backups/2026-12-09T104000Z/manifest.json", b"{}")
        unauthorized = upload.UploadStore(
            ORIGIN, "sto_" + "k" * 43, transport=Storage([401]), sleep=lambda _: None
        )
        with self.assertRaisesRegex(BackupError, "^upload_refused$"):
            unauthorized.put("backups/2026-12-09T104000Z/manifest.json", b"{}")

    def test_only_an_https_origin_or_the_loopback_is_accepted(self):
        for origin in (
            "http://storage.example.test",
            "https://storage.example.test/path",
            "ftp://x",
        ):
            with self.assertRaisesRegex(BackupError, "^storage_origin_invalid$"):
                upload.UploadStore(origin, "sto_" + "k" * 43)


class JobTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.newsletter = self.root / "newsletter.sqlite3"
        database = sqlite3.connect(self.newsletter)
        database.execute("CREATE TABLE editions (id INTEGER PRIMARY KEY, title TEXT)")
        database.executemany(
            "INSERT INTO editions(title) VALUES (?)",
            [("synthetic one",), ("synthetic two",)],
        )
        database.commit()
        database.close()
        self.storage = Storage()

    def run_job(self, **overrides):
        environ = {
            "FLEET_REPORT_HMAC_KEY": REPORT,
            "BACKUP_DATABASES": f"newsletter={self.newsletter}",
            "STORAGE_ORIGIN": ORIGIN,
            "BACKUP_WORK_DIR": str(self.root / "work"),
            **overrides,
        }
        output = io.StringIO()
        with redirect_stdout(output):
            code = job.main(
                environ,
                store=lambda origin, key: upload.UploadStore(
                    origin, key, transport=self.storage, sleep=lambda _: None
                ),
                now=lambda: STARTED,
                clock=lambda: 0.0,
            )
        started, *rest = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual(started, {"event": "started", "job": "platform-backup"})
        self.assertEqual(len(rest), 1)
        return code, rest[0]

    def test_a_backup_uploads_every_part_then_the_manifest_and_logs_counts_only(self):
        code, line = self.run_job()
        self.assertEqual(code, 0)
        self.assertEqual(
            line,
            {
                "event": "done",
                "job": "platform-backup",
                "duration_ms": 0,
                "databases": 1,
                "tables": 1,
                "rows": 2,
                "parts": 1,
                "objects": 2,
                "bytes": line["bytes"],
            },
        )
        keys = [key for batch in self.storage.batches for key in batch]
        self.assertEqual(
            keys,
            [
                "backups/2026-12-09T104000Z/newsletter/editions/00001.ndjson.gz",
                "backups/2026-12-09T104000Z/manifest.json",
            ],
        )
        manifest = json.loads(
            self.storage.batches[-1]["backups/2026-12-09T104000Z/manifest.json"]
        )
        self.assertEqual(manifest["format"], "vps-backup-v1")

    def test_failures_are_fixed_codes(self):
        for overrides, code in (
            ({"FLEET_REPORT_HMAC_KEY": ""}, "report_key_invalid"),
            ({"BACKUP_DATABASES": "newsletter=relative.sqlite3"}, "databases_invalid"),
            ({"BACKUP_DATABASES": "a=/x/../y"}, "databases_invalid"),
            (
                {"BACKUP_DATABASES": f"newsletter={self.root / 'absent.sqlite3'}"},
                "database_missing",
            ),
            (
                {"STORAGE_ORIGIN": "http://storage.example.test"},
                "storage_origin_invalid",
            ),
        ):
            with self.subTest(code=code):
                self.assertEqual(
                    self.run_job(**overrides),
                    (
                        1,
                        {
                            "event": "failed",
                            "job": "platform-backup",
                            "code": code,
                            "duration_ms": 0,
                        },
                    ),
                )
        self.storage.statuses = [401]
        self.assertEqual(
            self.run_job(),
            (
                1,
                {
                    "event": "failed",
                    "job": "platform-backup",
                    "code": "upload_refused",
                    "duration_ms": 0,
                },
            ),
        )


if __name__ == "__main__":
    unittest.main()
