"""A synthetic database through export and restore: every value kind, rowid and WITHOUT ROWID tables, an
AUTOINCREMENT sequence, indexes, triggers, a view and user_version; parts split by size; each refusal of a changed
part. Synthetic rows only."""

import datetime as dt
import gzip
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from personal_cloud.backup import export, restore

STARTED = dt.datetime(2026, 12, 9, 5, 23, tzinfo=dt.UTC)
PREFIX = "backups/2026-12-09T052300Z/"


def seed(path: Path) -> None:
    database = sqlite3.connect(path)
    database.execute("PRAGMA journal_mode=WAL")
    database.executescript(
        """
        CREATE TABLE editions (id INTEGER PRIMARY KEY, title TEXT NOT NULL, body BLOB, score REAL);
        CREATE TABLE journal (seq INTEGER PRIMARY KEY AUTOINCREMENT, entity TEXT);
        CREATE TABLE marks (kind TEXT, name TEXT, PRIMARY KEY (kind, name)) WITHOUT ROWID;
        CREATE TABLE notes (text TEXT);
        CREATE INDEX editions_title ON editions(title);
        CREATE VIEW titles AS SELECT title FROM editions;
        CREATE TRIGGER notes_log AFTER INSERT ON notes BEGIN INSERT INTO journal(entity) VALUES ('note'); END;
        PRAGMA user_version = 7;
        """
    )
    database.executemany(
        "INSERT INTO editions VALUES (?, ?, ?, ?)",
        [
            (1, "一", b"\x00\xff", 1.5),
            (5, "two", None, float("inf")),
            (9, "three", b"", -float("inf")),
        ],
    )
    database.executemany("INSERT INTO journal(entity) VALUES (?)", [("a",), ("b",), ("c",)])
    database.execute("DELETE FROM journal WHERE seq = 3")
    database.executemany("INSERT INTO marks VALUES (?, ?)", [("x", "1"), ("a", "2")])
    database.execute("INSERT INTO notes VALUES ('hello')")
    database.execute("DELETE FROM notes")
    database.commit()
    database.close()


class ExportRestoreTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.source = self.root / "live" / "newsletter.sqlite3"
        self.source.parent.mkdir()
        seed(self.source)
        self.out = self.root / "out"
        (self.root / "work").mkdir()

    def export(self, **databases: Path) -> dict:
        return export.run_export(
            databases or {"newsletter": self.source},
            export.PartStore(self.out),
            started=STARTED,
            work=self.root / "work",
        )

    def test_restores_every_table_value_and_schema_object(self):
        manifest = self.export()
        self.assertEqual(manifest["format"], "vps-backup-v1")
        self.assertEqual(
            [table["name"] for table in manifest["tables"]],
            [
                "newsletter/editions",
                "newsletter/journal",
                "newsletter/marks",
                "newsletter/notes",
            ],
        )
        editions = manifest["tables"][0]
        self.assertEqual(editions["columns"], ["rowid", "id", "title", "body", "score"])
        self.assertEqual(manifest["tables"][2]["columns"], ["kind", "name"])
        self.assertEqual([table["rows"] for table in manifest["tables"]], [3, 3, 2, 0])
        self.assertEqual(manifest["databases"][0]["sequences"], {"journal": 4})
        self.assertTrue((self.out / PREFIX / "manifest.json").is_file())
        first = (self.out / editions["parts"][0]["key"]).read_bytes()
        self.assertEqual(
            json.loads(gzip.decompress(first).splitlines()[0]),
            [1, 1, "一", {"blob": "AP8="}, 1.5],
        )

        target = self.root / "restored"
        target.mkdir()
        counts = restore.restore(self.out, PREFIX, target)
        self.assertEqual(
            counts,
            {
                "newsletter/editions": 3,
                "newsletter/journal": 3,
                "newsletter/marks": 2,
                "newsletter/notes": 0,
            },
        )
        database = sqlite3.connect(target / "newsletter.sqlite3")
        self.addCleanup(database.close)
        self.assertEqual(
            database.execute("SELECT rowid, title, body, score FROM editions ORDER BY id").fetchall(),
            [
                (1, "一", b"\x00\xff", 1.5),
                (5, "two", None, float("inf")),
                (9, "three", b"", -float("inf")),
            ],
        )
        self.assertEqual(database.execute("PRAGMA user_version").fetchone(), (7,))
        self.assertEqual(
            database.execute("SELECT * FROM titles ORDER BY 1").fetchall(),
            [("three",), ("two",), ("一",)],
        )
        database.execute("INSERT INTO journal(entity) VALUES ('d')")
        self.assertEqual(database.execute("SELECT max(seq) FROM journal").fetchone(), (5,))
        database.execute("INSERT INTO notes VALUES ('x')")
        self.assertEqual(
            database.execute("SELECT count(*) FROM journal WHERE entity = 'note'").fetchone(),
            (2,),
        )
        self.assertIn(
            "editions_title",
            [row[1] for row in database.execute("PRAGMA index_list(editions)")],
        )
        with self.assertRaisesRegex(export.BackupError, "target_exists"):
            restore.restore(self.out, PREFIX, target)

    def test_restores_text_with_every_line_separator(self):
        texts = [f"a{chr(code)}b" for code in (*range(1, 32), 0x7F, 0x85, 0x2028, 0x2029)]
        database = sqlite3.connect(self.source)
        with database:
            database.executemany("INSERT INTO notes VALUES (?)", [(text,) for text in texts])
        database.close()
        self.export()
        target = self.root / "restored"
        target.mkdir()
        self.assertEqual(restore.restore(self.out, PREFIX, target)["newsletter/notes"], len(texts))
        database = sqlite3.connect(target / "newsletter.sqlite3")
        self.addCleanup(database.close)
        self.assertEqual([row[0] for row in database.execute("SELECT text FROM notes ORDER BY rowid")], texts)

    def test_splits_parts_by_size_and_refuses_a_changed_part(self):
        with patch.object(export, "PART_RAW_BYTES", 16):
            manifest = self.export()
        self.assertEqual(len(manifest["tables"][0]["parts"]), 3)
        part = self.out / manifest["tables"][0]["parts"][1]["key"]
        original = part.read_bytes()
        for changed, code in (
            (original + b"x", "part_mismatch"),
            (None, "part_missing"),
        ):
            target = Path(tempfile.mkdtemp(dir=self.root))
            if changed is None:
                part.unlink()
            else:
                part.write_bytes(changed)
            with self.assertRaisesRegex(export.BackupError, code):
                restore.restore(self.out, PREFIX, target)
            if changed is not None:
                part.write_bytes(original)

    def test_refuses_what_it_cannot_restore_faithfully(self):
        with self.assertRaisesRegex(export.BackupError, "database_missing"):
            self.export(newsletter=self.root / "absent.sqlite3")
        database = sqlite3.connect(self.source)
        database.execute('CREATE TABLE "bad name" (x)')
        database.commit()
        database.close()
        with self.assertRaisesRegex(export.BackupError, "table_name_invalid"):
            self.export()
        with self.assertRaisesRegex(export.BackupError, "database_name_invalid"):
            self.export(Bad=self.source)

    def test_encodes_values_as_the_shared_format(self):
        self.assertEqual(export.encode(b"\x01"), {"blob": "AQ=="})
        self.assertEqual(export.encode(float("nan")), {"real": "NaN"})
        self.assertEqual(export.encode(-float("inf")), {"real": "-Infinity"})
        self.assertEqual(export.encode(3), 3)
        self.assertEqual(
            export.prefix_of(dt.datetime(2026, 1, 2, 3, 4, 5, tzinfo=dt.UTC)),
            "backups/2026-01-02T030405Z/",
        )
        for value in (True, {"blob": "!"}, {"real": "1"}, [1]):
            with self.assertRaises((export.BackupError, ValueError)):
                restore.decode(value)


if __name__ == "__main__":
    unittest.main()
