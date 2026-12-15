"""Run the declared unittest module, including files without a main guard.

A target with `shard_count` runs a share of the module's cases in each Bazel shard: the cases are sorted by id and each
class's cases are dealt to consecutive shards from a position its name fixes, as the repository audit's runner deals
its own (.github/scripts/bazel_test.py), so a class's slow cases land in different shards.
"""

import importlib
import os
import shutil
import sys
import unittest
import zlib
from collections.abc import Iterator
from pathlib import Path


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


if __name__ == "__main__":
    if binaries := os.environ.get("BAZEL_TEST_BIN"):
        os.environ["PATH"] = str(Path(binaries).absolute()) + os.pathsep + os.environ.get("PATH", os.defpath)
    if os.environ.get("BAZEL_COPY_WORKSPACE") == "1":
        workspace = Path(os.environ["TEST_SRCDIR"]) / os.environ["TEST_WORKSPACE"]
        copied = Path(os.environ["TEST_TMPDIR"]).resolve() / "workspace"
        # Keep strict configuration loaders' regular-file requirement intact.
        shutil.copytree(workspace, copied, ignore=shutil.ignore_patterns("*.venv"))
        sys.path[:] = [
            str(copied / Path(path).relative_to(workspace)) if Path(path).is_relative_to(workspace) else path
            for path in sys.path
        ]
        os.environ["PYTHONPATH"] = os.pathsep.join(sys.path)
        os.chdir(copied)
    module = importlib.import_module(sys.argv[1])
    suite = unittest.defaultTestLoader.loadTestsFromModule(module)
    if not suite.countTestCases():
        raise SystemExit("The declared unittest module contains no tests")
    total = int(os.environ.get("TEST_TOTAL_SHARDS", "1"))
    if total > 1:
        # Touching the status file tells Bazel this runner honours its shard index.
        Path(os.environ["TEST_SHARD_STATUS_FILE"]).touch()
        suite = shard(suite, int(os.environ["TEST_SHARD_INDEX"]), total)
        if not suite.countTestCases():
            raise SystemExit(f"Shard {os.environ['TEST_SHARD_INDEX']} of {total} has no cases: lower shard_count")
        # Child processes the cases start must not see this shard's variables.
        for name in ("TEST_TOTAL_SHARDS", "TEST_SHARD_INDEX", "TEST_SHARD_STATUS_FILE"):
            os.environ.pop(name, None)
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    raise SystemExit(not result.wasSuccessful())
