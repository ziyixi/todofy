#!/usr/bin/env python3
"""The list of every GitHub Actions workflow (config/github-workflows.toml) checked against the files, and Home's copy.

    python3 .github/scripts/github_workflows.py           # rewrite dashboard/worker/src/actions-workflows.json
    python3 .github/scripts/github_workflows.py --check   # exit 1 when the list or Home's copy is not current
    python3 .github/scripts/github_workflows.py --check --private <private checkout>   # also the private workflows

problems() names what is wrong with the list (rule WORKFLOW): a workflow file of a repository it covers without an
entry, an entry without a file, a schedule that differs from the file's cron lines, a workflow that runs on main by
itself (a schedule, a push, another workflow's run) without a watcher, a field the entry's `watch` rules out, or a
`redispatch_hours` that Deploy could not act on (redispatch.py starts such a workflow when GitHub skipped its schedule).
Home bundles home_copy() (dashboard/worker/src/actions-workflows.json): the workflows it reads, each with its item code,
how long it may go without a run, the one event it counts and its jobs' time limits (redispatch.py reads these too), and
the workflows that must stay enabled. The private repository's entries name only its workflow files; its own test
applies problems() to its checkout. Standard library and the locked PyYAML (workflow_sources.workflow_data).
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import tomllib
from pathlib import Path
from typing import Any

from workflow_sources import workflow_data

REPO = Path(__file__).absolute().parents[2]
LIST = REPO / "config" / "github-workflows.toml"
HOME_COPY = REPO / "dashboard" / "worker" / "src" / "actions-workflows.json"
VERSION = 1
REPOSITORIES = ("public", "private")
WATCHES = ("home", "dispatch", "call", "none")
# The events that start a workflow on main without a person, and the one Home may count alone.
SELF_EVENTS = ("schedule", "push", "workflow_run")
NAME = re.compile(r"^[a-z][a-z0-9_]{0,40}$")
FILE = re.compile(r"^[a-z0-9][a-z0-9-]{0,60}\.yml$")
# GitHub starts scheduled runs late on this repository, so an overdue bound under a day would report its delays.
OVERDUE_MIN_HOURS = 24
OVERDUE_MAX_HOURS = 24 * 62
FIELDS = {
    "file",
    "repository",
    "name",
    "purpose",
    "schedule",
    "watch",
    "overdue_hours",
    "events",
    "why",
    "redispatch_hours",
}
# Deploy runs on main after every CI run there and hourly; its job `schedules` (redispatch.py) dispatches a workflow
# whose newest scheduled or job-token run is older than its redispatch_hours. The bounds keep an hourly schedule's own
# delays from starting a second run, and leave the dispatched run time to finish before Home's overdue_hours.
REDISPATCHER = "deploy.yml"
REDISPATCH_MIN_HOURS = 2
REDISPATCH_HEADROOM_HOURS = 6


def entries(path: Path = LIST) -> list[dict[str, Any]]:
    return list(tomllib.loads(path.read_text()).get("workflow", []))


def triggers(path: Path) -> dict[str, Any]:
    """The workflow's `on:` as a mapping of event to its settings (a bare event's settings are {})."""
    on = workflow_data(path).get("on", {})
    if isinstance(on, str):
        return {on: {}}
    if isinstance(on, list):
        return {event: {} for event in on}
    return {event: settings if isinstance(settings, dict | list) else {} for event, settings in on.items()}


def crons(on: dict[str, Any]) -> list[str]:
    schedule = on.get("schedule")
    return [row.get("cron", "") for row in schedule] if isinstance(schedule, list) else []


def self_events(on: dict[str, Any]) -> list[str]:
    """The events that start the workflow on main by itself."""
    found = []
    if crons(on):
        found.append("schedule")
    push = on.get("push")
    if "push" in on and {"main", "**"} & set((push or {}).get("branches", ["**"])):
        found.append("push")
    run = on.get("workflow_run") or {}
    if "workflow_run" in on and "main" in run.get("branches", []):
        found.append("workflow_run")
    return found


# GitHub's own limit for a job that names none.
DEFAULT_LIMIT_MINUTES = 360
CALLED = re.compile(r"^\./\.github/workflows/([a-z0-9][a-z0-9-]{0,60}\.yml)$")


def job_limits(path: Path) -> dict[str, list[int]]:
    """The minutes each job of the workflow may run, all an expression names, by the job's name on GitHub.

    `*` stands for what GitHub fills in: an expression, a matrix leg's values and the calling job's name before a slash.
    """
    found: dict[str, set[int]] = {}
    for key, job in (workflow_data(path).get("jobs") or {}).items():
        if called := CALLED.match(str(job.get("uses", ""))):
            limits = {f"* / {name}": minutes for name, minutes in job_limits(path.with_name(called[1])).items()}
        else:
            name = re.sub(r"\$\{\{.*?\}\}", "*", str(job.get("name", key)))
            if "strategy" in job and "*" not in name:
                name += " (*)"
            named = re.findall(r"\b[0-9]+\b", str(job.get("timeout-minutes", DEFAULT_LIMIT_MINUTES)))
            limits = {name: [int(minutes) for minutes in named]}
        for name, minutes in limits.items():
            found.setdefault(name, set()).update(minutes)
    return {name: sorted(minutes) for name, minutes in sorted(found.items())}


def _entry_problems(entry: dict[str, Any], on: dict[str, Any] | None) -> list[str]:
    """What is wrong with one entry by itself, and against its file's triggers when the file was read."""
    where = f"{entry.get('repository')}:{entry.get('file')}"
    out = [f"{where}: unknown field {key}" for key in sorted(set(entry) - FIELDS)]
    if entry.get("repository") not in REPOSITORIES:
        out.append(f"{where}: repository must be one of {REPOSITORIES}")
    if not isinstance(entry.get("file"), str) or not FILE.match(entry["file"]):
        out.append(f"{where}: file must be a workflow file name")
    if not isinstance(entry.get("name"), str) or not NAME.match(entry["name"]):
        out.append(f"{where}: name must be lower-case letters, digits and _")
    purpose = entry.get("purpose")
    if not isinstance(purpose, str) or not purpose.strip() or "\n" in purpose:
        out.append(f"{where}: purpose must be one line")
    schedule = entry.get("schedule")
    if not isinstance(schedule, list) or not all(isinstance(cron, str) for cron in schedule):
        out.append(f"{where}: schedule must be a list of cron lines")
        schedule = []
    watch = entry.get("watch")
    if not isinstance(watch, str) or (watch not in WATCHES and not FILE.match(watch)):
        out.append(f"{where}: watch must be one of {WATCHES} or a workflow file")
    overdue = entry.get("overdue_hours")
    if watch == "home" and schedule:
        if not isinstance(overdue, int) or not OVERDUE_MIN_HOURS <= overdue <= OVERDUE_MAX_HOURS:
            bounds = f"{OVERDUE_MIN_HOURS} to {OVERDUE_MAX_HOURS}"
            out.append(f"{where}: a scheduled workflow Home reads needs overdue_hours {bounds}")
    elif overdue is not None:
        out.append(f"{where}: overdue_hours only for a scheduled workflow Home reads")
    events = entry.get("events")
    if events is not None and (watch != "home" or events not in SELF_EVENTS):
        out.append(f"{where}: events names one of {SELF_EVENTS}, only for a workflow Home reads")
    if (watch == "none") != isinstance(entry.get("why"), str):
        out.append(f"{where}: why goes with watch none, and only with it")
    if watch == "none" and entry.get("repository") != "private":
        out.append(f"{where}: only a private workflow may go unread (Home reads this repository)")
    if on is None:
        return out
    if crons(on) != schedule:
        out.append(f"{where}: schedule {schedule} differs from the file's {crons(on)}")
    started = self_events(on)
    if started and watch in ("dispatch", "call"):
        out.append(f"{where}: runs on main by itself ({', '.join(started)}): watch home, a watching workflow or none")
    if not started and watch not in ("dispatch", "call"):
        out.append(f"{where}: nothing starts it by itself: watch dispatch or call")
    if watch == "dispatch" and "workflow_dispatch" not in on:
        out.append(f"{where}: watch dispatch without workflow_dispatch")
    if watch == "call" and "workflow_call" not in on:
        out.append(f"{where}: watch call without workflow_call")
    if events is not None and events not in started:
        out.append(f"{where}: events {events} does not start it on main")
    return out


def _redispatch_problems(entry: dict[str, Any], on: dict[str, Any] | None) -> list[str]:
    """redispatch_hours: only where Home counts the dispatched run, within bounds, for a file a bare dispatch runs."""
    hours = entry.get("redispatch_hours")
    if hours is None:
        return []
    where = f"{entry.get('repository')}:{entry.get('file')}"
    overdue = entry.get("overdue_hours")
    if (
        entry.get("repository") != "public"
        or entry.get("watch") != "home"
        or not isinstance(overdue, int)
        or entry.get("events") is not None
        or entry.get("file") == REDISPATCHER
    ):
        # With `events` Home would count only that event's runs, never the dispatched one.
        return [f"{where}: redispatch_hours only with overdue_hours, without events, and not for {REDISPATCHER}"]
    out = []
    if not isinstance(hours, int) or not REDISPATCH_MIN_HOURS <= hours <= overdue - REDISPATCH_HEADROOM_HOURS:
        bounds = f"{REDISPATCH_MIN_HOURS} to overdue_hours - {REDISPATCH_HEADROOM_HOURS}"
        out.append(f"{where}: redispatch_hours must be {bounds}")
    if on is None:
        return out
    if "workflow_dispatch" not in on:
        return [*out, f"{where}: redispatch_hours without workflow_dispatch"]
    inputs = on["workflow_dispatch"].get("inputs") if isinstance(on["workflow_dispatch"], dict) else None
    required = [
        name
        for name, spec in (inputs if isinstance(inputs, dict) else {}).items()
        if isinstance(spec, dict) and spec.get("required") and "default" not in spec
    ]
    if required:
        out.append(f"{where}: redispatch_hours dispatches with no inputs, but {', '.join(required)} is required")
    return out


def _watcher_problems(entry: dict[str, Any], by_file: dict[str, dict[str, Any]], root: Path) -> list[str]:
    """A workflow watched by another: that one is this repository's, read by Home, and runs after this one."""
    watch = entry["watch"]
    where = f"{entry['repository']}:{entry['file']}"
    watcher = by_file.get(watch)
    if watcher is None or watcher.get("watch") != "home":
        return [f"{where}: its watcher {watch} must be a workflow of this repository that Home reads"]
    path = root / ".github" / "workflows" / entry["file"]
    after = (triggers(root / ".github" / "workflows" / watch).get("workflow_run") or {}).get("workflows", [])
    name = workflow_data(path).get("name") if path.is_file() else None
    if name not in after:
        return [f"{where}: {watch} does not run after it (workflow_run names {after})"]
    return []


def problems(listed: list[dict[str, Any]], root: Path, repository: str) -> list[str]:
    """What is wrong with the list for `repository`, whose checkout is `root` (its .github/workflows)."""
    out: list[str] = []
    names: dict[str, str] = {}
    for entry in listed:
        if entry.get("name") in names:
            out.append(f"name {entry.get('name')} is used twice")
        names[str(entry.get("name"))] = str(entry.get("file"))
    mine = [entry for entry in listed if entry.get("repository") == repository]
    by_file = {str(entry.get("file")): entry for entry in mine}
    if len(by_file) != len(mine):
        out.append(f"{repository}: a workflow file is listed twice")
    workflows = root / ".github" / "workflows"
    files = {path.name for path in workflows.glob("*.yml")} | {path.name for path in workflows.glob("*.yaml")}
    out += [f"{repository}:{name}: workflow file without an entry" for name in sorted(files - set(by_file))]
    for entry in mine:
        path = workflows / str(entry.get("file"))
        if not path.is_file():
            out.append(f"{repository}:{entry.get('file')}: entry without a workflow file")
            out += _entry_problems(entry, None) + _redispatch_problems(entry, None)
            continue
        on = triggers(path)
        found = _entry_problems(entry, on) + _redispatch_problems(entry, on)
        out += found
        watch = entry.get("watch")
        if not found and isinstance(watch, str) and FILE.match(watch):
            out += _watcher_problems(entry, by_file, root)
    return out


def home_copy(listed: list[dict[str, Any]], root: Path = REPO) -> dict[str, Any]:
    """What Home bundles: the workflows it reads, in the list's order, and the workflows that must stay enabled."""
    public = [entry for entry in listed if entry["repository"] == "public"]
    read = [
        {
            "file": entry["file"],
            "code": f"actions_{entry['name']}_failed",
            "name": entry["name"],
            "overdue_hours": entry.get("overdue_hours", 0),
            "event": entry.get("events", ""),
            "limit_minutes": job_limits(root / ".github" / "workflows" / entry["file"]),
        }
        for entry in public
        if entry["watch"] == "home"
    ]
    enabled = [entry["file"] for entry in public if entry["watch"] not in ("dispatch", "call")]
    return {"version": VERSION, "workflows": read, "enabled": enabled}


def rendered(listed: list[dict[str, Any]]) -> str:
    return json.dumps(home_copy(listed), indent=2) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n", 1)[0])
    parser.add_argument("--check", action="store_true", help="fail when the list or Home's copy is not current")
    parser.add_argument("--private", type=Path, help="the private checkout, whose workflows are checked too")
    args = parser.parse_args(argv)
    listed = entries()
    found = problems(listed, REPO, "public")
    if args.private is not None:
        found += problems(listed, args.private, "private")
    for problem in found:
        print(problem, file=sys.stderr)
    if found:
        return 1
    if not args.check:
        HOME_COPY.write_text(rendered(listed))
        return 0
    if not HOME_COPY.is_file() or HOME_COPY.read_text() != rendered(listed):
        print(f"{HOME_COPY.relative_to(REPO)} is stale: python3 .github/scripts/github_workflows.py", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
