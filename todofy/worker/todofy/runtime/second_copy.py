"""The daily backup's second copy, run by the coordinator's alarm loop (core/second_copy.py has the rules).

TodofyCore copies its newest complete backup from BACKUPS into the Dropbox namespace ``todofy-copies`` through
Storage's BackupObjects, a TypeScript entrypoint this Python Worker calls over JS RPC on its service binding
BACKUP_COPIES (props ``{app: todofy, namespace: todofy-copies}``): ``create(key, size, content hash, body stream)``
and ``stat(key)``. The body is a JS ReadableStream: of the bytes already read for a part that fits one 4 MiB
content-hash block (read once), else the body of a second read pinned to the first one's ETag (the first streamed a
chunk at a time into the hash), so no part above 4 MiB is held whole.

The alarm takes a copy step only when no backup job holds the ledger (``backup.run`` returned None, so never while a
job runs; the invocation that ends a job only starts the copy's) and no summary or op-run step ran in that invocation;
a step reads R2 and calls BackupObjects, no D1. The state is one JSON document in the object's SQLite
(``second_copy_state``), which no backup holds (they hold D1 only); losing it starts the newest backup's copy again,
whose objects then answer REVISION_CONFLICT and their metadata. Without the binding nothing is copied and Ops hears
nothing. Logs carry prefixes, counts and codes only.
"""

import json
import re
from typing import Any

import js

from todofy.core import second_copy as rules
from todofy.core.ops import BACKUP_STALE
from todofy.runtime import backup
from todofy.runtime.interop import to_js

DO_SCHEMA = ("CREATE TABLE IF NOT EXISTS second_copy_state (id INTEGER PRIMARY KEY CHECK (id = 1), doc TEXT NOT NULL)",)
# second_copy_stale: the copied backup is older than backup_stale's three days.
STALE_MS = BACKUP_STALE * 1000
REASON = re.compile(r"(?:^|\W)([A-Z][A-Z_]{0,47})$")


def _log(**fields: Any) -> None:
    print(json.dumps({"second_copy": fields}))


def _copies(env: Any) -> Any | None:
    return getattr(env, "BACKUP_COPIES", None)


def _bucket(env: Any) -> Any | None:
    return getattr(env, "BACKUPS", None)


def configured(env: Any) -> bool:
    return _copies(env) is not None and _bucket(env) is not None


def _load(store: Any) -> rules.State | None:
    rows = store.exec("SELECT doc FROM second_copy_state WHERE id = 1").toArray()
    if not rows:
        return None
    try:
        return rules.load_state(json.loads(rows[0].doc))
    except ValueError:
        return None


def _save(store: Any, state: rules.State) -> None:
    store.exec(
        "INSERT INTO second_copy_state (id, doc) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET doc = excluded.doc",
        json.dumps(state.doc()),
    )


def _newest(store: Any) -> rules.Newest | None:
    complete = backup.last_complete(store)
    return None if complete is None else rules.Newest(complete[0], complete[1] * 1000)


def due_ms(env: Any, store: Any) -> float:
    """When the next copy step is due (epoch ms); infinite without the binding (nothing read) or nothing to copy."""
    if not configured(env):
        return rules.INFINITY
    return rules.due(_load(store), _newest(store), configured=True)


def facts(env: Any, store: Any) -> rules.Facts:
    """The status's view of the copy: not_configured without the binding, and then nothing is read."""
    if not configured(env):
        return rules.NOT_CONFIGURED
    return rules.facts(_load(store), _newest(store), configured=True)


def _plain(answer: Any) -> Any:
    """A JS answer (or one the SDK converted already) as Python values."""
    return answer.to_py() if hasattr(answer, "to_py") else answer


def _bytes(buffer: Any) -> bytes:
    """An ArrayBuffer's bytes: the SDK's R2 binding answers a memoryview, a plain JS one a JsProxy."""
    return buffer.to_bytes() if hasattr(buffer, "to_bytes") else bytes(buffer)


def _reason(error: Exception) -> str:
    """The Storage reason a BackupObjects rejection carries (``Error: REVISION_CONFLICT``), else ''."""
    message = getattr(error, "message", None)
    match = REASON.search(message if isinstance(message, str) else str(error))
    return match.group(1) if match else ""


async def _hash_stream(body: Any) -> str:
    hasher = rules.ContentHasher()
    reader = body.getReader()
    while True:
        chunk = await reader.read()
        if chunk.done:
            return hasher.hexdigest()
        hasher.update(chunk.value.to_bytes())


class _Changed(Exception):
    """The part changed between its two reads."""


async def _copy_object(bucket: Any, copies: Any, entry: rules.SourceObject, stat_first: bool) -> str:
    """Copies one object (or finds it copied): 'created', 'existing' or a code. A failed read or call raises."""
    if not rules.valid_key(entry.key):
        return "key_invalid"
    if entry.bytes > rules.MAX_OBJECT_BYTES:
        return "object_too_large"
    obj = await bucket.get(entry.key)
    if obj is None:
        return "part_missing"
    size = int(obj.size)
    if size != entry.bytes:
        await obj.body.cancel()
        return "part_mismatch"
    if size <= rules.BLOCK_BYTES:
        data = _bytes(await obj.arrayBuffer())
        digest = rules.content_hash(data)

        async def body() -> Any:
            return js.Response.new(to_js(data)).body

    else:
        digest = await _hash_stream(obj.body)
        etag = obj.etag

        async def body() -> Any:
            again = await bucket.get(entry.key, to_js({"onlyIf": {"etagMatches": etag}}))
            if again is None or not hasattr(again, "body"):
                raise _Changed("source_changed")
            return again.body

    async def found() -> str | None:
        answer = _plain(await copies.stat(entry.key))
        if not isinstance(answer, dict):
            return None
        return "existing" if rules.holds(answer, size, digest) else "copy_conflict"

    if stat_first and (outcome := await found()) is not None:
        return outcome
    try:
        created = _plain(await copies.create(entry.key, size, digest, await body()))
    except _Changed:
        raise
    except Exception as exc:
        reason = _reason(exc)
        if reason == "REVISION_CONFLICT" and (outcome := await found()) is not None:
            return outcome
        if (code := rules.refusal(reason)) is not None:
            return code
        raise
    if not rules.holds(created, size, digest):
        raise RuntimeError("create_unconfirmed")
    return "created"


async def _step(bucket: Any, copies: Any, job: rules.Job) -> str:
    """One step's copies: 'more' to come, 'done', or the code the job ends with."""
    manifest_key = job.prefix + rules.MANIFEST
    manifest = await bucket.get(manifest_key)
    if manifest is None:
        return "manifest_missing"
    manifest_bytes = int(manifest.size)
    if manifest_bytes > rules.MAX_MANIFEST_BYTES:
        await manifest.body.cancel()
        return "manifest_invalid"
    listed = rules.copy_objects(str(await manifest.text()), job.prefix)
    if isinstance(listed, str):
        return listed
    if len(listed) > rules.MAX_OBJECTS:
        return "too_many_objects"
    plan = rules.plan(listed, manifest_key, manifest_bytes)
    calls = read = 0
    while job.offset < len(plan):
        entry = plan[job.offset]
        if calls >= rules.OBJECTS_PER_STEP or (calls > 0 and read + entry.bytes > rules.STEP_BYTES):
            return "more"
        calls += 1
        read += entry.bytes
        outcome = await _copy_object(bucket, copies, entry, job.stat_first)
        if outcome == "created":
            job.created += 1
        elif outcome == "existing":
            job.existing += 1
        else:
            return outcome
        job.bytes += entry.bytes
        job.stat_first = False
        job.offset += 1
    return "done"


async def run(env: Any, store: Any, now: int) -> float:
    """Runs the copy step due at ``now`` (epoch ms), if any, and answers when the next is due (``due_ms``). With nothing
    copying, a newer complete backup starts a job, whose first step comes CONTINUE_MS later."""
    copies, bucket = _copies(env), _bucket(env)
    if copies is None or bucket is None:
        return rules.INFINITY
    newest = _newest(store)
    state = _load(store)
    if state is None:
        state = rules.State(since=now)
        _save(store, state)
    if state.job is None:
        at = rules.start_at(state, newest)
        if at is None or at > now or newest is None:
            return rules.INFINITY if at is None else at
        state.job = rules.new_job(state, newest, now)
        _save(store, state)
        return state.job.next_at
    job = state.job
    if job.next_at > now:
        return job.next_at
    job.steps += 1
    try:
        outcome = await _step(bucket, copies, job)
        job.errors = 0
        if outcome == "more":
            job.next_at = now + rules.CONTINUE_MS
        else:
            _log(**rules.end(state, job, outcome, newest, now))
    except Exception as exc:  # noqa: BLE001  # a failed step is counted and retried, never thrown
        # R2, Storage or the RPC failed (or a bug): the step runs again from this object, its metadata read first.
        job.errors += 1
        job.stat_first = True
        job.next_at = now + rules.RETRY_MS
        _log(error=type(exc).__name__, prefix=job.prefix, errors=job.errors)
        if job.errors >= rules.MAX_ERRORS:
            _log(**rules.end(state, job, "storage_error", newest, now))
    # A newer backup waiting (one completed meanwhile, or this one was left for it) starts its job at once.
    if state.job is None and newest is not None and rules.start_at(state, newest) == 0:
        state.job = rules.new_job(state, newest, now)
    _save(store, state)
    if state.job is not None:
        return state.job.next_at
    at = rules.start_at(state, newest)
    return rules.INFINITY if at is None else at
