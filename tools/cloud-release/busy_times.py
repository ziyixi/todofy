"""Whether a release unit is in use now, and until when: its release waits then (docs/ci-cd.md#busy-times).

config/deploy.toml says which unit has busy times and how many minutes around each count (`[[busy]]`). The times are not
written there a second time: the unit's own Worker publishes them to its bucket (contracts/busy-times-v1), so they
change with the schedule they come from. The shared Worker release asks this right before its rollout (control.py
preflight). A release that has to wait ends without having changed anything and says when it may go on (`busy_until`);
Deploy then starts itself again at that time (.github/workflows/deploy-resume.yml).

A list that cannot be read stops no release, or a broken unit could never be fixed: the release goes on with a warning,
and the daily reconcile fails until the list is right and fresh. The same holds for a day without a gap: past MAX_WAIT
the release goes on. The public log says only that a release waits and until when, never a time of the list.
"""

from __future__ import annotations

import re
import tomllib
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from api import Api, ReleaseError

ROOT = Path(__file__).resolve().parents[2]
FORMAT = "busy-times-v1"
# A release needs less than a minute from here to its receipt (Personal MCP, 2026-12-24); one that starts closer than
# this to a busy time would still run in it. A repair builds the recorded source first: its job may take this long.
ROOM = timedelta(minutes=3)
REPAIR_ROOM = timedelta(minutes=15)
# A release that waited is back here some minutes after its time (Deploy's own record comes first), so a shorter gap
# between two busy times is waited out too: it would only be missed.
RESUMED_ROOM = timedelta(minutes=10)
# Busy times that leave no gap for this long hold a release no longer.
MAX_WAIT = timedelta(hours=3)
MAX_MINUTES = 60
WHY_MAX = 200
# The Worker writes the list again at least every two days, changed or not: an older one is no longer kept up.
FRESH = timedelta(days=3)
MAX_TIMES = 500
OBJECT = re.compile(r"([a-z0-9][a-z0-9-]{1,61}[a-z0-9])/([a-z0-9][a-z0-9-]{0,60}\.json)")
CLOCK = re.compile(r"([01][0-9]|2[0-3]):([0-5][0-9])")
INSTANT = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z")
ZONE = re.compile(r"[A-Za-z0-9_+-]+(/[A-Za-z0-9_+-]+){0,2}")
WEEKDAYS = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")

type Window = tuple[datetime, datetime]


@dataclass(frozen=True)
class Busy:
    """One `[[busy]]` of config/deploy.toml."""

    unit: str
    bucket: str
    key: str
    before: timedelta
    after: timedelta


@dataclass(frozen=True)
class Times:
    """A unit's published list: when it was written, the times that come again and the instants that come once."""

    written: datetime
    again: tuple[tuple[time, ZoneInfo, frozenset[int]], ...]
    once: tuple[datetime, ...]


def _minutes(value: object) -> timedelta:
    if not isinstance(value, int) or isinstance(value, bool) or not 0 <= value <= MAX_MINUTES:
        raise ReleaseError("DEPLOY_BUSY_MINUTES_INVALID")
    return timedelta(minutes=value)


def _busy(entry: object, workers: Iterable[str]) -> Busy:
    fields = {"unit", "times", "before_minutes", "after_minutes", "why"}
    if not isinstance(entry, dict) or set(entry) != fields:
        raise ReleaseError("DEPLOY_BUSY_INVALID")
    if entry["unit"] not in set(workers):
        raise ReleaseError("DEPLOY_BUSY_UNIT_UNKNOWN")
    named = OBJECT.fullmatch(entry["times"]) if isinstance(entry["times"], str) else None
    if named is None:
        raise ReleaseError("DEPLOY_BUSY_TIMES_INVALID")
    why = entry["why"]
    if not isinstance(why, str) or not why.strip() or len(why) > WHY_MAX:
        raise ReleaseError("DEPLOY_BUSY_WHY_INVALID")
    return Busy(entry["unit"], named[1], named[2], _minutes(entry["before_minutes"]), _minutes(entry["after_minutes"]))


def parse(entries: object, workers: Iterable[str]) -> dict[str, Busy]:
    """The `busy` tables of config/deploy.toml by unit, strictly. `workers` are the units that may have one: those the
    shared Worker recipe releases, but for Home, which the private lane releases too."""
    if not isinstance(entries, list):
        raise ReleaseError("DEPLOY_BUSY_INVALID")
    found = [_busy(entry, workers) for entry in entries]
    if len({busy.unit for busy in found}) != len(found):
        raise ReleaseError("DEPLOY_BUSY_DUPLICATE")
    return {busy.unit: busy for busy in found}


def of(unit: str, root: Path = ROOT) -> Busy | None:
    """The busy times main's config/deploy.toml gives `unit`, whichever commit is released."""
    data = tomllib.loads((root / "config/deploy.toml").read_text())
    return parse([entry for entry in data.get("busy", []) if entry.get("unit") == unit], {unit}).get(unit)


def _instant(value: object) -> datetime:
    if not isinstance(value, str) or not INSTANT.fullmatch(value):
        raise ValueError("instant")
    return datetime.fromisoformat(value)


def _again(entry: Mapping[str, Any]) -> tuple[time, ZoneInfo, frozenset[int]]:
    clock = CLOCK.fullmatch(entry["time"])
    if clock is None or not ZONE.fullmatch(entry["time_zone"]):
        raise ValueError("time")
    days = WEEKDAYS if entry["days"] == "daily" else entry["days"]
    if isinstance(days, str):
        raise ValueError("days")  # noqa: TRY004 - read() answers one code for whatever is wrong
    # ZoneInfo's own error for a name it does not know is a KeyError.
    return time(int(clock[1]), int(clock[2])), ZoneInfo(entry["time_zone"]), frozenset(map(WEEKDAYS.index, days))


def read(value: object) -> Times:
    """A published list (contracts/busy-times-v1); anything else is BUSY_TIMES_INVALID."""
    try:
        if not isinstance(value, dict) or value["format"] != FORMAT or len(value["times"]) > MAX_TIMES:
            raise ValueError("format")
        once = tuple(_instant(entry["at"]) for entry in value["times"] if "at" in entry)
        again = tuple(_again(entry) for entry in value["times"] if "at" not in entry)
        return Times(_instant(value["written_at"]), again, once)
    except (KeyError, TypeError, ValueError):
        raise ReleaseError("BUSY_TIMES_INVALID") from None


def _instants(times: Times, first: date, last: date) -> Iterable[datetime]:
    """Every busy instant on the days `first` to `last`. A clock time that a change of clocks skips or repeats stands
    for both instants it can mean."""
    yield from times.once
    for clock, zone, weekdays in times.again:
        for offset in range((last - first).days + 1):
            day = first + timedelta(days=offset)
            if day.weekday() in weekdays:
                local = datetime.combine(day, clock, zone)
                yield from {local.replace(fold=fold).astimezone(UTC) for fold in (0, 1)}


def windows(times: Times, busy: Busy, now: datetime) -> list[Window]:
    """The busy windows that can matter to a release at `now`, in order; they may overlap."""
    first, last = now - timedelta(days=2), now + timedelta(days=2)
    around = (at for at in _instants(times, first.date(), last.date()) if first < at < last)
    return sorted((at - busy.before, at + busy.after) for at in around)


def free_at(found: Iterable[Window], now: datetime, room: timedelta = ROOM) -> datetime:
    """`now` with `room` before the next window, else the end of the window it would fall into. One that follows too
    closely for a release that comes back then is waited for with it."""
    at = now
    for opens, closes in found:
        if closes <= at:
            continue
        if opens - (room if at == now else RESUMED_ROOM) > at:
            break
        at = closes
    return at


def fetch(cloud: Api, account: str, busy: Busy) -> Times:
    """The unit's published list; a ReleaseError when there is none or it cannot be read."""
    path = f"/accounts/{account}/r2/buckets/{busy.bucket}/objects/{busy.key}"
    return read(cloud.call(path, object_body=True))


def waits(
    cloud: Api, account: str, unit: str, now: datetime, root: Path = ROOT, *, room: timedelta = ROOM
) -> str | None:
    """Until when (UTC) a release of `unit` that needs `room` waits; None when it may start now."""
    busy = of(unit, root)
    if busy is None:
        return None
    try:
        until = free_at(windows(fetch(cloud, account, busy), busy, now), now, room)
    except ReleaseError as error:
        print(f"::warning::RELEASE_BUSY_TIMES_UNREADABLE {unit} {error}")
        return None
    if until == now:
        return None
    if until - now > MAX_WAIT:
        print(f"::warning::RELEASE_BUSY_WITHOUT_A_GAP {unit}")
        return None
    # A whole second, never before the window's end.
    instant = (until + timedelta(microseconds=999_999)).strftime("%Y-%m-%dT%H:%M:%SZ")
    print(f"::notice::RELEASE_WAITS {unit} until={instant}")
    return instant


def check(cloud: Api, account: str, unit: str, now: datetime, root: Path = ROOT) -> None:
    """The daily reconcile's look at a unit's list, which a release only warns about. There is none before the Worker
    first wrote it, on a new or rebuilt account; one that is there is written again for ever."""
    busy = of(unit, root)
    if busy is None:
        return
    try:
        written = fetch(cloud, account, busy).written
    except ReleaseError as error:
        if str(error) != "PROVIDER_HTTP_404":
            raise
        print(f"::warning::RELEASE_BUSY_TIMES_NOT_WRITTEN_YET {unit}")
        return
    if now - written > FRESH:
        raise ReleaseError("BUSY_TIMES_STALE")
