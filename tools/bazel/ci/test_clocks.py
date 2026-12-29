"""clocks.py runs what the graph names, at the time it is given, and says which rule a failure is of."""

import contextlib
import io
import tempfile
import unittest
from pathlib import Path

import clocks

# Answers the query, and keeps what the test run is given.
BAZEL = """#!/bin/sh
case "$1" in
  query) printf '%s\\n' {found} ;;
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
        with contextlib.redirect_stdout(printed), contextlib.redirect_stderr(io.StringIO()):
            try:
                clocks.main(["--bazel", str(bazel), *arguments])
            except SystemExit as end:
                return f"{end.code} {printed.getvalue()}"
        return printed.getvalue()

    def test_it_runs_every_target_at_that_time(self) -> None:
        self.assertEqual(self.ask("08:15+45d"), "")
        given = (self.folder / "arguments").read_text().splitlines()
        self.assertEqual((given[0], given[-1]), ("test", "--test_env=SERVICE_TEST_TIME=08:15+45d"))
        self.assertIn("--keep_going", given)
        self.assertEqual((self.folder / "patterns").read_text(), f"//a/faults:fault_test\n{clocks.DRILL}\n")

    def test_a_failure_names_the_rule_and_how_to_see_it_again(self) -> None:
        said = self.ask("23:58", status=3)
        self.assertTrue(said.startswith("3 ::error::rule TEST-CLOCK: "), said)
        self.assertIn("`bazel test --test_env=SERVICE_TEST_TIME=23:58 <target>`", said)

    def test_no_time_and_no_fault_test_are_refused(self) -> None:
        for time in ("24:00", "9:30", "12:00+45", "12:00-45d", ""):
            with self.subTest(time=time):
                self.assertEqual(self.ask(time), "2 ")
        self.assertTrue(self.ask("12:00", found=clocks.DRILL).startswith("rule TEST-CLOCK: the query found no"))


if __name__ == "__main__":
    unittest.main()
