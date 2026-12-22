"""Every Python file passes Ruff: python3 -m unittest discover -s .github/scripts

This is rule PY-STYLE of tools/rules/rules.toml (what it means, its ledger, how to fix a failure).

One style. tools/config/ruff.toml is the shared configuration: every other ruff configuration extends it (newsletter
keeps its own, stricter one), and one in a pyproject.toml with requires-python sets target-version itself (Ruff would
take requires-python over the shared target and write syntax an older interpreter refuses).

The size and complexity limits (C901, PLR0915, PLR0917) are rule SIZE.

Formatting. `ruff format` leaves every tracked Python file unchanged: run `ruff format <files>` (or `ruff format .`).

Ratchet. Findings that predate a rule are frozen in python_lint_baseline.json, counted per file and rule: a count that
rises fails, one that falls passes and says so; `python3 .github/scripts/test_python_lint.py --write-baseline` records
the counts that fell after a fix (it only lowers: a count never rises and a new file or rule never joins).
`--write-baseline --all` freezes every current finding, only when a rule is first turned on, never to let new code
through.

Ruff comes from the RUFF environment variable (Bazel's locked binary in audit_test) or PATH; without either the test is
skipped. Standard library only.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import tomllib
import unittest
from collections import Counter
from pathlib import Path, PurePosixPath

REPO = Path(__file__).absolute().parents[2]
BASELINE = Path(__file__).with_name("python_lint_baseline.json")
SHARED = PurePosixPath("tools/config/ruff.toml")
# Configurations that keep their own rules (they need not extend the shared one).
OWN_STYLE = {PurePosixPath("newsletter/pyproject.toml")}
CONFIG_NAMES = ("pyproject.toml", "ruff.toml", ".ruff.toml")
# Settings with which an extending configuration would drop shared rules (adding rules with extend-select is fine).
NARROWING = ("select", "ignore", "extend-ignore")


def ruff() -> str | None:
    found = os.environ.get("RUFF")
    if found and not Path(found).is_absolute() and "TEST_SRCDIR" in os.environ:
        # A Bazel rootpath, relative to the runfiles' workspace (the audit has moved to its staged copy since).
        found = str(Path(os.environ["TEST_SRCDIR"]) / os.environ["TEST_WORKSPACE"] / found)
    found = found or shutil.which("ruff")
    return str(Path(found).absolute()) if found else None


def tracked(*patterns: str, root: Path = REPO) -> list[PurePosixPath]:
    out = subprocess.run(
        ["git", "-C", str(root), "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", *patterns],
        check=True,
        capture_output=True,
    ).stdout.decode()
    return sorted(PurePosixPath(name) for name in out.split("\0") if name and (root / name).is_file())


def python_files(root: Path = REPO) -> list[PurePosixPath]:
    return tracked("*.py", root=root)


def ruff_configs(root: Path = REPO) -> dict[PurePosixPath, dict]:
    """Every ruff configuration: ruff.toml files and pyproject.toml files with a [tool.ruff] table."""
    out = {}
    for path in tracked(*(f"*{name}" for name in CONFIG_NAMES), root=root):
        if path.name not in CONFIG_NAMES:
            continue
        data = tomllib.loads((root / path).read_text(encoding="utf-8"))
        if path.name == "pyproject.toml":
            if "ruff" not in data.get("tool", {}):
                continue
            out[path] = {
                "ruff": data["tool"]["ruff"],
                "requires-python": data.get("project", {}).get("requires-python"),
            }
        else:
            out[path] = {"ruff": data, "requires-python": None}
    return out


def config_problems(configs: dict[PurePosixPath, dict], shared: PurePosixPath = SHARED) -> list[str]:
    """What breaks the one style; the private checkout passes its copy of the shared configuration as `shared`."""
    problems = []
    for path, config in sorted(configs.items()):
        if path == shared or path in OWN_STYLE:
            continue
        extend = config["ruff"].get("extend")
        target = PurePosixPath(os.path.normpath(path.parent / extend)) if isinstance(extend, str) else None
        if target != shared:
            problems.append(f"{path} does not extend {shared}")
        if config["requires-python"] is not None and "target-version" not in config["ruff"]:
            problems.append(f"{path} has requires-python but no target-version (Ruff would take requires-python)")
        lint = config["ruff"].get("lint", {})
        narrowed = sorted(key for key in NARROWING if key in config["ruff"] or key in lint)
        if narrowed:
            problems.append(
                f"{path} sets {', '.join(narrowed)}: the shared rules hold everywhere (silence one finding with a "
                "`# noqa: <code>` that says why, or per-file-ignores for generated or test-only patterns)"
            )
    return problems


def findings(executable: str, files: list[PurePosixPath], root: Path = REPO) -> Counter[tuple[str, str]]:
    """Ruff's findings per (file, rule), each file under its nearest configuration."""
    result = subprocess.run(
        [
            executable,
            "check",
            "--no-cache",
            "--force-exclude",
            "--exit-zero",
            "--output-format",
            "json",
            *map(str, files),
        ],
        cwd=root,
        check=True,
        capture_output=True,
        text=True,
    )
    counts: Counter[tuple[str, str]] = Counter()
    for row in json.loads(result.stdout):
        path = Path(row["filename"]).resolve().relative_to(root.resolve()).as_posix()
        counts[(path, row["code"] or "syntax-error")] += 1
    return counts


def unformatted(executable: str, files: list[PurePosixPath], root: Path = REPO) -> list[str]:
    result = subprocess.run(
        [executable, "format", "--no-cache", "--force-exclude", "--check", "--output-format", "json", *map(str, files)],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode not in (0, 1):
        raise RuntimeError(f"ruff format failed: {result.stderr.strip()}")
    rows = json.loads(result.stdout or "[]")
    if result.returncode == 1 and not rows:
        raise RuntimeError("ruff format --check failed without naming a file")
    return sorted({Path(row["filename"]).resolve().relative_to(root.resolve()).as_posix() for row in rows})


def read_baseline() -> Counter[tuple[str, str]]:
    data = json.loads(BASELINE.read_text(encoding="utf-8"))
    return Counter({(path, code): count for path, rules in data.items() for code, count in rules.items()})


def pruned(counts: Counter[tuple[str, str]], baseline: Counter[tuple[str, str]]) -> Counter[tuple[str, str]]:
    """The baseline with every count lowered to today's: nothing rises and nothing new joins."""
    return Counter({key: min(count, counts[key]) for key, count in baseline.items() if counts[key] > 0})


def write_baseline(counts: Counter[tuple[str, str]]) -> None:
    data: dict[str, dict[str, int]] = {}
    for (path, code), count in sorted(counts.items()):
        data.setdefault(path, {})[code] = count
    BASELINE.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8")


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


class PythonLintTest(unittest.TestCase):
    def setUp(self):
        self.ruff = ruff()
        if self.ruff is None:
            self.skipTest("no ruff (set RUFF or put it on PATH)")

    def test_every_configuration_extends_the_shared_one(self):
        self.assertFalse(config_problems(ruff_configs()), "\n".join(config_problems(ruff_configs())))

    def test_every_python_file_is_formatted(self):
        files = unformatted(self.ruff, python_files())
        self.assertFalse(files, "ruff format would change these files; run `ruff format` on them: " + " ".join(files))

    def test_no_finding_count_rises(self):
        up, down = risen(findings(self.ruff, python_files()), read_baseline())
        if down:
            print(
                "\npython lint: counts fell, record them with "
                "`python3 .github/scripts/test_python_lint.py --write-baseline`: " + "; ".join(down),
                file=sys.stderr,
            )
        self.assertFalse(up, "new Ruff findings (fix them; the baseline only freezes old code): " + "; ".join(up))

    def test_the_format_command_leaves_excluded_files_alone(self):
        spec = importlib.util.spec_from_file_location("format_command", REPO / "tools" / "format.py")
        command = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(command)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "ruff.toml").write_text('[format]\nexclude = ["frozen/*.py"]\n', encoding="utf-8")
            (root / "frozen").mkdir()
            files = ["frozen/kept.py", "changed.py"]
            for name in files:
                (root / name).write_text("x = [1,2]\n", encoding="utf-8")
            command.run_ruff(Path(self.ruff), root, files, check=False)
            self.assertEqual(
                [(root / name).read_text(encoding="utf-8") for name in files], ["x = [1,2]\n", "x = [1, 2]\n"]
            )


class RatchetLogicTest(unittest.TestCase):
    def test_only_a_rise_fails(self):
        baseline = Counter({("a.py", "E501"): 2, ("b.py", "B905"): 1})
        up, down = risen(Counter({("a.py", "E501"): 1, ("c.py", "F401"): 1}), baseline)
        self.assertEqual(up, ["c.py F401: 0 -> 1"])
        self.assertEqual(down, ["a.py E501: 2 -> 1", "b.py B905: 1 -> 0"])

    def test_pruning_only_lowers(self):
        baseline = Counter({("a.py", "E501"): 2, ("b.py", "B905"): 1, ("d.py", "C901"): 1})
        today = Counter({("a.py", "E501"): 1, ("c.py", "F401"): 1, ("d.py", "C901"): 3})
        self.assertEqual(pruned(today, baseline), Counter({("a.py", "E501"): 1, ("d.py", "C901"): 1}))

    def test_a_configuration_must_extend_the_shared_one_and_pin_its_target(self):
        configs = {
            PurePosixPath("tools/config/ruff.toml"): {"ruff": {"line-length": 120}, "requires-python": None},
            PurePosixPath("app/pyproject.toml"): {
                "ruff": {"extend": "../tools/config/ruff.toml"},
                "requires-python": ">=3.14",
            },
            PurePosixPath("lib/ruff.toml"): {"ruff": {"line-length": 88}, "requires-python": None},
            PurePosixPath("loose/ruff.toml"): {
                "ruff": {"extend": "../tools/config/ruff.toml", "lint": {"ignore": ["BLE001"], "extend-select": ["D"]}},
                "requires-python": None,
            },
            PurePosixPath("newsletter/pyproject.toml"): {"ruff": {"line-length": 80}, "requires-python": ">=3.14"},
        }
        self.assertEqual(
            config_problems(configs),
            [
                "app/pyproject.toml has requires-python but no target-version (Ruff would take requires-python)",
                "lib/ruff.toml does not extend tools/config/ruff.toml",
                (
                    "loose/ruff.toml sets ignore: the shared rules hold everywhere (silence one finding with a "
                    "`# noqa: <code>` that says why, or per-file-ignores for generated or test-only patterns)"
                ),
            ],
        )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument(
        "--write-baseline", action="store_true", help="lower the frozen counts to today's (never raise or add one)"
    )
    parser.add_argument(
        "--all", action="store_true", help="with --write-baseline: freeze every current finding (a new rule only)"
    )
    args = parser.parse_args()
    if args.all and not args.write_baseline:
        parser.error("--all goes with --write-baseline")
    executable = ruff()
    if executable is None:
        raise SystemExit("no ruff (set RUFF or put it on PATH)")
    counts = findings(executable, python_files())
    if args.write_baseline:
        write_baseline(counts if args.all else pruned(counts, read_baseline()))
    print(
        f"Ruff findings: {sum(counts.values())} in {len({path for path, _ in counts})} files "
        f"(baseline {sum(read_baseline().values())})"
    )


if __name__ == "__main__":
    main()
