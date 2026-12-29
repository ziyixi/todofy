#!/usr/bin/env python3
"""The record of the Claude project's own scheduled runs, and who starts a missed one again (docs/scheduled-runs.md).

A scheduled task's "succeeded" only says that a thread opened, so each run writes down that it began and how it ended,
and the two daily runs begin by asking which run was due and has no such record:

    python3 tools/scheduled-runs/runs.py begin <run> --by <link>
    python3 tools/scheduled-runs/runs.py check --by <link>      # the daily runs, right after begin
    python3 tools/scheduled-runs/runs.py end <run> --by <link> --result changed|nothing|stopped --note <text>
    python3 tools/scheduled-runs/runs.py limit <run>            # a run outside its slot, in place of begin
    python3 tools/scheduled-runs/runs.py end <run> --woken ...  # the last step of that one

<link> is the session's own, as in its commits' Claude-Session line. <text> is what the owner reads about the run on the
project's own page: what it found and what it fixed, in one or two plain Chinese sentences. `end` refuses any other.

The runs and their times are runs.toml. The records are files of the project's shared folder (STATE), one per run and
slot, so that no two runs write the same file: <run>/<slot>.json is the run's own, <run>/<slot>.mark.json says that a
check started it again or told the coordinator. <run>/<day>.woken-<time>.json is a run outside its slots; it counts for
none of them. runs.json is the table of runs.toml for that page, which cannot read a repository. settings.json holds
`since` (when the record began: nothing before it counts as missed) and `tasks` (each run's scheduled task ID, which
stays out of this repository).

begin prints one line and exits 0 only when the run is this session's to do:

    RUN_DUE slot=<day> last_done=<time|none> first_this_month=<yes|no>          exit 0
    RUN_NOT_DUE | RUN_DONE_ALREADY slot=<day> | RUN_HELD slot=<day> by=<link>   exit 3

Before RUN_DUE, in a cloud session, it leaves the session only the run's own connector tools (limits.py) and prints how
the session checks that. When it cannot, it exits 1, and the run must not go on. `limit` does this alone:

    RUN_LIMITED check: ...
    LIMITS_NOT_SET: ...                                                         exit 1

check prints what to do about the other runs, each finding once:

    RUN_START run=<run> slot=<day> task=<scheduled task>     start this scheduled task now, once
    RUN_TELL run=<run> slot=<day> reason=<gave_up|stopped_twice>     tell the project's coordinator
    RUNS_WERE_DOWN from=<time> missed=<count>     two or more slots passed without a run: tell the coordinator
    RUNS_OK                                       nothing to do

Standard library only.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import tomllib
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from functools import partial
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import limits

RUNS = Path(__file__).absolute().parent / "runs.toml"
STATE = Path("/mnt/project-files/schedule-state/")
SCHEDULES = ("daily", "monday", "first-monday")
RESULTS = ("changed", "nothing", "stopped")
MONDAY = 0
FIRST_WEEK = 7
# A task never fires early, but the clocks of the scheduler and the session differ.
EARLY = timedelta(minutes=10)
# No record this long after the slot: the thread never opened, or stopped before its first step.
UNSTARTED = timedelta(hours=1)
# Begun and not ended for this long: the session is gone. A run that waits for CI takes hours, not a day.
UNFINISHED = timedelta(hours=20)
LOOK_BACK_DAYS = 62
KEEP_DAYS = 200
NOTE_MAX = 140
CHINESE = re.compile("[\u4e00-\u9fff]")
NOTE_REFUSED = (
    f"NOTE_REFUSED: the owner reads the note. Write one or two plain Chinese sentences, at most {NOTE_MAX} characters: "
    "what this run found and what it fixed, or why it stopped; no pull request numbers, codes or internal names"
)
SKIP = 3
LIMITED = (
    "RUN_LIMITED check: ToolSearch select:mcp__ops-owner__ops_brief must find nothing; "
    "if it finds the tool, end this run as stopped and tell the coordinator"
)

Record = dict[str, Any]


class Refused(Exception):
    """An input or record this tool does not accept; carries a fixed code."""


@dataclass(frozen=True)
class Run:
    id: str
    schedule: str
    hour: int
    minute: int
    catch_up: bool
    connections: dict[str, list[str]]

    def falls_on(self, day: date) -> bool:
        if self.schedule == "daily":
            return True
        return day.weekday() == MONDAY and (self.schedule == "monday" or day.day <= FIRST_WEEK)


def load_runs(path: Path = RUNS) -> tuple[ZoneInfo, dict[str, Run]]:
    data = tomllib.loads(path.read_text(encoding="utf-8"))
    runs: dict[str, Run] = {}
    for entry in data["run"]:
        hour, minute = (int(part) for part in entry["at"].split(":"))
        run = Run(entry["id"], entry["schedule"], hour, minute, entry["catch_up"], entry["connections"])
        if run.schedule not in SCHEDULES or run.id in runs:
            raise Refused("RUNS_INVALID")
        runs[run.id] = run
    return ZoneInfo(data["timezone"]), runs


class State:
    """The project's record of its runs at one moment."""

    def __init__(self, folder: Path, zone: ZoneInfo, now: datetime) -> None:
        self.folder = folder
        self.zone = zone
        self.now = now
        settings = _read(folder / "settings.json")
        if settings is None:
            raise Refused("SETTINGS_MISSING")
        self.since = datetime.fromisoformat(settings["since"])
        self.tasks: dict[str, str] = settings["tasks"]

    def time_of(self, run: Run, day: date) -> datetime:
        return datetime(day.year, day.month, day.day, run.hour, run.minute, tzinfo=self.zone).astimezone(UTC)

    def slots(self, run: Run) -> Iterator[date]:
        """The run's slots that have come, newest first, back to the start of the record."""
        today = self.now.astimezone(self.zone).date()
        for back in range(LOOK_BACK_DAYS):
            day = today - timedelta(days=back)
            if self.time_of(run, day) < self.since:
                return
            if run.falls_on(day) and self.time_of(run, day) <= self.now + EARLY:
                yield day

    def record(self, run: Run, day: date) -> Record | None:
        return _read(self.folder / run.id / f"{day}.json")

    def write(self, run: Run, day: date, record: Record) -> None:
        _write(self.folder / run.id / f"{day}.json", record)

    def mark(self, run: Run, day: date) -> Record | None:
        return _read(self.folder / run.id / f"{day}.mark.json")

    def set_mark(self, run: Run, day: date, reason: str, by: str) -> None:
        _write(self.folder / run.id / f"{day}.mark.json", {"reason": reason, "at": _text(self.now), "by": by})

    def recorded(self, run: Run) -> list[tuple[date, Record]]:
        """Every recorded slot of the run, newest first, also those from before `since`."""
        days = sorted((_day(path) for path in (self.folder / run.id).glob("????-??-??.json")), reverse=True)
        return [(day, record) for day in days if (record := self.record(run, day)) is not None]

    def missed(self, run: Run, day: date) -> bool:
        """Whether the slot passed and nobody did it: no begin after UNSTARTED, or no end after UNFINISHED."""
        record = self.record(run, day)
        if record is None:
            mark = self.mark(run, day)
            started = self.time_of(run, day) if mark is None else datetime.fromisoformat(mark["at"])
            return self.now - started > UNSTARTED
        return "ended_at" not in record and self.now - datetime.fromisoformat(record["begun_at"]) > UNFINISHED


def _read(path: Path) -> Record | None:
    try:
        record: Record = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    return record


def _write(path: Path, value: Record) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False) + "\n", encoding="utf-8")


def _day(path: Path) -> date:
    return date.fromisoformat(path.name[:10])


def _text(moment: datetime) -> str:
    return moment.astimezone(UTC).isoformat(timespec="seconds")


def publish(state: State, runs: dict[str, Run]) -> None:
    """Leave the table where the project's page can read it, so that a changed time needs no change of the page."""
    table = [{"id": run.id, "schedule": run.schedule, "at": f"{run.hour:02}:{run.minute:02}"} for run in runs.values()]
    _write(state.folder / "runs.json", {"timezone": state.zone.key, "runs": table})


def begin(state: State, run: Run, by: str) -> tuple[str, bool]:
    """Take the newest slot for this session, unless it is done or another session is at it."""
    day = next(state.slots(run), None)
    if day is None:
        return "RUN_NOT_DUE", False
    record = state.record(run, day)
    if record is not None and "ended_at" in record:
        return f"RUN_DONE_ALREADY slot={day}", False
    if record is not None and record["by"] != by and not state.missed(run, day):
        return f"RUN_HELD slot={day} by={record['by']}", False
    if record is None or record["by"] != by:
        state.write(run, day, {"slot": str(day), "by": by, "begun_at": _text(state.now)})
    done = [(slot, one) for slot, one in state.recorded(run) if one.get("result") in ("changed", "nothing")]
    last = done[0][1]["begun_at"] if done else "none"
    first = not any((slot.year, slot.month) == (day.year, day.month) for slot, _ in done)
    return f"RUN_DUE slot={day} last_done={last} first_this_month={'yes' if first else 'no'}", True


def end(state: State, run: Run, by: str, result: str, note: str) -> str:
    """Close the slot this session took, and drop records older than KEEP_DAYS."""
    mine = [(day, one) for day, one in state.recorded(run) if one["by"] == by]
    if not mine:
        raise Refused("RUN_NOT_BEGUN")
    day, record = mine[0]
    ending = {"ended_at": _text(state.now), "result": result, "note": note}
    state.write(run, day, record | ending | {"limited": limits.in_force(run.connections)})
    for path in (state.folder / run.id).glob("????-??-??*.json"):
        if state.now.date() - _day(path) > timedelta(days=KEEP_DAYS):
            path.unlink()
    return f"RUN_ENDED slot={day} result={result}"


def end_woken(state: State, run: Run, by: str, result: str, note: str) -> str:
    """Write down how a run outside its slots ended. It took no slot, so no check asks for this record."""
    name = f"{state.now.astimezone(state.zone):%Y-%m-%d.woken-%H%M%S}.json"
    record = {"by": by, "ended_at": _text(state.now), "result": result, "note": note}
    _write(state.folder / run.id / name, record)
    return f"RUN_ENDED woken result={result}"


def _limit(run: Run) -> None:
    """Leave this session only the run's own connector tools, or refuse the run."""
    try:
        if limits.apply(run.connections):
            print(LIMITED)
    except limits.UNUSABLE as error:
        raise Refused("LIMITS_NOT_SET: end this run as stopped and tell the coordinator") from error


def _stopped_twice(state: State, run: Run) -> date | None:
    """The newest ended slot, when it and the one before both ended without reaching their goal."""
    ended = [(day, one) for day, one in state.recorded(run) if "ended_at" in one][:2]
    if len(ended) == 2 and all(one["result"] == "stopped" for _, one in ended):
        return ended[0][0]
    return None


def check(state: State, runs: dict[str, Run], by: str) -> list[str]:
    """What this session does about the other runs. Each finding is marked as it is printed, so it comes once."""
    lines: list[str] = []
    down: list[datetime] = []
    for run in runs.values():
        stopped = _stopped_twice(state, run)
        if stopped is not None and state.mark(run, stopped) is None:
            state.set_mark(run, stopped, "stopped_twice", by)
            lines.append(f"RUN_TELL run={run.id} slot={stopped} reason=stopped_twice")
        missed = _missed_in_a_row(state, run)
        if not missed:
            continue
        newest = missed[0]
        mark = state.mark(run, newest)
        if mark is None:
            down += [state.time_of(run, day) for day in missed]
            state.set_mark(run, newest, "started_again" if run.catch_up else "left_to_the_next", by)
            if run.catch_up:
                lines.append(f"RUN_START run={run.id} slot={newest} task={state.tasks.get(run.id, 'unknown')}")
        elif mark["reason"] == "started_again":
            state.set_mark(run, newest, "gave_up", by)
            lines.append(f"RUN_TELL run={run.id} slot={newest} reason=gave_up")
    if len(down) > 1:
        lines.append(f"RUNS_WERE_DOWN from={_text(min(down))} missed={len(down)}")
    return lines or ["RUNS_OK"]


def _missed_in_a_row(state: State, run: Run) -> list[date]:
    """The slots passed since anyone last did or took the run, newest first; one still within its hour is skipped."""
    missed: list[date] = []
    for day in state.slots(run):
        if state.missed(run, day):
            missed.append(day)
        elif state.record(run, day) is not None or state.mark(run, day) is not None:
            break
    return missed


def main(argv: Sequence[str] | None = None, now: datetime | None = None) -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    parser.add_argument("--state", type=Path, default=STATE)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("begin", "check", "end", "limit"):
        command = commands.add_parser(name)
        if name != "limit":
            command.add_argument("--by", required=True, help="this session's link")
        if name != "check":
            command.add_argument("run")
        if name == "end":
            command.add_argument("--result", required=True, choices=RESULTS)
            command.add_argument("--note", required=True, help="for the owner: one or two plain Chinese sentences")
            command.add_argument("--woken", action="store_true", help="a run outside its slot")
    options = parser.parse_args(argv)
    try:
        zone, runs = load_runs()
        state = partial(State, options.state, zone, now or datetime.now(UTC))
        if options.command == "check":
            print("\n".join(check(state(), runs, options.by)))
            return 0
        if options.run not in runs:
            raise Refused("RUN_UNKNOWN")
        run = runs[options.run]
        if options.command == "limit":
            _limit(run)
            return 0
        if options.command == "end":
            if len(options.note) > NOTE_MAX or not CHINESE.search(options.note):
                raise Refused(NOTE_REFUSED)
            close = end_woken if options.woken else end
            print(close(state(), run, options.by, options.result, options.note))
            return 0
        mine = True  # A broken record does not stop a run (docs/scheduled-runs.md), so that run is limited too.
        try:
            current = state()
            publish(current, runs)
            line, mine = begin(current, run, options.by)
        finally:
            if mine:
                _limit(run)
        print(line)
        return 0 if mine else SKIP
    except Refused as error:
        print(error, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
