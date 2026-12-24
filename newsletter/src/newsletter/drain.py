"""Durable deployment admission gate and local activity receipts.

A stopping process closes the gate and its successor reopens it. The service's
exclusive process lock proves old processes have stopped before startup recovers
abandoned leases. Queued DAG continuations and unknown provider outcomes stay as
they were.
"""

from __future__ import annotations

import asyncio
from collections.abc import Iterator
import contextlib
import contextvars
import logging
from typing import TYPE_CHECKING
import uuid

import model_router_client as models

import newsletter.diagnostics as diagnostics

if TYPE_CHECKING:
    import newsletter.store as storage

logger = logging.getLogger(__name__)

# How a closing's key starts. An older version reopens only such a key.
STOP_PREFIX = "stop-"
# How often an ended activity's unconfirmed Close is retried, and how long one
# attempt may wait. A context always ends at its own lifetime (at most 840 s),
# after which the Router confirms Close.
CLOSE_RETRY_SECONDS = 60
CLOSE_TIMEOUT_SECONDS = 30
_OPEN_CONTEXTS = (
    "SELECT 1 FROM deployment_model_contexts c WHERE "
    "c.activity_id=deployment_activities.id AND c.state='open'"
)
# What the gate counts as queued and in flight: a table and its condition. The
# console counts by the same (console_read.py), and Fleet shows the sums.
QUEUED = {
    "editions": ("editions", "state='queued'"),
    "collection_runs": (
        "collection_runs",
        "state IN ('queued','collecting','projecting','editing')",
    ),
}
INFLIGHT = {
    "activities": (
        "deployment_activities",
        "state IN ('active','uncertain','closing') OR "
        f"(state='interrupted' AND EXISTS ({_OPEN_CONTEXTS}))",
    ),
    "editions": ("editions", "state='running'"),
    "workflow_attempts": ("workflow_attempts", "state='running'"),
    "delivery": (
        "editions",
        "json_extract(body,'$.delivery_state')='submitting'",
    ),
}

_CURRENT: contextvars.ContextVar[tuple[DeploymentDrain, str] | None] = (
    contextvars.ContextVar("newsletter_deployment_activity", default=None)
)


def mark_uncertain() -> None:
    """Hold the current activity when local runtime cleanup is unconfirmed."""
    current = _CURRENT.get()
    if current is None:
        return
    gate, lease = current
    with gate.store.transaction():
        gate.store.db.execute(
            "UPDATE deployment_activities SET state='uncertain' WHERE id=?",
            (lease,),
        )


def register_model_context(name: str) -> None:
    """Persist the chosen remote identity before sending context creation."""
    current = _CURRENT.get()
    if current is not None:
        gate, lease = current
        with gate.store.transaction():
            # Existing journals require the old column; close now uses name.
            gate.store.db.execute(
                "INSERT INTO deployment_model_contexts "
                "VALUES (?, ?, ?, 'open')",
                (name, lease, ""),
            )


def draining() -> bool:
    """Whether a stop closed admission while the current activity runs.

    Work that only waits (a queued batch turn) stops waiting then, so the
    stop is not held behind a provider's queue.
    """
    current = _CURRENT.get()
    if current is None:
        return False
    gate, _ = current
    return gate.closed()


def confirm_model_context_closed(name: str) -> None:
    """Record only a real closed/expired acknowledgement from the router."""
    current = _CURRENT.get()
    if current is not None:
        gate, _ = current
        with gate.store.transaction():
            gate.store.db.execute(
                "UPDATE deployment_model_contexts SET state='closed' "
                "WHERE name=?",
                (name,),
            )


class DrainError(Exception):
    """New work was refused: the process is stopping."""


class DeploymentDrain:
    """Serialize admission and a stop against the authoritative SQLite owner."""

    def __init__(self, store: storage.Store) -> None:
        self.store = store
        store.db.executescript(
            "CREATE TABLE IF NOT EXISTS deployment_drains ("
            "request_key TEXT PRIMARY KEY, state TEXT NOT NULL, "
            "receipt TEXT);"
            "CREATE TABLE IF NOT EXISTS deployment_activities ("
            "id TEXT PRIMARY KEY, kind TEXT NOT NULL, state TEXT NOT NULL);"
            "CREATE TABLE IF NOT EXISTS deployment_model_contexts ("
            "name TEXT PRIMARY KEY, activity_id TEXT NOT NULL, "
            "close_request_id TEXT NOT NULL, state TEXT NOT NULL);"
            "CREATE TABLE IF NOT EXISTS deployment_gate ("
            "singleton INTEGER PRIMARY KEY CHECK(singleton=1), "
            "request_key TEXT REFERENCES deployment_drains(request_key));"
            "INSERT OR IGNORE INTO deployment_gate VALUES (1,NULL);"
        )

    def recover(self) -> None:
        """Mark old leases interrupted only under the exclusive process lock.

        One whose model context may still be open counts as in flight until
        ``confirm_closing`` has the Router's word for it.
        """
        with self.store.transaction():
            self.store.db.execute(
                "UPDATE deployment_activities SET state='interrupted' "
                "WHERE state IN ('active','uncertain')"
            )
            # Their local work had ended; only remote cleanup was pending.
            self.store.db.execute(
                "DELETE FROM deployment_activities WHERE state='closing' "
                f"AND NOT EXISTS ({_OPEN_CONTEXTS})"
            )

    def reopen_admission(self) -> None:
        """Reopen the gate; only a stopped predecessor ever closes it."""
        with self.store.transaction():
            self.store.db.execute(
                "UPDATE deployment_drains SET state='resumed' WHERE "
                "request_key=(SELECT request_key FROM deployment_gate)"
            )
            self.store.db.execute(
                "UPDATE deployment_gate SET request_key=NULL WHERE singleton=1"
            )

    @contextlib.contextmanager
    def activity(self, kind: str, *, required: bool = True) -> Iterator[bool]:
        """Reserve before a claim; finish after its durable effect receipt."""
        lease = str(uuid.uuid4())
        with self.store.transaction():
            blocked = self._active_key() is not None
            if not blocked:
                self.store.db.execute(
                    "INSERT INTO deployment_activities VALUES (?,?,'active')",
                    (lease, kind),
                )
        if blocked:
            if required:
                raise DrainError
            yield False
            return
        token = _CURRENT.set((self, lease))
        try:
            yield True
        except BaseException as error:
            with self.store.transaction():
                if isinstance(error, Exception):
                    self._finish(lease)
                else:
                    self.store.db.execute(
                        "UPDATE deployment_activities SET state='uncertain' "
                        "WHERE id=?",
                        (lease,),
                    )
            raise
        else:
            with self.store.transaction():
                self._finish(lease)
        finally:
            _CURRENT.reset(token)

    def _finish(self, lease: str) -> None:
        """End a lease; one with an unconfirmed Close waits as closing."""
        self.store.db.execute(
            "DELETE FROM deployment_activities WHERE id=? AND state='active' "
            f"AND NOT EXISTS ({_OPEN_CONTEXTS})",
            (lease,),
        )
        self.store.db.execute(
            "UPDATE deployment_activities SET state='closing' "
            "WHERE id=? AND state='active'",
            (lease,),
        )

    async def confirm_closing(self, client: models.ModelClient) -> None:
        """Retry Close for ended activities and finish the confirmed ones.

        Their local work is over, here or in a process that died; they still
        count as in flight, because only the Router's Close confirms that
        the remote context stopped. All are asked at once, so a silent Router
        takes one attempt's time and no more.
        """
        rows = self.store.db.execute(
            "SELECT c.name FROM deployment_model_contexts c "
            "JOIN deployment_activities a ON a.id=c.activity_id "
            "WHERE c.state='open' AND a.state IN ('closing','interrupted')"
        ).fetchall()
        await asyncio.gather(*(self._close(client, name) for (name,) in rows))
        with self.store.transaction():
            self.store.db.execute(
                "DELETE FROM deployment_activities WHERE state='closing' "
                f"AND NOT EXISTS ({_OPEN_CONTEXTS})"
            )

    async def _close(self, client: models.ModelClient, name: str) -> None:
        try:
            async with asyncio.timeout(CLOSE_TIMEOUT_SECONDS):
                await client.close_conversation(
                    models.CloseConversationRequest(name=name)
                )
        # However it failed, the context only waits for the next round.
        except Exception as error:  # noqa: BLE001
            diagnostics.record_failure(
                logger, phase="model_cleanup_retry", error=error
            )
            return
        with self.store.transaction():
            self.store.db.execute(
                "UPDATE deployment_model_contexts SET state='closed' "
                "WHERE name=?",
                (name,),
            )

    async def retry_closes(
        self,
        client: models.ModelClient,
        interval: float = CLOSE_RETRY_SECONDS,
    ) -> None:
        """Keep confirming unconfirmed Closes until cancelled.

        The first round is the worker's own, before it takes any work.
        """
        while True:
            await asyncio.sleep(interval)
            try:
                await self.confirm_closing(client)
            # A failed round only waits for the next one.
            except Exception as exc:  # noqa: BLE001
                diagnostics.record_failure(
                    logger, phase="model_cleanup_retry", error=exc
                )

    def close_admission(self) -> dict[str, object]:
        """Close admission until the next process starts; its status so far."""
        with self.store.transaction():
            if self._active_key() is None:
                key = STOP_PREFIX + str(uuid.uuid4())
                self.store.db.execute(
                    "INSERT INTO deployment_drains VALUES (?,'draining',NULL)",
                    (key,),
                )
                self.store.db.execute(
                    "UPDATE deployment_gate SET request_key=? "
                    "WHERE singleton=1",
                    (key,),
                )
            return self._status(self._active_key())

    def status(self) -> dict[str, object]:
        """Read a consistent, content-free snapshot of the current gate."""
        with self.store.transaction():
            return self._status(self._active_key())

    def closed(self) -> bool:
        """Whether a stopping process closed the gate."""
        return self._active_key() is not None

    def _active_key(self) -> str | None:
        row = self.store.db.execute(
            "SELECT request_key FROM deployment_gate WHERE singleton=1"
        ).fetchone()
        return str(row[0]) if row[0] is not None else None

    def _count(self, table: str, predicate: str) -> int:
        # All callers supply fixed identifiers and predicates, never HTTP data.
        if (
            self.store.db.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
                (table,),
            ).fetchone()
            is None
        ):
            return 0
        return int(
            self.store.db.execute(
                f"SELECT COUNT(*) FROM {table} WHERE {predicate}"
            ).fetchone()[0]
        )

    def _status(self, key: str | None) -> dict[str, object]:
        state = "active"
        if key is not None:
            state = str(
                self.store.db.execute(
                    "SELECT state FROM deployment_drains WHERE request_key=?",
                    (key,),
                ).fetchone()[0]
            )
        inflight = {
            kind: self._count(*counted) for kind, counted in INFLIGHT.items()
        }
        unknown = {
            "interrupted_activities": self._count(
                "deployment_activities", "state='interrupted'"
            ),
            "packets": self._count("packets", "projection='unknown'"),
            "workflow_attempts": self._count(
                "workflow_attempts", "state='unknown'"
            ),
            "delivery": self._count(
                "editions", "json_extract(body,'$.delivery_state')='unknown'"
            ),
        }
        queued = {
            kind: self._count(*counted) for kind, counted in QUEUED.items()
        }
        return {
            "version": 1,
            "request_key": key,
            "state": state,
            "busy": any(inflight.values()),
            "inflight": inflight,
            "unknown": unknown,
            "queued": queued,
        }
