"""SQLite WAL KV, content-addressed blob cache (LRU + lazy fetch), and FTS5 engine."""

from __future__ import annotations

import base64
import hashlib
import os
import re
import shutil
import sqlite3
import tempfile
import threading
import time
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path

INLINE_LIMIT_BYTES = 64 * 1024
MAX_BLOB_BYTES = 32 * 1024 * 1024
DEFAULT_MAX_LOCAL_BLOB_BYTES = 5 * 1024 * 1024 * 1024
DEFAULT_NAMESPACE_QUOTA_BYTES = 4 * 1024 * 1024 * 1024
ORPHAN_BLOB_TTL_MS = 24 * 3600 * 1000
SCHEMA_VERSION = "1"

KEY_RE = re.compile(r"^[A-Za-z0-9_.:/-]{1,512}$")
PREFIX_RE = re.compile(r"^[A-Za-z0-9_.:/-]{0,512}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS kv_entries (
    namespace TEXT NOT NULL,
    key TEXT NOT NULL,
    value BLOB,
    blob_sha256 TEXT,
    value_sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL,
    fts_text TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (namespace, key)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_kv_entries_blob ON kv_entries(blob_sha256) WHERE blob_sha256 IS NOT NULL;

CREATE TABLE IF NOT EXISTS kv_blobs (
    sha256 TEXT PRIMARY KEY,
    size_bytes INTEGER NOT NULL,
    local_path TEXT,
    last_access_ms INTEGER NOT NULL,
    uploaded INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS kv_namespace_blobs (
    namespace TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    created_ms INTEGER NOT NULL,
    PRIMARY KEY (namespace, sha256)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_kv_ns_blobs_sha ON kv_namespace_blobs(sha256);

CREATE TABLE IF NOT EXISTS kv_changelog (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    namespace TEXT NOT NULL,
    key TEXT NOT NULL,
    op TEXT NOT NULL,
    value BLOB,
    blob_sha256 TEXT,
    value_sha256 TEXT,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    updated_ms INTEGER NOT NULL,
    fts_text TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS kv_meta (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL
) WITHOUT ROWID;

CREATE VIRTUAL TABLE IF NOT EXISTS kv_fts USING fts5(
    namespace UNINDEXED,
    key UNINDEXED,
    fts_text
);
"""


class KvError(Exception):
    """Domain error mapped to structured RPC errors by the HTTP server."""

    def __init__(self, code: str, reason: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.reason = reason
        self.message = message


@dataclass(frozen=True)
class EntryRecord:
    key: str
    value: bytes | None
    blob_sha256: str | None
    sha256: str
    size_bytes: int
    updated_ms: int

    @property
    def is_blob(self) -> bool:
        return self.blob_sha256 is not None


@dataclass(frozen=True)
class PutSpec:
    key: str
    value: bytes | None = None
    blob_sha256: str | None = None
    fts_text: str = ""


@dataclass(frozen=True)
class BlobStatus:
    sha256: str
    present_local: bool
    known: bool
    size_bytes: int


@dataclass(frozen=True)
class SearchResult:
    key: str
    snippet: str
    rank: float


@dataclass(frozen=True)
class ChangelogRow:
    seq: int
    namespace: str
    key: str
    op: str
    value: bytes | None
    blob_sha256: str | None
    value_sha256: str | None
    size_bytes: int
    updated_ms: int
    fts_text: str


def validate_key(key: str) -> str:
    if not KEY_RE.fullmatch(key):
        raise KvError("INVALID_ARGUMENT", "KV_INVALID_KEY", "Invalid KV key")
    return key


def validate_prefix(prefix: str) -> str:
    if not PREFIX_RE.fullmatch(prefix):
        raise KvError("INVALID_ARGUMENT", "KV_INVALID_PREFIX", "Invalid KV prefix")
    return prefix


def validate_sha256(digest: str) -> str:
    if not SHA256_RE.fullmatch(digest):
        raise KvError("INVALID_ARGUMENT", "KV_INVALID_SHA256", "Invalid SHA-256 digest")
    return digest


def fts_literal_query(raw: str) -> str:
    """Strictly quotes every whitespace token so FTS5 operators (OR, NOT, NEAR, *, ^, :) cannot inject."""
    tokens = [tok for tok in raw.strip().split() if tok]
    if not tokens:
        raise KvError("INVALID_ARGUMENT", "KV_EMPTY_QUERY", "Search query must not be empty")
    escaped = ['"' + token.replace('"', '""') + '"' for token in tokens]
    return " ".join(escaped)


class KvEngine:
    """Thread-safe SQLite WAL engine with CAS blobs, LRU eviction, lazy remote fetch, and FTS5."""

    def __init__(
        self,
        data_dir: Path,
        *,
        max_local_blob_bytes: int = DEFAULT_MAX_LOCAL_BLOB_BYTES,
        namespace_quotas: dict[str, int] | None = None,
        clock_ms: Callable[[], int] | None = None,
    ) -> None:
        self.data_dir = Path(data_dir)
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self.blobs_dir = self.data_dir / "blobs"
        self.blobs_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.data_dir / "kv.db"
        self.max_local_blob_bytes = max_local_blob_bytes
        self.namespace_quotas = dict(namespace_quotas or {})
        self._clock_ms = clock_ms or (lambda: int(time.time() * 1000))
        self._lock = threading.RLock()
        self.cleanup_temp_files()
        self._conn = sqlite3.connect(str(self.db_path), check_same_thread=False, timeout=30.0)
        self._conn.row_factory = sqlite3.Row
        self._init_db()

    def cleanup_temp_files(self) -> None:
        """Removes stale `.tmp-*` scratch files or directories left by interrupted operations."""
        for candidate in self.data_dir.glob(".tmp-*"):
            if candidate.is_dir() and not candidate.is_symlink():
                shutil.rmtree(candidate, ignore_errors=True)
            else:
                candidate.unlink(missing_ok=True)
        for candidate in self.blobs_dir.glob("*/.tmp-*"):
            candidate.unlink(missing_ok=True)

    def _backfill_namespace_blobs_locked(self) -> None:
        self._conn.execute(
            "INSERT OR IGNORE INTO kv_namespace_blobs(namespace, sha256, size_bytes, created_ms) "
            "SELECT namespace, blob_sha256, size_bytes, updated_ms "
            "FROM kv_entries WHERE blob_sha256 IS NOT NULL"
        )

    def _namespace_owns_blob_locked(self, namespace: str, sha256: str) -> bool:
        row = self._conn.execute(
            "SELECT 1 FROM kv_namespace_blobs WHERE namespace = ? AND sha256 = ? "
            "UNION ALL SELECT 1 FROM kv_entries WHERE namespace = ? AND blob_sha256 = ? LIMIT 1",
            (namespace, sha256, namespace, sha256),
        ).fetchone()
        return row is not None

    def _init_db(self) -> None:
        with self._lock:
            self._conn.execute("PRAGMA journal_mode=WAL")
            self._conn.execute("PRAGMA synchronous=NORMAL")
            self._conn.execute("PRAGMA foreign_keys=ON")
            self._conn.executescript(SCHEMA_SQL)
            self._backfill_namespace_blobs_locked()
            for key, default in (
                ("schema_version", SCHEMA_VERSION),
                ("dirty_seq", "0"),
                ("flushed_seq", "0"),
                ("last_base_seq", "0"),
            ):
                self._conn.execute("INSERT OR IGNORE INTO kv_meta(k, v) VALUES (?, ?)", (key, default))
            self._conn.commit()

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    def _blob_path(self, sha256: str) -> Path:
        return self.blobs_dir / sha256[:2] / sha256

    def get_meta(self, key: str, default: str = "") -> str:
        with self._lock:
            row = self._conn.execute("SELECT v FROM kv_meta WHERE k = ?", (key,)).fetchone()
            return str(row["v"]) if row is not None else default

    def set_meta(self, key: str, value: str) -> None:
        with self._lock:
            self._conn.execute("INSERT OR REPLACE INTO kv_meta(k, v) VALUES (?, ?)", (key, value))
            self._conn.commit()

    def dirty_seq(self) -> int:
        return int(self.get_meta("dirty_seq", "0"))

    def flushed_seq(self) -> int:
        return int(self.get_meta("flushed_seq", "0"))

    def _write_blob_file(self, sha256: str, data: bytes) -> str:
        target = self._blob_path(sha256)
        target.parent.mkdir(parents=True, exist_ok=True)
        if not target.exists():
            fd, tmp_name = tempfile.mkstemp(prefix=".tmp-", dir=str(target.parent))
            try:
                with os.fdopen(fd, "wb") as handle:
                    handle.write(data)
                    handle.flush()
                os.replace(tmp_name, target)
            except BaseException:
                Path(tmp_name).unlink(missing_ok=True)
                raise
        return str(target.relative_to(self.data_dir))

    def _evict_lru_blobs_locked(self, *, protect: set[str] | None = None) -> int:
        protected = protect or set()
        total_row = self._conn.execute(
            "SELECT COALESCE(SUM(size_bytes), 0) AS total FROM kv_blobs WHERE local_path IS NOT NULL"
        ).fetchone()
        total = int(total_row["total"]) if total_row else 0
        if total <= self.max_local_blob_bytes:
            return 0
        evicted = 0
        rows = self._conn.execute(
            "SELECT sha256, size_bytes, local_path FROM kv_blobs "
            "WHERE local_path IS NOT NULL AND uploaded = 1 "
            "ORDER BY last_access_ms ASC, sha256 ASC"
        ).fetchall()
        for row in rows:
            if total <= self.max_local_blob_bytes:
                break
            sha = str(row["sha256"])
            if sha in protected:
                continue
            rel_path = str(row["local_path"])
            (self.data_dir / rel_path).unlink(missing_ok=True)
            self._conn.execute("UPDATE kv_blobs SET local_path = NULL WHERE sha256 = ?", (sha,))
            total -= int(row["size_bytes"])
            evicted += 1
        return evicted

    def put_blob(
        self,
        sha256: str,
        data: bytes,
        *,
        namespace: str | None = None,
        uploaded: bool = False,
    ) -> int:
        validate_sha256(sha256)
        if len(data) > MAX_BLOB_BYTES:
            raise KvError("INVALID_ARGUMENT", "KV_BLOB_TOO_LARGE", "Blob exceeds 32 MiB limit")
        actual = hashlib.sha256(data).hexdigest()
        if actual != sha256:
            raise KvError("INVALID_ARGUMENT", "KV_BLOB_SHA256_MISMATCH", "Blob SHA-256 mismatch")
        now_ms = self._clock_ms()
        with self._lock:
            if namespace is not None and not self._namespace_owns_blob_locked(namespace, sha256):
                self._check_namespace_quota_locked(namespace, len(data))
            rel = self._write_blob_file(sha256, data)
            existing = self._conn.execute("SELECT uploaded FROM kv_blobs WHERE sha256 = ?", (sha256,)).fetchone()
            keep_uploaded = 1 if (uploaded or (existing is not None and int(existing["uploaded"]) == 1)) else 0
            self._conn.execute(
                "INSERT OR REPLACE INTO kv_blobs(sha256, size_bytes, local_path, last_access_ms, uploaded) "
                "VALUES (?, ?, ?, ?, ?)",
                (sha256, len(data), rel, now_ms, keep_uploaded),
            )
            if namespace is not None:
                self._conn.execute(
                    "INSERT OR IGNORE INTO kv_namespace_blobs(namespace, sha256, size_bytes, created_ms) "
                    "VALUES (?, ?, ?, ?)",
                    (namespace, sha256, len(data), now_ms),
                )
            self._evict_lru_blobs_locked(protect={sha256})
            self._conn.commit()
        return len(data)

    def mark_blobs_uploaded(self, sha256s: Sequence[str]) -> None:
        if not sha256s:
            return
        with self._lock:
            self._conn.executemany(
                "UPDATE kv_blobs SET uploaded = 1 WHERE sha256 = ?",
                [(sha,) for sha in sha256s],
            )
            self._evict_lru_blobs_locked()
            self._conn.commit()

    def get_blob(
        self,
        sha256: str,
        *,
        namespace: str | None = None,
        fetcher: Callable[[str], bytes] | None = None,
    ) -> bytes | None:
        validate_sha256(sha256)
        with self._lock:
            if namespace is not None and not self._namespace_owns_blob_locked(namespace, sha256):
                return None
            row = self._conn.execute(
                "SELECT size_bytes, local_path, uploaded FROM kv_blobs WHERE sha256 = ?", (sha256,)
            ).fetchone()
            if row is None:
                return None
            local_path = row["local_path"]
            if local_path is not None:
                disk_path = self.data_dir / str(local_path)
                if disk_path.is_file():
                    data = disk_path.read_bytes()
                    self._conn.execute(
                        "UPDATE kv_blobs SET last_access_ms = ? WHERE sha256 = ?",
                        (self._clock_ms(), sha256),
                    )
                    self._conn.commit()
                    return data
                self._conn.execute("UPDATE kv_blobs SET local_path = NULL WHERE sha256 = ?", (sha256,))
                self._conn.commit()
        if fetcher is None:
            return None
        fetched = fetcher(sha256)
        if hashlib.sha256(fetched).hexdigest() != sha256:
            raise KvError("INTERNAL", "KV_REMOTE_BLOB_CORRUPT", "Remote blob failed SHA-256 verification")
        self.put_blob(sha256, fetched, uploaded=True)
        return fetched

    def stat_blobs(self, sha256s: Sequence[str], *, namespace: str | None = None) -> list[BlobStatus]:
        if len(sha256s) > 128:
            raise KvError("INVALID_ARGUMENT", "KV_BATCH_TOO_LARGE", "At most 128 blobs per stat")
        validated = [validate_sha256(sha) for sha in sha256s]
        results: list[BlobStatus] = []
        with self._lock:
            for sha in validated:
                if namespace is not None and not self._namespace_owns_blob_locked(namespace, sha):
                    results.append(BlobStatus(sha256=sha, present_local=False, known=False, size_bytes=0))
                    continue
                row = self._conn.execute(
                    "SELECT size_bytes, local_path FROM kv_blobs WHERE sha256 = ?", (sha,)
                ).fetchone()
                if row is None:
                    results.append(BlobStatus(sha256=sha, present_local=False, known=False, size_bytes=0))
                    continue
                local_path = row["local_path"]
                present = bool(local_path is not None and (self.data_dir / str(local_path)).is_file())
                results.append(
                    BlobStatus(sha256=sha, present_local=present, known=True, size_bytes=int(row["size_bytes"]))
                )
        return results

    def _check_namespace_quota_locked(
        self,
        namespace: str,
        delta_bytes: int,
        *,
        claiming_blobs: set[str] | None = None,
    ) -> None:
        if delta_bytes <= 0:
            return
        limit = self.namespace_quotas.get(namespace, DEFAULT_NAMESPACE_QUOTA_BYTES)
        entry_row = self._conn.execute(
            "SELECT COALESCE(SUM(size_bytes), 0) AS total FROM kv_entries WHERE namespace = ?",
            (namespace,),
        ).fetchone()
        staged_rows = self._conn.execute(
            "SELECT nb.sha256, nb.size_bytes FROM kv_namespace_blobs nb "
            "WHERE nb.namespace = ? AND NOT EXISTS ("
            "SELECT 1 FROM kv_entries e WHERE e.namespace = nb.namespace AND e.blob_sha256 = nb.sha256)",
            (namespace,),
        ).fetchall()
        claimed = claiming_blobs or set()
        staged_bytes = sum(int(row["size_bytes"]) for row in staged_rows if str(row["sha256"]) not in claimed)
        current = (int(entry_row["total"]) if entry_row is not None else 0) + staged_bytes
        if current + delta_bytes > limit:
            raise KvError("RESOURCE_EXHAUSTED", "KV_NAMESPACE_QUOTA_EXCEEDED", "Namespace quota exceeded")

    def _prepare_put_entry_locked(
        self, namespace: str, spec: PutSpec, now_ms: int
    ) -> tuple[str, bytes | None, str | None, str, int, str]:
        key = validate_key(spec.key)
        if spec.blob_sha256 is not None:
            sha = validate_sha256(spec.blob_sha256)
            if not self._namespace_owns_blob_locked(namespace, sha):
                raise KvError("NOT_FOUND", "KV_BLOB_NOT_FOUND", f"Referenced blob {sha} not found")
            blob_row = self._conn.execute("SELECT size_bytes FROM kv_blobs WHERE sha256 = ?", (sha,)).fetchone()
            if blob_row is None:
                raise KvError("NOT_FOUND", "KV_BLOB_NOT_FOUND", f"Referenced blob {sha} not found")
            return key, None, sha, sha, int(blob_row["size_bytes"]), spec.fts_text
        raw = spec.value if spec.value is not None else b""
        if len(raw) > MAX_BLOB_BYTES:
            raise KvError("INVALID_ARGUMENT", "KV_VALUE_TOO_LARGE", "Value exceeds 32 MiB limit")
        sha = hashlib.sha256(raw).hexdigest()
        if len(raw) > INLINE_LIMIT_BYTES:
            rel = self._write_blob_file(sha, raw)
            existing = self._conn.execute("SELECT uploaded FROM kv_blobs WHERE sha256 = ?", (sha,)).fetchone()
            keep_up = 1 if (existing is not None and int(existing["uploaded"]) == 1) else 0
            self._conn.execute(
                "INSERT OR REPLACE INTO kv_blobs(sha256, size_bytes, local_path, last_access_ms, uploaded) "
                "VALUES (?, ?, ?, ?, ?)",
                (sha, len(raw), rel, now_ms, keep_up),
            )
            self._conn.execute(
                "INSERT OR IGNORE INTO kv_namespace_blobs(namespace, sha256, size_bytes, created_ms) "
                "VALUES (?, ?, ?, ?)",
                (namespace, sha, len(raw), now_ms),
            )
            return key, None, sha, sha, len(raw), spec.fts_text
        return key, raw, None, sha, len(raw), spec.fts_text

    def batch_put(self, namespace: str, entries: Sequence[PutSpec]) -> tuple[int, int]:
        if len(entries) > 128:
            raise KvError("INVALID_ARGUMENT", "KV_BATCH_TOO_LARGE", "At most 128 entries per batch")
        now_ms = self._clock_ms()
        with self._lock:
            prepared = [self._prepare_put_entry_locked(namespace, spec, now_ms) for spec in entries]
            existing_sizes: dict[str, int] = {}
            for key, *_ in prepared:
                row = self._conn.execute(
                    "SELECT size_bytes FROM kv_entries WHERE namespace = ? AND key = ?",
                    (namespace, key),
                ).fetchone()
                if row is not None:
                    existing_sizes[key] = int(row["size_bytes"])
            net_delta = sum(size - existing_sizes.get(key, 0) for key, _, _, _, size, _ in prepared)
            claiming = {blob_sha for _, _, blob_sha, _, _, _ in prepared if blob_sha is not None}
            self._check_namespace_quota_locked(namespace, net_delta, claiming_blobs=claiming)
            last_seq = self.dirty_seq()
            spilled_shas: set[str] = set()
            for key, val, blob_sha, val_sha, size_bytes, fts_text in prepared:
                if blob_sha is not None:
                    spilled_shas.add(blob_sha)
                self._conn.execute(
                    "INSERT OR REPLACE INTO kv_entries"
                    "(namespace, key, value, blob_sha256, value_sha256, size_bytes, updated_ms, fts_text) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (namespace, key, val, blob_sha, val_sha, size_bytes, now_ms, fts_text),
                )
                self._conn.execute("DELETE FROM kv_fts WHERE namespace = ? AND key = ?", (namespace, key))
                if fts_text:
                    self._conn.execute(
                        "INSERT INTO kv_fts(namespace, key, fts_text) VALUES (?, ?, ?)",
                        (namespace, key, fts_text),
                    )
                cur = self._conn.execute(
                    "INSERT INTO kv_changelog"
                    "(namespace, key, op, value, blob_sha256, value_sha256, size_bytes, updated_ms, fts_text) "
                    "VALUES (?, ?, 'put', ?, ?, ?, ?, ?, ?)",
                    (namespace, key, val, blob_sha, val_sha, size_bytes, now_ms, fts_text),
                )
                last_seq = int(cur.lastrowid or last_seq)
            self._conn.execute("INSERT OR REPLACE INTO kv_meta(k, v) VALUES ('dirty_seq', ?)", (str(last_seq),))
            if spilled_shas:
                self._evict_lru_blobs_locked(protect=spilled_shas)
            self._conn.commit()
            return len(prepared), last_seq

    def batch_get(self, namespace: str, keys: Sequence[str]) -> tuple[list[EntryRecord], list[str]]:
        if len(keys) > 128:
            raise KvError("INVALID_ARGUMENT", "KV_BATCH_TOO_LARGE", "At most 128 keys per batch")
        validated = [validate_key(key) for key in keys]
        items: list[EntryRecord] = []
        missing: list[str] = []
        with self._lock:
            for key in validated:
                row = self._conn.execute(
                    "SELECT key, value, blob_sha256, value_sha256, size_bytes, updated_ms "
                    "FROM kv_entries WHERE namespace = ? AND key = ?",
                    (namespace, key),
                ).fetchone()
                if row is None:
                    missing.append(key)
                    continue
                items.append(
                    EntryRecord(
                        key=str(row["key"]),
                        value=bytes(row["value"]) if row["value"] is not None else None,
                        blob_sha256=str(row["blob_sha256"]) if row["blob_sha256"] is not None else None,
                        sha256=str(row["value_sha256"]),
                        size_bytes=int(row["size_bytes"]),
                        updated_ms=int(row["updated_ms"]),
                    )
                )
        return items, missing

    def batch_delete(self, namespace: str, keys: Sequence[str]) -> tuple[int, int]:
        if len(keys) > 128:
            raise KvError("INVALID_ARGUMENT", "KV_BATCH_TOO_LARGE", "At most 128 keys per batch")
        validated = [validate_key(key) for key in keys]
        now_ms = self._clock_ms()
        with self._lock:
            deleted = 0
            last_seq = self.dirty_seq()
            for key in validated:
                cur = self._conn.execute(
                    "DELETE FROM kv_entries WHERE namespace = ? AND key = ?",
                    (namespace, key),
                )
                if cur.rowcount > 0:
                    deleted += 1
                    self._conn.execute("DELETE FROM kv_fts WHERE namespace = ? AND key = ?", (namespace, key))
                    log_cur = self._conn.execute(
                        "INSERT INTO kv_changelog"
                        "(namespace, key, op, value, blob_sha256, value_sha256, size_bytes, updated_ms, fts_text) "
                        "VALUES (?, ?, 'delete', NULL, NULL, NULL, 0, ?, '')",
                        (namespace, key, now_ms),
                    )
                    last_seq = int(log_cur.lastrowid or last_seq)
            if deleted > 0:
                self._conn.execute("INSERT OR REPLACE INTO kv_meta(k, v) VALUES ('dirty_seq', ?)", (str(last_seq),))
            self._conn.commit()
            return deleted, last_seq

    def scan(
        self,
        namespace: str,
        *,
        prefix: str = "",
        cursor: str = "",
        limit: int = 100,
        include_values: bool = False,
    ) -> tuple[list[EntryRecord], str]:
        validate_prefix(prefix)
        if cursor:
            validate_key(cursor)
        capped = 100 if limit <= 0 else min(limit, 500)
        clauses = ["namespace = ?"]
        params: list[object] = [namespace]
        if prefix:
            clauses.append("key >= ? AND key < ?")
            params.extend([prefix, prefix[:-1] + chr(ord(prefix[-1]) + 1)])
        if cursor:
            clauses.append("key > ?")
            params.append(cursor)
        sql = (
            "SELECT key, value, blob_sha256, value_sha256, size_bytes, updated_ms "
            f"FROM kv_entries WHERE {' AND '.join(clauses)} ORDER BY key ASC LIMIT ?"
        )
        params.append(capped + 1)
        with self._lock:
            rows = self._conn.execute(sql, params).fetchall()
        has_more = len(rows) > capped
        page = rows[:capped]
        items = [
            EntryRecord(
                key=str(row["key"]),
                value=(bytes(row["value"]) if include_values and row["value"] is not None else None),
                blob_sha256=str(row["blob_sha256"]) if row["blob_sha256"] is not None else None,
                sha256=str(row["value_sha256"]),
                size_bytes=int(row["size_bytes"]),
                updated_ms=int(row["updated_ms"]),
            )
            for row in page
        ]
        next_cursor = items[-1].key if has_more and items else ""
        return items, next_cursor

    def search_text(
        self,
        namespace: str,
        query: str,
        *,
        prefix: str = "",
        limit: int = 20,
    ) -> list[SearchResult]:
        validate_prefix(prefix)
        quoted = fts_literal_query(query)
        capped = 20 if limit <= 0 else min(limit, 100)
        clauses = ["kv_fts MATCH ?", "namespace = ?"]
        params: list[object] = [quoted, namespace]
        if prefix:
            clauses.append("key >= ? AND key < ?")
            params.extend([prefix, prefix[:-1] + chr(ord(prefix[-1]) + 1)])
        sql = (
            "SELECT key, snippet(kv_fts, 2, '[', ']', '...', 18) AS snippet, bm25(kv_fts) AS rank "
            f"FROM kv_fts WHERE {' AND '.join(clauses)} ORDER BY rank ASC, key ASC LIMIT ?"
        )
        params.append(capped)
        with self._lock:
            rows = self._conn.execute(sql, params).fetchall()
        return [SearchResult(key=str(row["key"]), snippet=str(row["snippet"]), rank=float(row["rank"])) for row in rows]

    def snapshot_to(self, target_db: Path) -> int:
        """Creates a WAL-consistent SQLite backup copy at `target_db` and returns its `dirty_seq`."""
        with self._lock:
            seq = self.dirty_seq()
            dst = sqlite3.connect(str(target_db))
            try:
                self._conn.backup(dst)
            finally:
                dst.close()
            return seq

    def changelog_page(
        self,
        after_seq: int,
        *,
        limit: int = 5000,
        max_bytes: int = 16 * 1024 * 1024,
    ) -> list[ChangelogRow]:
        """Returns a bounded page of changelog rows after `after_seq` (`<= limit` rows and `<= max_bytes`)."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT seq, namespace, key, op, value, blob_sha256, value_sha256, size_bytes, updated_ms, fts_text "
                "FROM kv_changelog WHERE seq > ? ORDER BY seq ASC LIMIT ?",
                (after_seq, max(1, limit)),
            ).fetchall()
        page: list[ChangelogRow] = []
        used = 0
        for row in rows:
            val = bytes(row["value"]) if row["value"] is not None else None
            fts = str(row["fts_text"])
            row_cost = (len(val) if val is not None else 0) + len(fts.encode("utf-8")) + 256
            if page and used + row_cost > max_bytes:
                break
            used += row_cost
            page.append(
                ChangelogRow(
                    seq=int(row["seq"]),
                    namespace=str(row["namespace"]),
                    key=str(row["key"]),
                    op=str(row["op"]),
                    value=val,
                    blob_sha256=str(row["blob_sha256"]) if row["blob_sha256"] is not None else None,
                    value_sha256=str(row["value_sha256"]) if row["value_sha256"] is not None else None,
                    size_bytes=int(row["size_bytes"]),
                    updated_ms=int(row["updated_ms"]),
                    fts_text=fts,
                )
            )
        return page

    def changelog_since(self, after_seq: int) -> list[ChangelogRow]:
        return self.changelog_page(after_seq, limit=1_000_000, max_bytes=1024 * 1024 * 1024)

    def prune_changelog(self, through_seq: int) -> None:
        with self._lock:
            self._conn.execute("DELETE FROM kv_changelog WHERE seq <= ?", (through_seq,))
            self._conn.commit()

    def commit_base_meta(self, manifest_key: str, snap_seq: int, uploaded_shas: Sequence[str]) -> None:
        """Atomically commits base snapshot metadata, marks blobs uploaded, and prunes changelog through `snap_seq`."""
        with self._lock:
            if uploaded_shas:
                self._conn.executemany(
                    "UPDATE kv_blobs SET uploaded = 1 WHERE sha256 = ?",
                    [(sha,) for sha in uploaded_shas],
                )
                self._evict_lru_blobs_locked()
            for k, v in (
                ("last_base_manifest", manifest_key),
                ("last_base_seq", str(snap_seq)),
                ("flushed_seq", str(snap_seq)),
            ):
                self._conn.execute("INSERT OR REPLACE INTO kv_meta(k, v) VALUES (?, ?)", (k, v))
            self._conn.execute("DELETE FROM kv_changelog WHERE seq <= ?", (snap_seq,))
            self._conn.commit()

    def advance_flushed_seq(self, expected_base: str, new_seq: int) -> bool:
        """Advances `flushed_seq` only if `last_base_manifest` still equals `expected_base`."""
        with self._lock:
            base_row = self._conn.execute("SELECT v FROM kv_meta WHERE k = 'last_base_manifest'").fetchone()
            current_base = str(base_row["v"]) if base_row is not None else ""
            if current_base != expected_base:
                return False
            flushed_row = self._conn.execute("SELECT v FROM kv_meta WHERE k = 'flushed_seq'").fetchone()
            current_flushed = int(flushed_row["v"]) if flushed_row is not None else 0
            if new_seq > current_flushed:
                self._conn.execute("INSERT OR REPLACE INTO kv_meta(k, v) VALUES ('flushed_seq', ?)", (str(new_seq),))
                self._conn.commit()
            return True

    def prune_orphan_blobs(self, *, max_age_ms: int = ORPHAN_BLOB_TTL_MS) -> int:
        """Removes unreferenced staging blobs older than `max_age_ms` from disk and metadata tables."""
        cutoff = self._clock_ms() - max_age_ms
        with self._lock:
            rows = self._conn.execute(
                "SELECT b.sha256, b.local_path FROM kv_blobs b "
                "WHERE b.last_access_ms <= ? "
                "  AND NOT EXISTS (SELECT 1 FROM kv_entries e WHERE e.blob_sha256 = b.sha256) "
                "  AND NOT EXISTS (SELECT 1 FROM kv_changelog c WHERE c.blob_sha256 = b.sha256)",
                (cutoff,),
            ).fetchall()
            for row in rows:
                sha = str(row["sha256"])
                if row["local_path"] is not None:
                    (self.data_dir / str(row["local_path"])).unlink(missing_ok=True)
                self._conn.execute("DELETE FROM kv_namespace_blobs WHERE sha256 = ?", (sha,))
                self._conn.execute("DELETE FROM kv_blobs WHERE sha256 = ?", (sha,))
            if rows:
                self._conn.commit()
            return len(rows)

    def live_blobs(self) -> list[tuple[str, int, str | None, bool]]:
        """Returns `(sha256, size_bytes, local_path, uploaded)` for all blobs referenced by live entries."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT b.sha256, b.size_bytes, b.local_path, b.uploaded FROM kv_blobs b "
                "WHERE EXISTS (SELECT 1 FROM kv_entries e WHERE e.blob_sha256 = b.sha256) "
                "ORDER BY b.sha256 ASC"
            ).fetchall()
        return [
            (
                str(row["sha256"]),
                int(row["size_bytes"]),
                str(row["local_path"]) if row["local_path"] is not None else None,
                bool(row["uploaded"]),
            )
            for row in rows
        ]

    def apply_delta_rows(self, operations: Sequence[dict[str, object]]) -> int:
        """Applies delta manifest operations during empty-disk restore."""
        with self._lock:
            max_seq = self.dirty_seq()
            for item in operations:
                seq = int(str(item["seq"]))
                max_seq = max(max_seq, seq)
                namespace = str(item["namespace"])
                key = str(item["key"])
                op = str(item["op"])
                if op == "delete":
                    self._conn.execute("DELETE FROM kv_entries WHERE namespace = ? AND key = ?", (namespace, key))
                    continue
                val_b64 = item.get("value_base64")
                value = base64.b64decode(str(val_b64)) if isinstance(val_b64, str) and val_b64 else None
                blob_sha = str(item["blob_sha256"]) if item.get("blob_sha256") else None
                val_sha = str(item["value_sha256"])
                size_bytes = int(str(item["size_bytes"]))
                updated_ms = int(str(item["updated_ms"]))
                fts_text = str(item.get("fts_text", ""))
                self._conn.execute(
                    "INSERT OR REPLACE INTO kv_entries"
                    "(namespace, key, value, blob_sha256, value_sha256, size_bytes, updated_ms, fts_text) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                    (namespace, key, value, blob_sha, val_sha, size_bytes, updated_ms, fts_text),
                )
                if blob_sha is not None:
                    self._conn.execute(
                        "INSERT OR REPLACE INTO kv_blobs(sha256, size_bytes, local_path, last_access_ms, uploaded) "
                        "VALUES (?, ?, NULL, ?, 1)",
                        (blob_sha, size_bytes, updated_ms),
                    )
                    self._conn.execute(
                        "INSERT OR IGNORE INTO kv_namespace_blobs(namespace, sha256, size_bytes, created_ms) "
                        "VALUES (?, ?, ?, ?)",
                        (namespace, blob_sha, size_bytes, updated_ms),
                    )
            self._conn.execute("INSERT OR REPLACE INTO kv_meta(k, v) VALUES ('dirty_seq', ?)", (str(max_seq),))
            self._conn.commit()
            return max_seq

    def rebuild_after_restore(self) -> str:
        """Clears stale local blob paths, verifies SQLite integrity, and rebuilds FTS5 from kv_entries."""
        with self._lock:
            self._conn.execute("UPDATE kv_blobs SET local_path = NULL, uploaded = 1")
            self._backfill_namespace_blobs_locked()
            check_row = self._conn.execute("PRAGMA integrity_check").fetchone()
            integrity = str(check_row[0]) if check_row else "failed"
            if integrity != "ok":
                raise KvError("INTERNAL", "KV_RESTORE_INTEGRITY_FAILED", f"SQLite integrity check failed: {integrity}")
            self._conn.execute("DELETE FROM kv_fts")
            self._conn.execute(
                "INSERT INTO kv_fts(namespace, key, fts_text) "
                "SELECT namespace, key, fts_text FROM kv_entries WHERE fts_text != ''"
            )
            self._conn.commit()
            return integrity
