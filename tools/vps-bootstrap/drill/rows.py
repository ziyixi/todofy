"""The clean-host drill's synthetic table and its digest: the same rows, read from a database or from backup parts.

Standard library only: the drill's root process runs it with the host's own Python.
"""

import base64
import hashlib
import json
import sqlite3
from pathlib import Path

TABLE = "clean_host_drill"
SCHEMA = f"CREATE TABLE {TABLE} (id INTEGER PRIMARY KEY, label TEXT NOT NULL, amount REAL, payload BLOB)"
# A rowid table: the backup's parts hold each row as [rowid, id, label, amount, payload].
COLUMNS = "rowid, id, label, amount, payload"


def synthetic(count: int, seed: bytes) -> list[tuple]:
    """Deterministic rows: text with non-ASCII, a NULL every seventh row, binary payloads of varying length."""
    rows = []
    for index in range(1, count + 1):
        block = hashlib.sha256(seed + index.to_bytes(4, "big")).digest()
        payload = None if index % 7 == 0 else block * (1 + index % 64)
        rows.append((index, f"drill-{index}-{block[:4].hex()}-é", index * 1.25, payload))
    return rows


def encode(value: object) -> object:
    """A value as the backup's parts hold it (a BLOB is {"blob": base64})."""
    if isinstance(value, bytes):
        return {"blob": base64.b64encode(value).decode()}
    return value


def digest(rows: list[list]) -> str:
    """SHA-256 of the encoded rows in order; a part's decoded lines give the same value as the database they came
    from."""
    text = json.dumps(rows, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(text.encode()).hexdigest()


def database_rows(path: Path) -> list[list]:
    """The drill table's rows of a database file (a copy: opening it may checkpoint its WAL), encoded as parts hold
    them."""
    database = sqlite3.connect(path, timeout=30)
    try:
        return [
            [encode(value) for value in row]
            for row in database.execute(f"SELECT {COLUMNS} FROM {TABLE} ORDER BY rowid")
        ]
    finally:
        database.close()


def tables(path: Path) -> set[str]:
    database = sqlite3.connect(path, timeout=30)
    try:
        return {name for (name,) in database.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    finally:
        database.close()
