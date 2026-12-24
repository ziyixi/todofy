#!/usr/bin/env python3
"""Start what GitHub left undone on main: the schedules it skipped and the runs it gave no machine.

Deploy's job `schedules` runs this on main after every CI run there and hourly (config/github-workflows.toml lists the
workflows). A failed GitHub answer is printed and passed over: the job never fails for one, and Home stays the alarm.

- Skipped schedules (`redispatch_hours`): GitHub starts this repository's scheduled runs hours late and drops some. For
  each such workflow this reads the latest runs on main that a schedule started or a workflow's job token dispatched,
  and when the newest of them started longer ago than that, or there is none, dispatches the workflow on main without
  inputs. Home counts a run the job token dispatched like a scheduled one (dashboard/worker/src/github-actions.ts
  selfStarted), so its failure still becomes actions_<name>_failed and its success ends actions_schedule_missed.
- Runs without a machine (every workflow Home reads, `watch = "home"`): when GitHub finds no runner for a job within
  about 15 minutes, it cancels the job before its first step and the run fails (`unassigned`; December 2026: about half
  the macOS jobs). Nothing of that job ran, so while the run is the workflow's newest one that no person started, its
  failed jobs run again: an hour after the first attempt, two hours after each later one, for RERUN_DAYS days. Home says
  actions_no_runner meanwhile (dashboard/worker/src/run-jobs.ts judges the same answer by the same rule; both read
  dashboard/worker/test/fixtures/run-jobs-cases.json).

    GH_TOKEN=… GITHUB_REPOSITORY=<owner>/<name> python3 .github/scripts/redispatch.py

One line per workflow with redispatch_hours: `REDISPATCH_FRESH`, `REDISPATCH_STARTED` (with `::warning::`) or
`REDISPATCH_FAILED` with `step=read|dispatch` and a fixed code. One line per run without a machine: `RERUN_STARTED` or
`RERUN_GIVEN_UP` (with `::warning::`), or `RERUN_WAITS`; `RERUN_FAILED` with `step=read|jobs|rerun` when GitHub did not
answer. Standard library only (the runner's own Python).
"""

from __future__ import annotations

import json
import os
import re
import sys
import tomllib
import urllib.error
import urllib.request
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

REPO = Path(__file__).absolute().parents[2]
LIST = REPO / "config" / "github-workflows.toml"
API = "https://api.github.com"
FILE = re.compile(r"^[a-z0-9][a-z0-9-]{0,60}\.yml$")
REPOSITORY = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]*/[A-Za-z0-9_][A-Za-z0-9_.-]*$")
# The account a workflow's own job token acts as; Home counts that account's dispatches (JOB_TOKEN_ACTOR there).
JOB_TOKEN_ACTOR = "github-actions[bot]"
# The events whose runs do what the schedule does; a push run may only test (code-backup's dry run).
EVENTS = ("schedule", "workflow_dispatch")
RUNS_PER_PAGE = 20
# The events that start a workflow on main without a person (SELF_EVENTS in dashboard/worker/src/github-actions.ts).
SELF_EVENTS = ("push", "schedule", "workflow_run")
FAILED = ("failure", "timed_out", "startup_failure")
# A run without a machine is started again for this long after it was created, this many hours after an attempt at most:
# about thirty attempts, and GitHub allows fifty.
RERUN_DAYS = 3
RERUN_MAX_HOURS = 2
JOBS_PER_PAGE = 100
MAX_BYTES = 1_000_000

# A GitHub API request: method, path and JSON body to the decoded answer (None for an empty one); raises GithubError.
Request = Callable[[str, str, dict[str, Any] | None], object]


class GithubError(Exception):
    """A failed answer, named by a fixed code that is safe for the public log."""


def listed(path: Path = LIST) -> list[tuple[str, int]]:
    """Each workflow of this repository with redispatch_hours, and those hours, in the list's order."""
    entries = tomllib.loads(path.read_text()).get("workflow", [])
    return [
        (entry["file"], entry["redispatch_hours"])
        for entry in entries
        if entry.get("repository") == "public"
        and isinstance(entry.get("redispatch_hours"), int)
        and FILE.match(str(entry.get("file")))
    ]


def watched(path: Path = LIST) -> list[tuple[str, str]]:
    """Each workflow of this repository whose runs Home reads, and the one event it counts ("": every one)."""
    entries = tomllib.loads(path.read_text()).get("workflow", [])
    return [
        (entry["file"], str(entry.get("events", "")))
        for entry in entries
        if entry.get("repository") == "public" and entry.get("watch") == "home" and FILE.match(str(entry.get("file")))
    ]


def started_alone(run: object, events: tuple[str, ...]) -> bool:
    """Whether a run on main was started by one of these events, or by a workflow's job token."""
    if not isinstance(run, dict) or run.get("head_branch") != "main":
        return False
    actor = run.get("triggering_actor")
    login = actor.get("login") if isinstance(actor, dict) else None
    return run.get("event") in events or (run.get("event") == "workflow_dispatch" and login == JOB_TOKEN_ACTOR)


def time_of(run: dict[str, Any], field: str) -> datetime | None:
    """One of a run's times; None when it is missing or names no zone."""
    try:
        at = datetime.fromisoformat(str(run.get(field)))
    except ValueError:
        return None
    return at if at.tzinfo is not None else None


def counted_at(run: object) -> datetime | None:
    """When a run on main that a schedule started, or a job token dispatched, was created; None for any other run."""
    return time_of(run, "created_at") if isinstance(run, dict) and started_alone(run, ("schedule",)) else None


def runs_of(request: Request, repository: str, file: str, event: str) -> list[Any]:
    """The workflow's latest runs on main, newest first; only the event's when one is named."""
    only = f"&event={event}" if event else ""
    path = f"/repos/{repository}/actions/workflows/{file}/runs?branch=main{only}"
    answer = request("GET", f"{path}&exclude_pull_requests=true&per_page={RUNS_PER_PAGE}", None)
    runs = answer.get("workflow_runs") if isinstance(answer, dict) else None
    if not isinstance(runs, list):
        raise GithubError("GITHUB_ANSWER_INVALID")
    return runs


def newest(request: Request, repository: str, file: str) -> datetime | None:
    """The creation of the workflow's newest counted run on main, or None when its latest pages have none."""
    found: list[datetime] = []
    for event in EVENTS:
        runs = runs_of(request, repository, file, event)
        found += [at for run in runs if (at := counted_at(run)) is not None]
    return max(found, default=None)


def redispatch(request: Request, repository: str, workflows: list[tuple[str, int]], now: datetime) -> list[str]:
    """Dispatch each workflow whose newest counted run is older than its hours; one log line each."""
    lines = []
    for file, hours in workflows:
        try:
            last = newest(request, repository, file)
        except GithubError as error:
            lines.append(f"REDISPATCH_FAILED file={file} step=read code={error}")
            continue
        age = None if last is None else (now - last) // timedelta(hours=1)
        if last is not None and now - last < timedelta(hours=hours):
            lines.append(f"REDISPATCH_FRESH file={file} age_hours={age} bound_hours={hours}")
            continue
        try:
            request("POST", f"/repos/{repository}/actions/workflows/{file}/dispatches", {"ref": "main"})
        except GithubError as error:
            lines.append(f"REDISPATCH_FAILED file={file} step=dispatch code={error}")
            continue
        shown = "none" if age is None else str(age)
        lines.append(f"::warning::REDISPATCH_STARTED file={file} age_hours={shown} bound_hours={hours}")
    return lines


def newest_failed(runs: list[Any]) -> dict[str, Any] | None:
    """The newest run no person started, when it failed: None while a newer one is unfinished, or after a success."""
    alone = [run for run in runs if started_alone(run, SELF_EVENTS) and isinstance(run.get("id"), int)]
    for run in sorted(alone, key=lambda run: run["id"], reverse=True):
        if run.get("status") != "completed" or run.get("conclusion") == "success":
            return None
        if run.get("conclusion") in FAILED:
            return run
    return None


def unassigned(answer: object) -> bool:
    """Whether a failed run failed only because GitHub found no machine for one of its jobs.

    Such a job is cancelled without a runner and without a step. A job that failed or was cancelled on a machine is the
    run's own failure, unless it only started once that job had ended: a gate, which fails because of it.
    """
    rows, total = (answer.get("jobs"), answer.get("total_count")) if isinstance(answer, dict) else (None, None)
    if not isinstance(rows, list) or not all(isinstance(job, dict) for job in rows):
        raise GithubError("GITHUB_ANSWER_INVALID")
    # A job this page leaves out may have failed by itself, and one that is not over was started again.
    if total != len(rows) or any(job.get("status") != "completed" for job in rows):
        return False
    cancelled = [job for job in rows if job.get("conclusion") == "cancelled"]
    ended = [str(job.get("completed_at")) for job in cancelled if not job.get("runner_id") and not job.get("steps")]
    stopped = [job for job in cancelled if job.get("runner_id")]
    broken = [job for job in rows if job.get("conclusion") in FAILED]
    return bool(ended) and all(str(job.get("started_at")) >= min(ended) for job in broken + stopped)


def rerun(request: Request, repository: str, workflows: list[tuple[str, str]], now: datetime) -> list[str]:
    """Start the failed jobs of each workflow's newest run again when GitHub gave it no machine; a line for each."""
    lines = []
    for file, event in workflows:
        step = "read"
        try:
            run = newest_failed(runs_of(request, repository, file, event))
            created, ended = (None, None) if run is None else (time_of(run, "created_at"), time_of(run, "updated_at"))
            if run is None or created is None or ended is None:
                continue
            step, path = "jobs", f"/repos/{repository}/actions/runs/{run['id']}"
            if not unassigned(request("GET", f"{path}/jobs?filter=latest&per_page={JOBS_PER_PAGE}", None)):
                continue
            attempt = run.get("run_attempt")
            hours = min(attempt, RERUN_MAX_HOURS) if isinstance(attempt, int) else 1
            named = f"file={file} run_id={run['id']} attempt={attempt}"
            if now - created >= timedelta(days=RERUN_DAYS):
                lines.append(f"::warning::RERUN_GIVEN_UP {named} after_days={RERUN_DAYS}")
            elif now - ended < timedelta(hours=hours):
                lines.append(f"RERUN_WAITS {named} hours={hours}")
            else:
                step = "rerun"
                request("POST", f"{path}/rerun-failed-jobs", None)
                lines.append(f"::warning::RERUN_STARTED {named}")
        except GithubError as error:
            lines.append(f"RERUN_FAILED file={file} step={step} code={error}")
    return lines


def github(token: str) -> Request:
    """Bounded GitHub API requests with the job token; an error answer becomes its status code, never its body."""

    def request(method: str, path: str, body: dict[str, Any] | None) -> object:
        sent = urllib.request.Request(
            API + path,
            data=None if body is None else json.dumps(body).encode(),
            method=method,
            headers={
                "Authorization": "Bearer " + token,
                "Accept": "application/vnd.github+json",
                "Content-Type": "application/json",
                "User-Agent": "TodofyPersonalCloud/1.0",
                "X-GitHub-Api-Version": "2022-11-28",
            },
        )
        try:
            with urllib.request.urlopen(sent, timeout=30) as response:
                raw = response.read(MAX_BYTES + 1)
        except urllib.error.HTTPError as error:
            raise GithubError(f"GITHUB_HTTP_{error.code}") from None
        except (urllib.error.URLError, OSError):
            raise GithubError("GITHUB_REQUEST_FAILED") from None
        if len(raw) > MAX_BYTES:
            raise GithubError("GITHUB_ANSWER_TOO_LARGE")
        if not raw.strip():
            return None
        try:
            return json.loads(raw)
        except ValueError:
            raise GithubError("GITHUB_ANSWER_INVALID") from None

    return request


def main() -> int:
    token = os.environ.get("GH_TOKEN", "")
    repository = os.environ.get("GITHUB_REPOSITORY", "")
    if not token or not REPOSITORY.match(repository):
        print("REDISPATCH_ENV_MISSING: GH_TOKEN and GITHUB_REPOSITORY", file=sys.stderr)
        return 1
    request, now = github(token), datetime.now(UTC)
    for line in redispatch(request, repository, listed(), now) + rerun(request, repository, watched(), now):
        print(line, flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
