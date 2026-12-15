"""Every TypeScript project checks at least at the repository's floor: python3 -m unittest discover -s .github/scripts

This is rule TS-FLOOR of tools/rules/rules.toml (what it means, its ledger, how to fix a failure).

The floor is the compiler options both shared bases (tools/config/tsconfig.worker.json and tsconfig.web.json) turn on:
the ones that catch bugs (strict, unchecked index access, switch fallthrough), keep the code honest about what it
imports (verbatimModuleSyntax, isolatedModules, erasableSyntaxOnly) and refuse dead names. A tsconfig*.json counts with
everything it extends.

Ratchet. tsconfig_strictness_baseline.json lists, per tsconfig, the floor options it still lacks. A missing option the
file does not list fails, so a new project starts at the floor; a listed option that is on now passes and says so (drop
it with `python3 .github/scripts/test_tsconfig_strictness.py --write-baseline`, which only drops: it never lists a new
gap). The website keeps Next.js's own configuration and is not counted.

Standard library only.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import unittest
from pathlib import Path, PurePosixPath

REPO = Path(__file__).absolute().parents[2]
BASELINE = Path(__file__).with_name("tsconfig_strictness_baseline.json")
FLOOR = (
    "strict",
    "noUncheckedIndexedAccess",
    "noFallthroughCasesInSwitch",
    "noUnusedLocals",
    "noUnusedParameters",
    "verbatimModuleSyntax",
    "isolatedModules",
    "erasableSyntaxOnly",
)
EXCLUDED = ("website",)


def read_jsonc(path: Path) -> dict:
    """tsconfig JSON: line and block comments and trailing commas allowed (strings never hold `//` here)."""
    text = re.sub(r"/\*.*?\*/", "", path.read_text(encoding="utf-8"), flags=re.DOTALL)
    text = re.sub(r'(?m)^(\s*(?:[^"\n]|"(?:[^"\\\n]|\\.)*")*?)//.*$', r"\1", text)
    return json.loads(re.sub(r",(\s*[}\]])", r"\1", text))


def options(path: Path, seen: tuple[Path, ...] = ()) -> dict:
    """The compiler options of a tsconfig with those of every file it extends (later ones win)."""
    if path in seen:
        raise ValueError(f"extends cycle at {path}")
    data = read_jsonc(path)
    merged: dict = {}
    extends = data.get("extends")
    for base in [extends] if isinstance(extends, str) else extends or []:
        if not base.startswith("."):
            raise ValueError(f"{path}: extends {base} is not a repository file")
        target = (path.parent / base).resolve()
        merged.update(options(target if target.suffix == ".json" else target.with_suffix(".json"), (*seen, path)))
    merged.update(data.get("compilerOptions", {}))
    return merged


def tsconfigs(root: Path = REPO) -> list[PurePosixPath]:
    out = subprocess.run(
        [
            "git",
            "-C",
            str(root),
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
            "--",
            "*tsconfig*.json",
        ],
        check=True,
        capture_output=True,
    ).stdout.decode()
    return sorted(
        PurePosixPath(name)
        for name in out.split("\0")
        if name
        and re.fullmatch(r"tsconfig(\.[\w-]+)?\.json", PurePosixPath(name).name)
        and "node_modules" not in name
        and PurePosixPath(name).parts[0] not in EXCLUDED
        and (root / name).is_file()
    )


def missing(root: Path = REPO) -> dict[str, list[str]]:
    out = {}
    for path in tsconfigs(root):
        merged = options(root / path)
        lacking = [flag for flag in FLOOR if merged.get(flag) is not True]
        if lacking:
            out[str(path)] = lacking
    return out


def read_baseline() -> dict[str, list[str]]:
    return json.loads(BASELINE.read_text(encoding="utf-8"))


def kept(current: dict[str, list[str]], baseline: dict[str, list[str]]) -> dict[str, list[str]]:
    """The listed gaps still open: one whose option is on now leaves, and an unlisted gap never joins."""
    out = {}
    for path, flags in sorted(baseline.items()):
        still = [flag for flag in current.get(path, []) if flag in flags]
        if still:
            out[path] = still
    return out


def compare(current: dict[str, list[str]], baseline: dict[str, list[str]]) -> tuple[list[str], list[str]]:
    """Missing options the baseline does not list (fail), and listed ones that are on now (pass, say so)."""
    new = [
        f"{path}: {flag}"
        for path, flags in sorted(current.items())
        for flag in flags
        if flag not in baseline.get(path, [])
    ]
    gone = [
        f"{path}: {flag}"
        for path, flags in sorted(baseline.items())
        for flag in flags
        if flag not in current.get(path, [])
    ]
    return new, gone


class TsconfigStrictnessTest(unittest.TestCase):
    def test_no_project_falls_below_the_floor(self):
        new, gone = compare(missing(), read_baseline())
        if gone:
            print(
                "\ntsconfig strictness: on now, drop them with "
                "`python3 .github/scripts/test_tsconfig_strictness.py --write-baseline`: " + "; ".join(gone),
                file=sys.stderr,
            )
        self.assertFalse(
            new,
            "compiler options below the floor (extend tools/config/tsconfig.worker.json or tsconfig.web.json, or turn "
            "them on): " + "; ".join(new),
        )

    def test_the_shared_bases_are_the_floor(self):
        for base in ("tools/config/tsconfig.worker.json", "tools/config/tsconfig.web.json"):
            merged = options(REPO / base)
            self.assertEqual([flag for flag in FLOOR if merged.get(flag) is not True], [], base)

    def test_extends_chains_and_comments(self):
        import tempfile

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "base.json").write_text('{\n  // the base\n  "compilerOptions": {"strict": true, "a": 1,},\n}\n')
            (root / "app").mkdir()
            (root / "app/tsconfig.json").write_text(
                '{"extends": "../base.json", /* x */ "compilerOptions": {"a": 2, "url": "http://x"}}'
            )
            self.assertEqual(options(root / "app/tsconfig.json"), {"strict": True, "a": 2, "url": "http://x"})

    def test_only_an_unlisted_gap_fails(self):
        new, gone = compare({"a": ["strict"], "b": ["noUnusedLocals"]}, {"a": ["strict", "isolatedModules"]})
        self.assertEqual(new, ["b: noUnusedLocals"])
        self.assertEqual(gone, ["a: isolatedModules"])

    def test_write_baseline_only_drops_gaps(self):
        current = {"a": ["strict", "noUnusedLocals"], "b": ["isolatedModules"], "c": ["strict"]}
        baseline = {"a": ["strict", "isolatedModules"], "b": ["isolatedModules"], "d": ["strict"]}
        self.assertEqual(kept(current, baseline), {"a": ["strict"], "b": ["isolatedModules"]})


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument(
        "--write-baseline", action="store_true", help="drop the listed gaps that are closed now (never add one)"
    )
    args = parser.parse_args()
    current = missing()
    if args.write_baseline:
        BASELINE.write_text(
            json.dumps(kept(current, read_baseline()), indent=2, sort_keys=True) + "\n", encoding="utf-8"
        )
    print(f"tsconfig files below the floor: {len(current)}, {sum(map(len, current.values()))} options")


if __name__ == "__main__":
    main()
