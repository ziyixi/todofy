"""The backup's second copy (core/second_copy.py, runtime/second_copy.py) on host CPython: Dropbox's content hash, the
manifest's parts, and the copy job over an in-memory bucket and BackupObjects namespace (the object's SQLite is host
SQLite, host_support.py): parts in order then the manifest, bounded steps, a create that landed found by its
metadata, an existing key, a different one refused, refusals, retries, a newer backup taking the place of a deleted
one, and what ops-v1 reports; and TodofyCore's alarm loop, which takes a copy step only while no backup job holds the
ledger and in an invocation without a summary step. tests/runtime/test_second_copy.py copies through a real service
binding. Synthetic only.
"""

import asyncio
import dataclasses
import hashlib
import json
import os
import sys
import types
from collections.abc import Iterator
from typing import Any

import pytest

from tests.unit.host_support import D1, ObjectSql, stubbed_pyodide
from todofy.core import ops
from todofy.core import second_copy as rules

T0 = 1_795_000_000_000  # ms
FIRST = "backups/2026-11-18T100000Z/"
SECOND = "backups/2026-11-19T100000Z/"
BACKUP_AT = T0 // 1000 - 600  # the first backup finished ten minutes before T0 (Unix seconds)


def dropbox_hash(data: bytes) -> str:
    """Dropbox's content hash, computed apart from core/second_copy.py."""
    blocks = [data[at : at + (4 << 20)] for at in range(0, len(data), 4 << 20)]
    return hashlib.sha256(b"".join(hashlib.sha256(block).digest() for block in blocks)).hexdigest()


def test_the_content_hash_is_dropbox_s_in_memory_and_a_chunk_at_a_time() -> None:
    data = os.urandom(9 << 20)
    assert rules.content_hash(b"") == hashlib.sha256(b"").hexdigest()
    assert rules.content_hash(data) == dropbox_hash(data)
    hasher = rules.ContentHasher()
    for at in range(0, len(data), 1_000_003):
        hasher.update(data[at : at + 1_000_003])
    assert hasher.hexdigest() == dropbox_hash(data)


def manifest(prefix: str, sizes: list[int]) -> tuple[bytes, list[dict[str, Any]]]:
    parts = [
        {"key": f"{prefix}t/{index + 1:05d}.ndjson.gz", "rows": 1, "bytes": size} for index, size in enumerate(sizes)
    ]
    tables = [{"name": "t", "parts": parts}, {"name": "empty", "parts": []}]
    return json.dumps({"format": rules.BACKUP_FORMAT, "tables": tables}).encode(), parts


def test_a_manifest_names_its_parts_in_order() -> None:
    text, parts = manifest(FIRST, [3, 4])
    expected = [rules.SourceObject(part["key"], part["bytes"]) for part in parts]
    assert rules.copy_objects(text.decode(), FIRST) == expected
    for bad in (
        "not json",
        json.dumps({"format": "other", "tables": []}),
        json.dumps({"format": rules.BACKUP_FORMAT, "tables": "no"}),
        json.dumps({"format": rules.BACKUP_FORMAT, "tables": [{"parts": [{"key": "elsewhere/x", "bytes": 1}]}]}),
        json.dumps({"format": rules.BACKUP_FORMAT, "tables": [{"parts": [{"key": FIRST + "x", "bytes": True}]}]}),
    ):
        assert rules.copy_objects(bad, FIRST) == "manifest_invalid", bad
    assert rules.valid_key(FIRST + "t/00001.ndjson.gz")
    assert not rules.valid_key(FIRST + "../escape") and not rules.valid_key("/root") and not rules.valid_key("a//b")


class JsError(Exception):
    """A rejection as Pyodide raises it: its message is the JS Error's."""

    def __init__(self, message: str) -> None:
        super().__init__(f"Error: {message}")
        self.message = message


class Buffer:
    def __init__(self, data: bytes) -> None:
        self.data = data

    def to_bytes(self) -> bytes:
        return self.data


class Stream:
    """A ReadableStream of ``data`` in 1 MiB chunks: getReader().read(), and cancel()."""

    def __init__(self, data: bytes) -> None:
        self.data, self.cancelled = data, False

    def getReader(self) -> Any:
        chunks = iter([self.data[at : at + (1 << 20)] for at in range(0, len(self.data), 1 << 20)])

        async def read() -> Any:
            chunk = next(chunks, None)
            return types.SimpleNamespace(done=chunk is None, value=None if chunk is None else Buffer(chunk))

        return types.SimpleNamespace(read=read)

    async def cancel(self) -> None:
        self.cancelled = True

    def read_all(self) -> bytes:
        return self.data


class Bucket:
    """R2's get, with onlyIf etagMatches (a mismatch answers the object without its body), in memory."""

    def __init__(self) -> None:
        self.objects: dict[str, tuple[bytes, str]] = {}
        self.reads: list[str] = []
        self.failing: set[str] = set()
        self._etags = 0

    def put(self, key: str, data: bytes) -> None:
        self._etags += 1
        self.objects[key] = (data, f"e{self._etags}")

    async def get(self, key: str, options: Any = None) -> Any:
        self.reads.append(key)
        if key in self.failing:
            self.failing.discard(key)
            raise JsError("synthetic R2 failure")
        if key not in self.objects:
            return None
        data, etag = self.objects[key]
        head = {"key": key, "size": len(data), "etag": etag}
        wanted = (options or {}).get("onlyIf", {}).get("etagMatches")
        if wanted is not None and wanted != etag:
            return types.SimpleNamespace(**head)

        async def array_buffer() -> memoryview:
            return memoryview(data)  # as the SDK's R2 binding answers it

        async def text() -> str:
            return data.decode()

        return types.SimpleNamespace(**head, body=Stream(data), arrayBuffer=array_buffer, text=text)


class Copies:
    """BackupObjects in memory: create-only with the length and content hash checked, stat, faults and every call."""

    def __init__(self) -> None:
        self.objects: dict[str, tuple[bytes, str]] = {}
        self.calls: list[tuple[str, str]] = []
        self.fault: dict[str, Any] = {}

    async def create(self, key: str, size: int, digest: str, body: Stream) -> dict[str, Any]:
        self.calls.append(("create", key))
        data = body.read_all()
        if len(data) != size:
            raise JsError("UPLOAD_LENGTH_MISMATCH")
        if dropbox_hash(data) != digest:
            raise JsError("UPLOAD_HASH_MISMATCH")
        if self.fault.get("create", 0) > 0:
            self.fault["create"] -= 1
            if self.fault.get("land") and key not in self.objects:
                self.objects[key] = (data, digest)
            raise JsError(self.fault.get("reason", "UNAVAILABLE"))
        if key in self.objects:
            raise JsError("REVISION_CONFLICT")
        self.objects[key] = (data, digest)
        return self.metadata(key)

    async def stat(self, key: str) -> dict[str, Any] | None:
        self.calls.append(("stat", key))
        return self.metadata(key) if key in self.objects else None

    def metadata(self, key: str) -> dict[str, Any]:
        data, digest = self.objects[key]
        return {"key": key, "revision": "r1", "size_bytes": len(data), "content_hash": digest}

    def creates(self) -> list[str]:
        return [key for method, key in self.calls if method == "create"]


class Copy:
    """The copy of one object's state, its BACKUPS and BACKUP_COPIES, at a settable clock."""

    def __init__(self, module: Any, clock: dict[str, int]) -> None:
        self.module, self.clock = module, clock
        self.bucket, self.copies = Bucket(), Copies()
        self.env = types.SimpleNamespace(BACKUPS=self.bucket, BACKUP_COPIES=self.copies)
        self.store = ObjectSql()
        from todofy.runtime import backup

        for statement in (*backup.DO_SCHEMA, *module.DO_SCHEMA):
            self.store.exec(statement)

    def backup(self, prefix: str, sizes: list[int], finished: int = BACKUP_AT) -> list[dict[str, Any]]:
        """Puts a complete backup in the bucket and records it as the newest, as runtime/backup.py does."""
        text, parts = manifest(prefix, sizes)
        for index, part in enumerate(parts):
            self.bucket.put(part["key"], os.urandom(part["bytes"]) if index % 2 else bytes([index]) * part["bytes"])
        self.bucket.put(prefix + rules.MANIFEST, text)
        doc = {"last_status": "ok", "last_backup_at": finished, "last_key": prefix, "job": None}
        self.store.exec(
            "INSERT INTO backup_state (id, doc) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET doc = excluded.doc",
            json.dumps(doc),
        )
        return parts

    def run(self, now: int, env: Any = None) -> float:
        self.clock["ms"] = now
        return asyncio.run(self.module.run(env or self.env, self.store, now))

    def state(self) -> rules.State | None:
        return self.module._load(self.store)

    def steps(self, now: int) -> list[int]:
        """Runs the job's steps, each when it is due from ``now``; answers how many creates each made."""
        per_step, at = [], now
        while (state := self.state()) is not None and state.job is not None:
            before = len(self.copies.creates())
            due = self.run(at)
            per_step.append(len(self.copies.creates()) - before)
            at = int(due) if due != rules.INFINITY else at
        return per_step

    def drive(self, now: int = T0, limit: int = 50) -> int:
        """Runs each step when it is due from ``now`` until no job runs; answers the last time."""
        at = now
        for _ in range(limit):
            due = self.run(at)
            state = self.state()
            if state is None or state.job is None:
                return at
            at = max(int(due), at)
        raise AssertionError("the copy did not end")


@pytest.fixture
def copy(monkeypatch: pytest.MonkeyPatch) -> Iterator[Copy]:
    with stubbed_pyodide(monkeypatch) as stubs:
        response = types.SimpleNamespace(new=lambda data: types.SimpleNamespace(body=Stream(bytes(data))))
        vars(sys.modules["js"]).update(Response=response)
        from todofy.runtime import second_copy

        yield Copy(second_copy, stubs["clock"])


def test_without_the_binding_or_the_bucket_nothing_is_copied_or_stored(copy: Copy) -> None:
    copy.backup(FIRST, [10])
    for env in (types.SimpleNamespace(BACKUPS=copy.bucket), types.SimpleNamespace(BACKUP_COPIES=copy.copies)):
        assert copy.run(T0, env) == rules.INFINITY
        assert copy.module.due_ms(env, copy.store) == rules.INFINITY
        assert copy.module.facts(env, copy.store) == rules.NOT_CONFIGURED
    assert copy.state() is None and copy.bucket.reads == [] and copy.copies.calls == []


def test_copies_the_parts_in_order_then_the_manifest_byte_for_byte_ten_a_step(copy: Copy) -> None:
    parts = copy.backup(FIRST, [100 + index for index in range(23)])
    # The first call starts the job; its first step comes a second later.
    assert copy.run(T0) == T0 + rules.CONTINUE_MS
    assert copy.copies.calls == [] and copy.module.facts(copy.env, copy.store).status == "copying"
    assert copy.steps(T0 + rules.CONTINUE_MS) == [10, 10, 4]
    assert copy.copies.creates() == [*(part["key"] for part in parts), FIRST + rules.MANIFEST]
    for key, (data, _etag) in copy.bucket.objects.items():
        assert copy.copies.objects[key] == (data, dropbox_hash(data))
    state = copy.state()
    assert state is not None and state.job is None and state.failed is None and state.copied is not None
    assert state.copied == rules.Copied(FIRST, BACKUP_AT * 1000, state.copied.copied_at, 24)
    facts = copy.module.facts(copy.env, copy.store)
    assert facts.status == "ok" and facts.backup_at == BACKUP_AT * 1000
    # Nothing more to copy until a newer backup completes, and nothing is read meanwhile.
    reads = len(copy.bucket.reads)
    assert copy.module.due_ms(copy.env, copy.store) == rules.INFINITY
    assert copy.run(T0 + 600_000) == rules.INFINITY and len(copy.bucket.reads) == reads


def test_a_part_above_one_block_is_read_twice_and_never_more_than_32_mib_a_step(copy: Copy) -> None:
    mib = 1 << 20
    parts = copy.backup(FIRST, [20 * mib, 20 * mib, 5 * mib, 3 * mib])
    copy.run(T0)
    assert copy.steps(T0 + rules.CONTINUE_MS) == [1, 4]
    reads = copy.bucket.reads
    assert reads.count(parts[0]["key"]) == 2 and reads.count(parts[3]["key"]) == 1
    for part in parts:
        data, _etag = copy.bucket.objects[part["key"]]
        assert copy.copies.objects[part["key"]][1] == dropbox_hash(data)


def test_a_part_that_changed_between_its_two_reads_fails_the_step(copy: Copy) -> None:
    parts = copy.backup(FIRST, [6 << 20])
    copy.run(T0)
    original = copy.bucket.get

    async def changing(key: str, options: Any = None) -> Any:
        if options is not None:
            copy.bucket.put(key, os.urandom(6 << 20))
        return await original(key, options)

    copy.bucket.get = changing  # type: ignore[method-assign]
    assert copy.run(T0 + rules.CONTINUE_MS) == T0 + rules.CONTINUE_MS + rules.RETRY_MS
    state = copy.state()
    assert state is not None and state.job is not None
    assert (state.job.errors, state.job.stat_first, state.job.offset) == (1, True, 0)
    assert copy.copies.creates() == [] and parts


def test_after_a_lost_answer_the_retry_finds_the_object_by_its_metadata(copy: Copy) -> None:
    parts = copy.backup(FIRST, [10, 20, 30])
    copy.run(T0)
    copy.copies.fault = {"create": 1, "land": True}
    failed = int(copy.run(T0 + rules.CONTINUE_MS))
    assert failed == T0 + rules.CONTINUE_MS + rules.RETRY_MS
    copy.drive(failed)
    assert copy.copies.creates() == [*(part["key"] for part in parts), FIRST + rules.MANIFEST]
    assert [key for method, key in copy.copies.calls if method == "stat"] == [parts[0]["key"]]
    state = copy.state()
    assert state is not None and state.copied is not None and state.copied.prefix == FIRST


def test_an_existing_key_with_the_same_bytes_is_copied_a_different_one_is_refused(copy: Copy) -> None:
    parts = copy.backup(FIRST, [10, 20])
    same, _etag = copy.bucket.objects[parts[0]["key"]]
    copy.copies.objects[parts[0]["key"]] = (same, dropbox_hash(same))
    copy.copies.objects[parts[1]["key"]] = (b"x" * 20, dropbox_hash(b"x" * 20))
    copy.drive()
    state = copy.state()
    assert state is not None and state.copied is None and state.failed is not None
    assert state.failed == rules.Failed(FIRST, "copy_conflict", state.failed.at, 1, 1)
    assert copy.copies.objects[parts[1]["key"]][0] == b"x" * 20
    assert FIRST + rules.MANIFEST not in copy.copies.objects


def test_a_failed_job_is_tried_again_an_hour_later_three_times_then_waits_for_a_newer_backup(copy: Copy) -> None:
    parts = copy.backup(FIRST, [10, 20])
    copy.copies.objects[parts[1]["key"]] = (b"x" * 20, dropbox_hash(b"x" * 20))
    now = copy.drive()
    for jobs in range(1, rules.MAX_FAILED_JOBS):
        assert copy.module.due_ms(copy.env, copy.store) == now + rules.FAILED_RETRY_MS
        now = copy.drive(now + rules.FAILED_RETRY_MS)
        state = copy.state()
        assert state is not None and state.failed is not None
        assert (state.failed.code, state.failed.jobs, state.failed.offset) == ("copy_conflict", jobs + 1, 1)
    assert copy.module.due_ms(copy.env, copy.store) == rules.INFINITY
    assert copy.copies.creates().count(parts[0]["key"]) == 1
    copy.backup(SECOND, [10], finished=BACKUP_AT + 86_400)
    copy.drive(now + 10 * rules.FAILED_RETRY_MS)
    state = copy.state()
    assert state is not None and state.failed is None and state.copied is not None and state.copied.prefix == SECOND


def test_three_failed_steps_end_the_job_with_storage_error_and_refusals_end_it_at_once(copy: Copy) -> None:
    copy.backup(FIRST, [10])
    copy.run(T0)
    copy.copies.fault = {"create": rules.MAX_ERRORS}
    at = T0 + rules.CONTINUE_MS
    for _ in range(rules.MAX_ERRORS):
        at = int(copy.run(at))
    state = copy.state()
    assert state is not None and state.failed is not None and state.failed.code == "storage_error"
    assert at == T0 + rules.CONTINUE_MS + 2 * rules.RETRY_MS + rules.FAILED_RETRY_MS
    for reason, code in rules.REFUSALS.items():
        fresh = Copy(copy.module, copy.clock)
        fresh.backup(FIRST, [10])
        fresh.copies.fault = {"create": 1, "reason": reason}
        fresh.drive()
        state = fresh.state()
        assert state is not None and state.failed is not None and state.failed.code == code, reason


@pytest.mark.parametrize(
    ("prepare", "code"),
    [
        (lambda copy, parts: copy.bucket.objects.pop(parts[1]["key"]), "part_missing"),
        (lambda copy, parts: copy.bucket.put(parts[1]["key"], b"y" * 21), "part_mismatch"),
        (lambda copy, parts: copy.bucket.put(FIRST + rules.MANIFEST, b"not json"), "manifest_invalid"),
        (lambda copy, parts: copy.bucket.objects.pop(FIRST + rules.MANIFEST), "manifest_missing"),
    ],
)
def test_a_backup_that_cannot_be_copied_ends_with_its_code(copy: Copy, prepare: Any, code: str) -> None:
    parts = copy.backup(FIRST, [10, 20])
    prepare(copy, parts)
    copy.drive()
    state = copy.state()
    assert state is not None and state.failed is not None and state.failed.code == code
    assert FIRST + rules.MANIFEST not in copy.copies.objects


def test_a_backup_deleted_for_a_newer_one_is_left_for_it_without_a_failure(copy: Copy) -> None:
    copy.backup(FIRST, [10, 20])
    copy.run(T0)
    copy.backup(SECOND, [30], finished=BACKUP_AT + 3600)
    for key in [key for key in copy.bucket.objects if key.startswith(FIRST)]:
        del copy.bucket.objects[key]
    assert copy.run(T0 + rules.CONTINUE_MS) == T0 + 2 * rules.CONTINUE_MS
    state = copy.state()
    assert state is not None and state.failed is None and state.job is not None and state.job.prefix == SECOND
    copy.drive(T0 + 2 * rules.CONTINUE_MS)
    assert copy.copies.creates() == [SECOND + "t/00001.ndjson.gz", SECOND + rules.MANIFEST]


def test_a_state_another_release_wrote_starts_over(copy: Copy) -> None:
    copy.store.exec("INSERT INTO second_copy_state (id, doc) VALUES (1, ?)", json.dumps({"since": "x", "job": 1}))
    copy.backup(FIRST, [10])
    assert copy.module.due_ms(copy.env, copy.store) == 0
    copy.drive()
    state = copy.state()
    assert state is not None and state.copied is not None and state.copied.prefix == FIRST


class AlarmStorage:
    """The object's alarm, as the coordinator sets it."""

    def __init__(self) -> None:
        self.alarm: int | None = None

    async def getAlarm(self) -> int | None:  # the platform's names
        return self.alarm

    async def setAlarm(self, at: int) -> None:
        self.alarm = at


@pytest.fixture
def core(monkeypatch: pytest.MonkeyPatch) -> Iterator[tuple[Any, Copy]]:
    """TodofyCore on host CPython (as tests/unit/test_op_catalog.py builds it) with BACKUPS and BACKUP_COPIES, whose
    object's SQLite is the Copy's: the alarm loop reads the backup and copy state the Copy writes."""
    with stubbed_pyodide(monkeypatch) as stubs:
        response = types.SimpleNamespace(new=lambda data: types.SimpleNamespace(body=Stream(bytes(data))))
        vars(sys.modules["js"]).update(Response=response)
        from todofy.runtime import metrics, op_catalog, second_copy
        from todofy.runtime import ops as runtime_ops
        from todofy.runtime.coordinator import DO_SCHEMA, TodofyCore

        copy = Copy(second_copy, stubs["clock"])
        instance = TodofyCore.__new__(TodofyCore)
        instance.env = types.SimpleNamespace(
            DB=D1(), BACKUPS=copy.bucket, BACKUP_COPIES=copy.copies, GEMINI_DAILY_TOKEN_BUDGET="3000000"
        )
        instance.sql = copy.store
        instance.ctx = types.SimpleNamespace(storage=AlarmStorage())
        instance.running, instance.woken = False, False
        for statement in (*DO_SCHEMA, *metrics.DO_SCHEMA, *runtime_ops.DO_SCHEMA, *op_catalog.DO_SCHEMA):
            instance.sql.exec(statement)
        # No report, retention or metrics tick is due: an invocation's work is a summary, a run's or a copy's step.
        later = T0 // 1000 + 86_400
        instance.sql.exec("UPDATE control SET next_report = ?, next_maintenance = ? WHERE id = 1", later, later)
        instance.sql.exec("UPDATE metric_flush SET next_at = ? WHERE id = 1", later)
        yield instance, copy


def save_backup_state(copy: Copy, **doc: Any) -> None:
    copy.store.exec(
        "INSERT INTO backup_state (id, doc) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET doc = excluded.doc",
        json.dumps(doc),
    )


def test_the_alarm_copies_only_without_a_backup_job_and_after_due_mail(
    core: tuple[Any, Copy], monkeypatch: pytest.MonkeyPatch
) -> None:
    from todofy.runtime import backup, second_copy

    instance, copy = core
    parts = copy.backup(FIRST, [10, 20])
    # The copy's job for FIRST, its first step due a second later.
    assert copy.run(T0) == T0 + rules.CONTINUE_MS
    now = T0 + rules.CONTINUE_MS
    copy.clock["ms"] = now
    pending = copy.state()
    assert pending is not None and pending.job is not None and pending.job.steps == 0

    # A newer backup's job holds the ledger: the alarm ends at that job's next time before a copy step, though the
    # copy's own step is due (it reads only the newest complete backup, still FIRST).
    job = {"prefix": SECOND, "started_at": now // 1000, "planned": False, "schema_version": "", "errors": 0}
    finished = {"last_status": "ok", "last_backup_at": BACKUP_AT, "last_key": FIRST}
    save_backup_state(copy, **finished, next_run=0, job=job | {"cursors": []})
    assert backup.holds_ledger(instance.env, instance.sql, now // 1000)
    assert second_copy.due_ms(instance.env, instance.sql) <= now
    original, resumed = backup.run, []

    async def holding(env: Any, store: Any, at: int, *, may_start: bool = True) -> int:
        resumed.append(at)
        return now + 1000

    monkeypatch.setattr(backup, "run", holding)
    asyncio.run(instance._run())
    assert resumed == [now // 1000] and instance.ctx.storage.alarm == now + 1000
    assert copy.copies.calls == [] and copy.state() == pending

    # The job ended (FIRST still the newest complete backup) and a summary is due: that invocation takes the summary
    # step (the row's saved payload is gone, so it ends without a model call) and no copy step.
    monkeypatch.setattr(backup, "run", original)
    save_backup_state(copy, **finished, next_run=now // 1000 + 3600, job=None)
    instance.env.DB.insert(
        "mail_events",
        source_id="synthetic-source",
        event_id="00000000-0000-4000-8000-000000000001",
        payload_hash="0" * 64,
        payload=None,
        state="pending",
        next_attempt_at=0,
        created_at=now // 1000 - 60,
        updated_at=now // 1000 - 60,
    )
    asyncio.run(instance._run())
    assert [row["state"] for row in instance.env.DB.sql("SELECT state FROM mail_events")] == ["failed_summary"]
    assert copy.copies.calls == [] and copy.state() == pending

    # With nothing else due, the next invocation takes the copy's step.
    asyncio.run(instance._run())
    assert copy.copies.creates() == [*(part["key"] for part in parts), FIRST + rules.MANIFEST]
    state = copy.state()
    assert state is not None and state.job is None and state.copied is not None and state.copied.prefix == FIRST


DAY_MS = 86_400_000
STALE = ops.BACKUP_STALE * 1000


def test_ops_reports_the_counters_and_the_two_warnings_and_nothing_unconfigured() -> None:
    assert rules.ops(rules.NOT_CONFIGURED, T0, STALE) == ({}, [])
    copied = rules.Facts("ok", T0 - 3600_000, T0 - 7200_000, None, T0 - 10 * DAY_MS)
    counters = {"second_copy_at_ms": T0 - 3600_000, "second_copy_backup_at_ms": T0 - 7200_000}
    assert rules.ops(copied, T0, STALE) == (counters, [])
    failed = dataclasses.replace(copied, status="failed", code="storage_error")
    assert rules.ops(failed, T0, STALE)[1] == [rules.Warning("second_copy_failed", {"storage_error": 1})]
    old = dataclasses.replace(copied, backup_at=T0 - STALE - 1000)
    stale = rules.Warning("second_copy_stale", {"age_seconds": STALE // 1000 + 1, "has_copy": 1})
    assert rules.ops(old, T0, STALE)[1] == [stale]
    none = rules.Facts("waiting", since=T0 - STALE - 1)
    assert rules.ops(none, T0, STALE) == ({}, [rules.Warning("second_copy_stale", {"has_copy": 0})])
    assert rules.facts(None, None, configured=True).status == "waiting"


FACTS = ops.Facts(
    now=T0 // 1000,
    maintenance=False,
    processing_paused=False,
    active_events=2,
    attention_events=0,
    received_24h=63,
    oldest_due_at=None,
    carryover_open=0,
    gemini_used=1000,
    gemini_reserved=0,
    gemini_budget=3_000_000,
    gemini_calls=4,
    backup_bound=True,
    backup_active=False,
    backup_status="ok",
    last_backup_at=T0 // 1000 - 3600,
    guard=ops.NORMAL,
    public_host="todofy.example.com",
)


def test_the_ops_status_carries_the_second_copy_and_stays_within_the_contract() -> None:
    now_ms = FACTS.now * 1000
    plain = ops.status(FACTS)
    assert not any(name.startswith("second_copy") for name in plain["counters"])
    copied = rules.Facts("failed", now_ms - 3600_000, now_ms - STALE - 1000, "quota_exceeded", now_ms - 30 * DAY_MS)
    status = ops.status(dataclasses.replace(FACTS, second_copy=copied))
    assert status["counters"]["second_copy_at_ms"] == now_ms - 3600_000
    assert status["counters"]["second_copy_backup_at_ms"] == now_ms - STALE - 1000
    found = {signal["code"]: signal for signal in status["signals"]}
    assert found["second_copy_failed"]["severity"] == "warning"
    assert found["second_copy_failed"]["metrics"] == {"quota_exceeded": 1}
    assert found["second_copy_stale"]["metrics"] == {"age_seconds": STALE // 1000 + 1, "has_copy": 1}
    assert status["health"] == "degraded"
