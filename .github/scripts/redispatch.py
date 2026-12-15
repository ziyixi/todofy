#!/usr/bin/env python3
"""Start the scheduled workflows whose schedule GitHub skipped (config/github-workflows.toml `redispatch_hours`).

GitHub starts this repository's scheduled runs hours late and drops some. Deploy's job `schedules` runs this on main
after every CI run there and hourly: for each listed workflow with `redispatch_hours`, it reads the workflow's latest
runs on main that a schedule started or a workflow's job token dispatched, and when the newest of them started longer
ago than that, or there is none, dispatches the workflow on main without inputs. Home counts a run the job token
dispatched like a scheduled one (dashboard/worker/src/github-actions.ts selfStarted), so its failure still becomes
actions_<name>_failed and its success ends actions_schedule_missed. A failed GitHub answer is printed and passed over:
the job never fails for one, and Home's actions_schedule_missed stays the alarm.

    GH_TOKEN=… GITHUB_REPOSITORY=<owner>/<name> python3 .github/scripts/redispatch.py

One line per listed workflow: `REDISPATCH_FRESH`, `REDISPATCH_STARTED` (with `::warning::`) or `REDISPATCH_FAILED`
with `step=read|dispatch` and a fixed code. Standard library only (the runner's own Python).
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


def counted_at(run: object) -> datetime | None:
    """When a run on main that a schedule started, or a job token dispatched, was created; None for any other run."""
    if not isinstance(run, dict) or run.get("head_branch") != "main":
        return None
    actor = run.get("triggering_actor")
    login = actor.get("login") if isinstance(actor, dict) else None
    if run.get("event") != "schedule" and not (run.get("event") == "workflow_dispatch" and login == JOB_TOKEN_ACTOR):
        return None
    try:
        created = datetime.fromisoformat(str(run.get("created_at")))
    except ValueError:
        return None
    return created if created.tzinfo is not None else None


def newest(request: Request, repository: str, file: str) -> datetime | None:
    """The creation of the workflow's newest counted run on main, or None when its latest pages have none."""
    found: list[datetime] = []
    for event in EVENTS:
        path = (
            f"/repos/{repository}/actions/workflows/{file}/runs"
            f"?branch=main&event={event}&exclude_pull_requests=true&per_page={RUNS_PER_PAGE}"
        )
        answer = request("GET", path, None)
        runs = answer.get("workflow_runs") if isinstance(answer, dict) else None
        if not isinstance(runs, list):
            raise GithubError("GITHUB_ANSWER_INVALID")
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
    for line in redispatch(github(token), repository, listed(), datetime.now(UTC)):
        print(line, flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
