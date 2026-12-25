"""quota.py against a stand-in for the `claude` command."""

import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

import quota

RESET = 1_800_000_000


def event(five: float, week: float) -> str:
    windows = {"five_hour": {"utilization": five, "resetsAt": RESET}}
    windows["seven_day"] = {"utilization": week, "resetsAt": RESET + 500_000}
    return json.dumps({"type": "rate_limit_event", "rate_limit_info": {"unifiedWindows": windows}})


class QuotaTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        (self.home / "quota.py").write_text(Path(quota.__file__).read_text())

    def run_it(self, command: str, says: str) -> dict[str, Any]:
        cli = self.home / "claude"
        cli.write_text(f"#!/bin/sh\ncat <<'EOF'\nnot json\n{says}\nEOF\n")
        cli.chmod(0o755)
        env = {**os.environ, "PATH": f"{self.home}:{os.environ['PATH']}"}
        script = [sys.executable, "-I", str(self.home / "quota.py"), command]
        out = subprocess.run(script, env=env, capture_output=True, text=True, timeout=30, check=False)
        return json.loads(out.stdout) if out.returncode == 0 else {"failed": out.stderr}

    def test_a_reading_below_both_lines(self):
        row = self.run_it("read", event(0.84, 0.89))
        self.assertIsNone(row["reached"])
        self.assertEqual((row["five_hour"], row["five_hour_resets_at"]), (0.84, "2027-01-15T08:00:00Z"))
        self.assertNotIn("wake_at", row)

    def test_the_watch_ends_at_a_line_and_says_when_to_wake(self):
        row = self.run_it("watch", event(0.85, 0.5))
        self.assertEqual((row["why"], row["wake_at"]), ("five_hour", "2027-01-15T08:03:00Z"))
        self.assertFalse(self.run_it("status", "")["watching"])

    def test_the_week_counts_before_the_five_hours(self):
        self.assertEqual(self.run_it("watch", event(1.0, 1.0))["why"], "seven_day")

    def test_a_project_sets_its_own_lines(self):
        (self.home / "settings.json").write_text('{"five_hour": 0.5}')
        self.assertEqual(self.run_it("watch", event(0.5, 0.1))["why"], "five_hour")

    def test_settings_that_would_never_stop_anything_are_refused_at_once(self):
        for text in ('{"five_hour": 85}', '{"five_hour": 0}', '{"weekly": 0.9}', '{"five_hour": "x"}', "[1]", "{"):
            with self.subTest(text):
                (self.home / "settings.json").write_text(text)
                self.assertEqual(self.run_it("watch", event(0.1, 0.1))["why"], "bad_settings")

    def test_a_reading_without_limits_says_what_the_command_answered(self):
        self.assertIn("Not logged in", self.run_it("read", '{"type":"result","result":"Not logged in"}')["failed"])

    def test_status_reads_past_a_line_cut_short(self):
        self.assertEqual(self.run_it("status", ""), {"watching": False})
        self.run_it("read", event(0.3, 0.1))
        with (self.home / "log.jsonl").open("a") as log:
            log.write('\n{"at": "20')
        self.assertEqual(self.run_it("status", "")["five_hour"], 0.3)
        self.run_it("read", event(0.4, 0.1))
        self.assertEqual(self.run_it("status", "")["five_hour"], 0.4)


class WatchTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.now, self.pauses = 1_799_000_000.0, []
        for patch in (
            mock.patch.object(quota, "HERE", Path(folder.name)),
            mock.patch.object(time, "time", lambda: self.now),
            mock.patch.object(time, "sleep", self.pause),
        ):
            patch.start()
            self.addCleanup(patch.stop)

    def pause(self, seconds: float) -> None:
        self.pauses.append(seconds)
        self.now += seconds

    def answer(self, *answers: str) -> Any:
        done = [subprocess.CompletedProcess([], 0, stdout=text, stderr="") for text in answers]
        return mock.patch.object(subprocess, "run", side_effect=done)

    def test_it_reads_more_often_near_a_line_and_ends_when_the_time_is_up(self):
        with self.answer(event(0.1, 0.1), event(0.7, 0.1), event(0.1, 0.88), event(0.1, 0.1)):
            row = quota.watch(minutes=11)
        self.assertEqual((row["why"], self.pauses), ("time_is_up", [300, 60, 60]))
        self.assertTrue(quota.status()["watching"])
        self.now += 16 * 60
        self.assertFalse(quota.status()["watching"])

    def test_a_reading_by_hand_does_not_look_like_a_watch(self):
        with self.answer(event(0.1, 0.1)):
            quota.read()
        self.assertFalse(quota.status()["watching"])

    def test_it_gives_up_after_ten_failures_in_a_row_only(self):
        with self.answer(*["no"] * 9, event(0.1, 0.1), *["no"] * 10):
            row = quota.watch()
        self.assertEqual(row["why"], "cannot_read")
        self.assertEqual(self.pauses, [30] * 9 + [300] + [30] * 9)


if __name__ == "__main__":
    unittest.main()
