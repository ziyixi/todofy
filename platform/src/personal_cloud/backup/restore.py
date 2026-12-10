"""Rebuilds the VPS's SQLite databases from a `vps-backup-v1` backup (export.py), offline.

`restore(root, prefix, target)` reads `<root>/<prefix>manifest.json` and its parts from a directory that holds the
backup's keys (a download of the Dropbox copy), checks every part's size, SHA-256 and row count, and writes each
database to `<target>/<database>.sqlite3`, which must not exist yet: its tables (CREATE as recorded), their rows (a
rowid table's rows with their rowids), the AUTOINCREMENT sequences, then its indexes, triggers and views and its
`user_version`. Each table's row count is checked again, and `PRAGMA integrity_check` must pass. Nothing is replaced:
put a restored file in place of a live one only with its service stopped (newsletter/README.md, docs/rebuild.md).
"""

import base64
import gzip
import hashlib
import json
import sqlite3
from pathlib import Path

from .export import DATABASE, FORMAT, MANIFEST, NAME, BackupError


def decode(value: object) -> object:
    if (
        value is None
        or isinstance(value, (str, int, float))
        and not isinstance(value, bool)
    ):
        return value
    if isinstance(value, dict) and len(value) == 1:
        if isinstance(value.get("blob"), str):
            return base64.b64decode(value["blob"], validate=True)
        if value.get("real") in {"Infinity", "-Infinity", "NaN"}:
            return float(value["real"].replace("Infinity", "inf"))
    raise BackupError("row_invalid")


def _rows(root: Path, part: dict, width: int) -> list[list[object]]:
    path = root / part["key"]
    if not path.is_file():
        raise BackupError("part_missing")
    data = path.read_bytes()
    if len(data) != part["bytes"] or hashlib.sha256(data).hexdigest() != part["sha256"]:
        raise BackupError("part_mismatch")
    lines = gzip.decompress(data).decode().splitlines()
    if len(lines) != part["rows"]:
        raise BackupError("rows_mismatch")
    rows = []
    for line in lines:
        row = json.loads(line)
        if not isinstance(row, list) or len(row) != width:
            raise BackupError("row_invalid")
        rows.append([decode(value) for value in row])
    return rows


def restore(
    root: Path, prefix: str, target: Path, databases: frozenset[str] | None = None
) -> dict[str, int]:
    """Restores every database of the backup (or only the named ones) into `target`; answers the rows restored by
    `<database>/<table>`."""
    manifest = json.loads((root / prefix / MANIFEST).read_text())
    if manifest.get("format") != FORMAT:
        raise BackupError("format_unsupported")
    restored: dict[str, int] = {}
    for entry in manifest["databases"]:
        name = entry["name"]
        if DATABASE.fullmatch(name) is None:
            raise BackupError("database_name_invalid")
        if databases is not None and name not in databases:
            continue
        path = target / f"{name}.sqlite3"
        if path.exists():
            raise BackupError("target_exists")
        database = sqlite3.connect(path)
        try:
            with database:
                for item in entry["schema"]:
                    if item["type"] == "table":
                        database.execute(item["sql"])
                for table in (
                    table for table in manifest["tables"] if table["database"] == name
                ):
                    if NAME.fullmatch(table["table"]) is None or any(
                        column != "rowid" and NAME.fullmatch(column) is None
                        for column in table["columns"]
                    ):
                        raise BackupError("table_name_invalid")
                    listed = ",".join(
                        column if column == "rowid" else f'"{column}"'
                        for column in table["columns"]
                    )
                    marks = ",".join("?" for _ in table["columns"])
                    for part in table["parts"]:
                        database.executemany(
                            f'INSERT INTO "{table["table"]}" ({listed}) VALUES ({marks})',
                            _rows(root, part, len(table["columns"])),
                        )
                    count = database.execute(
                        f'SELECT count(*) FROM "{table["table"]}"'
                    ).fetchone()[0]
                    if count != table["rows"]:
                        raise BackupError("count_mismatch")
                    restored[table["name"]] = count
                for table, sequence in entry["sequences"].items():
                    database.execute(
                        "DELETE FROM sqlite_sequence WHERE name = ?", (table,)
                    )
                    database.execute(
                        "INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)",
                        (table, sequence),
                    )
                for item in entry["schema"]:
                    if item["type"] != "table":
                        database.execute(item["sql"])
                database.execute(f"PRAGMA user_version = {int(entry['user_version'])}")
            if database.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise BackupError("integrity_failed")
        finally:
            database.close()
    return restored


def main(argv: list[str] | None = None) -> int:
    """`python -m personal_cloud.backup.restore <download> <backups/<time>/> <target>`: counts per table, or a code."""
    import sys

    arguments = sys.argv[1:] if argv is None else argv
    if len(arguments) != 3:
        print(
            "usage: python -m personal_cloud.backup.restore DOWNLOAD PREFIX TARGET",
            file=sys.stderr,
        )
        return 2
    try:
        counts = restore(Path(arguments[0]), arguments[1], Path(arguments[2]))
    except BackupError as error:
        print(json.dumps({"ok": False, "code": str(error)}))
        return 1
    print(json.dumps({"ok": True, "tables": counts}, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
