"""Host backup table layout and gzip NDJSON part writer for Todofy's backup/restore tests.

Mirrors the tables of `todofy/worker/src/runtime/backup.ts` and the parts of `@ziyixi/backup-kit` so host SQLite
tests (`tools/test_backup_restore.py`, `tests/runtime/test_backup.py`) can build synthetic backup
archives without importing the retired Python Worker package.
"""

import hashlib
import json
import zlib
from collections.abc import Callable, Iterator, Sequence
from datetime import UTC, datetime
from typing import Any, NamedTuple

BACKUP_FORMAT = "todofy-d1-backup-v1"
DEFERRED_ROWS = 8
_GZIP_WBITS = 31


class Table(NamedTuple):
    name: str
    columns: tuple[str, ...]
    key: tuple[str, ...]
    page_rows: int
    deferred: str | None = None


MAIL_EVENTS = Table(
    "mail_events",
    (
        "source_id",
        "event_id",
        "payload_hash",
        "payload",
        "state",
        "version",
        "summary",
        "summary_model",
        "todo_body",
        "todoist_request_id",
        "task_id",
        "attempt_count",
        "crashes",
        "next_attempt_at",
        "last_error_code",
        "imported",
        "created_at",
        "updated_at",
        "canary_run_id",
    ),
    ("source_id", "event_id"),
    200,
    deferred="payload",
)
EVENT_TRANSITIONS = Table(
    "event_transitions", ("id", "event_id", "at", "from_state", "to_state", "error_code", "actor"), ("id",), 500
)
MAIL_REMINDERS = Table(
    "mail_reminders",
    (
        "day",
        "state",
        "task_id",
        "subject",
        "body",
        "attention_count",
        "attempts",
        "next_attempt_at",
        "last_error_code",
        "imported",
        "created_at",
        "updated_at",
        "ops_count",
        "ops_generated_at",
        "project_id",
    ),
    ("day",),
    500,
)
SUMMARIES = Table(
    "summaries",
    (
        "event_id",
        "created_at",
        "subject",
        "summary",
        "model",
        "task_id",
        "imported",
        "category_id",
        "triaged_at",
        "brief",
    ),
    ("event_id",),
    200,
)
DAILY_REPORTS = Table(
    "daily_reports",
    (
        "kind",
        "top_n",
        "day",
        "status",
        "payload_json",
        "model",
        "task_count",
        "window_start",
        "window_end",
        "computed_at",
        "error_code",
    ),
    ("kind", "top_n", "day"),
    50,
)
OWNER_ACTIONS = Table(
    "owner_actions",
    ("owner", "action_request_id", "kind", "event_id", "request_hash", "result_ref", "http_status", "created_at"),
    ("owner", "action_request_id"),
    200,
)
AUTH_FAILURES = Table("auth_failures", ("hour", "count"), ("hour",), 500)
DAILY_METRICS = Table("daily_metrics", ("day", "key", "value"), ("day", "key"), 500)
LEGACY_MAIL_TEXT = Table("legacy_mail_text", ("event_id", "created_at", "text", "expires_at"), ("event_id",), 8)
MODEL_SETTINGS = Table("model_settings", ("id", "email_model", "report_model", "version"), ("id",), 1)

TABLES: dict[str, Table] = {
    table.name: table
    for table in (
        MAIL_EVENTS,
        EVENT_TRANSITIONS,
        MAIL_REMINDERS,
        SUMMARIES,
        DAILY_REPORTS,
        OWNER_ACTIONS,
        AUTH_FAILURES,
        DAILY_METRICS,
        LEGACY_MAIL_TEXT,
        MODEL_SETTINGS,
    )
}


def max_rowid(table: Table) -> str:
    return f"SELECT max(rowid) AS n FROM {table.name}"


def page(table: Table) -> str:
    columns = ", ".join(
        f"{column} IS NOT NULL AS _deferred" if column == table.deferred else column for column in table.columns
    )
    return f"SELECT rowid AS _rid, {columns} FROM {table.name} WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?"


def deferred(table: Table, count: int) -> str:
    return (
        f"SELECT rowid AS _rid, {table.deferred} AS value FROM {table.name} WHERE rowid IN ({', '.join('?' * count)})"
    )


def timestamp(seconds: int) -> str:
    return datetime.fromtimestamp(seconds, UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def part_key(prefix: str, table: str, seq: int) -> str:
    return f"{prefix}{table}/{seq:05d}.ndjson.gz"


def slices[T](rows: Sequence[T], flagged: Callable[[T], bool], limit: int) -> Iterator[Sequence[T]]:
    start = count = 0
    for index, row in enumerate(rows):
        if flagged(row):
            if count == limit:
                yield rows[start:index]
                start, count = index, 0
            count += 1
    if start < len(rows):
        yield rows[start:]


class Part:
    """One gzip NDJSON part for synthetic backup archives."""

    def __init__(self) -> None:
        self._compressor = zlib.compressobj(6, zlib.DEFLATED, _GZIP_WBITS)
        self._chunks: list[bytes] = []
        self.rows = 0
        self.raw_bytes = 0

    def add(self, values: Sequence[Any]) -> None:
        line = json.dumps(list(values), ensure_ascii=False, separators=(",", ":")).encode() + b"\n"
        self.raw_bytes += len(line)
        self.rows += 1
        if chunk := self._compressor.compress(line):
            self._chunks.append(chunk)

    def finish(self) -> tuple[bytes, str]:
        self._chunks.append(self._compressor.flush())
        data = b"".join(self._chunks)
        self._chunks = []
        return data, hashlib.sha256(data).hexdigest()


def table_entry(name: str, columns: Sequence[str], key: Sequence[str], max_rowid: int, parts: list[dict]) -> dict:
    return {
        "name": name,
        "columns": list(columns),
        "key": list(key),
        "max_rowid": max_rowid,
        "rows": sum(part["rows"] for part in parts),
        "bytes": sum(part["bytes"] for part in parts),
        "parts": parts,
    }


def manifest(*, started_at: int, finished_at: int, schema_version: str, tables: list[dict]) -> bytes:
    document = {
        "format": BACKUP_FORMAT,
        "started_at": timestamp(started_at),
        "created_at": timestamp(finished_at),
        "schema_version": schema_version,
        "tables": tables,
    }
    return json.dumps(document, ensure_ascii=False, indent=1).encode()
