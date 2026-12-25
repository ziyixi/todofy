#!/usr/bin/env python3
"""Wait in the background until a Claude plan quota limit reaches its threshold, then print one JSON line and exit.

    python3 -I watch.py [--five 0.85] [--week 0.90] [--minutes 110] [--log FILE]

Run as a background command: its exit wakes the session that started it. ``why`` in the printed JSON line is one of:
  weekly_level     the weekly limit reached --week (checked first, since it lasts longer)
  five_hour_level  the 5-hour limit reached --five
  time_is_up       --minutes elapsed below both lines: start it again
  cannot_read      consecutive readings failed (--max-failures, default 10)
``resets_at`` is the UTC timestamp when the reached window resets, and ``wake_at`` adds the 3-minute safety buffer.
It reads every 5 minutes, and every minute once a limit is close to its threshold.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

DEFAULT_FIVE_HOUR = 0.85
DEFAULT_WEEKLY = 0.90
DEFAULT_MINUTES = 110.0
DEFAULT_MAX_FAILURES = 10
DEFAULT_READER_TIMEOUT_S = 90.0
WAKE_BUFFER_S = 180.0
STALE_LOG_S = 900.0
NORMAL_PAUSE_S = 300.0
CLOSE_PAUSE_S = 60.0
ERROR_PAUSE_S = 30.0
FIVE_HOUR_CLOSE_MARGIN = 0.20
WEEKLY_CLOSE_MARGIN = 0.03


@dataclass(frozen=True)
class WatchConfig:
    """Thresholds, polling window, and optional JSONL log path for quota watching."""

    five: float = DEFAULT_FIVE_HOUR
    week: float = DEFAULT_WEEKLY
    minutes: float = DEFAULT_MINUTES
    log: Path | None = None
    max_failures: int = DEFAULT_MAX_FAILURES
    wake_buffer_s: float = WAKE_BUFFER_S


def utc(seconds: float) -> str:
    """Format epoch seconds as a UTC ISO-8601 timestamp."""
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(seconds))


def _number(row: Mapping[str, Any], key: str) -> float:
    value = row[key]
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise TypeError(f"{key} must be a number")
    return float(value)


def next_pause(used_five: float, used_week: float, config: WatchConfig) -> float:
    """Poll every minute when near either threshold, otherwise every 5 minutes."""
    near_five = used_five >= config.five - FIVE_HOUR_CLOSE_MARGIN
    near_week = used_week >= config.week - WEEKLY_CLOSE_MARGIN
    return CLOSE_PAUSE_S if near_five or near_week else NORMAL_PAUSE_S


def append_log(log_path: Path, row: Mapping[str, Any]) -> None:
    """Append one JSONL reading to the log file, creating parent directories if needed."""
    log_path.parent.mkdir(parents=True, exist_ok=True)
    with log_path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(row) + "\n")


def is_log_stale(log_path: Path, *, max_age_s: float = STALE_LOG_S, now: float | None = None) -> bool:
    """Return True when the watcher log is missing, empty, or older than max_age_s (default 15 minutes)."""
    if not log_path.is_file():
        return True
    stat = log_path.stat()
    if stat.st_size == 0:
        return True
    current = time.time() if now is None else now
    return (current - stat.st_mtime) > max_age_s


def read_via_script(reader: Path, *, timeout: float = DEFAULT_READER_TIMEOUT_S) -> dict[str, Any]:
    """Invoke read_quota.py in isolated Python mode and parse its JSON stdout."""
    completed = subprocess.run(
        [sys.executable, "-I", str(reader)],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )
    if completed.returncode != 0:
        raise RuntimeError(f"quota reader exited with {completed.returncode}")
    parsed = json.loads(completed.stdout)
    if not isinstance(parsed, dict):
        raise TypeError("quota reader output must be a JSON object")
    return parsed


def watch_loop(
    config: WatchConfig,
    read_fn: Callable[[], Mapping[str, Any]],
    *,
    clock: Callable[[], float] = time.time,
    sleeper: Callable[[float], None] = time.sleep,
) -> dict[str, Any]:
    """Poll until a threshold is reached, consecutive reads fail, or the watch window ends."""
    end = clock() + config.minutes * 60.0
    failed = 0
    row: dict[str, Any] = {}
    while True:
        pause = ERROR_PAUSE_S
        try:
            reading = dict(read_fn())
            used_five = _number(reading, "five_hour")
            used_week = _number(reading, "seven_day")
            five_resets = _number(reading, "five_hour_resets")
            week_resets = _number(reading, "seven_day_resets")
            row = reading
            failed = 0
        except Exception as error:  # noqa: BLE001 - one bad reading must not end the watch
            failed += 1
            if failed >= config.max_failures:
                return {"why": "cannot_read", "error": type(error).__name__, **row}
        else:
            if config.log is not None:
                append_log(config.log, row)
            if used_week >= config.week:
                return {
                    "why": "weekly_level",
                    "resets_at": utc(week_resets),
                    "wake_at": utc(week_resets + config.wake_buffer_s),
                    **row,
                }
            if used_five >= config.five:
                return {
                    "why": "five_hour_level",
                    "resets_at": utc(five_resets),
                    "wake_at": utc(five_resets + config.wake_buffer_s),
                    **row,
                }
            pause = next_pause(used_five, used_week, config)
        if clock() + pause >= end:
            return {"why": "time_is_up", **row}
        sleeper(pause)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--five", type=float, default=DEFAULT_FIVE_HOUR, help="5-hour threshold (default 0.85).")
    parser.add_argument("--week", type=float, default=DEFAULT_WEEKLY, help="Weekly threshold (default 0.90).")
    parser.add_argument("--minutes", type=float, default=DEFAULT_MINUTES, help="Watch window in minutes.")
    parser.add_argument("--log", type=Path, help="Optional JSONL file to append each successful reading.")
    parser.add_argument(
        "--max-failures", type=int, default=DEFAULT_MAX_FAILURES, help="Consecutive read failures before exiting."
    )
    parser.add_argument(
        "--reader",
        type=Path,
        default=Path(__file__).resolve().with_name("read_quota.py"),
        help="Path to read_quota.py.",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    config = WatchConfig(
        five=args.five,
        week=args.week,
        minutes=args.minutes,
        log=args.log,
        max_failures=args.max_failures,
    )
    event = watch_loop(config, lambda: read_via_script(args.reader))
    print(json.dumps(event), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
