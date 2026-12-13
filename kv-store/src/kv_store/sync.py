"""Create-only deduplicated backups (`kv-backup-v1`) and empty-disk restore via StorageObjects."""

from __future__ import annotations

import base64
import gzip
import hashlib
import hmac
import json
import re
import tempfile
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

from jobkit import JobError, StorageObjects

from kv_store.engine import MAX_BLOB_BYTES, KvEngine, KvError

KV_BACKUP_INFO = b"todofy storage kv-backup v1"
KV_MANIFEST_FORMAT = "kv-backup-v1"
REPORT_KEY_RE = re.compile(r"^[0-9a-fA-F]{64}$")
BASE_MANIFEST_RE = re.compile(r"^manifests/\d{4}-\d{2}-\d{2}T\d{6}Z-base\.json$")
DELTA_MANIFEST_RE = re.compile(r"^manifests/\d{4}-\d{2}-\d{2}T\d{6}Z-delta\.json$")
MAX_MANIFEST_BYTES = 16 * 1024 * 1024
MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024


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


def snapshot_base(
    engine: KvEngine,
    storage: StorageObjects,
    *,
    now: float | None = None,
) -> dict[str, Any]:
    """Writes a WAL-consistent daily base snapshot and deduplicated `kv-backup-v1` base manifest."""
    ts = time.time() if now is None else now
    with tempfile.TemporaryDirectory(prefix="kv-base-") as tmp:
        snap_db = Path(tmp) / "snapshot.db"
        snap_seq = engine.snapshot_to(snap_db)
        gz_bytes = gzip.compress(snap_db.read_bytes(), compresslevel=6, mtime=0)
    snap_sha = hashlib.sha256(gz_bytes).hexdigest()
    snap_key = f"objects/{snap_sha}"

    remote_keys = _existing_remote_objects(storage)
    live = engine.live_blobs()
    blob_entries, uploaded_shas = _upload_missing_blobs(engine, storage, [sha for sha, _, _, _ in live], remote_keys)
    if snap_key not in remote_keys:
        storage.put(snap_key, gz_bytes)
        remote_keys.add(snap_key)

    manifest_key = f"manifests/{_stamp_key(ts)}-base.json"
    manifest_doc: dict[str, Any] = {
        "format": KV_MANIFEST_FORMAT,
        "kind": "base",
        "created_at": _stamp_iso(ts),
        "base_manifest": None,
        "dirty_seq": snap_seq,
        "snapshot_sha256": snap_sha,
        "objects": [{"key": snap_key, "bytes": len(gz_bytes), "sha256": snap_sha}, *blob_entries],
    }
    manifest_bytes = json.dumps(manifest_doc, separators=(",", ":"), sort_keys=True).encode("utf-8")
    storage.put(manifest_key, manifest_bytes, alone=True)

    engine.mark_blobs_uploaded(uploaded_shas)
    engine.set_meta("last_base_manifest", manifest_key)
    engine.set_meta("last_base_seq", str(snap_seq))
    engine.set_meta("flushed_seq", str(snap_seq))
    engine.prune_changelog(snap_seq)
    return {
        "status": "base_uploaded",
        "manifest": manifest_key,
        "dirty_seq": snap_seq,
        "snapshot_bytes": len(gz_bytes),
        "referenced_blobs": len(blob_entries),
        "uploaded_batches": storage.batches,
    }


def flush_delta(
    engine: KvEngine,
    storage: StorageObjects,
    *,
    now: float | None = None,
) -> dict[str, Any]:
    """Hourly incremental sync: zero HTTP calls when clean; otherwise uploads new blobs + delta manifest."""
    ts = time.time() if now is None else now
    dirty = engine.dirty_seq()
    flushed = engine.flushed_seq()
    if dirty <= flushed:
        return {"status": "clean", "dirty_seq": dirty, "flushed_seq": flushed, "uploaded_batches": 0}

    last_base = engine.get_meta("last_base_manifest", "")
    if not last_base or BASE_MANIFEST_RE.fullmatch(last_base) is None:
        return snapshot_base(engine, storage, now=ts)

    changes = engine.changelog_since(flushed)
    if not changes:
        engine.set_meta("flushed_seq", str(dirty))
        return {"status": "clean", "dirty_seq": dirty, "flushed_seq": dirty, "uploaded_batches": 0}

    max_seq = changes[-1].seq
    delta_ops: list[dict[str, Any]] = []
    referenced_shas: list[str] = []
    for row in changes:
        if row.blob_sha256 is not None:
            referenced_shas.append(row.blob_sha256)
        delta_ops.append(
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
    delta_gz = gzip.compress(
        json.dumps({"format": "kv-delta-v1", "ops": delta_ops}, separators=(",", ":")).encode("utf-8"),
        compresslevel=6,
        mtime=0,
    )
    delta_sha = hashlib.sha256(delta_gz).hexdigest()
    delta_key = f"objects/{delta_sha}"

    remote_keys = _existing_remote_objects(storage)
    blob_entries, uploaded_shas = _upload_missing_blobs(engine, storage, referenced_shas, remote_keys)
    if delta_key not in remote_keys:
        storage.put(delta_key, delta_gz)
        remote_keys.add(delta_key)

    manifest_key = f"manifests/{_stamp_key(ts)}-delta.json"
    manifest_doc: dict[str, Any] = {
        "format": KV_MANIFEST_FORMAT,
        "kind": "delta",
        "created_at": _stamp_iso(ts),
        "base_manifest": last_base,
        "dirty_seq": max_seq,
        "delta_sha256": delta_sha,
        "objects": [{"key": delta_key, "bytes": len(delta_gz), "sha256": delta_sha}, *blob_entries],
    }
    manifest_bytes = json.dumps(manifest_doc, separators=(",", ":"), sort_keys=True).encode("utf-8")
    storage.put(manifest_key, manifest_bytes, alone=True)

    engine.mark_blobs_uploaded(uploaded_shas)
    engine.set_meta("flushed_seq", str(max_seq))
    return {
        "status": "delta_uploaded",
        "manifest": manifest_key,
        "base_manifest": last_base,
        "dirty_seq": max_seq,
        "ops": len(delta_ops),
        "referenced_blobs": len(blob_entries),
        "uploaded_batches": storage.batches,
    }


def make_remote_blob_fetcher(storage: StorageObjects) -> Callable[[str], bytes]:
    """Returns a lazy blob fetcher reading `objects/<sha256>` from Storage."""

    def _fetch(sha256: str) -> bytes:
        return storage.read(f"objects/{sha256}", MAX_BLOB_BYTES)

    return _fetch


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
    snap_sha = str(base_doc["snapshot_sha256"])
    snap_gz = storage.read(f"objects/{snap_sha}", MAX_SNAPSHOT_BYTES)
    if hashlib.sha256(snap_gz).hexdigest() != snap_sha:
        raise JobError("snapshot_sha256_mismatch")

    raw_db = gzip.decompress(snap_gz)
    for sidecar in (data_dir / "kv.db-wal", data_dir / "kv.db-shm"):
        sidecar.unlink(missing_ok=True)
    tmp_db = data_dir / ".kv.db.restore"
    tmp_db.write_bytes(raw_db)
    tmp_db.replace(db_path)

    deltas_applied = 0
    engine = KvEngine(data_dir)
    try:
        for key in manifest_keys:
            if key <= latest_base or not DELTA_MANIFEST_RE.fullmatch(key):
                continue
            delta_doc = json.loads(storage.read(key, MAX_MANIFEST_BYTES).decode("utf-8"))
            if delta_doc.get("format") != KV_MANIFEST_FORMAT or delta_doc.get("base_manifest") != latest_base:
                continue
            delta_sha = str(delta_doc["delta_sha256"])
            delta_gz = storage.read(f"objects/{delta_sha}", MAX_SNAPSHOT_BYTES)
            if hashlib.sha256(delta_gz).hexdigest() != delta_sha:
                raise JobError("delta_sha256_mismatch")
            payload = json.loads(gzip.decompress(delta_gz).decode("utf-8"))
            engine.apply_delta_rows(payload.get("ops", []))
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
