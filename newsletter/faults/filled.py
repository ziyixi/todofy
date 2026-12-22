"""A database that has lived a week, for the rebuild drill.

The console tests' world, and what only a running engine adds to it: material
taken in, the delivery ledger, reminders and the traces of a stopped process.
"""

import contextlib
import json
import pathlib
import sqlite3
import tempfile

import newsletter.contracts as contracts
import newsletter.store as newsletter_store
import tests.support.console_world as console_world

_DELIVERED = (
    ("2026-10-24", console_world.EDITION_24),
    ("2026-10-25", console_world.EDITION_25),
    ("2026-10-27", console_world.EDITION_27),
    ("2026-10-29", console_world.EDITION_29),
)
_PACKETS = 60
# What the stories of that day were researched for.
_TASKS = contracts.canonical_json(
    [
        {
            "id": story,
            "question": question,
            "priority": priority,
            "candidate_ids": [candidate],
            "source_urls": ["https://news.example.com/" + story],
        }
        for priority, story, candidate, question in (
            (1, "story-ports", "candidate-harbor", "合成选题：港口？"),
            (2, "story-models", "candidate-small-model", "合成选题：模型？"),
        )
    ]
)
# Tables that need a rare turn of events to get a row: one each.
_RARE = {
    "notion_aliases": ("doi:10.0000/synthetic", "material:v1:" + "a" * 64),
    "notion_candidates": (
        console_world.RUN_27,
        "candidate-harbor",
        "material:v1:" + "a" * 64,
        '{"title":"合成材料：港口吞吐"}',
        "2026-10-27",
    ),
    "publication_plans": (
        console_world.RUN_27,
        "2026-10-27",
        _TASKS,
        "0" * 64,
        "2026-10-27T14:10:00+00:00",
    ),
    "workflow_archives": (console_world.RUN_27, "archived", "", ""),
    "workflow_repairs": (
        console_world.RUN_24,
        console_world.EDITION_24,
        "repair-drill",
        "{}",
    ),
    "workflow_story_replays": (
        console_world.RUN_25,
        "replay-drill",
        "replay-key-drill",
        "{}",
        "0" * 64,
    ),
}


def _live(store: newsletter_store.Store) -> None:
    for number in range(_PACKETS):
        store.put_packet(
            {
                "request_key": f"material-{number}",
                "workflow_id": "drill",
                "content": {
                    "title": f"合成材料 {number} “引号” 🙂",
                    "body": "line one\nline two\t\u2028end " * (number + 1),
                    "tags": ["合成", "drill"],
                    "sources": [],
                },
            }
        )
    store.save_reminders(console_world.EDITION_27, ["task-1", "task-2"])
    # A process that was stopped by a release, and one that died in its work.
    store.deployment.begin("release-drill")
    store.deployment.freeze("release-drill")
    store.deployment.resume("release-drill")
    with store.transaction():
        for day, edition in _DELIVERED:
            store.db.execute(
                "INSERT INTO sends VALUES (?,?,?,?)",
                (day, edition, "daily-send-" + day, "0" * 64),
            )
        store.db.execute(
            "INSERT INTO deployment_activities VALUES (?,?,?)",
            ("activity-drill", "worker", "interrupted"),
        )
        store.db.execute(
            "INSERT INTO deployment_model_contexts VALUES (?,?,?,?)",
            ("conversations/drill", "activity-drill", "close-drill", "closed"),
        )
        for table, row in _RARE.items():
            marks = ",".join("?" for _ in row)
            store.db.execute(f"INSERT INTO {table} VALUES ({marks})", row)
        store.db.execute("UPDATE publication_snapshots SET tasks=?", (_TASKS,))
        # What the daily job knows its runs again by, and the graph it is told
        # their progress by: the console's tests need neither.
        for run_id, key, body, snapshot in store.db.execute(
            "SELECT r.id, r.request_key, r.body, s.body FROM collection_runs r"
            " JOIN collection_workflow_snapshots s ON s.run_id = r.id"
        ).fetchall():
            asked = {
                "request_key": key,
                "issue_date": json.loads(body)["issue_date"],
            }
            store.db.execute(
                "UPDATE collection_runs SET request_hash=? WHERE id=?",
                (contracts.content_hash(asked), run_id),
            )
            graph = json.loads(snapshot)["definition"]
            store.db.execute(
                "UPDATE workflow_runs SET definition=? WHERE id=?",
                (contracts.canonical_json(graph), run_id),
            )


def _whole(database: sqlite3.Connection) -> None:
    """Refuse a table without a row: whether it comes back would not show."""
    names = database.execute(
        "SELECT name FROM sqlite_schema"
        " WHERE type='table' AND name NOT LIKE 'sqlite_%'"
    ).fetchall()
    for (name,) in names:
        if database.execute(f"SELECT 1 FROM {name} LIMIT 1").fetchone() is None:
            raise ValueError("the rebuild drill needs a row of " + name)


def write(data: pathlib.Path) -> None:
    """Write it to `data` the way a stopped engine leaves it."""
    with tempfile.TemporaryDirectory() as folder:
        root = pathlib.Path(folder)
        world = console_world.build(root)
        try:
            _live(world.store)
        finally:
            world.close()
        with (
            contextlib.closing(
                sqlite3.connect(root / "data/newsletter.sqlite3")
            ) as source,
            contextlib.closing(
                sqlite3.connect(data / "newsletter.sqlite3")
            ) as target,
        ):
            source.backup(target)
            _whole(target)
