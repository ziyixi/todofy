"""Run the repository's test_*.py suite, or some of its modules, on declared sources.

BUILD.bazel splits the modules by what they read: audit_test runs those that read the whole repository, ci_test those
that read only the workflows, actions and tools (its CI_TESTS), python_types_test the type check. `--only` and
`--except` take the same module names, so each module runs in exactly one target and a new one joins audit_test.

`--partial` says that the manifest holds a part of the repository. A case that surveys the repository would pass there
on whatever is missing, so it fails instead: listing the root or a directory that is not staged raises, and there is
no Git index to read.

Bazel runs the suite as shards (`shard_count` in BUILD.bazel) on one runner's cores. Each shard stages the
sources and runs its part of the cases: every class's cases in name order, dealt across the shards from an offset
the class name fixes, so the suite's slow classes and its many small ones spread evenly and a class keeps its
cases' relative order.
"""

import argparse
import json
import os
import sys
import unittest
import zlib
from collections.abc import Iterator
from pathlib import Path

from audit_workspace import stage


def cases(suite: unittest.TestSuite) -> Iterator[unittest.TestCase]:
    for test in suite:
        if isinstance(test, unittest.TestSuite):
            yield from cases(test)
        else:
            yield test


def shard(suite: unittest.TestSuite, index: int, total: int) -> unittest.TestSuite:
    """This shard's cases, sorted by id so each class's set-up runs once per shard."""
    selected = []
    seen: dict[str, int] = {}
    for case in sorted(cases(suite), key=lambda case: case.id()):
        owner = case.id().rsplit(".", 1)[0]
        position = seen.get(owner, zlib.crc32(owner.encode()))
        seen[owner] = position + 1
        if position % total == index:
            selected.append(case)
    return unittest.TestSuite(selected)


def refuse_surveys(root: Path) -> None:
    """Raise when a case lists the staged root or a directory the manifest left out."""

    def hook(event: str, args: tuple[object, ...]) -> None:
        if event in ("os.scandir", "os.listdir") and isinstance(args[0], str | os.PathLike):
            path = Path(os.path.abspath(args[0]))
            if path == root or (path.is_relative_to(root) and not path.is_dir()):
                raise AssertionError(
                    f"{path.relative_to(root)}: not in this target's manifest; run the case in audit_test"
                )

    # An import lists each folder of sys.path once.
    sys.path[:] = [path for path in sys.path if Path(path) != root]
    sys.addaudithook(hook)


def discover(folder: Path, only: list[str], skipped: list[str]) -> unittest.TestSuite:
    """The folder's test modules: those named in `only`, or all but `skipped`."""
    modules = {path.stem for path in folder.glob("test_*.py")}
    if unknown := {*only, *skipped} - modules:
        raise SystemExit(f"No such test module: {', '.join(sorted(unknown))}")
    selected = set(only) or modules - set(skipped)
    return unittest.defaultTestLoader.loadTestsFromNames(sorted(selected))


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("manifest", type=Path)
parser.add_argument("--partial", action="store_true")
modules_to_run = parser.add_mutually_exclusive_group()
modules_to_run.add_argument("--only", nargs="+", default=[], metavar="MODULE")
modules_to_run.add_argument("--except", nargs="+", default=[], metavar="MODULE", dest="skipped")
arguments = parser.parse_args()
# Markdown is checked by docs_test (docs_audit.py) from //:repository_doc_files. A document in this manifest
# would make every documentation edit reselect the whole-repository audits again.
markdown = [path for path in json.loads(arguments.manifest.read_text()) if path.lower().endswith(".md")]
if markdown:
    raise SystemExit(
        f"Markdown must not enter the repository audit manifest ({len(markdown)} files, first {markdown[0]}); "
        "it belongs to doc_audit_files"
    )
root = stage(str(arguments.manifest), git_index=not arguments.partial)
if arguments.partial:
    refuse_surveys(root)
suite = discover(root / ".github/scripts", arguments.only, arguments.skipped)
if not suite.countTestCases():
    raise SystemExit("The declared repository audit suite contains no tests")
total = int(os.environ.get("TEST_TOTAL_SHARDS", "1"))
if total > 1:
    # Touching the status file tells Bazel this runner honours its shard index.
    Path(os.environ["TEST_SHARD_STATUS_FILE"]).touch()
    suite = shard(suite, int(os.environ["TEST_SHARD_INDEX"]), total)
    # Child processes the cases start (Python runners among them) must not see this shard's variables.
    for name in ("TEST_TOTAL_SHARDS", "TEST_SHARD_INDEX", "TEST_SHARD_STATUS_FILE"):
        os.environ.pop(name, None)
result = unittest.TextTestRunner(verbosity=1).run(suite)
raise SystemExit(not result.wasSuccessful())
