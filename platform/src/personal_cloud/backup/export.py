"""The VPS's SQLite state as a backup in the shared table format (storage/docs/restore-drill.md).

A job takes a consistent snapshot of each database with SQLite's online backup API (the live writer is never held
for longer than one page batch), then writes every table of the snapshot as gzip parts of JSON-array rows:

  backups/<job start>/<database>/<table>/<n:05d>.ndjson.gz   one row per line: its rowid (a rowid table), then its columns
  backups/<job start>/manifest.json                          written last: a prefix without it is incomplete

The manifest (`vps-backup-v1`) names each database's schema (every CREATE statement in sqlite_master, in its order),
its `user_version` and AUTOINCREMENT sequences, and each table (`<database>/<table>`) with its columns, rows and parts
of `{key, rows, bytes, sha256}`: the shape every app's backup has, so Storage's monthly restore drill reads it as it
reads theirs. A value is null, a number, a string, `{"blob": base64}` or `{"real": "Infinity"}`. Nothing here logs or
returns row content: only names, counts and digests.
"""

import base64
import datetime as dt
import gzip
import hashlib
import json
import math
import re
import sqlite3
import tempfile
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path

from jobkit import JobError, declare_codes

FORMAT = "vps-backup-v1"
MANIFEST = "manifest.json"
# A part closes once its uncompressed rows reach this size; Storage takes at most 32 MiB an object.
PART_RAW_BYTES = 8 << 20
MAX_PART_BYTES = 32 << 20
# Pages the online backup copies per step: the writer waits at most for one step.
SNAPSHOT_PAGES = 256
NAME = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,63}")
DATABASE = re.compile(r"[a-z][a-z0-9-]{0,31}")


# A failure is a fixed code, safe to log (jobkit's JobError); jobkit declares the Storage transport's codes.
BackupError = JobError
CODES = declare_codes(
    {
        "column_name_invalid": "a column name is not a plain identifier",
        "count_mismatch": "a restored table's row count differs from the manifest",
        "database_missing": "a named database is not on disk, or not in the backup",
        "database_name_invalid": "a database name is not lowercase with dashes",
        "databases_invalid": "BACKUP_DATABASES is not name=/absolute/path pairs",
        "format_unsupported": "the backup's manifest is another format",
        "integrity_failed": "a restored database fails PRAGMA integrity_check",
        "manifest_invalid": "the backup's manifest is not the documented shape",
        "part_mismatch": "a part's size or SHA-256 differs from the manifest",
        "part_missing": "a part the manifest lists is not there",
        "part_too_large": "a compressed part is over Storage's 32 MiB object bound",
        "report_key_invalid": "the Fleet report key is not 64 hex digits",
        "restore_databases_invalid": "RESTORE_DATABASES names a database BACKUP_DATABASES does not",
        "row_invalid": "a backed-up row is not the documented shape",
        "rows_mismatch": "a part holds another number of rows than the manifest",
        "snapshot_failed": "SQLite's online backup of a live database failed",
        "table_name_invalid": "a table name is not a plain identifier",
        "target_exists": "a restore target database is already there",
        "virtual_table_unsupported": "a virtual table cannot be backed up row by row",
        "workspace_diverged": "a WAL or journal is there without its database",
    }
)


@dataclass(frozen=True)
class Part:
    key: str
    rows: int
    bytes: int
    sha256: str

    def wire(self) -> dict:
        return {
            "key": self.key,
            "rows": self.rows,
            "bytes": self.bytes,
            "sha256": self.sha256,
        }


def prefix_of(started: dt.datetime) -> str:
    """`backups/<job start>/`, the UTC second the job started."""
    return "backups/" + started.astimezone(dt.UTC).strftime("%Y-%m-%dT%H%M%SZ") + "/"


def _timestamp(value: dt.datetime) -> str:
    return value.astimezone(dt.UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def encode(value: object) -> object:
    """A SQLite value as the parts hold it."""
    if isinstance(value, bytes):
        return {"blob": base64.b64encode(value).decode()}
    if isinstance(value, float) and not math.isfinite(value):
        return {
            "real": "NaN"
            if math.isnan(value)
            else ("Infinity" if value > 0 else "-Infinity")
        }
    return value


def snapshot(source: Path, target: Path) -> None:
    """A consistent copy of a live database (WAL included), through SQLite's online backup API."""
    if not source.is_file():
        raise BackupError("database_missing")
    live = sqlite3.connect(source.as_uri() + "?mode=ro", uri=True, timeout=30)
    try:
        copy = sqlite3.connect(target)
        try:
            live.backup(copy, pages=SNAPSHOT_PAGES)
        finally:
            copy.close()
    except sqlite3.Error:
        raise BackupError("snapshot_failed") from None
    finally:
        live.close()


def _parts(
    rows: Iterator[Sequence[object]], key: str, store: "PartStore"
) -> list[Part]:
    parts: list[Part] = []
    buffer = bytearray()
    count = 0

    def close() -> None:
        nonlocal buffer, count
        data = gzip.compress(bytes(buffer), compresslevel=6, mtime=0)
        if len(data) > MAX_PART_BYTES:
            raise BackupError("part_too_large")
        name = f"{key}/{len(parts) + 1:05d}.ndjson.gz"
        store.put(name, data)
        parts.append(Part(name, count, len(data), hashlib.sha256(data).hexdigest()))
        buffer = bytearray()
        count = 0

    for row in rows:
        buffer += json.dumps(
            [encode(value) for value in row],
            ensure_ascii=False,
            separators=(",", ":"),
            allow_nan=False,
        ).encode()
        buffer += b"\n"
        count += 1
        if len(buffer) >= PART_RAW_BYTES:
            close()
    if count > 0:
        close()
    return parts


class PartStore:
    """Where a job's objects go: a directory, keyed by their backup keys."""

    def __init__(self, root: Path) -> None:
        self.root = root

    def put(self, key: str, data: bytes) -> None:
        path = self.root / key
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)


def export_database(
    database: sqlite3.Connection, name: str, prefix: str, store: PartStore
) -> tuple[dict, list[dict]]:
    """One snapshot's schema and tables: the manifest's database entry and its table entries."""
    if DATABASE.fullmatch(name) is None:
        raise BackupError("database_name_invalid")
    schema = [
        {"type": kind, "name": item, "table": table, "sql": sql}
        for kind, item, table, sql in database.execute(
            "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid"
        )
    ]
    sequences: dict[str, int] = {}
    if database.execute(
        "SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'"
    ).fetchone():
        sequences = {
            table: value
            for table, value in database.execute(
                "SELECT name, seq FROM sqlite_sequence ORDER BY name"
            )
        }
    tables: list[dict] = []
    for entry in schema:
        if entry["type"] != "table":
            continue
        if entry["sql"].upper().startswith("CREATE VIRTUAL TABLE"):
            # Its shadow tables would restore beside what the virtual table creates itself.
            raise BackupError("virtual_table_unsupported")
        table = entry["name"]
        if NAME.fullmatch(table) is None:
            raise BackupError("table_name_invalid")
        columns = [row[1] for row in database.execute(f'PRAGMA table_info("{table}")')]
        if any(
            NAME.fullmatch(column) is None or column.lower() == "rowid"
            for column in columns
        ):
            raise BackupError("column_name_invalid")
        without_rowid = (
            re.search(r"\bWITHOUT\s+ROWID\b", entry["sql"], re.IGNORECASE) is not None
        )
        selected = columns if without_rowid else ["rowid", *columns]
        listed = ",".join(
            column if column == "rowid" else f'"{column}"' for column in selected
        )
        order = "" if without_rowid else " ORDER BY rowid"
        cursor = database.execute(f'SELECT {listed} FROM "{table}"{order}')
        parts = _parts(iter(cursor), f"{prefix}{name}/{table}", store)
        tables.append(
            {
                "name": f"{name}/{table}",
                "database": name,
                "table": table,
                "sql": entry["sql"],
                "columns": selected,
                "rowid": not without_rowid,
                "rows": sum(part.rows for part in parts),
                "bytes": sum(part.bytes for part in parts),
                "parts": [part.wire() for part in parts],
            }
        )
    user_version = database.execute("PRAGMA user_version").fetchone()[0]
    return {
        "name": name,
        "user_version": user_version,
        "schema": schema,
        "sequences": sequences,
    }, tables


def run_export(
    databases: dict[str, Path], store: PartStore, *, started: dt.datetime, work: Path
) -> dict:
    """Snapshots and exports every database, then writes the manifest last; answers it."""
    prefix = prefix_of(started)
    entries: list[dict] = []
    tables: list[dict] = []
    for name, path in sorted(databases.items()):
        with tempfile.TemporaryDirectory(dir=work) as scratch:
            copy = Path(scratch) / "snapshot.sqlite3"
            snapshot(path, copy)
            database = sqlite3.connect(copy)
            try:
                entry, table_entries = export_database(database, name, prefix, store)
            finally:
                database.close()
        entries.append(entry)
        tables.extend(table_entries)
    manifest = {
        "format": FORMAT,
        "started_at": _timestamp(started),
        "created_at": _timestamp(dt.datetime.now(dt.UTC)),
        "databases": entries,
        "tables": tables,
    }
    store.put(
        prefix + MANIFEST, json.dumps(manifest, ensure_ascii=False, indent=1).encode()
    )
    return manifest
