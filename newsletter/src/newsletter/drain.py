"""Durable deployment admission gate and local activity receipts.

The service's exclusive process lock proves old processes have stopped before
startup recovers abandoned leases. A frozen receipt never asserts that unknown
provider outcomes succeeded, and queued DAG continuations remain intact.
"""

from __future__ import annotations

import asyncio
from collections.abc import Iterator
import contextlib
import contextvars
import json
import logging
from typing import TYPE_CHECKING
import uuid

import model_router_client as models

import newsletter.diagnostics as diagnostics

if TYPE_CHECKING:
    import newsletter.store as storage

logger = logging.getLogger(__name__)

# The keys a stopping process closes admission under (`newsletter admin drain
# stop`). Its successor reopens them; a release's or a pause's key stays.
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
    """Whether a deployment closed admission while the current activity runs.

    Work that only waits (a queued batch turn) stops waiting then, so the
    release is not held behind a provider's queue.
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
    """A safe machine-readable deployment conflict."""

    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(code)


class DeploymentDrain:
    """Serialize admission and freeze against the authoritative SQLite owner."""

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
        """Mark old leases interrupted only under the exclusive process lock."""
        with self.store.transaction():
            self.store.db.execute(
                "UPDATE deployment_activities SET state='interrupted' "
                "WHERE state IN ('active','uncertain') "
                f"AND NOT EXISTS ({_OPEN_CONTEXTS})"
            )
            # Their local work had ended; only remote cleanup was pending.
            self.store.db.execute(
                "DELETE FROM deployment_activities WHERE state='closing' "
                f"AND NOT EXISTS ({_OPEN_CONTEXTS})"
            )

    def reopen_after_stop(self) -> None:
        """Reopen a gate the stopped predecessor closed for its own exit."""
        key = self._active_key()
        if key is not None and key.startswith(STOP_PREFIX):
            self.resume(key)

    async def recover_model_contexts(self, client: models.ModelClient) -> None:
        """Confirm remote cleanup under exclusive ownership, without replay."""
        rows = self.store.db.execute(
            "SELECT name FROM deployment_model_contexts WHERE state='open'"
        ).fetchall()
        for (name,) in rows:
            await client.close_conversation(
                models.CloseConversationRequest(name=name)
            )
            with self.store.transaction():
                self.store.db.execute(
                    "UPDATE deployment_model_contexts SET state='closed' "
                    "WHERE name=?",
                    (name,),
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
                raise DrainError("deployment_draining")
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

        Their local work is over; a release still waits for them, because
        only the Router's Close confirms that the remote context stopped.
        """
        rows = self.store.db.execute(
            "SELECT c.name FROM deployment_model_contexts c "
            "JOIN deployment_activities a ON a.id=c.activity_id "
            "WHERE c.state='open' AND a.state='closing'"
        ).fetchall()
        for (name,) in rows:
            try:
                async with asyncio.timeout(CLOSE_TIMEOUT_SECONDS):
                    await client.close_conversation(
                        models.CloseConversationRequest(name=name)
                    )
            except (models.ModelRouterError, TimeoutError) as error:
                diagnostics.record_failure(
                    logger, phase="model_cleanup_retry", error=error
                )
                continue
            with self.store.transaction():
                self.store.db.execute(
                    "UPDATE deployment_model_contexts SET state='closed' "
                    "WHERE name=?",
                    (name,),
                )
        with self.store.transaction():
            self.store.db.execute(
                "DELETE FROM deployment_activities WHERE state='closing' "
                f"AND NOT EXISTS ({_OPEN_CONTEXTS})"
            )

    async def retry_closes(
        self,
        client: models.ModelClient,
        interval: float = CLOSE_RETRY_SECONDS,
    ) -> None:
        """Keep confirming unconfirmed Closes until cancelled."""
        while True:
            try:
                await self.confirm_closing(client)
            except asyncio.CancelledError:
                raise
            # A failed round only waits for the next one.
            except Exception as exc:  # noqa: BLE001
                diagnostics.record_failure(
                    logger, phase="model_cleanup_retry", error=exc
                )
            await asyncio.sleep(interval)

    def begin(self, key: str) -> dict[str, object]:
        """Close admission durably, returning the same operation on retries."""
        self._validate_key(key)
        with self.store.transaction():
            existing = self._operation(key)
            if existing is not None:
                return existing
            if self._active_key() is not None:
                raise DrainError("deployment_conflict")
            self.store.db.execute(
                "INSERT INTO deployment_drains VALUES (?,'draining',NULL)",
                (key,),
            )
            self.store.db.execute(
                "UPDATE deployment_gate SET request_key=? WHERE singleton=1",
                (key,),
            )
            return self._status(key)

    def freeze(self, key: str) -> dict[str, object]:
        """Freeze after activities and submitting ledgers are empty."""
        self._validate_key(key)
        with self.store.transaction():
            operation = self._operation(key)
            if operation is None or self._active_key() != key:
                raise DrainError("deployment_conflict")
            if operation["state"] == "frozen":
                return operation
            status = self._status(key)
            if status["busy"]:
                raise DrainError("deployment_busy")
            status["state"] = "frozen"
            self.store.db.execute(
                "UPDATE deployment_drains SET state='frozen',receipt=? "
                "WHERE request_key=?",
                (json.dumps(status, sort_keys=True), key),
            )
            return status

    def resume(self, key: str) -> dict[str, object]:
        """Reopen matching admission without resolving interrupted history."""
        self._validate_key(key)
        with self.store.transaction():
            operation = self._operation(key)
            if operation is None:
                raise DrainError("deployment_conflict")
            active = self._active_key()
            if active is not None and active != key:
                raise DrainError("deployment_conflict")
            if operation["state"] != "resumed":
                self.store.db.execute(
                    "UPDATE deployment_drains SET state='resumed' "
                    "WHERE request_key=?",
                    (key,),
                )
                self.store.db.execute(
                    "UPDATE deployment_gate SET request_key=NULL "
                    "WHERE singleton=1"
                )
            return self._status(key)

    def status(self) -> dict[str, object]:
        """Read a consistent, content-free snapshot of the current gate."""
        with self.store.transaction():
            return self._status(self._active_key())

    def closed(self) -> bool:
        """Whether a deployment holds the gate (draining or frozen)."""
        return self._active_key() is not None

    def _active_key(self) -> str | None:
        row = self.store.db.execute(
            "SELECT request_key FROM deployment_gate WHERE singleton=1"
        ).fetchone()
        return str(row[0]) if row[0] is not None else None

    def _operation(self, key: str) -> dict[str, object] | None:
        row = self.store.db.execute(
            "SELECT state,receipt FROM deployment_drains WHERE request_key=?",
            (key,),
        ).fetchone()
        if row is None:
            return None
        if row[0] == "frozen":
            value: dict[str, object] = json.loads(row[1])
            return value
        return self._status(key)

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
            "activities": self._count(
                "deployment_activities",
                "state IN ('active','uncertain','closing')",
            ),
            "editions": self._count("editions", "state='running'"),
            "packets": self._count("packets", "projection='submitting'"),
            "workflow_attempts": self._count(
                "workflow_attempts", "state='running'"
            ),
            "notion_entities": self._count(
                "notion_entities", "create_state='creating'"
            ),
            "notion_versions": self._count(
                "notion_versions", "state='appending'"
            ),
            "delivery": self._count(
                "editions", "json_extract(body,'$.delivery_state')='submitting'"
            ),
        }
        unknown = {
            "interrupted_activities": self._count(
                "deployment_activities", "state='interrupted'"
            ),
            "packets": self._count("packets", "projection='unknown'"),
            "workflow_attempts": self._count(
                "workflow_attempts", "state='unknown'"
            ),
            "notion_entities": self._count(
                "notion_entities", "create_state='unknown'"
            ),
            "notion_versions": self._count(
                "notion_versions", "state='unknown'"
            ),
            "delivery": self._count(
                "editions", "json_extract(body,'$.delivery_state')='unknown'"
            ),
        }
        queued = {
            "editions": self._count("editions", "state='queued'"),
            "collection_runs": self._count(
                "collection_runs",
                "state IN ('queued','collecting','projecting','editing')",
            ),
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

    @staticmethod
    def _validate_key(key: str) -> None:
        if not 1 <= len(key) <= 128 or any(
            not 33 <= ord(char) <= 126 for char in key
        ):
            raise DrainError("deployment_invalid_key")
