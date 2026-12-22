"""Every Python file passes the shared type check: python3 -m unittest discover -s .github/scripts

This is rule PY-TYPES of tools/rules/rules.toml (what it means, its ledger, how to fix a failure).

mypy with tools/config/mypy.ini checks every tracked Python file outside Newsletter (its own mypy_test is stricter)
and the private checkout: every function carries annotations (except in test_*.py and conftest.py, whose test
functions may stay bare), and an annotated function's body is type-checked. Third-party packages are left out
(--no-site-packages: their imports are Any), so the check gives the same answer on every machine.

Each file is checked from its import root: the nearest directory above it without an __init__.py. Files of one root are
checked together, with the other roots of the same top-level directory on MYPYPATH (an app's tests import its source),
so module names never collide across apps.

Ratchet. Findings that predate the check are frozen in python_types_baseline.json, counted per file and error code: a
count that rises fails, one that falls passes and says so; `python3 .github/scripts/test_python_types.py
--write-baseline` records the counts that fell after a fix (it only lowers: a count never rises and a new file or code
never joins).

mypy is the version pinned in the root pyproject.toml (Bazel's @python_deps//mypy in
python_types_test); with another version
or none the test is skipped outside Bazel and fails under it.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import tomllib
import unittest
from collections import Counter, defaultdict
from pathlib import Path, PurePosixPath
from types import ModuleType

REPO = Path(__file__).absolute().parents[2]
BASELINE = Path(__file__).with_name("python_types_baseline.json")
CONFIG = PurePosixPath("tools/config/mypy.ini")
# Newsletter keeps its own stricter configuration and mypy_test; private/ is another repository.
SKIP = ("newsletter/", "private/", "website/")
FINDING = re.compile(r"^(?P<path>[^:]+):\d+(?::\d+)?: error: .*\[(?P<code>[a-z-]+)\]$")


def pinned_mypy(pyproject_path: Path = REPO / "pyproject.toml") -> str:
    pyproject = tomllib.loads(pyproject_path.read_text(encoding="utf-8"))
    (pin,) = [pin for pin in pyproject["tool"]["uv"]["constraint-dependencies"] if pin.startswith("mypy==")]
    return pin.split("==", 1)[1]


def mypy_api(pyproject_path: Path = REPO / "pyproject.toml") -> ModuleType | None:
    """mypy.api, when the pinned mypy is importable."""
    try:
        from mypy import api, version
    except ImportError:
        return None
    return api if version.__version__ == pinned_mypy(pyproject_path) else None


def tracked(root: Path = REPO) -> list[PurePosixPath]:
    out = subprocess.run(
        ["git", "-C", str(root), "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "*.py"],
        check=True,
        capture_output=True,
    ).stdout.decode()
    return sorted(
        PurePosixPath(name)
        for name in out.split("\0")
        if name and not name.startswith(SKIP) and (root / name).is_file()
    )


def test_module(path: str) -> bool:
    """unittest and pytest modules, whose test functions may stay unannotated."""
    name = PurePosixPath(path).name
    return name.startswith("test_") or name == "conftest.py"


def import_root(path: PurePosixPath, root: Path = REPO) -> PurePosixPath:
    """The nearest directory above the file that is not a package (has no __init__.py)."""
    directory = path.parent
    while (root / directory / "__init__.py").is_file():
        directory = directory.parent
    return directory


def groups(files: list[PurePosixPath], root: Path = REPO) -> dict[PurePosixPath, tuple[list[PurePosixPath], list[str]]]:
    """Per import root: its files, and its MYPYPATH (itself first, then the other roots of its top-level directory
    that are neither its ancestors nor its descendants, which would name its files a second way)."""
    by_root: dict[PurePosixPath, list[PurePosixPath]] = defaultdict(list)
    for path in files:
        by_root[import_root(path, root)].append(path)
    projects: dict[str, list[PurePosixPath]] = defaultdict(list)
    for directory in by_root:
        projects[directory.parts[0] if directory.parts else "."].append(directory)
    out = {}
    for directory, members in sorted(by_root.items()):
        peers = [
            other
            for other in sorted(projects[directory.parts[0] if directory.parts else "."])
            if other != directory and directory not in other.parents and other not in directory.parents
        ]
        out[directory] = (members, [str(directory), *map(str, peers)])
    return out


def findings(
    api: ModuleType,
    files: list[PurePosixPath],
    root: Path = REPO,
    *,
    config: Path | PurePosixPath = CONFIG,
) -> Counter[tuple[str, str]]:
    counts: Counter[tuple[str, str]] = Counter()
    previous = os.environ.get("MYPYPATH")
    here = Path.cwd()
    config_file = str(config)
    with tempfile.TemporaryDirectory(prefix="mypy-cache-") as cache:
        os.chdir(root)
        try:
            for members, path in groups(files, root).values():
                os.environ["MYPYPATH"] = os.pathsep.join(path)
                stdout, stderr, status = api.run(
                    ["--config-file", config_file, "--cache-dir", cache, "--no-site-packages", *map(str, members)]
                )
                if status not in (0, 1) or (status == 1 and not stdout):
                    raise RuntimeError(f"mypy failed on {path[0]}: {stderr.strip() or stdout.strip()}")
                for line in stdout.splitlines():
                    match = FINDING.match(line)
                    if match and not (match["code"] == "no-untyped-def" and test_module(match["path"])):
                        counts[(match["path"], match["code"])] += 1
                    elif not match and ": error:" in line:
                        raise RuntimeError(f"mypy could not check {path[0]}: {line}")
        finally:
            os.chdir(here)
            if previous is None:
                os.environ.pop("MYPYPATH", None)
            else:
                os.environ["MYPYPATH"] = previous
    return counts


def read_baseline(path: Path = BASELINE) -> Counter[tuple[str, str]]:
    data = json.loads(path.read_text(encoding="utf-8"))
    return Counter({(file_path, code): count for file_path, codes in data.items() for code, count in codes.items()})


def pruned(counts: Counter[tuple[str, str]], baseline: Counter[tuple[str, str]]) -> Counter[tuple[str, str]]:
    """The baseline with every count lowered to today's: nothing rises and nothing new joins."""
    return Counter({key: min(count, counts[key]) for key, count in baseline.items() if counts[key] > 0})


def write_baseline(counts: Counter[tuple[str, str]], path: Path = BASELINE) -> None:
    """Write `counts` as the ledger at `path`, as given (main prunes first; the private checkout's CLI reuses this)."""
    data: dict[str, dict[str, int]] = {}
    for (file_path, code), count in sorted(counts.items()):
        data.setdefault(file_path, {})[code] = count
    path.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def risen(counts: Counter[tuple[str, str]], baseline: Counter[tuple[str, str]]) -> tuple[list[str], list[str]]:
    """Counts above the baseline (fail) and below it (pass, say so)."""
    up = [
        f"{path} {code}: {baseline[(path, code)]} -> {count}"
        for (path, code), count in sorted(counts.items())
        if count > baseline[(path, code)]
    ]
    down = [
        f"{path} {code}: {count} -> {counts[(path, code)]}"
        for (path, code), count in sorted(baseline.items())
        if counts[(path, code)] < count
    ]
    return up, down


class PythonTypesTest(unittest.TestCase):
    def test_no_finding_count_rises(self) -> None:
        api = mypy_api()
        if api is None:
            if "TEST_SRCDIR" in os.environ:
                self.fail(f"mypy {pinned_mypy()} is not importable under Bazel: python_types_test must depend on it")
            self.skipTest(f"no mypy {pinned_mypy()}")
        up, down = risen(findings(api, tracked()), read_baseline())
        if down:
            print(
                "\npython types: counts fell, record them with "
                "`python3 .github/scripts/test_python_types.py --write-baseline`: " + "; ".join(down[:20]),
                file=sys.stderr,
            )
        self.assertFalse(
            up,
            "new mypy findings (annotate the function, fix the type; the baseline only freezes old code): "
            + "; ".join(up),
        )


class GroupingTest(unittest.TestCase):
    def test_files_are_checked_from_their_import_root(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ("app/src/pkg/__init__.py", "app/src/pkg/sub/__init__.py", "app/tests/__init__.py"):
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text("")
            files = [
                PurePosixPath("app/src/pkg/sub/mod.py"),
                PurePosixPath("app/tests/test_mod.py"),
                PurePosixPath("app/tool.py"),
                PurePosixPath("other/script.py"),
            ]
            # app/src and app are an ancestor pair, so neither puts the other on its MYPYPATH (each file would get a
            # second module name); sibling roots of one top-level directory would.
            self.assertEqual(
                groups([*files, PurePosixPath("app/scripts/run.py")], root),
                {
                    PurePosixPath("app"): (
                        [PurePosixPath("app/tests/test_mod.py"), PurePosixPath("app/tool.py")],
                        ["app"],
                    ),
                    PurePosixPath("app/scripts"): ([PurePosixPath("app/scripts/run.py")], ["app/scripts", "app/src"]),
                    PurePosixPath("app/src"): ([PurePosixPath("app/src/pkg/sub/mod.py")], ["app/src", "app/scripts"]),
                    PurePosixPath("other"): ([PurePosixPath("other/script.py")], ["other"]),
                },
            )
            self.assertEqual(import_root(PurePosixPath("app/src/pkg/sub/mod.py"), root), PurePosixPath("app/src"))
            self.assertEqual(import_root(PurePosixPath("app/tests/test_mod.py"), root), PurePosixPath("app"))
            self.assertEqual(import_root(PurePosixPath("other/script.py"), root), PurePosixPath("other"))

    def test_only_a_rise_fails(self) -> None:
        baseline = Counter({("a.py", "no-untyped-def"): 2, ("b.py", "arg-type"): 1})
        up, down = risen(Counter({("a.py", "no-untyped-def"): 1, ("c.py", "attr-defined"): 1}), baseline)
        self.assertEqual(up, ["c.py attr-defined: 0 -> 1"])
        self.assertEqual(down, ["a.py no-untyped-def: 2 -> 1", "b.py arg-type: 1 -> 0"])

    def test_pruning_only_lowers(self) -> None:
        baseline = Counter({("a.py", "no-untyped-def"): 2, ("b.py", "arg-type"): 1, ("d.py", "union-attr"): 1})
        today = Counter({("a.py", "no-untyped-def"): 1, ("c.py", "attr-defined"): 1, ("d.py", "union-attr"): 2})
        self.assertEqual(pruned(today, baseline), Counter({("a.py", "no-untyped-def"): 1, ("d.py", "union-attr"): 1}))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument(
        "--write-baseline", action="store_true", help="lower the frozen counts to today's (never raise or add one)"
    )
    args = parser.parse_args()
    api = mypy_api()
    if api is None:
        raise SystemExit(f"no mypy {pinned_mypy()} (pip install mypy=={pinned_mypy()})")
    counts = findings(api, tracked())
    if args.write_baseline:
        write_baseline(pruned(counts, read_baseline()))
    print(f"mypy findings: {sum(counts.values())} in {len({path for path, _ in counts})} files")


if __name__ == "__main__":
    main()
