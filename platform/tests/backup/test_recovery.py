"""A new disk restored from the newest off-site backup: the real backup job writes into a synthetic Storage, then
`personal-cloud restore` reads it back. Covers the outcomes (current, nothing_recorded, restored), the newest complete
backup, listing pages, and each refusal. Synthetic rows and keys only; no network."""

import datetime as dt
import io
import json
import sqlite3
import tempfile
import unittest
import urllib.parse
from contextlib import redirect_stdout
from pathlib import Path

import jobkit
from personal_cloud.backup import job, recovery, upload
from personal_cloud.backup.export import BackupError

ORIGIN = "https://storage.example.test"
REPORT = "0f" * 32
STARTED = dt.datetime(2026, 12, 9, 10, 40, tzinfo=dt.UTC)


class Storage:
    """Keeps every batch's objects; answers list pages (`page` objects each) and reads, counting both. While `refuse`
    is set, every request gets that status."""

    def __init__(self, page=3):
        self.objects: dict[str, bytes] = {}
        self.page = page
        self.lists = 0
        self.reads = 0
        self.refuse: int | None = None

    def __call__(self, request, *, timeout, limit):
        if self.refuse is not None:
            return jobkit.Response(self.refuse)
        url = urllib.parse.urlsplit(request.full_url)
        method = request.get_method()
        if method == "POST" and url.path == "/api/storage/v1/content":
            manifest = json.loads(request.get_header("X-storage-batch"))
            offset = 0
            for entry in manifest["objects"]:
                self.objects[entry["key"]] = request.data[
                    offset : offset + entry["size_bytes"]
                ]
                offset += entry["size_bytes"]
            return jobkit.Response(200)
        if method == "POST" and url.path == "/api/storage/v1/list":
            self.lists += 1
            query = json.loads(request.data)
            keys = sorted(
                key for key in self.objects if key.startswith(query["prefix"])
            )
            start = int(query["cursor"] or 0)
            page = keys[start : start + self.page]
            following = start + self.page
            body = {
                "objects": [{"key": key} for key in page],
                "next_cursor": str(following) if following < len(keys) else "",
            }
            return jobkit.Response(200, {}, json.dumps(body).encode())
        if method == "GET" and url.path == "/api/storage/v1/content":
            self.reads += 1
            key = urllib.parse.parse_qs(url.query)["key"][0]
            if key not in self.objects:
                return jobkit.Response(404)
            return jobkit.Response(200, {}, self.objects[key][: limit + 1])
        return jobkit.Response(405)


def seed(path: Path, titles: list[str]) -> None:
    database = sqlite3.connect(path)
    database.execute("PRAGMA journal_mode=WAL")
    database.execute("CREATE TABLE editions (id INTEGER PRIMARY KEY, title TEXT)")
    database.executemany(
        "INSERT INTO editions(title) VALUES (?)", [(title,) for title in titles]
    )
    database.execute("PRAGMA user_version = 3")
    database.commit()
    database.close()


def titles(path: Path) -> list[str]:
    database = sqlite3.connect(path)
    try:
        return [
            row[0] for row in database.execute("SELECT title FROM editions ORDER BY id")
        ]
    finally:
        database.close()


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        (self.root / "newsletter").mkdir()
        (self.root / "platform").mkdir()
        self.newsletter = self.root / "newsletter" / "newsletter.sqlite3"
        self.ledger = self.root / "platform" / "releases.sqlite3"
        self.storage = Storage()
        self.environ = {
            "FLEET_REPORT_HMAC_KEY": REPORT,
            "BACKUP_DATABASES": f"newsletter={self.newsletter},platform={self.ledger}",
            "STORAGE_ORIGIN": ORIGIN,
            "BACKUP_WORK_DIR": str(self.root / "work"),
        }

    def back_up(self, started=STARTED):
        with redirect_stdout(io.StringIO()):
            code = job.main(
                self.environ,
                store=lambda origin, key: upload.UploadStore(
                    origin, key, transport=self.storage
                ),
                now=lambda: started,
            )
        self.assertEqual(code, 0)

    def restore(self, **overrides):
        keys = []

        def reader(origin, key):
            keys.append(key)
            return jobkit.StorageObjects(
                origin, key, transport=self.storage, sleep=lambda _: None
            )

        output = io.StringIO()
        with redirect_stdout(output):
            code = recovery.main(
                {**self.environ, "RESTORE_DATABASES": "newsletter", **overrides},
                reader=reader,
            )
        self.assertTrue(all(key == upload.storage_key(REPORT) for key in keys))
        return code, json.loads(output.getvalue())

    def test_a_new_disk_gets_the_newest_complete_backup_and_nothing_else(self):
        seed(self.newsletter, ["synthetic old"])
        seed(self.ledger, ["release"])
        self.back_up(STARTED - dt.timedelta(days=1))
        database = sqlite3.connect(self.newsletter)
        database.execute("INSERT INTO editions(title) VALUES ('synthetic new')")
        database.commit()
        database.close()
        self.back_up()
        # A newer backup without its manifest is incomplete: never chosen.
        self.storage.objects[
            "backups/2026-12-10T104000Z/newsletter/editions/00001.ndjson.gz"
        ] = b"partial"
        self.newsletter.unlink()
        for suffix in ("-wal", "-shm"):
            self.newsletter.with_name(self.newsletter.name + suffix).unlink(
                missing_ok=True
            )
        ledger = self.ledger.read_bytes()

        code, line = self.restore()

        self.assertEqual(code, 0)
        self.assertEqual(
            line,
            {
                "event": "vps_restore",
                "ok": True,
                "outcome": "restored",
                "backup": "2026-12-09T104000Z",
                "databases": ["newsletter"],
                "rows": 2,
                "objects": 2,
                "bytes": line["bytes"],
            },
        )
        self.assertEqual(titles(self.newsletter), ["synthetic old", "synthetic new"])
        database = sqlite3.connect(self.newsletter)
        self.assertEqual(database.execute("PRAGMA user_version").fetchone()[0], 3)
        database.close()
        # Only the named database: the ledger was not read, and is untouched.
        self.assertEqual(self.ledger.read_bytes(), ledger)
        self.assertFalse(
            any(
                path.name.startswith(".restore-")
                for path in self.newsletter.parent.iterdir()
            )
        )
        self.assertFalse((self.root / "work" / "download").exists())
        self.assertGreater(self.storage.lists, 1)  # every page was read

    def test_a_kept_disk_reads_nothing(self):
        seed(self.newsletter, ["synthetic"])
        before = self.newsletter.read_bytes()
        code, line = self.restore()
        self.assertEqual(
            (code, line),
            (0, {"event": "vps_restore", "ok": True, "outcome": "current"}),
        )
        self.assertEqual((self.storage.lists, self.storage.reads), (0, 0))
        self.assertEqual(self.newsletter.read_bytes(), before)

    def test_a_first_install_starts_empty(self):
        code, line = self.restore()
        self.assertEqual(code, 0)
        self.assertEqual(
            line,
            {
                "event": "vps_restore",
                "ok": True,
                "outcome": "nothing_recorded",
                "databases": ["newsletter"],
            },
        )
        self.assertFalse(self.newsletter.exists())

    def test_refusals_are_fixed_codes_and_leave_the_disk_alone(self):
        seed(self.newsletter, ["synthetic"])
        seed(self.ledger, ["release"])
        self.back_up()
        self.newsletter.unlink()
        wal = self.newsletter.with_name(self.newsletter.name + "-wal")
        wal.write_bytes(b"left over")
        self.assertEqual(self.restore()[1]["code"], "workspace_diverged")
        wal.unlink()
        self.newsletter.with_name(self.newsletter.name + "-shm").unlink(missing_ok=True)

        for overrides, code in (
            ({"RESTORE_DATABASES": "mail"}, "restore_databases_invalid"),
            (
                {"RESTORE_DATABASES": "newsletter,newsletter"},
                "restore_databases_invalid",
            ),
            ({"RESTORE_DATABASES": ""}, "restore_databases_invalid"),
            ({"FLEET_REPORT_HMAC_KEY": "short"}, "report_key_invalid"),
            (
                {"STORAGE_ORIGIN": "http://storage.example.test"},
                "storage_origin_invalid",
            ),
        ):
            with self.subTest(code=code):
                result, line = self.restore(**overrides)
                self.assertEqual(
                    (result, line),
                    (1, {"event": "vps_restore", "ok": False, "code": code}),
                )

        part = next(
            key
            for key in self.storage.objects
            if key.endswith(".ndjson.gz") and "/newsletter/" in key
        )
        original = self.storage.objects[part]
        self.storage.objects[part] = original[:-1] + bytes([original[-1] ^ 1])
        self.assertEqual(self.restore()[1]["code"], "part_mismatch")
        self.storage.objects[part] = original

        manifest = next(
            key for key in self.storage.objects if key.endswith("/manifest.json")
        )
        value = json.loads(self.storage.objects[manifest])
        value["databases"] = [
            entry for entry in value["databases"] if entry["name"] != "newsletter"
        ]
        self.storage.objects[manifest] = json.dumps(value).encode()
        self.assertEqual(self.restore()[1]["code"], "database_missing")
        self.assertFalse(self.newsletter.exists())

    def test_an_unreachable_or_refusing_storage_is_a_failure_not_an_empty_start(self):
        for status, code in ((0, "storage_unreachable"), (403, "list_refused")):
            with self.subTest(code=code):
                self.storage.refuse = status
                self.assertEqual(
                    self.restore(),
                    (1, {"event": "vps_restore", "ok": False, "code": code}),
                )
        self.assertFalse(self.newsletter.exists())

    def test_newest_needs_a_manifest(self):
        self.assertIsNone(
            recovery.newest(
                ["backups/2026-12-09T104000Z/newsletter/editions/00001.ndjson.gz"]
            )
        )
        self.assertEqual(
            recovery.newest(
                [
                    "backups/2026-12-08T104000Z/manifest.json",
                    "backups/2026-12-09T104000Z/manifest.json",
                    "backups/not-a-time/manifest.json",
                    "other/2026-12-10T104000Z/manifest.json",
                ]
            ),
            "backups/2026-12-09T104000Z/",
        )

    def test_the_reader_refuses_an_oversized_object(self):
        reader = jobkit.StorageObjects(
            ORIGIN,
            "sto_" + "k" * 43,
            transport=lambda _request, **_: jobkit.Response(200, {}, b"x" * 11),
        )
        with self.assertRaisesRegex(BackupError, "^object_too_large$"):
            reader.read("backups/2026-12-09T104000Z/manifest.json", 10)


if __name__ == "__main__":
    unittest.main()
