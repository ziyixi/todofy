"""Visibility stays narrow: python3 -m unittest discover -s .github/scripts

This is rule VISIBILITY of tools/rules/rules.toml (what it means, its ledger, how to fix a failure).

A target that says `"//visibility:public"` is open to every package of the repository and to the private submodule.
Each app already keeps its implementation to itself (`package(default_visibility = ["//<app>:__subpackages__"])`), and
a target that only some packages need grants those (`//<app>:__subpackages__`, `//packages:__subpackages__`,
`:__pkg__`). Public stays for what the private repository names (a package_group cannot name another repository) and
for what other packages truly all use.

Ratchet. Every BUILD and .bzl file's `//visibility:public` strings (comments aside) are counted per owner: each app,
`proto`, each `packages/<name>` and `tools/<name>`, and the rest by its first directory. visibility_baseline.json holds
each owner's ceiling. A count above its ceiling fails: grant the packages that need the target instead, or, for a
label the private repository names, raise that owner's ceiling in the file by hand and say why in the PR. A count
below its ceiling passes and says so; lower the ceiling with `python3 .github/scripts/test_visibility.py
--write-baseline` so the gain is kept. The writer only lowers: each owner keeps the smaller of its ceiling and today's
count, an owner at zero leaves and no owner joins, so it never records a rise.
A fall does not fail, because two branches that each narrow the same owner and each lower its ceiling by one merge
cleanly into a tree that is two below: an exact match would turn main red although neither branch did anything wrong.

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
from collections import Counter
from pathlib import Path, PurePosixPath

REPO = Path(__file__).absolute().parents[2]
BASELINE = Path(__file__).with_name("visibility_baseline.json")
PUBLIC = re.compile(r"""["']@?//visibility:public["']""")
COMMENT = re.compile(r"#[^\n]*")


def build_files(root: Path = REPO) -> list[PurePosixPath]:
    """Committed and new (not ignored) BUILD and .bzl files, so nothing generated or downloaded is read."""
    out = subprocess.run(
        ["git", "-C", str(root), "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        check=True,
        capture_output=True,
    ).stdout.decode()
    paths = [PurePosixPath(name) for name in out.split("\0") if name]
    return sorted(
        path
        for path in paths
        if (path.name in ("BUILD", "BUILD.bazel") or path.suffix == ".bzl") and (root / path).is_file()
    )


def owner_of(path: PurePosixPath) -> str:
    parts = path.parts
    if len(parts) == 1:
        return "(root)"
    if parts[0] in ("packages", "tools") and len(parts) > 2:
        return f"{parts[0]}/{parts[1]}"
    return parts[0]


def count_public(files: list[PurePosixPath], root: Path = REPO) -> Counter:
    counts: Counter = Counter()
    for path in files:
        text = COMMENT.sub("", (root / path).read_text(encoding="utf-8", errors="replace"))
        found = len(PUBLIC.findall(text))
        if found:
            counts[owner_of(path)] += found
    return counts


def read_baseline(path: Path = BASELINE) -> dict[str, int]:
    data = json.loads(path.read_text(encoding="utf-8"))
    public = data.get("public") if set(data) == {"public"} else None
    if (
        not isinstance(public, dict)
        or list(public) != sorted(public)
        or not all(isinstance(n, int) and n > 0 for n in public.values())
    ):
        raise ValueError(f"{path.name} holds exactly `public`: sorted owners with positive counts")
    return public


def lowered(counts: Counter, baseline: dict[str, int]) -> dict[str, int]:
    """Each owner's ceiling lowered to today's count: none rises, an owner at zero leaves, and no owner joins."""
    return {
        owner: min(ceiling, counts.get(owner, 0))
        for owner, ceiling in sorted(baseline.items())
        if counts.get(owner, 0) > 0
    }


def write_baseline(counts: Counter, path: Path = BASELINE) -> None:
    """Keep the gain of narrowed grants; a rise the rule allows is a hand edit with its reason in the PR."""
    path.write_text(json.dumps({"public": lowered(counts, read_baseline(path))}, indent=2) + "\n", encoding="utf-8")


def differences(counts: Counter, baseline: dict[str, int]) -> list[tuple[str, int, int]]:
    """(owner, baseline, now) for every owner whose count is not its baseline's."""
    return [
        (owner, baseline.get(owner, 0), counts.get(owner, 0))
        for owner in sorted(set(counts) | set(baseline))
        if counts.get(owner, 0) != baseline.get(owner, 0)
    ]


def rises_and_falls(counts: Counter, baseline: dict[str, int]) -> tuple[list[str], list[str]]:
    """`owner before -> now` for each owner above its ceiling (fails) and below it (passes, says so)."""
    changed = differences(counts, baseline)
    return (
        [f"{owner} {before} -> {now}" for owner, before, now in changed if now > before],
        [f"{owner} {before} -> {now}" for owner, before, now in changed if now < before],
    )


class VisibilityTest(unittest.TestCase):
    def test_public_visibility_stays_within_its_ceiling(self):
        rises, falls = rises_and_falls(count_public(build_files()), read_baseline())
        if falls:
            print(
                "\nvisibility: fewer //visibility:public than the ceiling, keep the gain with "
                "`python3 .github/scripts/test_visibility.py --write-baseline`: " + " | ".join(falls),
                file=sys.stderr,
            )
        self.assertFalse(
            rises,
            "More targets are //visibility:public. Grant the packages that need them (//<app>:__subpackages__, "
            "//packages:__subpackages__, :__pkg__); for a label the private repository names, raise that owner's "
            "ceiling in .github/scripts/visibility_baseline.json by hand (`--write-baseline` only lowers ceilings) "
            "and say why in the PR: " + " | ".join(rises),
        )

    def test_counts_strings_not_comments_per_owner(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            files = {
                "BUILD.bazel": 'exports_files(["a"], visibility = ["//visibility:public"])\n',
                "mailsort/worker/BUILD.bazel": (
                    '# visibility = ["//visibility:public"]\n'
                    'package(default_visibility = ["//mailsort:__subpackages__"])\n'
                    "filegroup(name = 'x', visibility = ['//visibility:public'])\n"
                ),
                "packages/backup-kit/BUILD.bazel": (
                    'x(visibility = ["@//visibility:public"])\ny(visibility = ["//visibility:public"])\n'
                ),
                "tools/bazel/worker.bzl": 'VISIBLE = ["//visibility:private"]\n',
            }
            for name, text in files.items():
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text(text)
            counts = count_public([PurePosixPath(name) for name in files], root)
        self.assertEqual(counts, Counter({"(root)": 1, "mailsort": 1, "packages/backup-kit": 2}))

    def test_a_rise_and_a_fall_are_both_differences(self):
        self.assertEqual(
            differences(Counter({"a": 2, "c": 1}), {"a": 1, "b": 3}),
            [("a", 1, 2), ("b", 3, 0), ("c", 0, 1)],
        )

    def test_only_a_rise_fails_so_two_narrowing_branches_merge_green(self):
        # Two branches each narrow `proto` from 42 and each record 41; merged, the tree holds 40.
        rises, falls = rises_and_falls(Counter({"proto": 40, "mailsort": 3}), {"proto": 41, "mailsort": 2})
        self.assertEqual((rises, falls), (["mailsort 2 -> 3"], ["proto 41 -> 40"]))

    def test_write_baseline_only_lowers(self):
        # A narrowed owner falls and one narrowed to zero leaves; a rise and a new owner are not recorded.
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / BASELINE.name
            path.write_text(json.dumps({"public": {"mailsort": 2, "proto": 42, "todofy": 3}}))
            write_baseline(Counter({"mailsort": 3, "packages/new": 1, "proto": 40}), path)
            written = path.read_text(encoding="utf-8")
        self.assertEqual(written, json.dumps({"public": {"mailsort": 2, "proto": 40}}, indent=2) + "\n")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument(
        "--write-baseline", action="store_true", help="lower the ceilings to today's counts (never raise or add one)"
    )
    args = parser.parse_args()
    counts = count_public(build_files())
    if args.write_baseline:
        write_baseline(counts)
    total, baseline = sum(counts.values()), sum(read_baseline().values())
    print(f"//visibility:public in BUILD and .bzl files: {total} (baseline {baseline})")


if __name__ == "__main__":
    main()
