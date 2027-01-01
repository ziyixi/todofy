"""A stand-in Tasks API with synthetic data, for looking at the Mac app without the real Worker.

Run it, then start a development build with `TASKS_API_URL=http://127.0.0.1:8799` (and `TASKS_SNAPSHOT_DIR=<dir>` to
have the app write window pictures there and quit). Writes answer an empty message; nothing is stored. Reads that
depend on the request (a GTD report's days, a date preview) follow it.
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
            description=(
                "Outline, numbers, next steps.\n\n"
                "- Pull the figures from **last quarter's sheet** first\n"
                "- Ask [finance](https://example.com/finance) for the final revenue line\n"
                "- Keep it to `two pages`"
            ),
            description_preview="Outline, numbers, next steps.",
            due_date=TODAY,
            due_datetime="2026-12-11T22:00:00Z",
            due_timezone=ZONE,
            recurrence="RRULE:FREQ=MONTHLY;INTERVAL=3",
            planning_flags=["routine"],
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
            recurrence="RRULE:FREQ=DAILY;INTERVAL=3",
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
    """Every task the Plan page reads: the board's outcomes, and the steps Focus queues with the task they serve."""
    return [
        *steps(),
        outcome("review", "Draft the quarterly review", "committed", "work", child_count=3, key_result_id="ship"),
        outcome("watercolor", "Learn watercolor basics", "parked", "personal"),
        outcome("shelf", "Refinish the bookshelf", "parked", "personal"),
        outcome("mac", "Ship the Mac app redesign", "quarterly", "work", deadline="2026-12-31", key_result_id="ship"),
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
        # These wait, so they show in Blocked alone, whatever their stage.
        outcome(
            "slides",
            "Present the quarterly review",
            "committed",
            "work",
            deadline="2026-12-22",
            **waits_for("Draft the quarterly review"),
        ),
        outcome(
            "camera",
            "Sell the old camera",
            "monthly",
            "personal",
            **waits_for("Move photo backups to one place", "Close out old side projects"),
        ),
    ]


def waits_for(*titles: str) -> dict[str, Any]:
    """The field of a task that other open tasks hold up."""
    return {"dependencies": [{"prerequisite_id": f"before-{title}", "title": title} for title in titles]}


def steps() -> list[Task]:
    """The steps of "Draft the quarterly review"."""
    # The Worker answers every child with its parent's title (parent_title); the step's details show it.
    parent = {"parent_id": "review", "parent_title": "Draft the quarterly review", "kind": "step"}
    return [
        task("s1", "Pull last quarter's figures", completed=True, **parent),
        task("s2", "Write the outline", **parent),
        task("s3", "List next quarter's bets", **parent),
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
        "sections": [
            {
                "name": f"sections/{key}",
                "id": key,
                "title": title,
                "project_id": "work",
                "sort_order": index,
                "etag": "1",
            }
            for index, (key, title) in enumerate([("planning", "Planning"), ("shipping", "Shipping")], start=1)
        ],
        "filters": [
            {
                "name": "filters/p1",
                "id": "p1",
                "title": "Priority 1",
                "query": "p1",
                "favorite": True,
                "sort_order": 1,
                "etag": "1",
            },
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
            # Moved a week on, past the Sunday it would be.
            "commitment_reset": {
                "name": "plan/commitmentReset",
                "reset_date": "2026-12-20",
                "usual_date": "2026-12-13",
                "etag": "1",
            },
        },
        "focusTimer": {
            "name": "focusTimer",
            "state": "running",
            "task_id": "s2",
            "day": TODAY,
            "area": "work",
            "target_seconds": 1500,
            "saved_seconds": 0,
            "segment_start_time": (datetime.now(UTC) - timedelta(seconds=473)).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "etag": "1",
        },
        "reminderSettings": {"name": "reminderSettings", "timed_reminders": True, "lead_minutes": 30},
        "mailCategories": {"name": "mailCategories", "etag": "1"},
    }


def project_tasks() -> list[Task]:
    """The Work project: loose tasks and two sections."""
    return [
        *(item for item in today_tasks() if item.get("project_id") == "work"),
        task("roadmap", "Draft next quarter's roadmap", project_id="work", section_id="planning", priority=2),
        task("budget", "Check the tooling budget", project_id="work", section_id="planning", deadline="2026-12-18"),
        task("notes", "Write the release notes", project_id="work", section_id="shipping", due_date="2026-12-15"),
        task("qa", "Run the last QA pass", project_id="work", section_id="shipping", priority=1, due_date="2026-12-16"),
    ]


def goals() -> dict[str, Any]:
    """The year's objectives and key results (GoalCatalog)."""
    objectives = [("craft", "Do the best work of my career"), ("body", "Feel strong and rested")]
    results = [
        (
            "ship",
            "craft",
            "Ship the Mac app people enjoy using",
            "outcome",
            3,
            2,
            "2026-10",
            "2026-12",
            "Polish and release",
        ),
        ("write", "craft", "Publish six engineering notes", "outcome", 6, 4, "", "", ""),
        ("learn", "craft", "Explore local-first sync", "exploration", 0, 0, "", "", ""),
        ("run", "body", "Run a half marathon under two hours", "outcome", 4, 1, "2026-11", "2026-12", "Base mileage"),
        ("sleep", "body", "Lights out before midnight", "routine", 0, 0, "", "", ""),
    ]
    return {
        "name": "goalCatalog",
        "year": 2026,
        "today": TODAY,
        "time_zone": ZONE,
        "objectives": [
            {"name": f"objectives/{key}", "id": key, "title": title, "year": 2026, "sort_order": index, "etag": "1"}
            for index, (key, title) in enumerate(objectives, start=1)
        ],
        "key_results": [
            {
                "name": f"keyResults/{key}",
                "id": key,
                "objective_id": objective,
                "year": 2026,
                "title": title,
                "kind": kind,
                "milestone_count": total,
                "completed_milestone_count": done,
                "focus_start_month": start,
                "focus_end_month": end,
                "focus_text": focus,
                "sort_order": index,
                "etag": "1",
            }
            for index, (key, objective, title, kind, total, done, start, end, focus) in enumerate(results, start=1)
        ],
    }


def key_result(key: str) -> dict[str, Any]:
    """One key result in full (GetKeyResult): floor, target, notes and milestones."""
    summary = next((item for item in goals()["key_results"] if item["id"] == key), None)
    if summary is None:
        return {}
    names = ["Private beta with daily use", "Redesign approved", "Public release"]
    return {
        **summary,
        "floor_text": "A build I use every day without reaching for the browser.",
        "target_text": "A release friends ask to install.",
        "notes": "Weekly check: **one** rough edge fixed per day.\n\n- Menu bar\n- Upcoming\n- Details panel",
        "milestones": [
            {"id": f"m{index}", "title": name, "completed": index <= summary["completed_milestone_count"]}
            for index, name in enumerate(names[: summary["milestone_count"]], start=1)
        ],
    }


def goal_progress() -> dict[str, Any]:
    """A key result's progress notes, newest first."""
    notes = [
        ("p2", "Redesign approved after two rounds of mockups.", "2026-12-08T18:00:00Z"),
        ("p1", "First build installed; daily use started.", "2026-11-20T18:00:00Z"),
    ]
    return {
        "goal_progress": [
            {
                "name": f"goalProgress/{key}",
                "id": key,
                "key_result_id": "ship",
                "note": note,
                "etag": "1",
                "create_time": at,
            }
            for key, note, at in notes
        ]
    }


MAIL = [
    ("m1", "Your flight to Seattle is confirmed", "Alaska Airlines · Dec 19, 8:05 AM, seat 14C", True, True),
    ("m2", "Invoice 2041 is due Dec 20", "Northwind Hosting · $48.00, pay by card or bank transfer", True, True),
    (
        "m3",
        "Design review moved to Tuesday",
        "Priya moved the review to Dec 15, 2 PM and asks for the deck by Monday",
        True,
        False,
    ),
    (
        "m4",
        "Your library holds are ready",
        "Two books are waiting at the Capitol Hill branch until Dec 18",
        False,
        False,
    ),
    ("m5", "Weekly digest: local-first software", "Five links on sync engines and CRDTs", True, False),
]


def mail_item(index: int, entry: tuple[str, str, str, bool, bool]) -> dict[str, Any]:
    """One mail in the Mail page's list."""
    key, title, brief, has_summary, needs_action = entry
    return {
        "name": f"mailItems/{key}",
        "id": key,
        "title": title,
        "brief": brief,
        "receive_time": f"2026-12-{11 - index:02d}T1{index}:20:00Z",
        "has_summary": has_summary,
        "needs_action": needs_action,
        "summary": f"{brief}.\n\n- Next step: reply or add it to Tasks\n- Source: synthetic preview"
        if has_summary
        else "",
        "etag": "1",
    }


def mail_answer(name: str) -> dict[str, Any]:
    """Todofy's Mail entry: the list, one mail, the inbox counts."""
    items = [mail_item(index, entry) for index, entry in enumerate(MAIL)]
    if name == "mailItems":
        return {"mail_items": items}
    if name.startswith("mailItems/"):
        return next((item for item in items if item["name"] == name), {})
    return {}


def report_range(query: dict[str, list[str]]) -> list[datetime]:
    """The days GetGtdReport asks for: start_day to end_day (at most 31), else the Sunday-to-Saturday week of TODAY."""
    start, end = query.get("start_day", [""])[0], query.get("end_day", [""])[0]
    if start and end:
        first, last = (datetime.strptime(day, "%Y-%m-%d").replace(tzinfo=UTC) for day in (start, end))
    else:
        today = datetime.strptime(TODAY, "%Y-%m-%d").replace(tzinfo=UTC)
        first = today - timedelta(days=(today.weekday() + 1) % 7)
        last = first + timedelta(days=6)
    return [first + timedelta(days=index) for index in range(min((last - first).days + 1, 31))]


def gtd_report(query: dict[str, list[str]]) -> dict[str, Any]:
    """Completions and recorded time for the asked days (GtdReport); the numbers repeat by weekday."""
    days = []
    for date in report_range(query):
        day = date.strftime("%Y-%m-%d")
        offset = date.weekday()
        work = [5400, 7200, 3600, 0, 0, 6300, 8100][offset % 7]
        personal = [1800, 0, 2700, 3600, 1800, 0, 900][offset % 7]
        days.append(
            {
                "day": day,
                "task_completion_count": (offset * 3) % 4,
                "step_completion_count": (offset * 5) % 6,
                "routine_completion_count": 1,
                "recorded_seconds": work + personal,
                "work_seconds": work,
                "personal_seconds": personal,
            }
        )
    rows = [
        ("review", "Draft the quarterly review", "task", "work", 90, 5400, 3, 1, False),
        ("slides", "Prepare slides for the Monday sync", "task", "work", 45, 2400, 0, 0, False),
        ("mac", "Ship the Mac app redesign", "task", "work", 240, 16200, 6, 4, False),
        ("run", "Easy run", "task", "personal", 40, 7200, 0, 0, True),
        ("annual", "Write the annual review", "task", "work", 120, 1800, 4, 0, False),
    ]
    return {
        "name": "gtdReport",
        "start_day": days[0]["day"],
        "end_day": days[-1]["day"],
        "today": TODAY,
        "time_zone": ZONE,
        "task_completion_count": sum(day["task_completion_count"] for day in days),
        "step_completion_count": sum(day["step_completion_count"] for day in days),
        "routine_completion_count": 14,
        "task_plan_history_complete": True,
        "planned_step_count": 18,
        "completed_planned_step_count": 13,
        "recorded_seconds": sum(day["recorded_seconds"] for day in days),
        "routine_recorded_seconds": 7200,
        "work_seconds": sum(day["work_seconds"] for day in days),
        "personal_seconds": sum(day["personal_seconds"] for day in days),
        "days": days,
        "tasks": [
            {
                "task_id": key,
                "title": title,
                "kind": kind,
                "area": area,
                "duration_minutes": minutes,
                "recorded_seconds": seconds,
                "planned": True,
                "step_count": steps_total,
                "completed_step_count": steps_done,
                "routine": routine,
                "completion_count": 3 if routine else 0,
            }
            for key, title, kind, area, minutes, seconds, steps_total, steps_done, routine in rows
        ],
    }


def focus_days() -> dict[str, Any]:
    """This week's day queues, the time recorded and the queued tasks' titles."""
    queue = {
        "2026-12-11": (["s2", "s3", "slides"], ["s1"]),
        "2026-12-12": (["brakes"], []),
        "2026-12-14": (["deck", "outline"], []),
        "2026-12-15": (["notes"], []),
    }
    titles = {
        "s1": ("Pull last quarter's figures", "Draft the quarterly review", 20),
        "s2": ("Write the outline", "Draft the quarterly review", 45),
        "s3": ("List next quarter's bets", "Draft the quarterly review", 25),
        "slides": ("Prepare slides for the Monday sync", "", 45),
        "brakes": ("Fix the bike brakes", "", 30),
        "deck": ("Prepare the Monday sync slides", "", 60),
        "outline": ("Outline the quarterly review", "", 30),
        "notes": ("Write the release notes", "", 40),
    }
    return {
        "today": TODAY,
        "days": [{"day": day, "task_ids": open_ids, "done_task_ids": done} for day, (open_ids, done) in queue.items()],
        "entries": [
            {
                "name": "focusEntries/e1",
                "task_id": "s1",
                "day": TODAY,
                "seconds": 1260,
                "start_time": "2026-12-11T17:00:00Z",
                "source": "timer",
                "area": "work",
                "etag": "1",
            },
            {
                "name": "focusEntries/e2",
                "task_id": "s3",
                "day": TODAY,
                "seconds": 1500,
                "source": "manual",
                "area": "work",
                "etag": "1",
            },
            # A count-up nobody stopped, saved as 45 minutes: its clock ran 3 hours 12.
            {
                "name": "focusEntries/e3",
                "task_id": "slides",
                "day": TODAY,
                "seconds": 2700,
                "clock_seconds": 11520,
                "start_time": "2026-12-11T18:05:00Z",
                "source": "timer",
                "area": "work",
                "etag": "1",
            },
        ],
        "tasks": [
            {
                "task_id": key,
                "title": title,
                "parent_id": "review" if parent else "",
                "parent_title": parent,
                "duration_minutes": minutes,
                "completed": key == "s1",
            }
            for key, (title, parent, minutes) in titles.items()
        ],
    }


def completions() -> dict[str, Any]:
    """Completed's history."""
    done = [
        ("c1", "Send the weekly update", "work"),
        ("c2", "Pay the electricity bill", "home"),
        ("c3", "Stretch", "health"),
    ]
    return {
        "completions": [
            {
                "id": key,
                "task_id": key,
                "title": title,
                "project_id": project,
                "complete_time": f"2026-12-1{1 - index % 2}T1{index}:00:00Z",
            }
            for index, (key, title, project) in enumerate(done)
        ]
    }


WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]


def preview_date(body: dict[str, Any]) -> dict[str, Any]:
    """PreviewDate for a few phrases: today, tomorrow, next week, a weekday, YYYY-MM-DD and "every …"."""
    text = str(body.get("text", "")).strip().lower()
    reference = datetime.strptime(str(body.get("reference_date") or TODAY), "%Y-%m-%d").replace(tzinfo=UTC)
    zone = str(body.get("time_zone") or ZONE)
    shifts = {"today": 0, "tomorrow": 1, "next week": 7}
    if text in shifts:
        day = reference + timedelta(days=shifts[text])
    elif text in WEEKDAYS:
        day = reference + timedelta(days=(WEEKDAYS.index(text) - reference.weekday() - 1) % 7 + 1)
    elif text.startswith("every "):
        return {"due_date": reference.strftime("%Y-%m-%d"), "due_timezone": zone, "recurrence": text}
    else:
        try:
            day = datetime.strptime(text, "%Y-%m-%d").replace(tzinfo=UTC)
        except ValueError:
            return {}
    return {"due_date": day.strftime("%Y-%m-%d"), "due_timezone": zone}


def every_task() -> dict[str, Task]:
    """Each task by id, for GetTask."""
    found: dict[str, Task] = {}
    for item in today_tasks() + inbox_tasks() + upcoming_tasks() + plan_tasks() + project_tasks() + steps():
        found.setdefault(item["id"], item)
    return found


def list_answer(query: dict[str, list[str]]) -> dict[str, Any]:
    """ListTasks by view, a task's children, or a key result's supporting tasks. As the Worker does, a list leaves
    completed tasks out unless the read asks for them (include_completed), so both clients count the same open tasks."""
    view = query.get("view", [""])[0]
    if view == "completed":
        return {"tasks": [{**item, "completed": True} for item in inbox_tasks()]}
    parent = query.get("parent_id", [""])[0]
    result = query.get("key_result_id", [""])[0]
    views = {
        "today": today_tasks,
        "inbox": inbox_tasks,
        "upcoming": upcoming_tasks,
        "all": plan_tasks,
        "project": project_tasks,
    }
    if parent:
        found = [item for item in steps() if item["parent_id"] == parent]
    elif result:
        found = [item for item in plan_tasks() if item.get("key_result_id") == result]
    else:
        found = views[view]() if view in views else []
    flag = (query.get("include_completed") or query.get("includeCompleted") or [""])[0]
    if flag.lower() not in ("true", "1"):
        found = [item for item in found if not item.get("completed")]
    return {"tasks": found}


def answer(path: str, query: dict[str, list[str]]) -> dict[str, Any]:
    """The body for a GET; unknown reads answer an empty message."""
    prefix = "/api/tasks/v1/"
    if path.startswith("/api/mail/v1/"):
        return mail_answer(path.removeprefix("/api/mail/v1/"))
    if not path.startswith(prefix):
        return {}
    name = path[len(prefix) :]
    reads = {
        "catalog": catalog,
        "goalCatalog": goals,
        "goalProgress": goal_progress,
        "focusDays": focus_days,
        "completions": completions,
    }
    if name in reads:
        return reads[name]()
    if name == "gtdReport":
        return gtd_report(query)
    if name.startswith("keyResults/"):
        return key_result(name.removeprefix("keyResults/"))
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
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length) or b"{}") if length else {}
        if urlparse(self.path).path == "/api/tasks/v1/dates:previewDate":
            self.reply(preview_date(body))
        else:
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
