"""The pure parts of the daily backup's second copy (runtime/second_copy.py runs it; docs/backup-second-copies.md).

The newest complete backup goes from the private bucket into Todofy's Dropbox namespace ``todofy-copies`` through
Storage's BackupObjects (binding BACKUP_COPIES): each part its manifest names, table by table, then the manifest, each
under the key it has in the bucket (``backups/<job start>/...``), so a copy is complete only once its manifest is there.
These are the rules of the TypeScript apps' ``@ziyixi/backup-copy`` (packages/backup-copy/README.md), which this
Python Worker cannot import: the same keys, step bounds, retries, failure codes, statuses, counters and warnings.

- A step creates at most OBJECTS_PER_STEP objects or STEP_BYTES of them (at least one), CONTINUE_MS apart. A create is
  sent with the object's Dropbox content hash (``content_hash``), which Storage and Dropbox check.
- A create that finds the key there (REVISION_CONFLICT) reads its metadata: the same size and content hash is that
  object copied before; anything else is ``copy_conflict``, which ends the job and never overwrites.
- A failed step is tried again RETRY_MS later from the object it stopped at, whose metadata it reads first (a create
  that landed is not sent again); MAX_ERRORS in a row end the job ``storage_error``. Storage's refusals end it at once.
- A job that ended failed is tried again from where it stopped FAILED_RETRY_MS later, MAX_FAILED_JOBS times for that
  backup; then the copy waits for a newer one. A backup deleted while a newer one exists is left for that one.
"""

import hashlib
import json
import re
from collections.abc import Iterable
from dataclasses import asdict, dataclass
from typing import Any, TypeGuard

MANIFEST = "manifest.json"
BACKUP_FORMAT = "todofy-d1-backup-v1"
# Dropbox's content hash block (https://www.dropbox.com/developers/reference/content-hash).
BLOCK_BYTES = 4 << 20
OBJECTS_PER_STEP = 10
STEP_BYTES = 32 << 20
MAX_OBJECT_BYTES = 32 << 20  # BackupObjects' limit on an object
MAX_MANIFEST_BYTES = 8 << 20
MAX_OBJECTS = 10_000
CONTINUE_MS = 1000
RETRY_MS = 60_000
MAX_ERRORS = 3
FAILED_RETRY_MS = 3_600_000
MAX_FAILED_JOBS = 3

# not_configured, waiting (a backup to copy, or none yet), copying, ok (the newest backup copied) or failed.
STATUSES = ("not_configured", "waiting", "copying", "ok", "failed")
# The codes a job ends failed with: the closed keys of second_copy_failed's metric.
FAILURES = (
    "storage_error",
    "caller_not_allowed",
    "quota_exceeded",
    "object_too_large",
    "bad_request",
    "key_invalid",
    "copy_conflict",
    "part_missing",
    "part_mismatch",
    "manifest_missing",
    "manifest_invalid",
    "too_many_objects",
)
# BackupObjects' refusals a job ends with at once; every other rejection is a failed step, tried again.
REFUSALS = {
    "CALLER_NOT_ALLOWED": "caller_not_allowed",
    "QUOTA_EXCEEDED": "quota_exceeded",
    "UPLOAD_TOO_LARGE": "object_too_large",
    "BAD_REQUEST": "bad_request",
}
# Storage's object key (storage.objects.v1 `Key`): relative ASCII, no empty, `.` or `..` segment.
KEY = re.compile(r"[A-Za-z0-9_.-][A-Za-z0-9_./-]{0,1023}")
INFINITY = float("inf")


def valid_key(key: str) -> bool:
    return KEY.fullmatch(key) is not None and all(part not in ("", ".", "..") for part in key.split("/"))


def content_hash(data: bytes) -> str:
    """Dropbox's content hash of bytes in memory: the SHA-256 of the SHA-256 digests of its 4 MiB blocks."""
    hasher = ContentHasher()
    hasher.update(data)
    return hasher.hexdigest()


class ContentHasher:
    """The content hash of bytes that arrive in chunks; holds at most one block that is not yet hashed."""

    def __init__(self) -> None:
        self._outer = hashlib.sha256()
        self._block = hashlib.sha256()
        self._filled = 0

    def update(self, data: bytes) -> None:
        view = memoryview(data)
        while view:
            take = min(BLOCK_BYTES - self._filled, len(view))
            self._block.update(view[:take])
            self._filled += take
            view = view[take:]
            if self._filled == BLOCK_BYTES:
                self._outer.update(self._block.digest())
                self._block, self._filled = hashlib.sha256(), 0

    def hexdigest(self) -> str:
        if self._filled:
            self._outer.update(self._block.digest())
            self._block, self._filled = hashlib.sha256(), 0
        return self._outer.hexdigest()


@dataclass(frozen=True, slots=True)
class SourceObject:
    key: str  # its key in the bucket and in the namespace
    bytes: int  # its size by the manifest


def copy_objects(manifest: str, prefix: str) -> list[SourceObject] | str:
    """A complete backup's parts in its manifest's order (core/backup.py), or ``manifest_invalid``."""
    try:
        value = json.loads(manifest)
    except ValueError:
        return "manifest_invalid"
    if not isinstance(value, dict) or value.get("format") != BACKUP_FORMAT or not isinstance(value.get("tables"), list):
        return "manifest_invalid"
    parts: list[SourceObject] = []
    for table in value["tables"]:
        if not isinstance(table, dict) or not isinstance(table.get("parts"), list):
            return "manifest_invalid"
        for part in table["parts"]:
            key, size = (part.get("key"), part.get("bytes")) if isinstance(part, dict) else (None, None)
            if not isinstance(key, str) or not key.startswith(prefix) or not _count(size):
                return "manifest_invalid"
            parts.append(SourceObject(key, size))
    return parts


def _count(value: object) -> TypeGuard[int]:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


@dataclass(frozen=True, slots=True)
class Newest:
    """The newest complete backup: its prefix and when it completed (ms)."""

    prefix: str
    backup_at: int


@dataclass
class Job:
    prefix: str
    backup_at: int
    started_at: int
    next_at: int
    errors: int = 0  # failed steps in a row
    offset: int = 0  # the next entry: the manifest's parts, then the manifest
    stat_first: bool = False  # the object at offset may have been created by a step that failed
    steps: int = 0
    created: int = 0
    existing: int = 0
    bytes: int = 0


@dataclass
class Copied:
    prefix: str
    backup_at: int
    copied_at: int
    objects: int


@dataclass
class Failed:
    prefix: str
    code: str
    at: int
    jobs: int
    offset: int


@dataclass
class State:
    since: int  # when the copy first found its binding (ms): a first copy's stale time runs from it
    copied: Copied | None = None
    failed: Failed | None = None
    job: Job | None = None

    def doc(self) -> dict[str, Any]:
        return asdict(self)


def load_state(document: dict[str, Any] | None) -> State | None:
    """The stored state, or None when there is none or another release wrote one this release cannot read."""
    if not isinstance(document, dict):
        return None
    try:
        return State(
            since=int(document["since"]),
            copied=None if document.get("copied") is None else Copied(**document["copied"]),
            failed=None if document.get("failed") is None else Failed(**document["failed"]),
            job=None if document.get("job") is None else Job(**document["job"]),
        )
    except (KeyError, TypeError, ValueError):
        return None


def start_at(state: State, newest: Newest | None) -> float | None:
    """When a job for the newest backup may start (0: at once), or None when there is none to copy."""
    if newest is None or (state.copied is not None and state.copied.prefix == newest.prefix):
        return None
    failed = state.failed
    if failed is None or failed.prefix != newest.prefix:
        return 0
    return None if failed.jobs >= MAX_FAILED_JOBS else failed.at + FAILED_RETRY_MS


def new_job(state: State, newest: Newest, now: int) -> Job:
    resumed = state.failed.offset if state.failed is not None and state.failed.prefix == newest.prefix else 0
    return Job(newest.prefix, newest.backup_at, now, now + CONTINUE_MS, offset=resumed, stat_first=resumed > 0)


def due(state: State | None, newest: Newest | None, *, configured: bool, held: bool = False) -> float:
    """When the next step is due (ms): INFINITY without the binding, while held and with nothing to copy."""
    if not configured or held:
        return INFINITY
    if state is None:
        return INFINITY if newest is None else 0
    if state.job is not None:
        return state.job.next_at
    at = start_at(state, newest)
    return INFINITY if at is None else at


def end(state: State, job: Job, code: str, newest: Newest | None, now: int) -> dict[str, Any]:
    """Ends the job: copied when ``code`` is 'done', dropped for a newer backup, or failed with ``code``. Answers the
    log fields (prefixes, counts and codes only)."""
    state.job = None
    counts = {"steps": job.steps, "created": job.created, "existing": job.existing, "bytes": job.bytes}
    if code == "done":
        state.copied = Copied(job.prefix, job.backup_at, now, job.offset)
        state.failed = None
        return {"copied": job.prefix, **counts}
    if code in ("manifest_missing", "part_missing") and newest is not None and newest.prefix != job.prefix:
        # The backup's retention deleted it for a newer one: that one is copied instead.
        return {"superseded": job.prefix, **counts}
    jobs = state.failed.jobs + 1 if state.failed is not None and state.failed.prefix == job.prefix else 1
    state.failed = Failed(job.prefix, code, now, jobs, job.offset)
    return {"failed": code, "prefix": job.prefix, "jobs": jobs, **counts}


@dataclass(frozen=True, slots=True)
class Facts:
    """What the status reports of the copy (packages/backup-copy status.ts ``CopyFacts``)."""

    status: str
    copied_at: int | None = None
    backup_at: int | None = None
    code: str | None = None
    since: int | None = None


NOT_CONFIGURED = Facts("not_configured")


def facts(state: State | None, newest: Newest | None, *, configured: bool) -> Facts:
    if not configured:
        return NOT_CONFIGURED
    copied = state.copied if state is not None else None
    code = state.failed.code if state is not None and state.failed is not None else None
    if state is not None and state.job is not None:
        status = "copying"
    elif code is not None:
        status = "failed"
    elif copied is not None and newest is not None and copied.prefix == newest.prefix:
        status = "ok"
    else:
        status = "waiting"
    return Facts(
        status,
        copied.copied_at if copied else None,
        copied.backup_at if copied else None,
        code,
        state.since if state is not None else None,
    )


@dataclass(frozen=True, slots=True)
class Warning:
    code: str  # second_copy_failed | second_copy_stale
    metrics: dict[str, int]


def ops(copy: Facts, now_ms: int, stale_ms: int) -> tuple[dict[str, int], list[Warning]]:
    """ops-v1's view: the counters second_copy_at_ms and second_copy_backup_at_ms once a copy completed; the warning
    second_copy_failed (its code counted) while the last job failed and none completed since; and the warning
    second_copy_stale when the copied backup completed more than ``stale_ms`` ago (``age_seconds``), or there is none
    ``stale_ms`` after the copy found its binding (``has_copy`` 0). Nothing when not configured."""
    counters: dict[str, int] = {}
    warnings: list[Warning] = []
    if copy.status == "not_configured":
        return counters, warnings
    if copy.copied_at is not None and copy.backup_at is not None:
        counters["second_copy_at_ms"] = copy.copied_at
        counters["second_copy_backup_at_ms"] = copy.backup_at
    if copy.code is not None:
        warnings.append(Warning("second_copy_failed", {copy.code: 1}))
    since = copy.backup_at if copy.backup_at is not None else copy.since
    if since is not None and now_ms - since > stale_ms:
        metrics = (
            {"has_copy": 0}
            if copy.backup_at is None
            else {"age_seconds": max((now_ms - copy.backup_at) // 1000, 0), "has_copy": 1}
        )
        warnings.append(Warning("second_copy_stale", metrics))
    return counters, warnings


def holds(answer: Any, size: int, digest: str) -> bool:
    """An answer (ObjectMetadata wire JSON, as a dict) that holds exactly these bytes."""
    return isinstance(answer, dict) and answer.get("size_bytes") == size and answer.get("content_hash") == digest


def refusal(reason: str) -> str | None:
    return REFUSALS.get(reason)


def plan(parts: Iterable[SourceObject], manifest_key: str, manifest_bytes: int) -> list[SourceObject]:
    return [*parts, SourceObject(manifest_key, manifest_bytes)]
