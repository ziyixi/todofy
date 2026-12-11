"""A stand-in Tasks API with synthetic data, for looking at the Mac app without the real Worker.

Run it, then start a development build with `TASKS_API_URL=http://127.0.0.1:8799` (and `TASKS_SNAPSHOT_DIR=<dir>` to
have the app write window pictures there and quit). Writes answer an empty message; nothing is stored.
"""

from __future__ import annotations

import json
import sys
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlparse

TODAY = "2026-12-11"
ZONE = "America/Los_Angeles"
PROJECTS = [
    ("work", "Work", "#4073ff"),
    ("home", "Home", "#299438"),
    ("health", "Health", "#b8255f"),
    ("reading", "Reading", "#ff9933"),
]
LABELS = [("deep", "deep work", "#808080"), ("errand", "errand", "#158fad")]

Task = dict[str, Any]


def task(task_id: str, title: str, **fields: Any) -> Task:
    """A task in the API's wire shape (proto field names)."""
    return {
        "name": f"tasks/{task_id}",
        "id": task_id,
        "title": title,
        "priority": 4,
        "etag": "1",
        "kind": "task",
        "stage": "none",
        "board_stage": "none",
        "area": "unassigned",
        "update_time": "2026-12-01T08:00:00Z",
        **fields,
    }


def today_tasks() -> list[Task]:
    """Today: two overdue tasks and four for today."""
    return [
        task(
            "passport",
            "Renew the passport",
            project_id="home",
            priority=1,
            due_date="2026-12-09",
            deadline="2026-12-15",
        ),
        task("insurance", "Send the insurance forms", due_date="2026-12-10", duration_minutes=15),
        task(
            "review",
            "Draft the quarterly review",
            project_id="work",
            priority=2,
            description="Outline, numbers, next steps. Pull the figures from last quarter's sheet first.",
            description_preview="Outline, numbers, next steps.",
            due_date=TODAY,
            due_datetime="2026-12-11T22:00:00Z",
            due_timezone=ZONE,
            recurrence="FREQ=MONTHLY;INTERVAL=3",
            duration_minutes=90,
            label_ids=["deep"],
            child_count=3,
            completed_child_count=1,
        ),
        task(
            "slides",
            "Prepare slides for the Monday sync",
            project_id="work",
            priority=3,
            due_date=TODAY,
            duration_minutes=45,
            label_ids=["deep"],
        ),
        task("dentist", "Book the dentist visit", project_id="health", due_date=TODAY),
        task(
            "plants",
            "Water the plants",
            project_id="home",
            due_date=TODAY,
            due_datetime="2026-12-12T02:30:00Z",
            due_timezone=ZONE,
            recurrence="FREQ=DAILY;INTERVAL=3",
        ),
    ]


def inbox_tasks() -> list[Task]:
    """Inbox: tasks without a project."""
    return [
        task("plumber", "Call the plumber about the sink", priority=1),
        task("lamp", "Look for a new desk lamp", label_ids=["errand"]),
        task(
            "article",
            "Read the article on habits",
            description="Saved from the newsletter",
            description_preview="Saved from the newsletter",
        ),
    ]


def upcoming_tasks() -> list[Task]:
    """Upcoming: today's tasks and a few later in the week."""
    later = [
        task("bike", "Fix the bike brakes", project_id="home", due_date="2026-12-12"),
        task(
            "sync",
            "Monday sync",
            project_id="work",
            priority=3,
            due_date="2026-12-14",
            due_datetime="2026-12-14T17:30:00Z",
            due_timezone=ZONE,
        ),
        task("library", "Return the library books", project_id="reading", due_date="2026-12-16"),
    ]
    return [item for item in today_tasks() if item["due_date"] >= TODAY] + later


def outcome(task_id: str, title: str, lane: str, area: str, **fields: Any) -> Task:
    """A Plan board card: a stage lane, or Parked."""
    if lane == "parked":
        return task(task_id, title, area=area, planning_flags=["parked"], **fields)
    return task(task_id, title, area=area, stage=lane, board_stage=lane, **fields)


def plan_tasks() -> list[Task]:
    """Every task the Plan page reads: the board's outcomes."""
    return [
        outcome("watercolor", "Learn watercolor basics", "parked", "personal"),
        outcome("shelf", "Refinish the bookshelf", "parked", "personal"),
        outcome("mac", "Ship the Mac app redesign", "quarterly", "work", deadline="2026-12-31"),
        outcome("marathon", "Run a half marathon", "quarterly", "personal"),
        outcome("photos", "Move photo backups to one place", "quarterly", "personal"),
        outcome("annual", "Write the annual review", "monthly", "work", deadline="2026-12-20"),
        outcome("trip", "Plan the winter trip", "monthly", "personal"),
        outcome("cleanup", "Close out old side projects", "monthly", "work"),
        outcome("outline", "Outline the quarterly review", "weekly", "work"),
        outcome("checkup", "Book the dentist visit", "weekly", "personal"),
        outcome("deck", "Prepare the Monday sync slides", "committed", "work", deadline="2026-12-15"),
        outcome("brakes", "Fix the bike brakes", "committed", "personal"),
        outcome("forms", "Send the insurance forms", "committed", "unassigned"),
    ]


def steps() -> list[Task]:
    """The steps of "Draft the quarterly review"."""
    return [
        task("s1", "Pull last quarter's figures", parent_id="review", kind="step", completed=True),
        task("s2", "Write the outline", parent_id="review", kind="step"),
        task("s3", "List next quarter's bets", parent_id="review", kind="step"),
    ]


def catalog() -> dict[str, Any]:
    """Projects, labels, the time zone and the sidebar's counts."""
    return {
        "projects": [
            {"name": f"projects/{key}", "id": key, "title": title, "color": color, "sort_order": index, "etag": "1"}
            for index, (key, title, color) in enumerate(PROJECTS, start=1)
        ],
        "labels": [
            {"name": f"labels/{key}", "id": key, "title": title, "color": color, "etag": "1"}
            for key, title, color in LABELS
        ],
        "time_zone": ZONE,
        "task_counts": [
            {"view": "inbox", "count": 3},
            {"view": "today", "count": 6},
            *(
                {"view": "project", "id": key, "count": count}
                for key, count in [("work", 12), ("home", 6), ("health", 3), ("reading", 4)]
            ),
        ],
    }


def singletons() -> dict[str, Any]:
    """The answers that are one object: plan, focus timer, reminder settings, GTD and focus days."""
    return {
        "plan": {
            "name": "plan",
            "week_start": "2026-12-07",
            "today": TODAY,
            "time_zone": ZONE,
            "weekly_bets": [
                {"area": "work", "week_start": "2026-12-07", "text": "Ship the redesigned Mac app"},
                {"area": "personal", "week_start": "2026-12-07", "text": "Three easy runs"},
            ],
        },
        "focusTimer": {
            "name": "focusTimer",
            "state": "running",
            "task_id": "review",
            "day": TODAY,
            "area": "work",
            "target_seconds": 2700,
            "saved_seconds": 0,
            "segment_start_time": (datetime.now(UTC) - timedelta(seconds=1453)).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "etag": "1",
        },
        "reminderSettings": {"name": "reminderSettings", "timed_reminders": True, "lead_minutes": 30},
        "goalCatalog": {"name": "goalCatalog", "year": 2026, "today": TODAY, "time_zone": ZONE},
    }


def every_task() -> dict[str, Task]:
    """Each task by id, for GetTask."""
    found: dict[str, Task] = {}
    for item in today_tasks() + inbox_tasks() + upcoming_tasks() + plan_tasks() + steps():
        found.setdefault(item["id"], item)
    return found


def list_answer(query: dict[str, list[str]]) -> dict[str, Any]:
    """ListTasks by view, or a task's children."""
    parent = query.get("parent_id", [""])[0]
    if parent:
        return {"tasks": [item for item in steps() if item["parent_id"] == parent]}
    views = {"today": today_tasks, "inbox": inbox_tasks, "upcoming": upcoming_tasks, "all": plan_tasks}
    view = query.get("view", [""])[0]
    return {"tasks": views[view]() if view in views else []}


def answer(path: str, query: dict[str, list[str]]) -> dict[str, Any]:
    """The body for a GET; unknown reads answer an empty message."""
    prefix = "/api/tasks/v1/"
    if not path.startswith(prefix):
        return {}
    name = path[len(prefix) :]
    if name == "catalog":
        return catalog()
    if name == "tasks":
        return list_answer(query)
    if name.startswith("tasks/"):
        return every_task().get(name.removeprefix("tasks/"), {})
    return singletons().get(name, {})


class Handler(BaseHTTPRequestHandler):
    """Answers every request with JSON; logs only the method and path."""

    def reply(self, body: dict[str, Any]) -> None:
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        url = urlparse(self.path)
        self.reply(answer(url.path, parse_qs(url.query, keep_blank_values=True)))

    def do_POST(self) -> None:
        self.reply({})

    def do_PATCH(self) -> None:
        self.reply({})

    def do_DELETE(self) -> None:
        self.reply({})

    def log_message(self, format: str, *args: Any) -> None:
        sys.stderr.write(f"{self.command} {self.path.split('?')[0]}\n")


def main(argv: list[str]) -> int:
    port = int(argv[1]) if len(argv) > 1 else 8799
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
