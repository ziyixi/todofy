"""The `[[jobs]]` of an app.toml (docs/service-catalog.md "Jobs"): what runs on a schedule, checked and made code.

One declaration for both platforms: packages/go-jobkit/durable runs it on the VPS and packages/worker-jobs in a Worker.
The steps stay in code; when a slot is due, how long a run may take and what it must have to itself are here. Standard
library only, so a build rule can compile an app.toml without the rest of the catalog.
"""

from __future__ import annotations

import json
import re
import sys
import tomllib
from datetime import datetime
from pathlib import Path
from string import Template
from zoneinfo import ZoneInfo

REQUIRED = {"id", "title", "schedule", "time_zone", "catch_up", "timeout_minutes", "give_up_hours"}
FIELDS = REQUIRED | {"exclusive", "once_per"}
# latest: only the newest slot runs (today's backup covers yesterday's). each: every slot is its own work.
CATCH_UP = {"latest", "each"}
NAME = re.compile(r"[a-z][a-z0-9-]{0,62}")
# minute, hour, day of month, month, day of week
CRON_RANGES = ((0, 59), (0, 23), (1, 31), (1, 12), (0, 6))
CRON_PART = re.compile(r"(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:/([1-9]\d?))?")
# The local hours that a clock change skips or repeats somewhere: a slot there would vanish one day a year.
CHANGING_HOURS = range(4)

# Beyond one run's own limit, what a look may take: a minute's wait for `exclusive`, and the time to stop.
LOOK_MARGIN_SECONDS = 90


def cron_values(schedule: str) -> list[set[int]]:
    """The values each of the five fields names; ValueError unless it is numbers, ranges, lists and steps."""
    parts = schedule.split(" ")
    if len(parts) != len(CRON_RANGES):
        raise ValueError("schedule")
    found = []
    for part, (low, high) in zip(parts, CRON_RANGES, strict=True):
        values: set[int] = set()
        for item in part.split(","):
            match = CRON_PART.fullmatch(item)
            if match is None:
                raise ValueError("schedule")
            first, last, step = match.groups()
            start = low if first is None else int(first)
            end = high if first is None or (step and last is None) else int(last or first)
            if not low <= start <= end <= high:
                raise ValueError("schedule")
            values.update(range(start, end + 1, int(step or 1)))
        found.append(values)
    return found


def changes_clocks(zone: ZoneInfo) -> bool:
    return len({datetime(2027, month, 1, tzinfo=zone).utcoffset() for month in range(1, 13)}) > 1


def _check_day(job: dict) -> None:
    """`once_per = "day"`: the slot is the local day, so its one time and its last look are both inside that day."""
    if job["once_per"] != "day":
        raise ValueError("once_per")
    minutes, hours = cron_values(job["schedule"])[:2]
    if len(minutes) != 1 or len(hours) != 1 or max(hours) + job["give_up_hours"] > 24:
        raise ValueError("once_per a day has one time, and give_up_hours that end before midnight")


def check(job: object) -> dict:
    """One `[[jobs]]` row as it is; ValueError names the field that is wrong."""
    if not isinstance(job, dict) or not REQUIRED <= set(job) <= FIELDS:
        raise ValueError("fields")
    for name in ("id", "exclusive"):
        if name in job and not (isinstance(job[name], str) and NAME.fullmatch(job[name])):
            raise ValueError(name)
    if not isinstance(job["title"], str) or not 0 < len(job["title"]) <= 40:
        raise ValueError("title")
    if job["catch_up"] not in CATCH_UP:
        raise ValueError("catch_up")
    for name, most in (("timeout_minutes", 24 * 60), ("give_up_hours", 7 * 24)):
        if type(job[name]) is not int or not 1 <= job[name] <= most:
            raise ValueError(name)
    if job["timeout_minutes"] > job["give_up_hours"] * 60:
        raise ValueError("timeout_minutes")
    if {type(job[name]) for name in ("schedule", "time_zone")} != {str}:
        raise ValueError("schedule")
    hours = cron_values(job["schedule"])[1]
    try:
        zone = ZoneInfo(job["time_zone"])
    except (KeyError, ValueError, OSError) as error:
        raise ValueError("time_zone") from error
    if len(hours) < 24 and hours & set(CHANGING_HOURS) and changes_clocks(zone):
        raise ValueError("schedule in an hour that a clock change skips; write it in Etc/UTC")
    if "once_per" in job:
        _check_day(job)
    return job


def declared(manifest: dict, app: str) -> list[dict]:
    rows = manifest.get("jobs", [])
    if type(rows) is not list:
        raise ValueError(f"{app}.jobs")
    found = []
    for row in rows:
        try:
            found.append(check(row))
        except ValueError as error:
            raise ValueError(f"{app}.job {error}") from error
    if len({job["id"] for job in found}) != len(found):
        raise ValueError(f"{app}.job ids")
    return found


def job_row(job: dict, entry: str) -> dict:
    """A declared job as Home's page of them has it, under the registry entry of its app."""
    keys = ("title", "schedule", "time_zone", "timeout_minutes", "give_up_hours")
    return {"id": job["id"], "entry": entry, **{key: job[key] for key in keys}}


def looks(job: dict) -> str:
    """When the job's CronJob starts: hourly at the job's minute, and twice an hour for a job that is itself hourly, so
    that a cut-off run is finished before its next slot takes its place. The work of a day (`once_per`) is looked at
    from its time until it is given up, in the job's own time zone (`look_zone`)."""
    minutes, hours = cron_values(job["schedule"])[:2]
    if "once_per" in job:
        (minute,), (hour,) = minutes, hours
        return f"{minute} {hour}-{hour + job['give_up_hours'] - 1} * * *"
    if len(hours) == 24:
        minutes = minutes | {(minute + 30) % 60 for minute in minutes}
    return f"{','.join(map(str, sorted(minutes)))} * * * *"


def look_zone(job: dict) -> str:
    return job["time_zone"] if "once_per" in job else "Etc/UTC"


def look_problem(job: dict, cronjob: dict | None) -> str | None:
    """What keeps a k3s CronJob from being this job's hourly look, for whoever edits the manifest; None if nothing."""
    if cronjob is None:
        return f"没有 CronJob {job['id']}"
    if cronjob["schedule"] != looks(job):
        return f"CronJob {job['id']} 的 schedule 要写 '{looks(job)}'：它只负责看，该不该跑由 app.toml 决定"
    if cronjob["deadline"] < job["timeout_minutes"] * 60 + LOOK_MARGIN_SECONDS:
        return f"CronJob {job['id']} 的 activeDeadlineSeconds 要比 timeout_minutes 多 {LOOK_MARGIN_SECONDS} 秒以上"
    return None


# A declaration's fields as packages/go-jobkit/durable's Job has them.
GO_FIELDS = {
    "id": "ID",
    "schedule": "Schedule",
    "time_zone": "TimeZone",
    "catch_up": "CatchUp",
    "timeout_minutes": "TimeoutMinutes",
    "give_up_hours": "GiveUpHours",
    "exclusive": "Exclusive",
}

# And as packages/worker-jobs's Job has them; a Durable Object already runs one thing at a time.
TS_FIELDS = {
    "id": "id",
    "schedule": "schedule",
    "time_zone": "timeZone",
    "catch_up": "catchUp",
    "timeout_minutes": "timeoutMinutes",
    "give_up_hours": "giveUpHours",
}


def ts_job(row: dict) -> dict:
    """A job as catalog.py writes it into a Worker's source."""
    return {field: row[name] for name, field in TS_FIELDS.items()}


GO_FILE = Template("""\
// Code generated from $source by tools/service-catalog/scheduled_jobs.py. DO NOT EDIT.

// Package $package is what $app runs on a schedule.
package $package

import "github.com/ziyixi/todofy/packages/go-jobkit/durable"

// Declared are the [[jobs]] of $source.
var Declared = []durable.Job{
${rows}}

// Handlers does the work of each of them, so a job without its code does not build.
type Handlers interface {
${methods}}

// Bind gives each declared job its handler.
func Bind(handlers Handlers) map[string]durable.Handler {
	return map[string]durable.Handler{
${bound}	}
}
""")


def go_source(rows: list[dict], app: str, package: str) -> str:
    """The jobs as a Go package, for packages/go-jobkit/durable/defs.bzl."""
    if any("once_per" in row for row in rows):
        raise ValueError(f"{app}.job once_per, which packages/go-jobkit/durable does not have yet")
    methods = {row["id"]: "".join(part.capitalize() for part in row["id"].split("-")) for row in rows}
    if len(set(methods.values())) != len(methods):
        raise ValueError(f"{app}.job ids that read the same without '-'")
    return GO_FILE.substitute(
        source=f"{app}/app.toml",
        app=app,
        package=package,
        rows="".join(
            "\t{"
            + ", ".join(
                f"{field}: {json.dumps(row[name], ensure_ascii=False)}"
                for name, field in GO_FIELDS.items()
                if name in row
            )
            + "},\n"
            for row in rows
        ),
        methods="".join(
            f"\t// {methods[row['id']]}: {row['title']}\n"
            f"\t{methods[row['id']]}(run *durable.Run) (map[string]any, error)\n"
            for row in rows
        ),
        bound="".join(f'\t\t"{job}": handlers.{method},\n' for job, method in methods.items()),
    )


def main(argv: list[str]) -> int:
    """`scheduled_jobs.py <app>/app.toml <Go package>`: the app's jobs as Go, which the service compiles in."""
    manifest = Path(argv[1])
    app = manifest.parent.name
    rows = declared(tomllib.loads(manifest.read_text(encoding="utf-8")), app)
    if not rows:
        raise ValueError(f"{app} declares no [[jobs]]")
    print(go_source(rows, app, argv[2]), end="")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
