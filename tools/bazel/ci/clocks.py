"""Runs the tests that start whole services as if it were another time (rule TEST-CLOCK).

    python3 tools/bazel/ci/clocks.py 23:58+45d

A test that passes at some hours only, or until a day that its data names, otherwise fails first on a change that has
nothing to do with it, or on main. The weekly run of account-drill.yml therefore runs these at the times its matrix
lists, UTC, some of them 45 days ahead: the fault tests of every Worker, found through their target graph, and the
rebuild drill. SERVICE_TEST_TIME (tools/service-kit/testing/src/time-of-day.ts) moves the clocks of a test and of its
Workers; a VPS program reads the machine's own, so its fault tests would only run once more.

Every target runs, also after one failed. The caches are those of CI's groups (run.py); nothing is saved.
"""

import argparse
import re
import subprocess
import tempfile
from collections.abc import Sequence
from pathlib import Path

from run import command

DRILL = "//tools/rebuild-drill:drill"
# tools/service-kit/defs.bzl: `service_test` has the tag, and a Worker's reads its `worker_service` itself.
CLOCKED = (
    r"attr(tags, '\bservice\b', tests(//...)) intersect rdeps(//..., kind('_worker_service rule', //...), 1)"
    f" union {DRILL}"
)
TIME = re.compile(r"(?:[01]\d|2[0-3]):[0-5]\d(?:\+\d{1,3}d)?")


def time(value: str) -> str:
    if not TIME.fullmatch(value):
        raise argparse.ArgumentTypeError("a time in UTC and days ahead, as 23:58 or 23:58+45d")
    return value


def main(argv: Sequence[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        description=__doc__.split("\n\n")[0], formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--bazel", default="bazel")
    parser.add_argument("time", type=time)
    args = parser.parse_args(argv)
    cache = Path.home() / ".cache/personal-cloud-bazel"
    query = [args.bazel, "query", f"--repository_cache={cache / 'repository'}", CLOCKED]
    targets = subprocess.run(query, stdout=subprocess.PIPE, text=True, check=True).stdout.split()
    if DRILL not in targets or len(targets) < 2:
        raise SystemExit(f"rule TEST-CLOCK: the query found no fault test of a Worker, only {targets}")
    with tempfile.TemporaryDirectory(prefix="bazel-targets-") as temporary:
        patterns = Path(temporary) / "targets.txt"
        patterns.write_text("\n".join(targets) + "\n", encoding="utf-8")
        moved = f"--test_env=SERVICE_TEST_TIME={args.time}"
        test = [*command(args.bazel, "workerd", str(patterns), cache, keep_going=True), moved]
        status = subprocess.run(test, check=False).returncode
    if status != 0:
        print(
            f"::error::rule TEST-CLOCK: what failed above fails when it is {args.time} (UTC). Run it alone with "
            f"`bazel test {moved} <target>`, and give it dates that follow the clock "
            "(docs/service-kit.md, 'Any time of the day')."
        )
        raise SystemExit(status)


if __name__ == "__main__":
    main()
