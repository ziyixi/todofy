"""Create-only deduplicated backups (`kv-backup-v1`) and empty-disk restore via StorageObjects."""

from __future__ import annotations

import base64
import contextlib
import fcntl
import gzip
import hashlib
import hmac
import json
import os
import re
import tempfile
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

from jobkit import JobError, StorageObjects

from kv_store.engine import MAX_BLOB_BYTES, ChangelogRow, KvEngine, KvError

KV_BACKUP_INFO = b"todofy storage kv-backup v1"
KV_MANIFEST_FORMAT = "kv-backup-v1"
REPORT_KEY_RE = re.compile(r"^[0-9a-fA-F]{64}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
BASE_MANIFEST_RE = re.compile(r"^manifests/\d{4}-\d{2}-\d{2}T\d{6}Z-base\.json$")
DELTA_MANIFEST_RE = re.compile(r"^manifests/\d{4}-\d{2}-\d{2}T\d{6}Z-delta\.json$")
MAX_MANIFEST_BYTES = 16 * 1024 * 1024
# 16 MiB = 4,096 SQLite 4 KiB pages: page-aligned slices deduplicate unchanged segments across days and
# guarantee compressed objects stay well below Storage's 32 MiB hard object limit.
SNAPSHOT_CHUNK_BYTES = 16 * 1024 * 1024
DELTA_PAGE_ROWS = 5000
DELTA_PAGE_BYTES = 16 * 1024 * 1024
MAX_RESTORE_DB_BYTES = 8 * 1024 * 1024 * 1024


def kv_storage_key(report_key: str) -> str:
    """HKDF-SHA256 (RFC 5869, empty salt) matching `storage/deploy/deploy-vars.mjs:kvBackupKey`."""
    if REPORT_KEY_RE.fullmatch(report_key) is None:
        raise ValueError("report_key_invalid")
    prk = hmac.new(b"\0" * 32, bytes.fromhex(report_key), hashlib.sha256).digest()
    okm = hmac.new(prk, KV_BACKUP_INFO + b"\x01", hashlib.sha256).digest()
    return "sto_" + base64.urlsafe_b64encode(okm).decode().rstrip("=")


def _stamp_key(now: float) -> str:
    return time.strftime("%Y-%m-%dT%H%M%SZ", time.gmtime(now))


def _stamp_iso(now: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))


@contextlib.contextmanager
def _sync_lock(data_dir: Path) -> Iterator[None]:
    """Serializes `snapshot_base` and `flush_delta` processes operating on the same `data_dir`."""
    data_dir.mkdir(parents=True, exist_ok=True)
    lock_path = data_dir / ".sync.lock"
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        with contextlib.suppress(OSError):
            fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def _existing_remote_objects(storage: StorageObjects) -> set[str]:
    return set(storage.keys("objects/"))


def _upload_missing_blobs(
    engine: KvEngine,
    storage: StorageObjects,
    shas: list[str],
    remote_keys: set[str],
) -> tuple[list[dict[str, Any]], list[str]]:
    """Uploads only blobs not already present remotely; returns `(manifest_entries, newly_uploaded_shas)`."""
    manifest_entries: list[dict[str, Any]] = []
    uploaded_now: list[str] = []
    for sha in sorted(set(shas)):
        obj_key = f"objects/{sha}"
        stat = engine.stat_blobs([sha])[0]
        if not stat.known:
            raise KvError("INTERNAL", "KV_BACKUP_MISSING_BLOB", f"Missing metadata for blob {sha}")
        manifest_entries.append({"key": obj_key, "bytes": stat.size_bytes, "sha256": sha})
        if obj_key in remote_keys:
            uploaded_now.append(sha)
            continue
        blob_bytes = engine.get_blob(sha)
        if blob_bytes is None:
            raise KvError("INTERNAL", "KV_BACKUP_BLOB_UNAVAILABLE", f"Local blob {sha} missing before upload")
        storage.put(obj_key, blob_bytes)
        remote_keys.add(obj_key)
        uploaded_now.append(sha)
    return manifest_entries, uploaded_now


def _upload_snapshot_chunks(
    snap_db: Path,
    storage: StorageObjects,
    remote_keys: set[str],
    *,
    chunk_bytes: int = SNAPSHOT_CHUNK_BYTES,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], int]:
    """Streams `snap_db` in page-aligned slices, uploading deduplicated gzip chunks under `objects/<sha256>`."""
    parts: list[dict[str, Any]] = []
    seen_entries: dict[str, dict[str, Any]] = {}
    total_gz = 0
    with snap_db.open("rb") as handle:
        while True:
            raw_chunk = handle.read(chunk_bytes)
            if not raw_chunk and parts:
                break
            gz = gzip.compress(raw_chunk, compresslevel=6, mtime=0)
            sha = hashlib.sha256(gz).hexdigest()
            obj_key = f"objects/{sha}"
            if obj_key not in remote_keys:
                storage.put(obj_key, gz)
                remote_keys.add(obj_key)
            parts.append({"sha256": sha, "bytes": len(gz), "raw_bytes": len(raw_chunk)})
            seen_entries.setdefault(sha, {"key": obj_key, "bytes": len(gz), "sha256": sha})
            total_gz += len(gz)
            if not raw_chunk:
                break
    return parts, list(seen_entries.values()), total_gz


def _snapshot_base_locked(
    engine: KvEngine,
    storage: StorageObjects,
    *,
    ts: float,
    chunk_bytes: int = SNAPSHOT_CHUNK_BYTES,
) -> dict[str, Any]:
    engine.cleanup_temp_files()
    engine.prune_orphan_blobs()
    remote_keys = _existing_remote_objects(storage)
    with tempfile.TemporaryDirectory(prefix=".tmp-base-", dir=str(engine.data_dir)) as tmp:
        snap_db = Path(tmp) / "snapshot.db"
        snap_seq = engine.snapshot_to(snap_db)
        snap_parts, snap_entries, total_gz = _upload_snapshot_chunks(
            snap_db,
            storage,
            remote_keys,
            chunk_bytes=chunk_bytes,
        )

    live = engine.live_blobs()
    blob_entries, uploaded_shas = _upload_missing_blobs(engine, storage, [sha for sha, _, _, _ in live], remote_keys)
    merged_objects: dict[str, dict[str, Any]] = {entry["key"]: entry for entry in snap_entries}
    for entry in blob_entries:
        merged_objects.setdefault(entry["key"], entry)

    manifest_key = f"manifests/{_stamp_key(ts)}-base.json"
    manifest_doc: dict[str, Any] = {
        "format": KV_MANIFEST_FORMAT,
        "kind": "base",
        "created_at": _stamp_iso(ts),
        "base_manifest": None,
        "dirty_seq": snap_seq,
        "snapshot_sha256": snap_parts[0]["sha256"],
        "snapshot_parts": snap_parts,
        "objects": list(merged_objects.values()),
    }
    manifest_bytes = json.dumps(manifest_doc, separators=(",", ":"), sort_keys=True).encode("utf-8")
    storage.put(manifest_key, manifest_bytes, alone=True)
    engine.commit_base_meta(manifest_key, snap_seq, uploaded_shas)
    return {
        "status": "base_uploaded",
        "manifest": manifest_key,
        "dirty_seq": snap_seq,
        "snapshot_bytes": total_gz,
        "snapshot_chunks": len(snap_parts),
        "referenced_blobs": len(blob_entries),
        "uploaded_batches": storage.batches,
    }


def snapshot_base(
    engine: KvEngine,
    storage: StorageObjects,
    *,
    now: float | None = None,
    chunk_bytes: int = SNAPSHOT_CHUNK_BYTES,
) -> dict[str, Any]:
    """Writes a WAL-consistent daily base snapshot and deduplicated `kv-backup-v1` base manifest."""
    ts = time.time() if now is None else now
    with _sync_lock(engine.data_dir):
        return _snapshot_base_locked(engine, storage, ts=ts, chunk_bytes=chunk_bytes)


def _encode_delta_page(rows: list[ChangelogRow]) -> tuple[bytes, list[str]]:
    ops: list[dict[str, Any]] = []
    shas: list[str] = []
    for row in rows:
        if row.blob_sha256 is not None:
            shas.append(row.blob_sha256)
        ops.append(
            {
                "seq": row.seq,
                "namespace": row.namespace,
                "key": row.key,
                "op": row.op,
                "value_base64": base64.b64encode(row.value).decode("ascii") if row.value is not None else None,
                "blob_sha256": row.blob_sha256,
                "value_sha256": row.value_sha256,
                "size_bytes": row.size_bytes,
                "updated_ms": row.updated_ms,
                "fts_text": row.fts_text,
            }
        )
    gz = gzip.compress(
        json.dumps({"format": "kv-delta-v1", "ops": ops}, separators=(",", ":")).encode("utf-8"),
        compresslevel=6,
        mtime=0,
    )
    return gz, shas


def flush_delta(
    engine: KvEngine,
    storage: StorageObjects,
    *,
    now: float | None = None,
    page_rows: int = DELTA_PAGE_ROWS,
    page_bytes: int = DELTA_PAGE_BYTES,
) -> dict[str, Any]:
    """Hourly incremental sync: zero HTTP calls when clean; otherwise uploads paged delta chunks + blobs."""
    ts = time.time() if now is None else now
    if engine.dirty_seq() <= engine.flushed_seq():
        flushed = engine.flushed_seq()
        return {"status": "clean", "dirty_seq": flushed, "flushed_seq": flushed, "uploaded_batches": 0}

    with _sync_lock(engine.data_dir):
        dirty = engine.dirty_seq()
        flushed = engine.flushed_seq()
        if dirty <= flushed:
            return {"status": "clean", "dirty_seq": dirty, "flushed_seq": flushed, "uploaded_batches": 0}

        last_base = engine.get_meta("last_base_manifest", "")
        if not last_base or BASE_MANIFEST_RE.fullmatch(last_base) is None:
            return _snapshot_base_locked(engine, storage, ts=ts)

        cursor = flushed
        max_seq = flushed
        total_ops = 0
        delta_parts: list[dict[str, Any]] = []
        delta_entries: dict[str, dict[str, Any]] = {}
        referenced_shas: list[str] = []
        remote_keys: set[str] | None = None

        while True:
            page = engine.changelog_page(cursor, limit=page_rows, max_bytes=page_bytes)
            if not page:
                break
            if remote_keys is None:
                remote_keys = _existing_remote_objects(storage)
            part_gz, page_shas = _encode_delta_page(page)
            part_sha = hashlib.sha256(part_gz).hexdigest()
            part_key = f"objects/{part_sha}"
            if part_key not in remote_keys:
                storage.put(part_key, part_gz)
                remote_keys.add(part_key)
            delta_parts.append({"sha256": part_sha, "bytes": len(part_gz)})
            delta_entries.setdefault(part_key, {"key": part_key, "bytes": len(part_gz), "sha256": part_sha})
            referenced_shas.extend(page_shas)
            total_ops += len(page)
            cursor = page[-1].seq
            max_seq = cursor

        if not delta_parts:
            engine.advance_flushed_seq(last_base, dirty)
            return {"status": "clean", "dirty_seq": dirty, "flushed_seq": dirty, "uploaded_batches": 0}

        assert remote_keys is not None
        blob_entries, uploaded_shas = _upload_missing_blobs(engine, storage, referenced_shas, remote_keys)
        for entry in blob_entries:
            delta_entries.setdefault(entry["key"], entry)

        manifest_key = f"manifests/{_stamp_key(ts)}-delta.json"
        manifest_doc: dict[str, Any] = {
            "format": KV_MANIFEST_FORMAT,
            "kind": "delta",
            "created_at": _stamp_iso(ts),
            "base_manifest": last_base,
            "dirty_seq": max_seq,
            "delta_sha256": delta_parts[0]["sha256"],
            "delta_parts": delta_parts,
            "objects": list(delta_entries.values()),
        }
        manifest_bytes = json.dumps(manifest_doc, separators=(",", ":"), sort_keys=True).encode("utf-8")
        storage.put(manifest_key, manifest_bytes, alone=True)

        engine.mark_blobs_uploaded(uploaded_shas)
        engine.advance_flushed_seq(last_base, max_seq)
        return {
            "status": "delta_uploaded",
            "manifest": manifest_key,
            "base_manifest": last_base,
            "dirty_seq": max_seq,
            "ops": total_ops,
            "delta_chunks": len(delta_parts),
            "referenced_blobs": len(blob_entries),
            "uploaded_batches": storage.batches,
        }


def make_remote_blob_fetcher(storage: StorageObjects) -> Callable[[str], bytes]:
    """Returns a lazy blob fetcher reading `objects/<sha256>` from Storage."""

    def _fetch(sha256: str) -> bytes:
        return storage.read(f"objects/{sha256}", MAX_BLOB_BYTES)

    return _fetch


def _restore_base_file(base_doc: dict[str, Any], storage: StorageObjects, tmp_db: Path) -> None:
    raw_parts = base_doc.get("snapshot_parts")
    parts: list[dict[str, Any]]
    if isinstance(raw_parts, list) and raw_parts:
        parts = raw_parts
    else:
        snap_sha = str(base_doc.get("snapshot_sha256", ""))
        parts = [{"sha256": snap_sha}]

    written = 0
    with tmp_db.open("wb") as handle:
        for part in parts:
            if not isinstance(part, dict):
                raise JobError("manifest_invalid")
            sha = str(part.get("sha256", ""))
            if not SHA256_RE.fullmatch(sha):
                raise JobError("manifest_invalid")
            part_gz = storage.read(f"objects/{sha}", MAX_BLOB_BYTES)
            if hashlib.sha256(part_gz).hexdigest() != sha:
                raise JobError("snapshot_sha256_mismatch")
            raw_chunk = gzip.decompress(part_gz)
            expected_raw = part.get("raw_bytes")
            if isinstance(expected_raw, int) and len(raw_chunk) != expected_raw:
                raise JobError("snapshot_size_mismatch")
            written += len(raw_chunk)
            if written > MAX_RESTORE_DB_BYTES:
                raise JobError("snapshot_too_large")
            handle.write(raw_chunk)


def _apply_delta_doc(delta_doc: dict[str, Any], storage: StorageObjects, engine: KvEngine) -> None:
    raw_parts = delta_doc.get("delta_parts")
    shas: list[str]
    if isinstance(raw_parts, list) and raw_parts:
        shas = [str(item.get("sha256", "")) if isinstance(item, dict) else "" for item in raw_parts]
    else:
        shas = [str(delta_doc.get("delta_sha256", ""))]

    for sha in shas:
        if not SHA256_RE.fullmatch(sha):
            raise JobError("manifest_invalid")
        delta_gz = storage.read(f"objects/{sha}", MAX_BLOB_BYTES)
        if hashlib.sha256(delta_gz).hexdigest() != sha:
            raise JobError("delta_sha256_mismatch")
        payload = json.loads(gzip.decompress(delta_gz).decode("utf-8"))
        engine.apply_delta_rows(payload.get("ops", []))


def restore_from_storage(data_dir: Path, storage: StorageObjects, *, force: bool = False) -> dict[str, Any]:
    """Restores an empty data directory from the newest base manifest + subsequent delta manifests."""
    data_dir = Path(data_dir)
    data_dir.mkdir(parents=True, exist_ok=True)
    db_path = data_dir / "kv.db"
    if db_path.exists() and not force:
        return {"status": "already_present", "db_path": str(db_path)}

    manifest_keys = sorted(storage.keys("manifests/"))
    bases = [key for key in manifest_keys if BASE_MANIFEST_RE.fullmatch(key)]
    if not bases:
        return {"status": "empty_remote", "db_path": str(db_path)}

    latest_base = bases[-1]
    base_doc = json.loads(storage.read(latest_base, MAX_MANIFEST_BYTES).decode("utf-8"))
    if base_doc.get("format") != KV_MANIFEST_FORMAT or base_doc.get("kind") != "base":
        raise JobError("manifest_invalid")

    for sidecar in (data_dir / "kv.db-wal", data_dir / "kv.db-shm"):
        sidecar.unlink(missing_ok=True)
    tmp_db = data_dir / ".tmp-restore.db"
    try:
        _restore_base_file(base_doc, storage, tmp_db)
        tmp_db.replace(db_path)
    finally:
        tmp_db.unlink(missing_ok=True)

    deltas_applied = 0
    engine = KvEngine(data_dir)
    try:
        for key in manifest_keys:
            if key <= latest_base or not DELTA_MANIFEST_RE.fullmatch(key):
                continue
            delta_doc = json.loads(storage.read(key, MAX_MANIFEST_BYTES).decode("utf-8"))
            if delta_doc.get("format") != KV_MANIFEST_FORMAT or delta_doc.get("base_manifest") != latest_base:
                continue
            _apply_delta_doc(delta_doc, storage, engine)
            deltas_applied += 1
        integrity = engine.rebuild_after_restore()
        restored_seq = engine.dirty_seq()
        engine.set_meta("last_base_manifest", latest_base)
        engine.set_meta("flushed_seq", str(restored_seq))
        return {
            "status": "restored",
            "base_manifest": latest_base,
            "deltas_applied": deltas_applied,
            "dirty_seq": restored_seq,
            "integrity": integrity,
        }
    finally:
        engine.close()
