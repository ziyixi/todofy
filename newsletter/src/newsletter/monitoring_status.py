"""Content-free outcome observations, separate from business state."""

import hashlib
import json
import re
from typing import TypedDict

import newsletter.store as storage
import newsletter.trigger as trigger


class DeliveryObservation(TypedDict):
    """Provider outcome and record update time, without message content."""

    state: str
    time: str


class Observations(TypedDict):
    """Bounded monitoring data; no authority to resolve business records."""

    unknown_by_kind: dict[str, int]
    unknown_revision: int
    latest_delivery: DeliveryObservation | None


class DailyRun(TypedDict):
    """How the newest scheduled run ended, by the engine's own fixed codes."""

    issue_date: str
    state: str
    reason: str
    step_error: str
    failed_steps: int


UNKNOWN_SOURCES = {
    "interrupted_activities": ("deployment_activities", "state='interrupted'"),
    "packets": ("packets", "projection='unknown'"),
    "workflow_attempts": ("workflow_attempts", "state='unknown'"),
    "notion_entities": ("notion_entities", "create_state='unknown'"),
    "notion_versions": ("notion_versions", "state='unknown'"),
    "delivery": ("editions", "json_extract(body,'$.delivery_state')='unknown'"),
}
# The newest settled real delivery. A constant so other read-only views report
# exactly what monitoring (and so Fleet) reports.
LATEST_DELIVERY_SQL = (
    "SELECT id, json_extract(body,'$.delivery_state') state, "
    "json_extract(body,'$.updated_at') time FROM editions "
    "WHERE json_extract(body,'$.delivery_state') IN "
    "('provider_accepted','rejected','unknown') "
    "AND COALESCE(json_extract(body,'$.is_fixture'),0)=0 "
    "ORDER BY json_extract(body,'$.updated_at') DESC, id DESC LIMIT 1"
)

# Whether a collection run ``c`` has one of its issue date's daily keys
# (trigger.daily_keys), and so was started by the schedule.
IS_SCHEDULED_SQL = (
    "c.request_key IN ("
    + ",".join(
        f"'daily-'||json_extract(c.body,'$.issue_date')||'{suffix}'"
        for suffix in trigger.DAILY_SUFFIXES
    )
    + ")"
)
_CODE = re.compile(r"[a-z][a-z0-9_]{0,39}\Z")


def _code(value: object) -> str:
    return value if isinstance(value, str) and _CODE.fullmatch(value) else ""


def _exists(store: storage.Store, table: str) -> bool:
    # Reading must not create a workflow table before its owner does.
    return bool(store.db.execute(f"PRAGMA table_info({table})").fetchall())


def daily_run(store: storage.Store) -> DailyRun | None:
    """The newest scheduled run, and the error most of its steps ended with.

    A run's own reason is often only its last consequence: on 2026-12-21 it
    was no_publishable_content, while all nine model steps had failed with
    invalid_output.
    """
    with store.lock:
        if not _exists(store, "collection_runs"):
            return None
        run = store.db.execute(
            "SELECT c.id, c.state, "
            "json_extract(c.body,'$.issue_date') AS issue_date, "
            "json_extract(c.body,'$.error_code') AS error_code "
            f"FROM collection_runs c WHERE {IS_SCHEDULED_SQL} "
            "ORDER BY issue_date DESC, c.rowid DESC LIMIT 1"
        ).fetchone()
        if run is None:
            return None
        errors = (
            store.db.execute(
                "SELECT error_code, COUNT(*) AS steps FROM workflow_attempts "
                "WHERE run_id=? AND state IN ('failed','unknown') "
                "AND error_code<>'' GROUP BY error_code "
                "ORDER BY steps DESC, MIN(rowid)",
                (run["id"],),
            ).fetchall()
            if _exists(store, "workflow_attempts")
            else []
        )
    return {
        "issue_date": run["issue_date"],
        "state": run["state"],
        "reason": _code(run["error_code"])
        if run["state"] in {"blocked", "failed"}
        else "",
        "step_error": _code(errors[0]["error_code"]) if errors else "",
        "failed_steps": sum(row["steps"] for row in errors),
    }


def snapshot(store: storage.Store) -> Observations:
    """Hash record identities so removal cannot reopen a dismissed batch."""
    with store.transaction():
        store.db.execute(
            "CREATE TABLE IF NOT EXISTS monitoring_unknowns ("
            "sequence INTEGER PRIMARY KEY AUTOINCREMENT, "
            "identity TEXT UNIQUE NOT NULL)"
        )
        counts = {}
        for category, (table, predicate) in UNKNOWN_SOURCES.items():
            columns = store.db.execute(f"PRAGMA table_info({table})").fetchall()
            keys = [row["name"] for row in columns if row["pk"]]
            if not keys:
                counts[category] = 0
                continue
            rows = store.db.execute(
                f"SELECT {','.join(keys)} FROM {table} WHERE {predicate}"
            ).fetchall()
            counts[category] = len(rows)
            for row in rows:
                identity = hashlib.sha256(
                    json.dumps(
                        [category, list(row)], separators=(",", ":")
                    ).encode()
                ).hexdigest()
                # Do not consume AUTOINCREMENT values for repeated observations.
                store.db.execute(
                    "INSERT INTO monitoring_unknowns(identity) SELECT ? "
                    "WHERE NOT EXISTS "
                    "(SELECT 1 FROM monitoring_unknowns WHERE identity=?)",
                    (identity, identity),
                )
        revision = store.db.execute(
            "SELECT COALESCE(MAX(sequence),0) FROM monitoring_unknowns"
        ).fetchone()[0]
        latest = store.db.execute(LATEST_DELIVERY_SQL).fetchone()
        return {
            "unknown_by_kind": counts,
            "unknown_revision": revision,
            "latest_delivery": {
                "state": latest["state"],
                "time": latest["time"],
            }
            if latest
            else None,
        }
