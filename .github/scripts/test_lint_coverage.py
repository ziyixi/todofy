"""Every TypeScript and JavaScript file is linted: python3 -m unittest discover -s .github/scripts

This is rule LINT-COVERAGE of tools/rules/rules.toml (what it means, its ledger, how to fix a failure).

A file is linted when an `eslint.config.js` (or `.mjs`) sits in its directory or in one above it, below the repository
root. That config is one call of a tools/config/eslint.mjs preset, and the package's Bazel lint test runs it
(`worker_package`, `web_package`, `package_lint` or a direct `eslint_test`). Fault tests and the fakes of a plugin have
no config of their own: the macros of tools/service-kit (LINTING_MACRO) lint their files with the kit's.

Ratchet. lint_coverage_baseline.json lists the directories that still hold files outside every config. A file outside
every config in any other directory fails: put the code under an app's or a package's lint, or give its directory an
eslint.config.js that calls a preset (and a lint test that runs it). A listed directory whose files are all linted now
passes and says so; drop it with `python3 .github/scripts/test_lint_coverage.py --write-baseline`, which only drops
(it never lists a new directory). A stale entry does not fail, so two branches that each lint a different directory
merge green.

Single source. An eslint.config.js imports nothing but the preset module, so a plugin or a rule pack reaches an app only
through a preset; and only the root package.json (and the website's, whose Next.js config is its own) installs ESLint,
so every lint runs the same ESLint and plugin versions.

Standard library only.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path, PurePosixPath

REPO = Path(__file__).absolute().parents[2]
BASELINE = Path(__file__).with_name("lint_coverage_baseline.json")
SOURCE_SUFFIXES = {".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"}
CONFIGS = ("eslint.config.js", "eslint.config.mjs")
PRESET = "tools/config/eslint.mjs"
# The website keeps Next.js's own ESLint configuration and installs its own ESLint.
OWN_ESLINT = ("website",)
# A BUILD.bazel with one of these calls lints its directory's files (tools/service-kit/defs.bzl).
LINTING_MACRO = re.compile(r"^(?:service_fakes|service_test|worker_faults)\(", re.MULTILINE)
IMPORT = re.compile(r"""(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]""")
ESLINT_PACKAGE = re.compile(
    r"^(eslint|typescript-eslint|@eslint/.+|@typescript-eslint/.+|eslint-(plugin|config)-.+|"
    r"@[^/]+/eslint-(plugin|config)(-.+)?)$"
)
DEPENDENCY_FIELDS = ("dependencies", "devDependencies", "optionalDependencies", "peerDependencies")


def source_files(root: Path = REPO) -> list[PurePosixPath]:
    """Committed and new (not ignored) TypeScript and JavaScript files; the private submodule is its own repository."""
    out = subprocess.run(
        ["git", "-C", str(root), "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        check=True,
        capture_output=True,
    ).stdout.decode()
    paths = [PurePosixPath(name) for name in out.split("\0") if name]
    return sorted(
        path
        for path in paths
        if path.suffix in SOURCE_SUFFIXES and "node_modules" not in path.parts and (root / path).is_file()
    )


def linted(path: PurePosixPath, root: Path = REPO) -> bool:
    """Whether a config sits in the file's directory or one above it, below the root, or the kit's macros lint it."""
    directory = path.parent
    build = root / directory / "BUILD.bazel"
    if build.is_file() and LINTING_MACRO.search(build.read_text(encoding="utf-8")):
        return True
    while directory != PurePosixPath("."):
        if any((root / directory / name).is_file() for name in CONFIGS):
            return True
        directory = directory.parent
    return False


def own_eslint(path: PurePosixPath) -> bool:
    return path.parts[0] in OWN_ESLINT


def foreign_imports(text: str, config: PurePosixPath) -> list[str]:
    """Modules a config imports besides the preset (resolved against the config's directory)."""
    out = []
    for module in IMPORT.findall(text):
        target = PurePosixPath(*(config.parent / module).parts) if module.startswith(".") else None
        if target is None or _normalize(target) != PurePosixPath(PRESET):
            out.append(module)
    return out


def _normalize(path: PurePosixPath) -> PurePosixPath:
    parts: list[str] = []
    for part in path.parts:
        if part == "..":
            if parts:
                parts.pop()
        elif part != ".":
            parts.append(part)
    return PurePosixPath(*parts)


def eslint_packages(manifest: dict) -> list[str]:
    names: set[str] = set()
    for field in DEPENDENCY_FIELDS:
        names.update(name for name in manifest.get(field) or {} if ESLINT_PACKAGE.match(name))
    return sorted(names)


def tracked(pattern: str, root: Path = REPO) -> list[PurePosixPath]:
    out = subprocess.run(
        ["git", "-C", str(root), "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", pattern],
        check=True,
        capture_output=True,
    ).stdout.decode()
    return sorted(PurePosixPath(name) for name in out.split("\0") if name and "node_modules" not in name)


def unlinted_directories(files: list[PurePosixPath], root: Path = REPO) -> set[str]:
    return {str(path.parent) for path in files if not linted(path, root)}


def read_baseline(path: Path = BASELINE) -> list[str]:
    data = json.loads(path.read_text(encoding="utf-8"))
    unlinted = data.get("unlinted") if set(data) == {"unlinted"} else None
    if (
        not isinstance(unlinted, list)
        or unlinted != sorted(set(unlinted))
        or not all(isinstance(entry, str) for entry in unlinted)
    ):
        raise ValueError(f"{path.name} holds exactly `unlinted`: sorted, distinct directories")
    return unlinted


def write_baseline(directories: set[str], path: Path = BASELINE) -> None:
    """Drop the listed directories that are linted now; a directory the list does not hold never joins it."""
    kept = sorted(directories & set(read_baseline(path)))
    path.write_text(json.dumps({"unlinted": kept}, indent=2) + "\n", encoding="utf-8")


def new_and_gone(directories: set[str], baseline: list[str]) -> tuple[list[str], list[str]]:
    """Unlinted directories the baseline does not list (fail), and listed ones now linted (pass, say so)."""
    return sorted(directories - set(baseline)), sorted(set(baseline) - directories)


class LintCoverageTest(unittest.TestCase):
    def test_no_directory_joins_the_unlinted_list(self):
        new, gone = new_and_gone(unlinted_directories(source_files()), read_baseline())
        if gone:
            print(
                "\nlint coverage: linted now, drop them with "
                "`python3 .github/scripts/test_lint_coverage.py --write-baseline`: " + " ".join(gone),
                file=sys.stderr,
            )
        self.assertFalse(
            new,
            "TypeScript or JavaScript outside every eslint.config.js. Put the code under an app's or a package's lint, "
            "or give the directory an eslint.config.js that calls a tools/config/eslint.mjs preset and a Bazel lint "
            "test that runs it: " + " ".join(new),
        )

    def test_a_config_covers_its_directory_and_every_one_below(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            files = {
                "app/worker/eslint.config.js": "",
                "app/worker/src/index.ts": "",
                "app/worker/src/deep/x.ts": "",
                "app/deploy/release.mjs": "",
                "app/deploy/test/release.test.mjs": "",
                "app/faults/BUILD.bazel": "worker_faults()\n",
                "app/faults/app.fault.test.ts": "",
                "root.mjs": "",
            }
            for name, text in files.items():
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text(text)
            found = unlinted_directories([PurePosixPath(name) for name in files], root)
        self.assertEqual(found, {".", "app/deploy", "app/deploy/test"})

    def test_a_config_imports_only_the_preset(self):
        problems = []
        for name in CONFIGS:
            for config in tracked(f"*{name}"):
                if own_eslint(config) or not (REPO / config).is_file():
                    continue
                foreign = foreign_imports((REPO / config).read_text(encoding="utf-8"), config)
                if foreign:
                    problems.append(f"{config}: {', '.join(foreign)}")
        self.assertFalse(
            problems,
            f"an eslint.config.js imports only {PRESET} (which re-exports tseslint and globals); add a plugin or a "
            "rule to a preset there instead: " + "; ".join(problems),
        )

    def test_only_the_root_installs_eslint(self):
        problems = []
        for manifest in tracked("*package.json"):
            if manifest == PurePosixPath("package.json") or own_eslint(manifest):
                continue
            found = eslint_packages(json.loads((REPO / manifest).read_text(encoding="utf-8")))
            if found:
                problems.append(f"{manifest}: {', '.join(found)}")
        self.assertFalse(
            problems,
            "ESLint and its plugins come from the root package.json (every lint runs the root's ESLint); drop them "
            "from: " + "; ".join(problems),
        )

    def test_import_and_package_checks(self):
        config = PurePosixPath("app/worker/eslint.config.js")
        self.assertEqual(foreign_imports("import { worker } from '../../tools/config/eslint.mjs';", config), [])
        self.assertEqual(
            foreign_imports(
                "import x from 'eslint-plugin-x';\nimport { worker } from '../../tools/config/eslint.mjs';\n"
                "const y = await import('./local.mjs');",
                config,
            ),
            ["eslint-plugin-x", "./local.mjs"],
        )
        self.assertEqual(
            foreign_imports("import { w } from '../tools/config/eslint.mjs';", config), ["../tools/config/eslint.mjs"]
        )
        manifest = {
            "devDependencies": {
                "eslint": "1",
                "@eslint/js": "1",
                "eslint-plugin-react-hooks": "1",
                "@next/eslint-plugin-next": "1",
                "vite": "1",
                "eslint-scope-ish": "1",
            }
        }
        self.assertEqual(
            eslint_packages(manifest), ["@eslint/js", "@next/eslint-plugin-next", "eslint", "eslint-plugin-react-hooks"]
        )

    def test_only_a_new_directory_fails_so_two_linting_branches_merge_green(self):
        # Two branches each lint one listed directory and each drop only their own entry.
        new, gone = new_and_gone({"b", "d"}, ["a", "b", "c"])
        self.assertEqual((new, gone), (["d"], ["a", "c"]))

    def test_write_baseline_only_drops_directories(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / BASELINE.name
            path.write_text(json.dumps({"unlinted": ["a", "b", "c"]}))
            write_baseline({"b", "d"}, path)
            written = path.read_text(encoding="utf-8")
        self.assertEqual(written, json.dumps({"unlinted": ["b"]}, indent=2) + "\n")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument(
        "--write-baseline", action="store_true", help="drop the listed directories that are linted now (never add one)"
    )
    args = parser.parse_args()
    directories = unlinted_directories(source_files())
    if args.write_baseline:
        write_baseline(directories)
    print(f"directories with unlinted TypeScript or JavaScript: {len(directories)} (baseline {len(read_baseline())})")


if __name__ == "__main__":
    main()
