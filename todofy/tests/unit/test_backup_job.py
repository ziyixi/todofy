"""The daily backup job (runtime/backup.py) across releases that change its columns or its saved state, on host
CPython: D1 and the object's SQLite are host SQLite (host_support.py) and R2 a dict. The whole job in workerd,
restored, is tests/runtime/test_backup.py. Synthetic rows only.
"""

import asyncio
import builtins
import gzip
import json
import types
from collections.abc import Iterator
from datetime import UTC, datetime
from typing import Any

import pytest

from tests.unit.host_support import D1, ObjectSql, stubbed_pyodide
from tests.unit.test_backup import D1_MIGRATIONS, MIGRATIONS
from todofy.core import backup as layout
from todofy.core.sql import backup as sql

NOW = int(datetime(2026, 10, 18, 10, 10, tzinfo=UTC).timestamp())  # a Sunday, ten minutes into the lease
# summaries as the release before 0007 exported it.
SUMMARIES_BEFORE = sql.SUMMARIES._replace(columns=sql.SUMMARIES.columns[:7])


class Bucket:
    """R2's put, head, list (by prefix, with or without a delimiter) and delete, in memory."""

    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}

    async def put(self, key: str, data: bytes, _options: Any = None) -> None:
        self.objects[key] = bytes(data)

    async def head(self, key: str) -> bytes | None:
        return self.objects.get(key)

    async def list(self, options: dict[str, Any]) -> Any:
        prefix = options["prefix"]
        keys = sorted(key for key in self.objects if key.startswith(prefix))
        if "delimiter" in options:
            prefixes = sorted({prefix + key[len(prefix) :].split("/")[0] + "/" for key in keys})
            return types.SimpleNamespace(delimitedPrefixes=prefixes, objects=[], truncated=False)
        return types.SimpleNamespace(objects=[types.SimpleNamespace(key=key) for key in keys], truncated=False)

    async def delete(self, keys: builtins.list[str]) -> None:
        for key in keys:
            self.objects.pop(key, None)


class Job:
    def __init__(self, backup: Any, clock: dict[str, int]) -> None:
        self.backup = backup
        self.clock = clock
        self.d1 = D1()
        self.d1.db.execute(D1_MIGRATIONS)
        self.d1.db.executemany("INSERT INTO d1_migrations (name) VALUES (?)", [(path.name,) for path in MIGRATIONS])
        self.d1.db.execute(
            "INSERT INTO summaries (event_id, created_at, subject, summary, model, task_id)"
            " VALUES ('e1', 1, 'Synthetic subject', 'Synthetic summary', 'm', 't1')"
        )
        self.d1.db.commit()
        self.bucket = Bucket()
        self.env = types.SimpleNamespace(DB=self.d1, BACKUPS=self.bucket)
        self.store = ObjectSql()
        for statement in backup.DO_SCHEMA:
            self.store.exec(statement)

    def step(self, now: int = NOW) -> int | None:
        """One alarm invocation at ``now`` (the clock moves there too)."""
        self.clock["ms"] = now * 1000
        return asyncio.run(self.backup.run(self.env, self.store, now))

    def save(self, doc: str) -> None:
        self.store.exec(
            "INSERT INTO backup_state (id, doc) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET doc = excluded.doc", doc
        )

    def state(self) -> dict[str, Any]:
        return json.loads(self.store.exec("SELECT doc FROM backup_state").toArray()[0].doc)

    def finish(self) -> dict[str, Any]:
        """Run the job to its manifest, which it answers."""
        for _ in range(100):
            if self.step() is None:
                break
        state = self.state()
        assert state["last_status"] == "ok", state
        return json.loads(self.bucket.objects[state["last_key"] + layout.MANIFEST])

    def rows(self, manifest: dict[str, Any], table: str) -> tuple[list[str], list[list[Any]]]:
        """A table's manifest columns and the rows its parts hold."""
        [entry] = [entry for entry in manifest["tables"] if entry["name"] == table]
        parts = [gzip.decompress(self.bucket.objects[part["key"]]) for part in entry["parts"]]
        return entry["columns"], [json.loads(line) for part in parts for line in part.splitlines()]


@pytest.fixture
def job(monkeypatch: pytest.MonkeyPatch) -> Iterator[Job]:
    with stubbed_pyodide(monkeypatch) as stubs:
        from todofy.runtime import backup

        stubs["clock"]["ms"] = NOW * 1000
        yield Job(backup, stubs["clock"])


def test_a_job_exports_the_columns_it_was_planned_with(job, monkeypatch):
    """A release that adds a column while a job runs (0007 added two to summaries) must not mix two row widths:
    the pages and the manifest entry keep the columns of the code that planned the job."""
    monkeypatch.setitem(sql.TABLES, "summaries", SUMMARIES_BEFORE)
    assert job.step() is not None  # the release before plans the job
    monkeypatch.setitem(sql.TABLES, "summaries", sql.SUMMARIES)  # this release exports and finishes it
    columns, rows = job.rows(job.finish(), "summaries")
    assert columns == list(SUMMARIES_BEFORE.columns)
    assert rows == [["e1", 1, "Synthetic subject", "Synthetic summary", "m", "t1", 0]]


def test_a_job_saved_without_its_columns_starts_over_under_a_new_prefix(job):
    """The release before saved no columns, so the parts it stored may have another width: the job starts over,
    and its incomplete prefix is deleted once the new manifest is stored."""
    old = layout.job_prefix(NOW - 600)
    part = old + "summaries/00001.ndjson.gz"
    job.bucket.objects[part] = gzip.compress(b'["e1",1,"s","s","m","t1",0]\n')
    cursor = {"table": "summaries", "max_rid": 1, "last_rid": 1, "done": True, "parts": [{"key": part, "rows": 1}]}
    saved = {
        "next_run": NOW - 600,
        "failed_jobs": 0,
        "last_status": "ok",
        "last_backup_at": NOW - 7 * 86400,
        "last_key": "",
        "last_bytes": 0,
        "last_rows": 0,
        "failed_at": 0,
        "error_code": "",
        "job": {"prefix": old, "started_at": NOW - 600, "planned": True, "schema_version": "0006", "cursors": [cursor]},
    }
    job.store.exec("INSERT INTO backup_state (id, doc) VALUES (1, ?)", json.dumps(saved))
    manifest = job.finish()
    columns, rows = job.rows(manifest, "summaries")
    assert columns == list(sql.SUMMARIES.columns) and len(rows[0]) == len(columns)
    assert manifest["started_at"] == layout.timestamp(NOW) and part not in job.bucket.objects


def saved_state(**fields: Any) -> str:
    """A backup_state document, as this release saves it."""
    state = {
        "next_run": layout.next_run(NOW, skip_today=True),
        "failed_jobs": 0,
        "last_status": "ok",
        "last_backup_at": NOW - 7 * 86400,
        "last_key": "",
        "last_bytes": 0,
        "last_rows": 0,
        "failed_at": 0,
        "error_code": "",
        "job": None,
    }
    return json.dumps(state | fields)


def test_a_failed_job_does_not_restart_at_once(job):
    job.store.exec(
        "INSERT INTO backup_state (id, doc) VALUES (1, ?)",
        saved_state(failed_jobs=1, last_status="failed", next_run=NOW + 3600),
    )
    assert job.step() is None and job.state()["job"] is None
    assert job.backup.next_run(job.env, job.store) == NOW + 3600


def test_a_state_saved_while_todofy_copied_tasks_keeps_its_last_backup_and_slot(job):
    """The release before saved ``tasks_included``, which this one lacks: the last backup and the next slot
    load, so the release starts no job at once and the health page keeps the last backup."""
    job.store.exec("INSERT INTO backup_state (id, doc) VALUES (1, ?)", saved_state(tasks_included=True))
    assert job.step() is None and job.state()["job"] is None
    assert job.backup.last_backup_at(job.store) == NOW - 7 * 86400
    assert job.backup.next_run(job.env, job.store) == layout.next_run(NOW, skip_today=True)


def test_a_job_planned_with_tasks_starts_over_without_it(job):
    """A job the release before planned holds Tasks cursors (``source``, ``key``) this release cannot export:
    it is dropped, and the job that replaces it writes Todofy's tables only."""
    old = layout.job_prefix(NOW - 60)
    cursors = [
        {
            "table": "tasks",
            "max_rid": 5,
            "columns": ["id"],
            "last_rid": 0,
            "done": False,
            "parts": [],
            "source": "tasks",
            "key": ["id"],
        },
    ]
    planned = {
        "prefix": old,
        "started_at": NOW - 60,
        "planned": True,
        "schema_version": "0014",
        "cursors": cursors,
        "tasks_schema": "0008",
        "tasks_change_start": 1,
        "tasks_change_end": 1,
    }
    job.store.exec(
        "INSERT INTO backup_state (id, doc) VALUES (1, ?)",
        saved_state(job=planned, next_run=NOW - 600, tasks_included=True),
    )
    manifest = job.finish()
    assert manifest["started_at"] == layout.timestamp(NOW) and "tasks" not in manifest
    assert {entry["name"] for entry in manifest["tables"]} == set(sql.TABLES)


def test_a_slot_the_weekly_releases_stored_counts_as_the_days_slot(job):
    """The last weekly backup (Sunday NOW) stored the next Sunday's slot. After the release that backs up daily, the
    first daily job comes at 10:00 on the day of the release, at once when that has passed, and on the Monday when the
    release comes that Sunday; the alarm and the health page say so."""
    sunday = NOW - 600
    monday, early = sunday + 86400, sunday + 86400 - 2 * 3600
    job.save(saved_state(last_backup_at=sunday + 60, next_run=sunday + 7 * 86400))

    def next_at(now: int) -> str:
        return job.backup.overview(job.env, job.store, now)["next_backup_at"]

    assert next_at(sunday + 5 * 3600) == layout.timestamp(monday)
    assert next_at(early) == layout.timestamp(monday)
    wednesday = sunday + 3 * 86400 + 5 * 3600
    assert next_at(wednesday) == layout.timestamp(wednesday)
    assert job.step(early) is None and job.state()["job"] is None
    assert job.backup.next_run(job.env, job.store) == monday
    # The alarm comes a little after 10:00: the job starts.
    assert job.step(monday + 1) is not None
    state = job.state()
    assert state["job"]["prefix"] == layout.job_prefix(monday + 1) and state["next_run"] == sunday + 7 * 86400


def test_the_daily_slots_and_retries_stay_where_they_are(job):
    """What the daily code stores is never moved: the next day's slot after a backup that finished before 10:00 (no
    second backup that day), and a failed job's retry six hours on."""
    monday = NOW - 600 + 86400
    finished = monday - 5 * 3600
    job.save(saved_state(last_backup_at=finished, next_run=layout.next_run(finished, skip_today=True)))
    assert job.step(monday - 1) is None and job.state()["job"] is None
    assert job.step(monday + 1) is None and job.state()["job"] is None
    assert job.backup.next_run(job.env, job.store) == monday + 86400
    retry = monday + 300 + 6 * 3600
    job.save(saved_state(failed_jobs=1, last_status="failed", next_run=retry))
    assert job.step(monday + 3600) is None
    assert job.backup.next_run(job.env, job.store) == retry
