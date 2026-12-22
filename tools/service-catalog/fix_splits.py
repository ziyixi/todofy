"""Each private app directory split around the private ops policy's guarded paths: Home's setting `fix_splits`.

Home gives the ops round each item's `fix_scope`: the paths of its app a code change may name and Home still approve
itself (dashboard/worker/src/repo-layout.ts fixScopeOf). For a public app Home reads the repository's tree; it reads no
private tree, so the parent splits each private app's directory here (the directory of each app.toml), as Home's
splitTree would: the directory whole when no guarded path touches it (no row: Home sees that itself), nothing when one
covers it (no row either), otherwise its files and directories that no guarded path touches, sorted. Home checks each
path against its policy again when it serves one, so a split written under an older policy never lets a newly guarded
path through.

The table is a setting of its own (docs/ci-cd.md "Settings"): the Settings workflow writes it into Home's D1 beside the
ops policy, from the same private commit (dashboard/deploy/push-settings.ts), and Home's fix-splits.ts reads it. It
grows with the private tree, so it stays out of the private registration, whose bound is small. It is always whole: a
table over SPLITS_MAX_BYTES, or a checkout without a readable policy or file list, fails with FIX_SPLITS_FAILED. Its
text is `{"splits":{"private/<dir>":["<path in it>", ...]},"version":1}`.

    python3 tools/service-catalog/fix_splits.py --private private --output "$RUNNER_TEMP/fix-splits.json"

The guarded paths are those of the private checkout's own policy (`ops/policy.v1.json`, whose `home_only.guarded_paths`
the compiled policy carries to Home unchanged); the files are the checkout's tracked ones (`git ls-files`), as the
parent's guarded-path check sees them. covers() and touches() are Home's coversPath and touchesPath
(guardrails/rules.ts); the cases files beside Home's tests hold both sides to the same answers.
"""

from __future__ import annotations

import argparse
import functools
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ERROR = "FIX_SPLITS_FAILED"
# Home's bound of the text (dashboard/worker/src/fix-splits.ts FIX_SPLITS_MAX_BYTES).
SPLITS_MAX_BYTES = 256 * 1024
APP = "app.toml"
POLICY = "ops/policy.v1.json"
PRIVATE = "private"
# What Home's `*` becomes: JavaScript's `.` without flags matches anything but a line terminator.
WITHIN = r"[^\n\r  ]*"


def _segment(pattern: str, segment: str) -> bool:
    if "*" not in pattern:
        return pattern == segment
    return re.fullmatch(WITHIN.join(re.escape(part) for part in pattern.split("*")), segment) is not None


def covers(pattern: str, path: str) -> bool:
    """Home's coversPath: `**` matches zero or more whole segments, and an exhausted pattern covers what is under it."""
    wanted, parts = pattern.split("/"), path.split("/")

    @functools.cache
    def matches(at: int, of: int) -> bool:
        if at == len(wanted):
            return True
        if wanted[at] == "**":
            return matches(at + 1, of) or (of < len(parts) and matches(at, of + 1))
        return of < len(parts) and _segment(wanted[at], parts[of]) and matches(at + 1, of + 1)

    return matches(0, 0)


def touches(pattern: str, path: str) -> bool:
    """Home's touchesPath: `path` is covered, or is a directory on the way to the pattern's fixed start (its segments
    before the first `**`)."""
    if covers(pattern, path):
        return True
    segments, parts = pattern.split("/"), path.split("/")
    fixed = segments[: segments.index("**")] if "**" in segments else segments
    return (
        len(parts) <= len(fixed)
        and len(segments) > len(parts)
        and all(_segment(fixed[index], part) for index, part in enumerate(parts))
    )


def split(guarded: list[str], directory: str, children: dict[str, list[str]]) -> list[str]:
    """Home's splitTree: `directory` whole when no entry touches it, nothing when one covers it, else its children's
    splits, sorted."""
    if any(covers(pattern, directory) for pattern in guarded):
        return []
    if not any(touches(pattern, directory) for pattern in guarded):
        return [directory]
    return sorted(path for child in children.get(directory, []) for path in split(guarded, child, children))


def _children(files: list[str]) -> dict[str, list[str]]:
    known: dict[str, set[str]] = {}
    for path in files:
        while "/" in path:
            parent = path.rsplit("/", 1)[0]
            known.setdefault(parent, set()).add(path)
            path = parent
    return {directory: sorted(paths) for directory, paths in known.items()}


def _guarded(root: Path) -> list[str]:
    listed = json.loads((root / POLICY).read_text(encoding="utf-8"))["home_only"]["guarded_paths"]
    if not isinstance(listed, list) or not all(isinstance(entry, str) and entry for entry in listed):
        raise ValueError(ERROR)
    return listed


def _tracked(root: Path) -> list[str]:
    result = subprocess.run(["git", "-C", str(root), "ls-files", "-z"], capture_output=True, check=True)
    return [f"{PRIVATE}/{name}" for name in result.stdout.decode("utf-8").split("\0") if name]


def private_fix_splits(root: Path) -> dict[str, list[str]]:
    """By directory, the paths in it that no guarded path touches, for each app directory of the private checkout `root`
    that a guarded path touches without covering it."""
    guarded, files = _guarded(root), _tracked(root)
    children = _children(files)
    splits = {}
    for directory in sorted(
        path.rsplit("/", 1)[0] for path in files if path.count("/") > 1 and path.endswith(f"/{APP}")
    ):
        if any(covers(pattern, directory) for pattern in guarded):
            continue
        if any(touches(pattern, directory) for pattern in guarded):
            splits[directory] = [path.removeprefix(f"{directory}/") for path in split(guarded, directory, children)]
    return splits


def text(root: Path) -> str:
    """The setting's text; the same tree and policy always give the same bytes."""
    value = json.dumps(
        {"splits": private_fix_splits(root), "version": 1}, ensure_ascii=False, separators=(",", ":"), sort_keys=True
    )
    if len(value.encode()) > SPLITS_MAX_BYTES:
        raise ValueError(ERROR)
    return value


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--private", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    value = text(Path(args.private))
    with os.fdopen(os.open(args.output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w", encoding="utf-8") as handle:
        handle.write(value)


if __name__ == "__main__":
    try:
        main()
    except Exception:  # noqa: BLE001  # any failure maps to one code, so no private path reaches the log
        sys.exit(ERROR)
