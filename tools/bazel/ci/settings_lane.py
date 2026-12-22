#!/usr/bin/env python3
"""The settings lane: a branch that changes only settings runs only the checks that read them.

An app's run-time settings live in a directory of their own, apart from its code, and one Bazel target names every test
that reads their values (LANES). No other target has them as an input of what it checks, so such a branch needs neither
the plan of the whole graph, nor the private checks, nor any archive (docs/ci-cd.md, "Settings").

    python3 tools/bazel/ci/settings_lane.py --github-output <file>

It compares HEAD with its merge base with main and appends `targets=<labels>`, or `targets=` for the usual plan, and
prints one line: `SETTINGS_LANE targets=<labels>` or `SETTINGS_LANE none reason=<not_branch|no_base|fix_run|no_change|
other_files>`. Only a branch push takes the lane, and never an unattended fix run's: the private fix-run gate judges
which files such a branch may change, settings among them. A lane run uploads no plan, so main never takes it for a run
of the whole plan: main's own run after the merge checks everything the change reaches.

Runs with the runner's own Python: standard library only.
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
from collections.abc import Mapping
from pathlib import Path, PurePosixPath

# Each settings directory and the target of the tests that read its values.
LANES = {
    "model-router/settings": "//model-router:settings_check",
    "newsletter/content-config": "//newsletter:settings_check",
}
# A regular file, or none: a link or an executable is no setting.
MODES = {"000000", "100644"}
# What makes a branch a fix run's (the private gate's own rule, ops/fix_gate.py `applies`): its name, or this trailer on
# a commit since the merge base.
FIX_BRANCHES = ("refs/heads/claude/ops-fix-", "refs/heads/codex/ops-fix-")
FIX_TRAILER = "Ops-Fix-Item:"


def git(root: Path, *args: str) -> str | None:
    done = subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True, check=False)
    return done.stdout if done.returncode == 0 else None


def lane(path: str) -> str | None:
    """The target of the lane whose settings `path` is one of; a BUILD file says what is checked, so it is none."""
    file = PurePosixPath(path)
    if file.name in {"BUILD", "BUILD.bazel"} or file.suffix == ".bzl":
        return None
    return next((target for directory, target in LANES.items() if file.is_relative_to(directory)), None)


def decide(root: Path, environment: Mapping[str, str]) -> tuple[list[str], str]:
    """The targets a settings-only branch push needs, or none and why it takes the usual plan."""
    if environment.get("GITHUB_EVENT_NAME") != "push" or environment.get("GITHUB_REF") == "refs/heads/main":
        return [], "not_branch"
    base = (git(root, "merge-base", "origin/main", "HEAD") or "").strip()
    messages = git(root, "log", "--format=%B", f"{base}..HEAD") if base else None
    changes = git(root, "diff", "--raw", "--no-renames", "-z", base, "HEAD") if base else None
    if messages is None or changes is None:
        return [], "no_base"
    trailer = any(line.strip().startswith(FIX_TRAILER) for line in messages.splitlines())
    if trailer or environment.get("GITHUB_REF", "").startswith(FIX_BRANCHES):
        return [], "fix_run"
    fields = changes.split("\0")[:-1]
    if not fields:
        return [], "no_change"
    targets = set()
    # Each change is two fields: ":<old mode> <new mode> <old blob> <new blob> <status>" and the path.
    for header, path in zip(fields[::2], fields[1::2], strict=True):
        target = lane(path)
        if target is None or not {header[1:7], header[8:14]} <= MODES:
            return [], "other_files"
        targets.add(target)
    return sorted(targets), ""


def main(argv: list[str], environment: Mapping[str, str], root: Path) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--github-output", type=Path, required=True)
    arguments = parser.parse_args(argv)
    targets, reason = decide(root, environment)
    labels = " ".join(targets)
    with arguments.github_output.open("a", encoding="utf-8") as output:
        output.write(f"targets={labels}\n")
    print(f"SETTINGS_LANE targets={labels}" if targets else f"SETTINGS_LANE none reason={reason}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:], os.environ, Path.cwd()))
