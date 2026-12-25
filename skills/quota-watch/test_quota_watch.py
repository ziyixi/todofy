"""Unit and CLI-mock tests for the quota-watch skill."""

from __future__ import annotations

import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any

import read_quota

import watch

SAMPLE_STREAM = "\n".join(
    [
        json.dumps({"type": "system", "subtype": "init"}),
        json.dumps(
            {
                "type": "rate_limit_event",
                "rate_limit_info": {
                    "unifiedWindows": {
                        "five_hour": {"utilization": 0.42, "resetsAt": 1_800_000_000},
                        "seven_day": {"utilization": 0.61, "resetsAt": 1_800_500_000},
                    }
                },
            }
        ),
        json.dumps({"type": "result", "total_cost_usd": 0.0002, "is_error": False}),
    ]
)


def make_reading(
    *,
    five: float = 0.25,
    week: float = 0.30,
    five_resets: float = 1_800_000_000,
    week_resets: float = 1_800_500_000,
) -> dict[str, Any]:
    return {
        "at": "2026-12-25T00:00:00Z",
        "five_hour": five,
        "five_hour_resets": five_resets,
        "seven_day": week,
        "seven_day_resets": week_resets,
        "usd": 0.0002,
        "error": False,
        "took_s": 0.8,
    }


class ReadQuotaTests(unittest.TestCase):
    def test_parse_stream_json_extracts_windows_and_cost(self):
        row = read_quota.parse_stream_json(f"\n{SAMPLE_STREAM}\n", now=1_799_999_000.0, elapsed_s=1.24)
        self.assertEqual(row["five_hour"], 0.42)
        self.assertEqual(row["five_hour_resets"], 1_800_000_000)
        self.assertEqual(row["seven_day"], 0.61)
        self.assertEqual(row["seven_day_resets"], 1_800_500_000)
        self.assertEqual(row["usd"], 0.0002)
        self.assertFalse(row["error"])
        self.assertEqual(row["took_s"], 1.2)
        self.assertEqual(row["at"], "2027-01-15T07:43:20Z")

    def test_read_quota_invokes_official_cli_flags_and_propagates_code(self):
        seen: dict[str, Any] = {}

        def fake_runner(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
            seen["cmd"] = cmd
            seen["kwargs"] = kwargs
            return subprocess.CompletedProcess(cmd, returncode=0, stdout=SAMPLE_STREAM, stderr="")

        ticks = iter([100.0, 101.6])
        row, code = read_quota.read_quota(runner=fake_runner, clock=lambda: next(ticks))
        self.assertEqual(code, 0)
        self.assertEqual(seen["cmd"][:5], ["claude", "-p", "ok", "--model", "claude-haiku-5-5"])
        self.assertIn("--output-format", seen["cmd"])
        self.assertIn("stream-json", seen["cmd"])
        self.assertIn("--no-session-persistence", seen["cmd"])
        self.assertEqual(seen["kwargs"]["stdin"], subprocess.DEVNULL)
        self.assertFalse(seen["kwargs"]["check"])
        self.assertEqual(row["five_hour"], 0.42)
        self.assertEqual(row["took_s"], 1.6)

    def test_cli_entrypoint_with_mocked_cli_script(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_cli = Path(tmp) / "fake-claude"
            fake_cli.write_text(
                f"#!{sys.executable}\nimport sys\nsys.stdout.write({SAMPLE_STREAM!r} + '\\n')\n",
                encoding="utf-8",
            )
            fake_cli.chmod(fake_cli.stat().st_mode | stat.S_IXUSR)
            script = Path(read_quota.__file__).resolve()
            proc = subprocess.run(
                [sys.executable, "-I", str(script), "--cli", str(fake_cli)],
                capture_output=True,
                text=True,
                check=True,
            )
            payload = json.loads(proc.stdout)
            self.assertEqual(payload["five_hour"], 0.42)
            self.assertEqual(payload["seven_day"], 0.61)


class WatchTests(unittest.TestCase):
    def test_defaults_keep_owner_thresholds(self):
        config = watch.WatchConfig()
        self.assertEqual(config.five, 0.85)
        self.assertEqual(config.week, 0.90)

    def test_weekly_limit_is_checked_before_five_hour_limit(self):
        event = watch.watch_loop(
            watch.WatchConfig(),
            lambda: make_reading(five=0.92, week=0.90, five_resets=1_800_000_000, week_resets=1_800_500_000),
            clock=lambda: 1_799_900_000.0,
            sleeper=lambda _: self.fail("should not sleep once limit is reached"),
        )
        self.assertEqual(event["why"], "weekly_level")
        self.assertEqual(event["resets_at"], watch.utc(1_800_500_000))
        self.assertEqual(event["wake_at"], watch.utc(1_800_500_180))

    def test_five_hour_limit_returns_reset_and_three_minute_wake_buffer(self):
        event = watch.watch_loop(
            watch.WatchConfig(),
            lambda: make_reading(five=0.85, week=0.50, five_resets=1_800_000_000),
            clock=lambda: 1_799_900_000.0,
            sleeper=lambda _: self.fail("should not sleep once limit is reached"),
        )
        self.assertEqual(event["why"], "five_hour_level")
        self.assertEqual(event["resets_at"], watch.utc(1_800_000_000))
        self.assertEqual(event["wake_at"], watch.utc(1_800_000_180))

    def test_adaptive_polling_and_time_is_up_and_log_writing(self):
        with tempfile.TemporaryDirectory() as tmp:
            log_path = Path(tmp) / "logs" / "quota.jsonl"
            now = [1_000.0]
            sleeps: list[float] = []
            readings = iter(
                [
                    make_reading(five=0.20, week=0.40),
                    make_reading(five=0.70, week=0.40),
                    make_reading(five=0.20, week=0.88),
                ]
            )

            def fake_sleep(seconds: float) -> None:
                sleeps.append(seconds)
                now[0] += seconds

            event = watch.watch_loop(
                watch.WatchConfig(minutes=7.0, log=log_path),
                lambda: next(readings),
                clock=lambda: now[0],
                sleeper=fake_sleep,
            )
            self.assertEqual(event["why"], "time_is_up")
            self.assertEqual(sleeps, [300.0, 60.0])
            logged = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines()]
            self.assertEqual(len(logged), 3)
            self.assertEqual([entry["five_hour"] for entry in logged], [0.20, 0.70, 0.20])

    def test_transient_errors_recover_and_ten_failures_stop_with_cannot_read(self):
        now = [0.0]
        sleeps: list[float] = []
        attempts = [0]

        def flaky_then_ok() -> dict[str, Any]:
            attempts[0] += 1
            if attempts[0] < 3:
                raise RuntimeError("transient")
            return make_reading(five=0.86, week=0.10)

        def record_ok_sleep(seconds: float) -> None:
            sleeps.append(seconds)
            now[0] += seconds

        event = watch.watch_loop(
            watch.WatchConfig(minutes=10.0),
            flaky_then_ok,
            clock=lambda: now[0],
            sleeper=record_ok_sleep,
        )
        self.assertEqual(event["why"], "five_hour_level")
        self.assertEqual(sleeps, [30.0, 30.0])

        fail_sleeps: list[float] = []
        fail_now = [0.0]

        def always_bad() -> dict[str, Any]:
            raise ValueError("bad json")

        def record_fail_sleep(seconds: float) -> None:
            fail_sleeps.append(seconds)
            fail_now[0] += seconds

        stopped = watch.watch_loop(
            watch.WatchConfig(minutes=60.0, max_failures=10),
            always_bad,
            clock=lambda: fail_now[0],
            sleeper=record_fail_sleep,
        )
        self.assertEqual(stopped["why"], "cannot_read")
        self.assertEqual(stopped["error"], "ValueError")
        self.assertEqual(len(fail_sleeps), 9)

    def test_is_log_stale_checks_missing_empty_and_fifteen_minute_cutoff(self):
        with tempfile.TemporaryDirectory() as tmp:
            log_path = Path(tmp) / "watch.jsonl"
            self.assertTrue(watch.is_log_stale(log_path, now=2_000.0))
            log_path.write_text("", encoding="utf-8")
            self.assertTrue(watch.is_log_stale(log_path, now=2_000.0))
            watch.append_log(log_path, make_reading())
            os.utime(log_path, (1_100.0, 1_100.0))
            self.assertFalse(watch.is_log_stale(log_path, now=2_000.0))
            self.assertTrue(watch.is_log_stale(log_path, now=2_000.1))

    def test_watch_cli_subprocess_with_mocked_reader(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake_reader = Path(tmp) / "fake_reader.py"
            fake_reader.write_text(
                f"import json\nprint(json.dumps({make_reading(five=0.88, week=0.40)!r}))\n",
                encoding="utf-8",
            )
            script = Path(watch.__file__).resolve()
            proc = subprocess.run(
                [sys.executable, "-I", str(script), "--reader", str(fake_reader)],
                capture_output=True,
                text=True,
                check=True,
            )
            payload = json.loads(proc.stdout)
            self.assertEqual(payload["why"], "five_hour_level")
            self.assertEqual(payload["five_hour"], 0.88)


if __name__ == "__main__":
    unittest.main()
