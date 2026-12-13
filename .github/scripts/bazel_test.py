"""Run the existing repository audit suite on declared sources.

Bazel runs the suite as shards (`shard_count` in BUILD.bazel) on one runner's cores. Each shard stages the
sources and runs its part of the cases: every class's cases in name order, dealt across the shards from an offset
the class name fixes, so the suite's slow classes and its many small ones spread evenly and a class keeps its
cases' relative order.
"""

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


# Markdown is checked by docs_test (docs_audit.py) from //:repository_doc_files. A document in this manifest
# would make every documentation edit reselect the whole-repository audits again.
markdown = [path for path in json.loads(Path(sys.argv[1]).read_text()) if path.lower().endswith(".md")]
if markdown:
    raise SystemExit(
        f"Markdown must not enter the repository audit manifest ({len(markdown)} files, first {markdown[0]}); "
        "it belongs to doc_audit_files"
    )
root = stage(sys.argv[1], git_index=True)
suite = unittest.defaultTestLoader.discover(str(root / ".github/scripts"))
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
