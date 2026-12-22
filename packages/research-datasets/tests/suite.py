"""Several test modules in one process, named by the target's arguments (BUILD.bazel).

The modules of one target test the same library, so a change reruns them all anyway, and importing pandas and pyarrow
takes longer than most of their cases. `unittest_test` runs a single module; this one loads the others in its place.
"""

import sys
import unittest


def load_tests(loader: unittest.TestLoader, _tests: unittest.TestSuite, _pattern: str | None) -> unittest.TestSuite:
    return loader.loadTestsFromNames(sys.argv[2:])
