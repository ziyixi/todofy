"""Commands beside a running service: its active work, and the Pod's stop."""

import argparse
import contextlib
import json
import os
import pathlib
import sqlite3
import sys
from typing import TypedDict

import newsletter.deployment_client as deployment_client


class MaintenanceStatus(TypedDict):
    """Counts of the work in flight, and whether there is any."""

    busy: bool
    counts: dict[str, int]


def configure(parser: argparse.ArgumentParser) -> None:
    """Register the read-only status and the stop."""
    commands = parser.add_subparsers(dest="operation", required=True)
    commands.add_parser(
        "status", help="Read active work counts; no job changes"
    )
    deployment_client.configure(
        commands.add_parser("drain", help="Finish running work before an exit")
    )


def status(data_dir: pathlib.Path) -> MaintenanceStatus:
    """Read consistent active-work counts without business database changes.

    Missing/incompatible databases fail closed. SQLite mode=ro may create or
    update WAL/SHM coordination sidecars to observe committed live writes; it
    must not use immutable=1, which can miss active work in the WAL. Pending
    queues do not count as active work and remain untouched.
    """
    path = (data_dir / "newsletter.sqlite3").resolve()
    filters = {
        "editions": "state='running'",
        "collection_runs": "state IN ('collecting','projecting','editing')",
        "workflow_attempts": "state='running'",
    }
    with contextlib.closing(
        sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=5)
    ) as database:
        database.execute("BEGIN")
        tables = {
            row[0]
            for row in database.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            )
        }
        if not {"editions", "packets", "metadata", "sends"} <= tables:
            raise ValueError(
                "Maintenance requires an existing service database"
            )
        counts = {}
        for table, predicate in filters.items():
            if table in tables:
                # Both identifiers and predicates are fixed above, not inputs.
                counts[table] = int(
                    database.execute(
                        f"SELECT COUNT(*) FROM {table} WHERE {predicate}"
                    ).fetchone()[0]
                )
        counts["delivery"] = int(
            database.execute(
                "SELECT COUNT(*) FROM editions "
                "WHERE json_extract(body,'$.delivery_state')='submitting'"
            ).fetchone()[0]
        )
    return {"busy": any(counts.values()), "counts": counts}


def main(args: argparse.Namespace) -> int:
    """Print one JSON result; errors never disclose environment values."""
    if args.operation == "drain":
        return deployment_client.main(args)
    try:
        path = pathlib.Path(os.getenv("NEWSLETTER_DATA_DIR", ".data"))
        print(json.dumps(status(path)))
    except (OSError, ValueError, sqlite3.Error):
        print("NEWSLETTER_MAINTENANCE_FAILED", file=sys.stderr)
        return 1
    return 0
