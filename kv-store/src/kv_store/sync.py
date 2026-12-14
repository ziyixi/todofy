"""Create-only deduplicated backups (`kv-backup-v1`) and empty-disk restore via StorageObjects."""

from __future__ import annotations

import base64
import calendar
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
from collections.abc import Callable, Iterable, Iterator, Mapping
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
OBJECT_KEY_RE = re.compile(r"^objects/[0-9a-f]{64}$")
KEEP_BASES = 7
# An object or incomplete manifest leaves only after this long: an object unreferenced in every emitter run over that
# time (local ledger `UNREFERENCED_LEDGER`, since a listing carries no times), a manifest by the time in its key.
CLEANUP_GRACE_SECONDS = 2 * 86_400
UNREFERENCED_LEDGER = ".cleanup-unreferenced.json"
MANIFEST_STAMP_RE = re.compile(r"^manifests/(\d{4}-\d{2}-\d{2}T\d{6}Z)-")
KV_CLEANUP_NAMESPACE = "kv-copies"
CLEANUP_MANIFEST_FORMAT = "storage-cleanup-v1"
CLEANUP_MAX_ENTRIES = 1000
CLEANUP_MAX_ENTRY_BYTES = 100 * 10**9
CLEANUP_MAX_MANIFEST_BYTES = 240 * 1024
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


def _cleanup_manifest_id(now: float) -> str:
    stamp = time.strftime("%Y%m%dt%H%M%Sz", time.gmtime(now))
    millis = round((now - int(now)) * 1000) % 1000
    return f"kv-rolling-{stamp}-{millis:03d}" if millis else f"kv-rolling-{stamp}"


def plan_kv_retention(
    *,
    complete_bases: Iterable[str],
    incomplete_bases: Iterable[str] = (),
    deltas: Iterable[tuple[str, str | None]] = (),
    all_object_keys: Iterable[str] = (),
    referenced_by_manifest: Mapping[str, Iterable[str]] | None = None,
    keep: int = KEEP_BASES,
    pinned: str | None = None,
) -> dict[str, Any]:
    """Plans expired manifests and unreferenced CAS objects while keeping `keep` bases and `pinned`."""
    sorted_bases = sorted(set(complete_bases), reverse=True)
    newest_base = sorted_bases[0] if sorted_bases else None
    kept_bases = set(sorted_bases[:keep])
    if pinned is not None and pinned in sorted_bases:
        kept_bases.add(pinned)

    oldest_kept_base = min(kept_bases) if kept_bases else None
    delete_bases = sorted(
        key for key in sorted_bases if key not in kept_bases and newest_base is not None and key < newest_base
    )
    delete_incomplete = sorted(
        key for key in set(incomplete_bases) if key != pinned and newest_base is not None and key < newest_base
    )

    kept_manifests = set(kept_bases)
    delete_deltas_set: set[str] = set()
    for delta_key, base_manifest in deltas:
        keep_by_base = base_manifest is not None and base_manifest in kept_bases
        keep_by_order = oldest_kept_base is None or delta_key >= oldest_kept_base
        if keep_by_base or keep_by_order:
            kept_manifests.add(delta_key)
        elif newest_base is not None and delta_key < newest_base:
            delete_deltas_set.add(delta_key)

    refs_map = referenced_by_manifest or {}
    referenced: set[str] = set()
    all_readable = True
    for manifest_key in kept_manifests:
        refs = refs_map.get(manifest_key)
        if refs is None:
            all_readable = False
            break
        referenced.update(refs)

    delete_objects = (
        []
        if not all_readable or newest_base is None
        else sorted(key for key in set(all_object_keys) if key not in referenced)
    )
    return {
        "kept_bases": kept_bases,
        "delete_bases": delete_bases,
        "delete_incomplete": delete_incomplete,
        "delete_deltas": sorted(delete_deltas_set),
        "delete_objects": delete_objects,
    }


def manifest_old_enough(key: str, now: float, grace: float = CLEANUP_GRACE_SECONDS) -> bool:
    """Whether a manifest's key names a time at least `grace` before `now` (never for a key without one)."""
    match = MANIFEST_STAMP_RE.match(key)
    if match is None:
        return False
    try:
        stamp = calendar.timegm(time.strptime(match.group(1), "%Y-%m-%dT%H%M%SZ"))
    except ValueError:
        return False
    return now - stamp >= grace


def unreferenced_long_enough(
    unreferenced: Iterable[str],
    first_seen: Mapping[str, float],
    now: float,
    grace: float = CLEANUP_GRACE_SECONDS,
) -> tuple[list[str], dict[str, float]]:
    """The keys unreferenced since at least `grace` before `now`, and the ledger to keep (only today's unreferenced)."""
    ledger = {key: min(float(first_seen.get(key, now)), now) for key in set(unreferenced)}
    return sorted(key for key, seen in ledger.items() if now - seen >= grace), ledger


def _read_ledger(path: Path) -> dict[str, float]:
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(doc, dict):
        return {}
    return {
        str(key): float(value)
        for key, value in doc.items()
        if OBJECT_KEY_RE.fullmatch(str(key)) and isinstance(value, (int, float)) and not isinstance(value, bool)
    }


def _write_ledger(path: Path, ledger: Mapping[str, float]) -> None:
    fd, temporary = tempfile.mkstemp(prefix=".tmp-ledger-", dir=str(path.parent))
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(dict(sorted(ledger.items())), handle, separators=(",", ":"))
    os.replace(temporary, path)


def _parse_remote_manifest(raw: bytes) -> dict[str, Any] | None:
    try:
        doc = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return None
    if not isinstance(doc, dict) or doc.get("format") != KV_MANIFEST_FORMAT:
        return None
    kind = doc.get("kind")
    if kind not in ("base", "delta"):
        return None
    base_manifest = doc.get("base_manifest")
    if base_manifest is not None and (
        not isinstance(base_manifest, str) or BASE_MANIFEST_RE.fullmatch(base_manifest) is None
    ):
        return None
    objects = doc.get("objects")
    if not isinstance(objects, list):
        return None
    object_keys: list[str] = []
    for item in objects:
        if not isinstance(item, dict):
            return None
        key = item.get("key")
        sha = item.get("sha256")
        size = item.get("bytes")
        if (
            not isinstance(key, str)
            or not isinstance(sha, str)
            or SHA256_RE.fullmatch(sha) is None
            or key != f"objects/{sha}"
            or isinstance(size, bool)
            or not isinstance(size, int)
            or size < 0
        ):
            return None
        object_keys.append(key)
    return {"kind": kind, "base_manifest": base_manifest, "object_keys": object_keys}


def _bounded_cleanup_payload(
    *,
    manifest_id: str,
    created_at: str,
    roots: list[dict[str, str]],
    candidates: list[dict[str, Any]],
) -> tuple[bytes, int] | None:
    empty_doc = {
        "format": CLEANUP_MANIFEST_FORMAT,
        "manifest_id": manifest_id,
        "namespace": KV_CLEANUP_NAMESPACE,
        "created_at": created_at,
        "roots": roots,
        "entries": [],
    }
    used_json_bytes = len(json.dumps(empty_doc, separators=(",", ":")).encode("utf-8"))
    entries: list[dict[str, Any]] = []
    total_bytes = 0
    for meta in candidates:
        if len(entries) >= CLEANUP_MAX_ENTRIES:
            break
        size = int(meta["size_bytes"])
        if total_bytes + size > CLEANUP_MAX_ENTRY_BYTES:
            break
        candidate_entry = {
            "key": str(meta["key"]),
            "revision": str(meta["revision"]),
            "size_bytes": size,
            "content_hash": str(meta["content_hash"]),
        }
        added_json = len(json.dumps(candidate_entry, separators=(",", ":")).encode("utf-8")) + (1 if entries else 0)
        if used_json_bytes + added_json > CLEANUP_MAX_MANIFEST_BYTES:
            break
        entries.append(candidate_entry)
        used_json_bytes += added_json
        total_bytes += size
    if not entries:
        return None
    final_payload = json.dumps({**empty_doc, "entries": entries}, separators=(",", ":")).encode("utf-8")
    return final_payload, len(entries)


def _emit_dropbox_cleanup_locked(storage: StorageObjects, *, ts: float, data_dir: Path) -> dict[str, Any]:
    """Publishes `.storage-cleanup/<id>.json` while holding `.sync.lock` so zero uploads are in flight.

    Old complete manifests leave by the keep rule; an incomplete manifest and an unreferenced object only after
    CLEANUP_GRACE_SECONDS (an object unreferenced in every run over that time, by the ledger in `data_dir`).
    """
    manifest_items = storage.list_objects("manifests/")
    pinned = storage.proven_backup
    manifest_by_key = {str(item["key"]): item for item in manifest_items}
    complete_bases: list[str] = []
    incomplete_bases: list[str] = []
    deltas: list[tuple[str, str | None]] = []
    referenced: dict[str, list[str]] = {}

    for key, meta in sorted(manifest_by_key.items()):
        is_base = BASE_MANIFEST_RE.fullmatch(key) is not None
        is_delta = DELTA_MANIFEST_RE.fullmatch(key) is not None
        if not is_base and not is_delta:
            continue
        if int(meta["size_bytes"]) > MAX_MANIFEST_BYTES:
            incomplete_bases.append(key)
            continue
        try:
            parsed = _parse_remote_manifest(storage.read(key, MAX_MANIFEST_BYTES))
        except JobError:
            parsed = None
        if is_base:
            if parsed is None or parsed["kind"] != "base":
                incomplete_bases.append(key)
            else:
                complete_bases.append(key)
                referenced[key] = parsed["object_keys"]
        elif parsed is None or parsed["kind"] != "delta":
            incomplete_bases.append(key)
        else:
            deltas.append((key, parsed["base_manifest"]))
            referenced[key] = parsed["object_keys"]

    if not complete_bases:
        return {"cleanup_manifest": None, "cleanup_entries": 0}

    object_items = [item for item in storage.list_objects("objects/") if OBJECT_KEY_RE.fullmatch(str(item["key"]))]
    object_by_key = {str(item["key"]): item for item in object_items}
    plan = plan_kv_retention(
        complete_bases=complete_bases,
        incomplete_bases=incomplete_bases,
        deltas=deltas,
        all_object_keys=list(object_by_key),
        referenced_by_manifest=referenced,
        keep=KEEP_BASES,
        pinned=pinned,
    )

    newest_base_key = max(complete_bases)
    newest_meta = manifest_by_key[newest_base_key]
    roots = [{"namespace": KV_CLEANUP_NAMESPACE, "key": newest_base_key, "revision": str(newest_meta["revision"])}]
    if pinned and pinned != newest_base_key and pinned in manifest_by_key:
        pinned_meta = manifest_by_key[pinned]
        roots.append({"namespace": KV_CLEANUP_NAMESPACE, "key": pinned, "revision": str(pinned_meta["revision"])})

    root_keys = {root["key"] for root in roots}
    incomplete = [key for key in plan["delete_incomplete"] if manifest_old_enough(key, ts)]
    ledger_path = data_dir / UNREFERENCED_LEDGER
    objects, ledger = unreferenced_long_enough(plan["delete_objects"], _read_ledger(ledger_path), ts)
    _write_ledger(ledger_path, ledger)
    candidates: list[dict[str, Any]] = []
    for key in [*plan["delete_bases"], *incomplete, *plan["delete_deltas"]]:
        if key not in root_keys and key in manifest_by_key:
            candidates.append(manifest_by_key[key])
    for key in objects:
        if key not in root_keys and key in object_by_key:
            candidates.append(object_by_key[key])

    manifest_id = _cleanup_manifest_id(ts)
    built = _bounded_cleanup_payload(
        manifest_id=manifest_id,
        created_at=_stamp_iso(ts),
        roots=roots,
        candidates=candidates,
    )
    if built is None:
        return {"cleanup_manifest": None, "cleanup_entries": 0}

    payload, entry_count = built
    cleanup_key = f".storage-cleanup/{manifest_id}.json"
    storage.put(cleanup_key, payload, alone=True)
    return {"cleanup_manifest": cleanup_key, "cleanup_entries": entry_count}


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
    try:
        cleanup_info = _emit_dropbox_cleanup_locked(storage, ts=ts, data_dir=engine.data_dir)
    except JobError as err:
        cleanup_info = {"cleanup_manifest": None, "cleanup_entries": 0, "cleanup_skipped": err.code}
    return {
        "status": "base_uploaded",
        "manifest": manifest_key,
        "dirty_seq": snap_seq,
        "snapshot_bytes": total_gz,
        "snapshot_chunks": len(snap_parts),
        "referenced_blobs": len(blob_entries),
        "uploaded_batches": storage.batches,
        **cleanup_info,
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
