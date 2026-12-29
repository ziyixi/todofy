"""clocks.py runs what the graph names, at the time it is given, and says which rule a failure is of."""

import contextlib
import io
import os
import subprocess
import sys
import tempfile
import unittest
from datetime import UTC, datetime
from pathlib import Path
from unittest import mock

import clocks

# Answers the query, and keeps what the test run is given.
BAZEL = """#!/bin/sh
case "$1" in
  query)
    printf '%s\\n' "$@" > {folder}/query
    printf '%s\\n' {found} ;;
  test)
    for argument; do
      case "$argument" in --target_pattern_file=*) cat "${{argument#*=}}" > {folder}/patterns ;; esac
    done
    printf '%s\\n' "$@" > {folder}/arguments
    exit {status} ;;
esac
"""


class ClocksTest(unittest.TestCase):
    def ask(self, *arguments: str, found: str = "//a/faults:fault_test " + clocks.DRILL, status: int = 0) -> str:
        """What it prints, after the exit status when that is not 0."""
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = Path(temporary.name)
        bazel = self.folder / "bazel"
        bazel.write_text(BAZEL.format(found=found, folder=self.folder, status=status))
        bazel.chmod(0o755)
        printed = io.StringIO()
        with (
            contextlib.redirect_stdout(printed),
            contextlib.redirect_stderr(io.StringIO()),
            mock.patch.dict(os.environ, HOME=str(self.folder)),
        ):
            try:
                clocks.main(["--bazel", str(bazel), *arguments])
            except SystemExit as end:
                return f"{end.code} {printed.getvalue()}"
        return printed.getvalue()

    def test_it_runs_every_service_at_that_time(self) -> None:
        self.assertEqual(self.ask("08:15+45d", "services"), "")
        given = (self.folder / "arguments").read_text().splitlines()
        self.assertEqual((given[0], given[-1]), ("test", "--test_env=SERVICE_TEST_TIME=08:15+45d"))
        self.assertIn("--keep_going", given)
        self.assertEqual((self.folder / "patterns").read_text(), f"//a/faults:fault_test\n{clocks.DRILL}\n")

    def test_a_failure_names_the_rule_and_how_to_see_it_again(self) -> None:
        said = self.ask("23:58", "services", status=3)
        self.assertTrue(said.startswith("3 ::error::rule TEST-CLOCK: "), said)
        self.assertIn("`bazel test --test_env=SERVICE_TEST_TIME=23:58 <target>`", said)

    def test_no_time_and_no_test_are_refused(self) -> None:
        for time in ("24:00", "9:30", "12:00+45", "12:00-45d", ""):
            with self.subTest(time=time):
                self.assertEqual(self.ask(time, "services"), "2 ")
        for family, found in (("services", clocks.DRILL), ("services", "//a/faults:fault_test"), ("node", "")):
            with self.subTest(family=family, found=found):
                self.assertIn("rule TEST-CLOCK: the query found no", self.ask("12:00", family, found=found))

    @unittest.skipUnless(sys.platform == "linux", "clock.c is loaded as Linux does it")
    def test_a_unit_or_page_test_gets_the_moved_clock(self) -> None:
        for tests, jobs in (("python", 4), ("node", 4), ("workerd", 1), ("browser", 1), ("//a:test", 4)):
            with self.subTest(tests=tests):
                self.assertEqual(self.ask("05:30", tests, found="//a:test"), "")
                given = (self.folder / "arguments").read_text().splitlines()
                library = self.folder / ".cache/personal-cloud-bazel/clock.so"
                self.assertEqual(given[-2:], [f"--test_env=LD_PRELOAD={library}", "--test_env=CLOCK_TIME=05:30"])
                self.assertTrue(library.is_file())
                self.assertIn(f"--local_test_jobs={jobs}", given)
                asked = (self.folder / "query").read_text().splitlines()[-1]
                self.assertEqual(asked, clocks.FAMILIES.get(tests, tests))
        said = self.ask("05:30", "node", found="//a:test", status=3)
        self.assertIn("`python3 tools/bazel/ci/clocks.py 05:30 <target>`", said)


@unittest.skipUnless(sys.platform == "linux", "clock.c is loaded as Linux does it")
class MovedClockTest(unittest.TestCase):
    """What clock.c changes for a program, and what it leaves."""

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        flags = clocks.moved_clock("23:58+45d", Path(temporary.name))
        self.moved = dict(flag.removeprefix("--test_env=").split("=", 1) for flag in flags)
        # This test runs at other times too: what moves its own clock does not reach the programs it starts.
        self.env = {name: value for name, value in os.environ.items() if name not in {*self.moved, "CLOCK_AHEAD"}}

    def say(self, program: str, **env: str) -> str:
        command = [sys.executable, "-c", program]
        return subprocess.run(command, env=self.env | env, stdout=subprocess.PIPE, text=True, check=True).stdout

    def test_a_program_and_what_it_starts_see_the_same_other_time(self) -> None:
        program = (
            "import subprocess, time; print(time.time()); time.sleep(1.1);"
            "print(subprocess.run(['date', '+%s'], capture_output=True, text=True).stdout.strip(), int(time.time()))"
        )
        before = float(self.say("import time; print(time.time())"))
        first, later = self.say(program, **self.moved).splitlines()
        at = datetime.fromtimestamp(float(first), UTC)
        self.assertEqual((at.hour, at.minute), (23, 58))
        self.assertTrue(45 <= (float(first) - before) / 86400 < 46.001, (before, first))
        child, own = map(int, later.split())
        self.assertGreater(child, float(first))
        self.assertLessEqual(own - child, 1)

    def test_a_wait_with_a_limit_ends_after_it(self) -> None:
        """Python hands the C library a deadline on the wall clock or the monotonic one, by version and platform."""
        program = (
            "import subprocess, threading, time; begun = time.monotonic();"
            "lock = threading.Lock(); lock.acquire(); assert not lock.acquire(timeout=0.2);"
            "assert not threading.Event().wait(0.2); subprocess.run(['true'], timeout=30);"
            "print(0.4 <= time.monotonic() - begun < 20)"
        )
        self.assertEqual(self.say(program, **self.moved), "True\n")

    def test_without_a_time_it_is_the_machines(self) -> None:
        program = "import time; print(time.time())"
        loaded = self.say(program, LD_PRELOAD=self.moved["LD_PRELOAD"])
        self.assertLess(abs(float(loaded) - float(self.say(program))), 60)


if __name__ == "__main__":
    unittest.main()
