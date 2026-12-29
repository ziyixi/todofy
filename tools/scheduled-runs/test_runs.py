"""The Claude project's record of its own scheduled runs (runs.py), and what each may use (limits.py)."""

from __future__ import annotations

import contextlib
import io
import json
import os
import re
import subprocess
import tempfile
import unittest
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any
from unittest import mock
from zoneinfo import ZoneInfo

import limits
import runs

ZONE = ZoneInfo("America/Los_Angeles")
REVIEW, FIX, WEEKLY = "private_review", "ops_fix", "weekly_upkeep"


def at(day: str, clock: str) -> datetime:
    return datetime.fromisoformat(f"{day}T{clock}:00").replace(tzinfo=ZONE).astimezone(UTC)


def hook_refuses(settings: dict[str, Any], tool: str) -> bool:
    return any(re.search(entry["matcher"], tool) for entry in settings["hooks"]["PreToolUse"])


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
        # These tests may themselves run in a cloud session, whose own settings they must not change.
        self.session = self.folder / "home/.claude/settings.json"
        environment = {"HOME": str(self.folder / "home"), "CLAUDE_CODE_REMOTE": ""}
        for patch in (mock.patch.dict(os.environ, environment), mock.patch("limits.time.sleep")):
            patch.start()
            self.addCleanup(patch.stop)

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
        ending = ["end", run, "--by", by, "--result", result, "--note", "看过，没有要做的。"]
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
        self.call(now, "end", REVIEW, "--by", "a", "--result", "nothing", "--note", "没有要看的。")
        self.assertEqual(self.call(now, "begin", REVIEW, "--by", "b"), (3, "RUN_DONE_ALREADY slot=2026-12-28"))

    def test_the_owner_can_read_every_note(self) -> None:
        now = at("2026-12-28", "09:38")
        self.call(now, "begin", REVIEW, "--by", "a")
        end = ("end", REVIEW, "--by", "a", "--result", "changed", "--note")
        for note in ("one new check, todofy#1 merged", "", "查" * (runs.NOTE_MAX + 1)):
            code, line = self.call(now, *end, note)
            self.assertEqual((code, line), (1, runs.NOTE_REFUSED))
        self.assertEqual(self.call(now, *end, "看了 176 条，改对了 3 条。")[0], 0)

    def test_a_woken_run_leaves_a_note_and_takes_no_slot(self) -> None:
        self.do(FIX, "2026-12-28", "12:06")
        end = ("end", FIX, "--woken", "--by", "home", "--result", "changed", "--note", "修好了一个报错。")
        self.assertEqual(self.call(at("2026-12-29", "00:31"), *end), (0, "RUN_ENDED woken result=changed"))
        record = json.loads((self.folder / FIX / "2026-12-29.woken-003100.json").read_text(encoding="utf-8"))
        self.assertEqual((record["by"], record["note"]), ("home", "修好了一个报错。"))
        code, line = self.call(at("2026-12-29", "12:06"), "begin", FIX, "--by", "daily")
        self.assertEqual((code, line.split()[1]), (0, "slot=2026-12-29"))
        self.assertIn("last_done=2026-12-28T20:06:00", line)

    def test_the_page_finds_the_table_of_runs(self) -> None:
        self.call(at("2026-12-28", "09:38"), "begin", REVIEW, "--by", "a")
        table = json.loads((self.folder / "runs.json").read_text(encoding="utf-8"))
        self.assertEqual(table["timezone"], "America/Los_Angeles")
        self.assertEqual({run["id"] for run in table["runs"]}, set(runs.load_runs()[1]))
        self.assertIn({"id": REVIEW, "schedule": "daily", "at": "09:37"}, table["runs"])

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
        ending = ("end", "security_recheck", "--by", "m", "--result", "changed", "--note", "关掉了三项。")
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
        ending = ("end", REVIEW, "--by", "a", "--result", "nothing", "--note", "没有要做的。")
        self.assertEqual(self.call(now, *ending), (1, "RUN_NOT_BEGUN"))
        (self.folder / "settings.json").unlink()
        self.assertEqual(self.call(now, "check", "--by", "a"), (1, "SETTINGS_MISSING"))

    def begin_in_the_cloud(self, run: str = FIX) -> tuple[int, list[str]]:
        os.environ["CLAUDE_CODE_REMOTE"] = "true"
        code, lines = self.call(at("2027-01-04", "16:00"), "begin", run, "--by", "a")
        return code, lines.splitlines()

    def assert_not_limited(self) -> None:
        code, lines = self.begin_in_the_cloud()
        self.assertEqual((code, [line.partition(":")[0] for line in lines]), (1, ["LIMITS_NOT_SET"]))

    def end_record(self, result: str) -> dict[str, Any]:
        ending = ("end", FIX, "--by", "a", "--result", result, "--note", "没有要做的。")
        self.assertEqual(self.call(at("2027-01-04", "17:00"), *ending)[0], 0)
        record: dict[str, Any] = json.loads((self.folder / FIX / "2027-01-04.json").read_text(encoding="utf-8"))
        return record

    def test_each_run_is_left_only_its_own_connector_tools(self) -> None:
        everyones = (
            "mcp__hearthbot__message_coordinator",
            "mcp__claude-code-remote__fire_trigger",
            "mcp__memory__read",
        )
        nobodys = (
            "mcp__Personal_Cloud__mail_read",
            "mcp__Personal_Cloud__tasks_delete",
            "mcp__Gmail__send_message",
            "mcp__ops-owner__ops_command",
            "mcp__ops__ops_run",
            "mcp__a-new-connection__read",
        )
        for run in runs.load_runs()[1].values():
            self.session.unlink(missing_ok=True)
            code, lines = self.begin_in_the_cloud(run.id)
            self.assertEqual((code, lines[0]), (0, runs.LIMITED))
            self.assertRegex(lines[1], "^RUN_DUE ")
            settings = json.loads(self.session.read_text(encoding="utf-8"))
            own = [f"mcp__{name}__{tool}" for name, tools in run.connections.items() for tool in tools]
            for tool in (*own, *everyones):
                with self.subTest(run=run.id, tool=tool):
                    self.assertFalse(hook_refuses(settings, tool))
                    self.assertTrue({tool, tool.rsplit("__", 1)[0]}.isdisjoint(settings["permissions"]["deny"]))
                    self.assertRegex(tool, r"^[\w-]+$")  # Nothing in a name is a pattern of its own.
            for tool in nobodys:
                with self.subTest(run=run.id, tool=tool):
                    self.assertTrue(hook_refuses(settings, tool))
            self.assertIn("mcp__ops-owner", settings["permissions"]["deny"])

    def test_a_connection_is_matched_by_its_whole_name(self) -> None:
        for own, other in (("ops", "ops-owner"), ("ops-owner", "ops")):
            settings = limits.limited({}, {own: ["ops_item_get"]})
            self.assertFalse(hook_refuses(settings, f"mcp__{own}__ops_item_get"))
            self.assertTrue(hook_refuses(settings, f"mcp__{other}__ops_item_get"))
            self.assertIn(f"mcp__{other}", settings["permissions"]["deny"])
            self.assertNotIn(f"mcp__{own}", settings["permissions"]["deny"])
        self.assertTrue(hook_refuses(settings, "mcp__memory-2__read"))

    def test_a_tool_with_an_unusual_name_is_refused(self) -> None:
        settings = limits.limited({}, {"ops": ["ops_fix_list"]})
        for tool in (
            "mcp__ops__ops_fix_list.all",
            "mcp__ops__ops_fix_list all",
            "mcp__ops__ops_fix_list\nall",
            "mcp__ops.eu__ops_fix_list",
            "mcp__\nops__ops_fix_list",
            "mcp__Büro 1/2__send'; exit 0; echo '",
        ):
            with self.subTest(tool=tool):
                self.assertTrue(hook_refuses(settings, tool))

    def test_the_hook_refuses_with_the_exit_status_that_blocks_a_call(self) -> None:
        ((hook,),) = [entry["hooks"] for entry in limits.limited({}, {})["hooks"]["PreToolUse"]]
        done = subprocess.run(["sh", "-c", hook["command"]], input="{}", capture_output=True, text=True, check=False)
        self.assertEqual((done.returncode, done.stderr), (2, limits.REFUSAL + "\n"))

    def test_the_limits_join_what_the_settings_hold_and_come_once(self) -> None:
        hook = {"matcher": "Bash", "hooks": []}
        before = {
            "model": "m",
            "permissions": {"deny": ["WebFetch"], "allow": ["Read"]},
            "hooks": {"PreToolUse": [hook]},
        }
        self.session.parent.mkdir(parents=True)
        self.session.write_text(json.dumps(before), encoding="utf-8")
        self.begin_in_the_cloud()
        once = json.loads(self.session.read_text(encoding="utf-8"))
        self.assertEqual((once["model"], once["permissions"]["allow"]), ("m", ["Read"]))
        self.assertEqual((once["permissions"]["deny"][0], once["hooks"]["PreToolUse"][0]), ("WebFetch", hook))
        self.assertEqual(self.begin_in_the_cloud()[0], 0)
        self.assertEqual(json.loads(self.session.read_text(encoding="utf-8")), once)

    def test_only_a_run_that_is_due_in_a_cloud_session_is_limited(self) -> None:
        self.assertEqual(self.call(at("2027-01-04", "16:00"), "begin", FIX, "--by", "b")[0], 0)
        self.assertEqual(self.begin_in_the_cloud(), (3, ["RUN_HELD slot=2027-01-04 by=b"]))
        self.assertFalse(self.session.exists())

    def test_a_run_that_cannot_be_limited_does_not_go_on(self) -> None:
        self.session.parent.mkdir(parents=True)
        for unusable in ("{", "[]", '{"permissions": null}', '{"hooks": {"PreToolUse": {}}}'):
            with self.subTest(settings=unusable):
                self.session.write_text(unusable, encoding="utf-8")
                self.assert_not_limited()
        self.session.unlink()
        self.session.mkdir()
        self.assert_not_limited()
        self.assertFalse(self.end_record("stopped")["limited"])

    def test_a_run_outside_its_slot_is_limited_and_takes_no_slot(self) -> None:
        os.environ["CLAUDE_CODE_REMOTE"] = "true"
        self.assertEqual(self.call(at("2027-01-04", "03:00"), "limit", FIX), (0, runs.LIMITED))
        self.assertTrue(limits.in_force(runs.load_runs()[1][FIX].connections))
        self.assertFalse((self.folder / FIX).exists())

    def test_a_run_without_its_record_is_limited_all_the_same(self) -> None:
        (self.folder / "settings.json").unlink()
        self.assertEqual(self.begin_in_the_cloud(), (1, [runs.LIMITED, "SETTINGS_MISSING"]))
        self.assertTrue(limits.in_force(runs.load_runs()[1][FIX].connections))

    def test_the_record_says_whether_the_limits_held_to_the_end(self) -> None:
        self.begin_in_the_cloud()
        self.assertTrue(self.end_record("changed")["limited"])
        self.session.unlink()
        self.assertFalse(self.end_record("changed")["limited"])


if __name__ == "__main__":
    unittest.main()
