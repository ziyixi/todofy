import contextlib
import io
import json
import sys
import tempfile
import tomllib
import unittest
import urllib.error
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
import busy_times
import control
from api import Api, ReleaseError

ROOT = Path(__file__).absolute().parents[3]
FIXTURE = (ROOT / "contracts/busy-times-v1/fixtures/busy-times.json").read_bytes()
ZONE = "America/Los_Angeles"
RULE = {
    "unit": "watch",
    "times": "watch-backups/busy-times.json",
    "before_minutes": 10,
    "after_minutes": 10,
    "why": "Synthetic",
}


def utc(text):
    return datetime.fromisoformat(text + "Z")


def daily(*times, days="daily", zone=ZONE):
    return [{"time": time, "time_zone": zone, "days": days} for time in times]


def listed(*times, written="2026-12-24T00:00:00Z"):
    return {"format": "busy-times-v1", "written_at": written, "times": list(times)}


class Bucket:
    """Cloudflare's object read: the stored bytes themselves, or a status."""

    def __init__(self, answer):
        self.answer, self.asked = answer, []

    def open(self, request, timeout):
        self.asked.append(request.full_url.removeprefix("https://api.cloudflare.com/client/v4"))
        if isinstance(self.answer, int):
            raise urllib.error.HTTPError(request.full_url, self.answer, "", None, io.BytesIO(b"synthetic private body"))
        return io.BytesIO(self.answer if isinstance(self.answer, bytes) else json.dumps(self.answer).encode())


def cloud(answer):
    bucket = Bucket(answer)
    return Api("cloudflare", "synthetic-token", bucket, sleep=lambda _: None), bucket


class Fixture(unittest.TestCase):
    """The release's side of config/deploy.toml, with one unit that has busy times."""

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        (self.root / "config").mkdir()
        fields = "".join(f"{key} = {json.dumps(value)}\n" for key, value in RULE.items())
        (self.root / "config/deploy.toml").write_text('controller = "on"\n[[busy]]\n' + fields)

    def waits(self, answer, now, unit="watch"):
        """(until, what the public log says) of a release that would roll out at `now`."""
        api, self.bucket = cloud(answer)
        log = io.StringIO()
        with contextlib.redirect_stdout(log):
            until = busy_times.waits(api, "account", unit, utc(now), self.root)
        return until, log.getvalue()

    def until(self, times, now):
        return self.waits(listed(*times), now)[0]


class Windows(Fixture):
    def test_a_release_waits_from_ten_minutes_before_until_ten_minutes_after(self):
        """12:00 in Los Angeles in winter is 20:00 UTC. A release does not start in the three minutes before the window
        either: it would still run in it."""
        times = daily("12:00")
        for now, until in (
            ("2026-12-24T19:46:59", None),
            ("2026-12-24T19:47:00", "2026-12-24T20:10:00Z"),
            ("2026-12-24T19:50:00", "2026-12-24T20:10:00Z"),
            ("2026-12-24T20:00:00", "2026-12-24T20:10:00Z"),
            ("2026-12-24T20:09:59.5", "2026-12-24T20:10:00Z"),
            ("2026-12-24T20:10:00", None),
        ):
            with self.subTest(now=now):
                self.assertEqual(self.until(times, now), until)

    def test_windows_that_overlap_or_leave_no_room_are_one(self):
        for times, until in (
            # 11:50 to 12:10 and 12:05 to 12:25.
            (daily("12:00", "12:15"), "2026-12-24T20:25:00Z"),
            # They touch.
            (daily("12:00", "12:20"), "2026-12-24T20:30:00Z"),
            # A release that comes back after ten minutes without busy times would miss them; after eleven it does not.
            (daily("12:00", "12:30"), "2026-12-24T20:40:00Z"),
            (daily("12:00", "12:31"), "2026-12-24T20:10:00Z"),
            # Three channels at one time, in any order.
            (daily("12:33", "12:15", "12:00", "12:00"), "2026-12-24T20:43:00Z"),
        ):
            with self.subTest(times=times):
                self.assertEqual(self.until(times, "2026-12-24T20:00:00"), until)

    def test_a_release_that_is_here_uses_a_short_gap_and_one_that_needs_longer_does_not(self):
        times = listed(*daily("12:00", "12:24"))
        self.assertIsNone(self.waits(times, "2026-12-24T20:10:30")[0])
        api, _ = cloud(times)
        for now, until in (("2026-12-24T19:34:59", None), ("2026-12-24T19:35:00", "2026-12-24T20:34:00Z")):
            with self.subTest(now=now), contextlib.redirect_stdout(io.StringIO()):
                room = busy_times.REPAIR_ROOM
                self.assertEqual(busy_times.waits(api, "account", "watch", utc(now), self.root, room=room), until)

    def test_a_clock_time_follows_summer_time(self):
        """07:30 in Los Angeles is 15:30 UTC until 2027-03-13 and 14:30 UTC from the day after; back on 2027-11-07."""
        for now, until in (
            ("2027-03-13T15:30:00", "2027-03-13T15:40:00Z"),
            ("2027-03-14T14:30:00", "2027-03-14T14:40:00Z"),
            ("2027-03-14T15:30:00", None),
            ("2027-11-06T14:30:00", "2027-11-06T14:40:00Z"),
            ("2027-11-07T14:30:00", None),
            ("2027-11-07T15:30:00", "2027-11-07T15:40:00Z"),
        ):
            with self.subTest(now=now):
                self.assertEqual(self.until(daily("07:30"), now), until)

    def test_a_clock_time_that_is_skipped_or_comes_twice_stands_for_both_instants(self):
        # 02:30 does not exist on 2027-03-14: 01:30 PST and 03:30 PDT; 01:30 comes twice on 2027-11-07.
        for time, first, second in (
            ("02:30", "2027-03-14T09:30:00", "2027-03-14T10:30:00"),
            ("01:30", "2027-11-07T08:30:00", "2027-11-07T09:30:00"),
        ):
            for now in (first, second):
                with self.subTest(time=time, now=now):
                    end = (utc(now) + timedelta(minutes=10)).strftime("%Y-%m-%dT%H:%M:%SZ")
                    self.assertEqual(self.until(daily(time), now), end)

    def test_a_weekday_is_the_one_in_the_times_own_zone(self):
        """Friday 21:33 in Los Angeles is Saturday in UTC; a window may also reach over midnight."""
        friday = daily("21:33", days=["Fri"])
        self.assertEqual(self.until(friday, "2026-12-26T05:33:00"), "2026-12-26T05:43:00Z")
        self.assertIsNone(self.until(friday, "2026-12-25T05:33:00"))
        midnight = daily("00:05", days=["Sat"])
        self.assertEqual(self.until(midnight, "2026-12-26T07:58:00"), "2026-12-26T08:15:00Z")
        self.assertEqual(self.until(daily("08:00", zone="UTC"), "2026-12-26T08:00:00"), "2026-12-26T08:10:00Z")

    def test_a_time_that_comes_once_counts_on_its_day_alone(self):
        once = [{"at": "2026-12-24T23:00:00.000Z"}]
        self.assertEqual(self.until(once, "2026-12-24T22:55:00"), "2026-12-24T23:10:00Z")
        self.assertIsNone(self.until(once, "2026-12-25T23:00:00"))
        # A reminder for a year that no window can be worked out for.
        for at in ("9999-12-31T23:59:00.000Z", "0001-01-01T00:00:00Z"):
            self.assertEqual(self.waits(listed({"at": at}), "2026-12-24T22:55:00"), (None, ""))

    def test_the_published_fixture_is_read(self):
        """The bytes Personal MCP writes (its test builds the same file)."""
        for now, until in (
            ("2026-12-24T15:35:00", "2026-12-24T15:40:00Z"),
            ("2026-12-24T23:00:00", "2026-12-24T23:10:00Z"),
            ("2026-12-28T03:52:00", "2026-12-28T04:02:00Z"),
            ("2026-12-27T03:52:00", None),
        ):
            with self.subTest(now=now):
                self.assertEqual(self.waits(FIXTURE, now)[0], until)
        self.assertEqual(self.bucket.asked, ["/accounts/account/r2/buckets/watch-backups/objects/busy-times.json"])


class GoesOn(Fixture):
    def test_the_log_names_the_unit_and_the_end_and_no_time_of_the_list(self):
        _, log = self.waits(listed(*daily("12:00", "15:07")), "2026-12-24T20:00:00")
        self.assertEqual(log, "::notice::RELEASE_WAITS watch until=2026-12-24T20:10:00Z\n")

    def test_a_unit_without_busy_times_reads_nothing(self):
        self.assertEqual(self.waits(500, "2026-12-24T20:00:00", unit="tasks"), (None, ""))
        self.assertEqual(self.bucket.asked, [])

    def test_a_list_that_cannot_be_read_stops_no_release(self):
        """A broken unit could otherwise never be fixed; the log says so, and the daily reconcile fails (check)."""
        entry = daily("12:00")[0]
        for answer, code in (
            (404, "PROVIDER_HTTP_404"),
            (403, "PROVIDER_HTTP_403"),
            (503, "PROVIDER_HTTP_503"),
            (b"not JSON", "PROVIDER_REQUEST_FAILED"),
            ([], "BUSY_TIMES_INVALID"),
            ({"success": True, "result": listed(entry)}, "BUSY_TIMES_INVALID"),
            ({**listed(entry), "format": "busy-times-v2"}, "BUSY_TIMES_INVALID"),
            (listed({**entry, "time": "25:00"}), "BUSY_TIMES_INVALID"),
            (listed({**entry, "time_zone": "America/Nowhere"}), "BUSY_TIMES_INVALID"),
            (listed({**entry, "time_zone": "../../etc/passwd"}), "BUSY_TIMES_INVALID"),
            (listed({**entry, "days": ["Friday"]}), "BUSY_TIMES_INVALID"),
            (listed({**entry, "days": "weekly"}), "BUSY_TIMES_INVALID"),
            (listed({**entry, "days": None}), "BUSY_TIMES_INVALID"),
            (listed({"at": "tomorrow"}), "BUSY_TIMES_INVALID"),
            (listed({"cron": "0 12 * * *"}), "BUSY_TIMES_INVALID"),
            (listed(*[entry] * 501), "BUSY_TIMES_INVALID"),
            (listed(entry, written="yesterday"), "BUSY_TIMES_INVALID"),
        ):
            with self.subTest(code=code, answer=str(answer)[:80]):
                until, log = self.waits(answer, "2026-12-24T20:00:00")
                self.assertIsNone(until)
                self.assertTrue(log.endswith(f"::warning::RELEASE_BUSY_TIMES_UNREADABLE watch {code}\n"), log)
                self.assertNotIn("synthetic private body", log)

    def test_a_day_without_a_gap_holds_no_release_for_more_than_three_hours(self):
        every = [f"{hour:02}:{minute:02}" for hour in range(24) for minute in (0, 20, 40)]
        until, log = self.waits(listed(*daily(*every)), "2026-12-24T20:00:00")
        self.assertEqual((until, log), (None, "::warning::RELEASE_BUSY_WITHOUT_A_GAP watch\n"))
        # Busy from noon to 14:50: 2 hours and 50 minutes are waited for.
        some = [time for time in every if "12:00" <= time <= "14:40"]
        self.assertEqual(self.until(daily(*some), "2026-12-24T20:00:00"), "2026-12-24T22:50:00Z")

    def test_the_daily_look_fails_for_a_list_that_is_wrong_or_no_longer_kept_up(self):
        now = utc("2026-12-24T20:00:00")
        for answer, code in (
            (403, "PROVIDER_HTTP_403"),
            (listed(written="2026-12-21T19:59:00Z"), "BUSY_TIMES_STALE"),
            ({}, "BUSY_TIMES_INVALID"),
        ):
            with (
                self.subTest(code=code),
                contextlib.redirect_stdout(io.StringIO()),
                self.assertRaisesRegex(ReleaseError, f"^{code}$"),
            ):
                busy_times.check(cloud(answer)[0], "account", "watch", now, self.root)
        busy_times.check(cloud(listed(written="2026-12-21T20:01:00Z"))[0], "account", "watch", now, self.root)
        busy_times.check(cloud(500)[0], "account", "tasks", now, self.root)
        # A new or rebuilt account: the Worker has not written it yet.
        with contextlib.redirect_stdout(io.StringIO()) as log:
            busy_times.check(cloud(404)[0], "account", "watch", now, self.root)
        self.assertIn("::warning::RELEASE_BUSY_TIMES_NOT_WRITTEN_YET watch\n", log.getvalue())


class Config(unittest.TestCase):
    def test_a_wrong_table_is_refused(self):
        [busy] = busy_times.parse([RULE], {"watch"}).values()
        self.assertEqual((busy.unit, busy.bucket, busy.key), ("watch", "watch-backups", "busy-times.json"))
        self.assertEqual((busy.before, busy.after), (timedelta(minutes=10), timedelta(minutes=10)))
        for entries, code in (
            ({}, "DEPLOY_BUSY_INVALID"),
            (["watch"], "DEPLOY_BUSY_INVALID"),
            ([{**RULE, "until": "2026-12-24T20:10:00Z"}], "DEPLOY_BUSY_INVALID"),
            ([{key: value for key, value in RULE.items() if key != "after_minutes"}], "DEPLOY_BUSY_INVALID"),
            ([{**RULE, "unit": "nope"}], "DEPLOY_BUSY_UNIT_UNKNOWN"),
            ([{**RULE, "times": "busy-times.json"}], "DEPLOY_BUSY_TIMES_INVALID"),
            ([{**RULE, "times": "watch-backups/../other.json"}], "DEPLOY_BUSY_TIMES_INVALID"),
            ([{**RULE, "times": 1200}], "DEPLOY_BUSY_TIMES_INVALID"),
            ([{**RULE, "before_minutes": -1}], "DEPLOY_BUSY_MINUTES_INVALID"),
            ([{**RULE, "after_minutes": 61}], "DEPLOY_BUSY_MINUTES_INVALID"),
            ([{**RULE, "after_minutes": True}], "DEPLOY_BUSY_MINUTES_INVALID"),
            ([{**RULE, "after_minutes": 7.5}], "DEPLOY_BUSY_MINUTES_INVALID"),
            ([{**RULE, "why": " "}], "DEPLOY_BUSY_WHY_INVALID"),
            ([RULE, RULE], "DEPLOY_BUSY_DUPLICATE"),
        ):
            with self.subTest(code=code, entries=entries), self.assertRaisesRegex(ReleaseError, f"^{code}$"):
                busy_times.parse(entries, {"watch"})

    def test_each_units_list_is_in_a_bucket_of_its_own_worker(self):
        """config/deploy.toml as it stands: nobody reads another application's bucket for it."""
        for entry in tomllib.loads((ROOT / "config/deploy.toml").read_text()).get("busy", []):
            busy = busy_times.of(entry["unit"])
            configs = [control.read_toml(ROOT / path) for path in control.WORKERS[busy.unit]]
            buckets = {bucket["bucket_name"] for config in configs for bucket in config.get("r2_buckets", [])}
            with self.subTest(unit=busy.unit):
                self.assertIn(busy.bucket, buckets)


class Admission(unittest.TestCase):
    """control.py preflight: what the recipe's later steps go by."""

    def admit(self, required, *, until=None, repair=False, through=False, check=None):
        with (
            patch.object(busy_times, "waits", return_value=until) as waits,
            patch.object(busy_times, "check", side_effect=check) as checked,
        ):
            output = control.admit("watch", required, None, repair=repair, through_busy_times=through)
        if waits.called:
            room = busy_times.REPAIR_ROOM if repair else busy_times.ROOM
            self.assertEqual(waits.call_args.kwargs, {"room": room})
        return output, waits.called, checked.called

    def test_a_release_that_has_to_wait_is_not_required_now(self):
        until = "2026-12-24T20:10:00Z"
        waiting = {"required": "false", "busy_until": until}
        self.assertEqual(self.admit(True, until=until), (waiting, True, False))
        self.assertEqual(self.admit(True, until=until, repair=True), (waiting, True, False))
        self.assertEqual(self.admit(True), ({"required": "true"}, True, False))
        # An urgent one asks nothing, and so does one that rolls nothing out.
        self.assertEqual(self.admit(True, until=until, through=True), ({"required": "true"}, False, False))
        self.assertEqual(self.admit(False, until=until), ({"required": "false"}, False, False))

    def test_the_daily_reconcile_notices_a_list_that_is_gone(self):
        self.assertEqual(self.admit(False, repair=True), ({"required": "false"}, False, True))
        with self.assertRaisesRegex(ReleaseError, "^BUSY_TIMES_STALE$"):
            self.admit(False, repair=True, check=ReleaseError("BUSY_TIMES_STALE"))


if __name__ == "__main__":
    unittest.main()
