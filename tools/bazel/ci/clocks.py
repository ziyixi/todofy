"""Runs tests as if it were another time (rule TEST-CLOCK).

    python3 tools/bazel/ci/clocks.py 23:58+45d services                          # one family of tests
    python3 tools/bazel/ci/clocks.py 23:58+45d //watch/worker/test:unit_test     # or one unit or page test alone

A test that passes at some hours only, or until a day that its data names, otherwise fails first on a change that has
nothing to do with it, or on main. The weekly run of account-drill.yml therefore runs every test that can read a clock
at the times its matrix lists, UTC, some of them 45 days ahead. Its families, found through the target graph:

- `services`: the fault tests of every Worker, and the rebuild drill. SERVICE_TEST_TIME
  (tools/service-kit/testing/src/time-of-day.ts) moves the clocks of a test and of its Workers.
- `python`, `node`, `workerd`, `browser`: the unit and page tests, as CI's groups divide them. clock.c, loaded into
  every process of a test, moves the clock of Python, Node, workerd and the browsers. It needs Linux and a C compiler.

A Go program asks the kernel for the time, so nothing moves its clock here: the Go tests are left out, and the fault
tests of the programs on the VPS. So are lint, types, CPU bounds and containers, which read no clock or bring their own.

Every target runs, also after one failed. The caches are those of CI's groups (run.py); nothing is saved.
"""

import argparse
import re
import subprocess
import tempfile
from collections.abc import Sequence
from pathlib import Path

from run import command

CLOCK = Path(__file__).with_name("clock.c")
DRILL = "//tools/rebuild-drill:drill"


def tagged(*tags: str) -> str:
    return rf"attr(tags, '\b({'|'.join(tags)})\b', tests(//...))"


# tools/service-kit/defs.bzl: `service_test` has the tag, and a Worker's reads its `worker_service` itself.
SERVICES = f"{tagged('service')} intersect rdeps(//..., kind('_worker_service rule', //...), 1) union {DRILL}"
UNITS = (
    f"kind('(py|js)_test rule', tests(//...))"
    f" except {tagged('service', 'lint', 'typecheck', 'format', 'cpu', 'container', 'manual', 'real-clock')}"
    f" except filter('[_:]types(_test)?$', tests(//...)) except {DRILL}"
)
FAMILIES = {
    "python": f"kind('py_test rule', {UNITS}) except {tagged('workerd', 'browser')}",
    "node": f"kind('js_test rule', {UNITS}) except {tagged('workerd', 'browser')}",
    "workerd": f"({UNITS}) intersect {tagged('workerd')} except {tagged('browser')}",
    "browser": f"({UNITS}) intersect {tagged('browser')}",
}
TIME = re.compile(r"(?:[01]\d|2[0-3]):[0-5]\d(?:\+\d{1,3}d)?")


def time(value: str) -> str:
    if not TIME.fullmatch(value):
        raise argparse.ArgumentTypeError("a time in UTC and days ahead, as 23:58 or 23:58+45d")
    return value


def moved_clock(time: str, cache: Path) -> list[str]:
    """Bazel's flags that load clock.c, compiled for this machine, into every process of a test."""
    cache.mkdir(parents=True, exist_ok=True)
    library = cache / "clock.so"
    subprocess.run(["cc", "-shared", "-fPIC", "-O2", "-o", library, CLOCK, "-ldl"], check=True)
    return [f"--test_env=LD_PRELOAD={library}", f"--test_env=CLOCK_TIME={time}"]


def main(argv: Sequence[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        description=__doc__.split("\n\n")[0], formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--bazel", default="bazel")
    parser.add_argument("time", type=time)
    parser.add_argument("tests", help=f"services, {', '.join(FAMILIES)} or a Bazel label")
    args = parser.parse_args(argv)
    cache = Path.home() / ".cache/personal-cloud-bazel"
    services = args.tests == "services"
    chosen = SERVICES if services else FAMILIES.get(args.tests, args.tests)
    query = [args.bazel, "query", f"--repository_cache={cache / 'repository'}", chosen]
    targets = subprocess.run(query, stdout=subprocess.PIPE, text=True, check=True).stdout.split()
    if not set(targets) - {DRILL} or (services and DRILL not in targets):
        raise SystemExit(f"rule TEST-CLOCK: the query found no test of the family {args.tests}, only {targets}")
    moved = [f"--test_env=SERVICE_TEST_TIME={args.time}"] if services else moved_clock(args.time, cache)
    with tempfile.TemporaryDirectory(prefix="bazel-targets-") as temporary:
        patterns = Path(temporary) / "targets.txt"
        patterns.write_text("\n".join(targets) + "\n", encoding="utf-8")
        group = "workerd" if services else args.tests
        test = [*command(args.bazel, group, str(patterns), cache, keep_going=True), *moved]
        status = subprocess.run(test, check=False).returncode
    if status != 0:
        alone = f"bazel test {moved[0]}" if services else f"python3 tools/bazel/ci/clocks.py {args.time}"
        print(
            f"::error::rule TEST-CLOCK: what failed above fails when it is {args.time} (UTC). Run it alone with "
            f"`{alone} <target>`, and give it dates that follow the clock "
            "(docs/service-kit.md, 'Any time of the day')."
        )
        raise SystemExit(status)


if __name__ == "__main__":
    main()
