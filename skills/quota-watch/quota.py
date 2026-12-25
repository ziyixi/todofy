"""Watch the two limits of a Claude plan without spending a Claude turn.

quota.py read     take one reading, print it and add it to log.jsonl
quota.py watch    read until a limit reaches its line or 110 minutes are over, then print why and exit
quota.py status   what the log says, without a request: is a watch running, how full were the limits

settings.json and log.jsonl lie beside this file. Without settings.json the lines are 85% (5 hours) and 90% (week).
"""

import calendar
import contextlib
import json
import subprocess
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
STAMP = "%Y-%m-%dT%H:%M:%SZ"
LINES = {"seven_day": 0.90, "five_hour": 0.85}  # the week first: it lasts longer
NEAR = {"seven_day": 0.03, "five_hour": 0.20}  # this close to a line it reads every minute
ASK = ["claude", "-p", "ok", "--model", "haiku", "--output-format", "stream-json", "--verbose", "--max-turns", "1"]
ASK += ["--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--tools", "", "--system-prompt", "Reply ok."]
ASK += ["--no-session-persistence", "--setting-sources", ""]


def utc(seconds: float) -> str:
    return time.strftime(STAMP, time.gmtime(seconds))


class BadSettings(Exception):
    pass


def lines() -> dict[str, float]:
    path = HERE / "settings.json"
    text = path.read_text() if path.exists() else "{}"
    try:
        chosen = {**LINES, **json.loads(text)}
        if set(chosen) == set(LINES) and all(0 < line <= 1 for line in chosen.values()):
            return chosen
    except (TypeError, ValueError):
        pass
    raise BadSettings(f"settings.json takes only {sorted(LINES)}, each above 0 and up to 1, such as 0.85: {text}")


def read(by: str = "read") -> dict[str, Any]:
    chosen = lines()
    out = subprocess.run(ASK, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=90, check=False)
    events = [json.loads(line) for line in out.stdout.splitlines() if line.startswith("{")]
    limits = [event["rate_limit_info"]["unifiedWindows"] for event in events if event.get("type") == "rate_limit_event"]
    if not limits:
        raise RuntimeError(f"claude -p named no limits: {(out.stdout + out.stderr)[-300:]}")
    windows = limits[0]
    row: dict[str, Any] = {"at": utc(time.time()), "by": by, "reached": None}
    for name in LINES:
        row |= {name: windows[name]["utilization"], f"{name}_resets_at": utc(windows[name]["resetsAt"])}
        if row["reached"] is None and row[name] >= chosen[name]:
            row |= {"reached": name, "wake_at": utc(windows[name]["resetsAt"] + 180)}
    with (HERE / "log.jsonl").open("a") as log:
        log.write("\n" + json.dumps(row))  # the line break comes first, so that a line cut short spoils only itself
    return row


def watch(minutes: float = 110) -> dict[str, Any]:
    end, failed, row = time.time() + minutes * 60, 0, {}
    while True:
        pause = 30
        try:
            row, failed = read("watch"), 0
        except BadSettings as error:
            return {"why": "bad_settings", "error": str(error)}
        except Exception as error:  # noqa: BLE001 - one bad reading must not end the watch
            failed += 1
            if failed == 10:
                return {"why": "cannot_read", "error": repr(error)}
        else:
            if row["reached"]:
                return {"why": row["reached"], **row}
            pause = 60 if any(row[name] >= line - NEAR[name] for name, line in lines().items()) else 300
        if time.time() + pause >= end:
            return {"why": "time_is_up", **row}
        time.sleep(pause)


def logged() -> list[dict[str, Any]]:
    rows, path = [], HERE / "log.jsonl"
    for line in path.read_text().splitlines()[-200:] if path.exists() else []:
        with contextlib.suppress(ValueError):  # a line cut short
            rows.append(json.loads(line))
    return rows


def status() -> dict[str, Any]:
    rows = logged()
    if not rows:
        return {"watching": False}
    beats = [row for row in rows if row.get("by") == "watch"]
    watching = bool(beats) and minutes_since(beats[-1]) <= 15 and not beats[-1]["reached"]
    return {"watching": watching, "minutes_old": round(minutes_since(rows[-1])), **rows[-1]}


def minutes_since(row: dict[str, Any]) -> float:
    return (time.time() - calendar.timegm(time.strptime(row["at"], STAMP))) / 60


COMMANDS: dict[str, Callable[[], dict[str, Any]]] = {"read": read, "watch": watch, "status": status}

if __name__ == "__main__":
    print(json.dumps(COMMANDS[sys.argv[1]]()), flush=True)
