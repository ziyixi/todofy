"""The host converge's records in the daemon's SQLite ledger: the stored intent (one row) and the latest attempts.

They are tables of their own beside the release ledger's (store.py, whose tables release-ledger-v2 describes): no
release row changes and no release query reads them. Attempts are kept by their request ID, newest last, at most
KEEP; the stalled rule and the hold read only the newest. An attempt changes only through `update`, which writes the
columns it names and nothing else, so a caller holding an older copy of the attempt never writes an older value back
(Newsletter's gate above all)."""

from __future__ import annotations

import hashlib
import json
import sqlite3
from dataclasses import dataclass, fields, replace
from enum import Enum

from ziyixi_proto.platform.runtime.v1.errors_pb import ErrorReason
from ziyixi_proto.rpc_status import RpcError

from . import host_protocol
from .store import Store

KEEP = 32
# Newsletter's gate is closed for an attempt (or may be: a begin whose answer was lost) in these states, and open again
# in "resumed"; "" means no begin was ever sent.
GATE_CLOSED = frozenset({"beginning", "draining", "frozen"})


def _error(code: str, reason: Enum, message: str) -> RpcError:
    return RpcError(code, reason.name, message, domain="platform.ziyixi.science")


@dataclass(frozen=True)
class StoredIntent:
    """The intent SetHostIntent stored, its token and the images of the release that signed it."""

    intent: str
    token: str
    newsletter_digest: str
    platform_digest: str
    updated: str

    @property
    def etag(self) -> str:
        """Follows the content: the same input again has the same etag."""
        content = json.dumps(
            [self.intent, self.token, self.newsletter_digest, self.platform_digest], separators=(",", ":")
        )
        return hashlib.sha256(content.encode()).hexdigest()[:32]

    @property
    def audience(self) -> str:
        return host_protocol.audience_sha256(self.intent)


@dataclass(frozen=True)
class Attempt:
    """One StartHostConverge attempt (host_converge.Messenger). Times are seconds since the epoch, by the controller's
    clock; `updated` and `created` are their RFC 3339 forms."""

    request_id: str
    # The request ID root sees (request.json, echo.json, its answers): a UUID4 the daemon made for this attempt alone.
    agent_request_id: str
    intent: str
    token: str
    intent_etag: str
    phase: str
    # Newsletter's drain gate for this attempt: "" (no begin sent), "beginning" (recorded before the begin, so a begin
    # whose answer was lost is still resumed), "draining", "frozen" or "resumed".
    gate: str
    code: str
    detail: str
    error_code: str
    created: str
    updated: str
    created_at: float
    # When request.json was renamed into place (0 until then), and the status digest the daemon read just before.
    sent_at: float
    baseline: str
    # Releases wait while the attempt holds them, never past this time: the attempt's current deadline and a grace for
    # the loop step that applies it (host_converge.HOLD_GRACE_SECONDS).
    hold_until: float
    # Root's signs of life when the attempt ended (the stalled rule compares them with the current ones).
    life: str

    @property
    def audience(self) -> str:
        return host_protocol.audience_sha256(self.intent)

    @property
    def finished(self) -> bool:
        return self.phase == "finished"

    def holding(self, now: float) -> bool:
        """Whether releases wait for it: it has not finished, or Newsletter's gate is still closed for it, and its hold
        has not expired."""
        return (not self.finished or self.gate in GATE_CLOSED) and now < self.hold_until


COLUMNS = tuple(field.name for field in fields(Attempt))


class HostLedger:
    """host_intent and host_attempts in the daemon's existing SQLite ledger."""

    def __init__(self, store: Store) -> None:
        self.store = store
        with store.transaction() as database:
            database.execute("""
                CREATE TABLE IF NOT EXISTS host_intent (
                    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
                    intent TEXT NOT NULL,
                    token TEXT NOT NULL,
                    newsletter_digest TEXT NOT NULL,
                    platform_digest TEXT NOT NULL,
                    updated TEXT NOT NULL
                )
            """)
            database.execute("""
                CREATE TABLE IF NOT EXISTS host_attempts (
                    request_id TEXT PRIMARY KEY,
                    agent_request_id TEXT NOT NULL,
                    intent TEXT NOT NULL,
                    token TEXT NOT NULL,
                    intent_etag TEXT NOT NULL,
                    phase TEXT NOT NULL,
                    gate TEXT NOT NULL,
                    code TEXT NOT NULL,
                    detail TEXT NOT NULL,
                    error_code TEXT NOT NULL,
                    created TEXT NOT NULL,
                    updated TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    sent_at REAL NOT NULL,
                    baseline TEXT NOT NULL,
                    hold_until REAL NOT NULL,
                    life TEXT NOT NULL
                )
            """)

    def intent(self) -> StoredIntent | None:
        with self.store.transaction() as database:
            row = database.execute("SELECT * FROM host_intent WHERE singleton=1").fetchone()
        return None if row is None else _intent(row)

    def set_intent(self, value: StoredIntent, point: tuple[int, int]) -> StoredIntent:
        """Store `value` in place of the stored intent, unless that one is ordered after it (HOST_INTENT_STALE). The
        same input again keeps the stored row and its time."""
        with self.store.transaction() as database:
            row = database.execute("SELECT * FROM host_intent WHERE singleton=1").fetchone()
            if row is not None:
                stored = _intent(row)
                if replace(stored, updated=value.updated) == value:
                    return stored
                earlier = host_protocol.decode_intent(stored.intent)
                if earlier is not None and earlier.point > point:
                    raise _error(
                        "FAILED_PRECONDITION",
                        ErrorReason.HOST_INTENT_STALE,
                        "A later host intent is already stored.",
                    )
            database.execute(
                "INSERT OR REPLACE INTO host_intent VALUES (1,?,?,?,?,?)",
                (value.intent, value.token, value.newsletter_digest, value.platform_digest, value.updated),
            )
        return value

    def attempt(self, request_id: str) -> Attempt | None:
        with self.store.transaction() as database:
            row = database.execute("SELECT * FROM host_attempts WHERE request_id=?", (request_id,)).fetchone()
        return None if row is None else _attempt(row)

    def latest(self) -> Attempt | None:
        with self.store.transaction() as database:
            row = database.execute("SELECT * FROM host_attempts ORDER BY rowid DESC LIMIT 1").fetchone()
        return None if row is None else _attempt(row)

    def insert(self, attempt: Attempt) -> None:
        """Record a new attempt and drop all but the newest KEEP."""
        with self.store.transaction() as database:
            database.execute(
                f"INSERT INTO host_attempts ({','.join(COLUMNS)}) VALUES ({','.join('?' * len(COLUMNS))})",
                tuple(getattr(attempt, name) for name in COLUMNS),
            )
            database.execute(
                "DELETE FROM host_attempts WHERE rowid NOT IN "
                "(SELECT rowid FROM host_attempts ORDER BY rowid DESC LIMIT ?)",
                (KEEP,),
            )

    def update(self, request_id: str, /, **changes: object) -> Attempt:
        """Write only the named columns of an attempt and answer it as stored now. Its request IDs never change."""
        names = sorted(changes)
        if not names or not set(names) <= set(COLUMNS) - {"request_id", "agent_request_id"}:
            raise ValueError("host_attempt_columns")
        with self.store.transaction() as database:
            database.execute(
                f"UPDATE host_attempts SET {','.join(name + '=?' for name in names)} WHERE request_id=?",
                (*(changes[name] for name in names), request_id),
            )
            row = database.execute("SELECT * FROM host_attempts WHERE request_id=?", (request_id,)).fetchone()
        if row is None:
            raise LookupError("host_attempt_missing")
        return _attempt(row)


def _intent(row: sqlite3.Row) -> StoredIntent:
    return StoredIntent(row["intent"], row["token"], row["newsletter_digest"], row["platform_digest"], row["updated"])


def _attempt(row: sqlite3.Row) -> Attempt:
    return Attempt(**{name: row[name] for name in COLUMNS})
