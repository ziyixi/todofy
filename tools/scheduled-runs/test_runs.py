"""The Claude project's record of its own scheduled runs (runs.py)."""

from __future__ import annotations

import contextlib
import io
import json
import tempfile
import unittest
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import runs

ZONE = ZoneInfo("America/Los_Angeles")
REVIEW, FIX, WEEKLY = "private_review", "ops_fix", "weekly_upkeep"


def at(day: str, clock: str) -> datetime:
    return datetime.fromisoformat(f"{day}T{clock}:00").replace(tzinfo=ZONE).astimezone(UTC)


class RunsTest(unittest.TestCase):
    """The record starts on Monday 2026-12-28; its runs are the real ones of runs.toml."""

    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        settings = {
            "since": at("2026-12-28", "00:00").isoformat(),
            "tasks": {run: f"task-{run}" for run in runs.load_runs()[1]},
        }
        (self.folder / "settings.json").write_text(json.dumps(settings), encoding="utf-8")

    def call(self, now: datetime, *arguments: str) -> tuple[int, str]:
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            code = runs.main(["--state", str(self.folder), *arguments], now)
        return code, output.getvalue().strip()

    def do(self, run: str, day: str, clock: str, result: str = "nothing") -> None:
        """A run that began at that time and ended an hour later."""
        by = f"{run}-{day}-{clock}"
        code, line = self.call(at(day, clock), "begin", run, "--by", by)
        self.assertEqual(code, 0, line)
        ending = ["end", run, "--by", by, "--result", result, "--note", "note"]
        self.assertEqual(self.call(at(day, clock) + timedelta(hours=1), *ending)[0], 0)

    def check(self, day: str, clock: str) -> list[str]:
        code, lines = self.call(at(day, clock), "check", "--by", "checker")
        self.assertEqual(code, 0, lines)
        return lines.splitlines()

    def do_monday(self) -> None:
        self.do(REVIEW, "2026-12-28", "09:38")
        self.do(FIX, "2026-12-28", "12:06")
        self.do("dependency_upgrade", "2026-12-28", "13:24")
        self.do(WEEKLY, "2026-12-28", "14:48", "changed")

    def test_the_week_has_seventeen_runs(self) -> None:
        week = [date(2027, 1, 4) + timedelta(days=day) for day in range(7)]
        table = runs.load_runs()[1].values()
        self.assertEqual(sum(run.falls_on(day) for run in table for day in week), 17)

    def test_a_run_begins_once_a_slot(self) -> None:
        now = at("2026-12-28", "09:38")
        self.assertEqual(
            self.call(now, "begin", REVIEW, "--by", "a"),
            (0, "RUN_DUE slot=2026-12-28 last_done=none first_this_month=yes"),
        )
        self.assertEqual(self.call(now, "begin", REVIEW, "--by", "a")[0], 0)
        self.assertEqual(self.call(now, "begin", REVIEW, "--by", "b"), (3, "RUN_HELD slot=2026-12-28 by=a"))
        self.call(now, "end", REVIEW, "--by", "a", "--result", "nothing", "--note", "none open")
        self.assertEqual(self.call(now, "begin", REVIEW, "--by", "b"), (3, "RUN_DONE_ALREADY slot=2026-12-28"))

    def test_the_next_run_learns_where_the_last_one_began(self) -> None:
        self.do(WEEKLY, "2026-12-28", "14:48", "changed")
        self.do(WEEKLY, "2027-01-04", "14:48", "stopped")
        code, line = self.call(at("2027-01-11", "14:48"), "begin", WEEKLY, "--by", "x")
        self.assertEqual(code, 0)
        self.assertEqual(line, "RUN_DUE slot=2027-01-11 last_done=2026-12-28T22:48:00+00:00 first_this_month=yes")

    def test_the_monthly_run_works_once_a_month_and_is_made_up_in_the_same_month(self) -> None:
        begin = ("begin", "security_recheck", "--by", "m")
        self.assertEqual(self.call(at("2026-12-28", "15:30"), *begin), (3, "RUN_NOT_DUE"))
        self.assertEqual(self.call(at("2027-01-11", "15:30"), *begin)[0], 0)
        ending = ("end", "security_recheck", "--by", "m", "--result", "changed", "--note", "3 closed")
        self.assertEqual(self.call(at("2027-01-11", "19:00"), *ending), (0, "RUN_ENDED slot=2027-01-04 result=changed"))
        self.assertEqual(self.call(at("2027-01-18", "15:30"), *begin)[1], "RUN_DONE_ALREADY slot=2027-01-04")

    def test_nothing_to_do_while_the_runs_are_on_time(self) -> None:
        self.do_monday()
        self.assertEqual(self.check("2026-12-28", "16:00"), ["RUNS_OK"])
        self.assertEqual(self.check("2026-12-29", "09:38"), ["RUNS_OK"])

    def test_a_run_waiting_for_ci_is_left_alone_for_twenty_hours(self) -> None:
        self.do_monday()
        self.call(at("2026-12-29", "09:38"), "begin", REVIEW, "--by", "slow")
        self.assertEqual(self.check("2026-12-29", "12:06"), ["RUNS_OK"])

    def test_a_missed_run_is_started_again_once_and_then_told(self) -> None:
        self.do(REVIEW, "2026-12-28", "09:38")
        self.do(FIX, "2026-12-28", "12:06")
        self.do("dependency_upgrade", "2026-12-28", "13:24")
        self.do(REVIEW, "2026-12-29", "09:38")
        start = f"RUN_START run={WEEKLY} slot=2026-12-28 task=task-{WEEKLY}"
        self.assertEqual(self.check("2026-12-29", "09:38"), [start])
        self.assertEqual(self.check("2026-12-29", "10:00"), ["RUNS_OK"])
        told = f"RUN_TELL run={WEEKLY} slot=2026-12-28 reason=gave_up"
        self.assertEqual(self.check("2026-12-29", "12:06"), [told])
        self.assertEqual(self.check("2026-12-29", "12:07"), ["RUNS_OK"])

    def test_the_run_started_again_takes_the_missed_slot(self) -> None:
        self.check("2026-12-29", "09:38")
        code, line = self.call(at("2026-12-29", "09:45"), "begin", WEEKLY, "--by", "again")
        self.assertEqual((code, line.split()[1]), (0, "slot=2026-12-28"))
        self.assertNotIn(WEEKLY, "\n".join(self.check("2026-12-29", "12:06")))

    def test_a_session_that_stopped_halfway_is_replaced(self) -> None:
        self.do(REVIEW, "2026-12-28", "09:38")
        self.do(FIX, "2026-12-28", "12:06")
        self.do("dependency_upgrade", "2026-12-28", "13:24")
        self.call(at("2026-12-28", "14:48"), "begin", WEEKLY, "--by", "gone")
        self.do(REVIEW, "2026-12-29", "09:38")
        self.assertEqual(self.check("2026-12-29", "09:38"), ["RUNS_OK"])
        self.assertIn(f"RUN_START run={WEEKLY}", self.check("2026-12-29", "12:06")[0])
        self.assertEqual(self.call(at("2026-12-29", "12:10"), "begin", WEEKLY, "--by", "again")[0], 0)
        self.assertEqual(self.call(at("2026-12-29", "12:20"), "begin", WEEKLY, "--by", "gone")[0], 3)

    def test_an_outage_is_made_up_once_and_told_in_one_line(self) -> None:
        self.do_monday()
        # Nothing ran from Tuesday to the next Monday evening; the first run back is the ops fix run on Tuesday.
        self.call(at("2027-01-05", "12:06"), "begin", FIX, "--by", "first")
        lines = self.check("2027-01-05", "12:06")
        started = [line.split()[1].removeprefix("run=") for line in lines if line.startswith("RUN_START")]
        self.assertEqual(started, [REVIEW, "dependency_upgrade", WEEKLY, "security_recheck"])
        # Eight reviews, seven fix runs and Monday's three.
        self.assertEqual(lines[-1], "RUNS_WERE_DOWN from=2026-12-29T17:37:00+00:00 missed=11")
        self.assertEqual(self.check("2027-01-05", "12:07"), ["RUNS_OK"])

    def test_the_fix_run_is_never_started_outside_its_hours(self) -> None:
        self.do_monday()
        self.do(REVIEW, "2026-12-29", "09:38")
        self.do(REVIEW, "2026-12-30", "09:38")
        self.assertEqual(self.check("2026-12-30", "09:40"), ["RUNS_OK"])

    def test_two_ends_without_reaching_the_goal_are_told_once(self) -> None:
        self.do_monday()
        self.do(REVIEW, "2026-12-29", "09:38", "stopped")
        self.do(FIX, "2026-12-29", "12:06")
        self.do(REVIEW, "2026-12-30", "09:38", "stopped")
        told = f"RUN_TELL run={REVIEW} slot=2026-12-30 reason=stopped_twice"
        self.assertEqual(self.check("2026-12-30", "12:06"), [told])
        self.assertEqual(self.check("2026-12-30", "12:07"), ["RUNS_OK"])

    def test_refusals_carry_a_code(self) -> None:
        now = at("2026-12-28", "09:38")
        self.assertEqual(self.call(now, "begin", "unknown", "--by", "a"), (1, "RUN_UNKNOWN"))
        ending = ("end", REVIEW, "--by", "a", "--result", "nothing", "--note", "n")
        self.assertEqual(self.call(now, *ending), (1, "RUN_NOT_BEGUN"))
        (self.folder / "settings.json").unlink()
        self.assertEqual(self.call(now, "check", "--by", "a"), (1, "SETTINGS_MISSING"))


if __name__ == "__main__":
    unittest.main()
