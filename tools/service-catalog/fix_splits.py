"""Each private app directory split around the private ops policy's guarded paths, for Home's private catalogue.

Home gives the ops round each item's `fix_scope`: the paths of its app a code change may name and Home still approve
itself (dashboard/worker/src/repo-layout.ts fixScopeOf). For a public app Home reads the repository's tree; it reads no
private tree, so the parent splits each private app's directory here when it writes the private catalogue
(.github/scripts/private_catalog.py), as Home's splitTree would: the directory whole when no guarded path touches it
(no row: Home sees that itself), nothing when one covers it (no row either), otherwise its files and directories that
no guarded path touches, sorted, at most SPLIT_MAX of them and SPLITS_TOTAL_MAX in all (roots in order). Home checks
each path against its policy again when it serves one, so a split written under an older policy never lets a newly
guarded path through.

The guarded paths are those of the private checkout's own policy (`ops/policy.v1.json`, whose `home_only.guarded_paths`
the compiled policy carries to Home unchanged); the files are the checkout's tracked ones (`git ls-files`), as the
parent's guarded-path check sees them. covers() and touches() are Home's coversPath and touchesPath
(guardrails/rules.ts); the cases files beside Home's tests hold both sides to the same answers.
"""

from __future__ import annotations

import functools
import json
import re
import subprocess
from pathlib import Path

# Home's private fix-scope paths per root (the agent's FixScope.paths max_items), and all roots' together, which keeps
# the splits near half of the catalogue's 32 KiB (dashboard/worker/src/private-catalog.ts PRIVATE_CATALOG_MAX_BYTES).
SPLIT_MAX = 256
SPLITS_TOTAL_MAX = 384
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


def _guarded(root: Path) -> list[str] | None:
    try:
        policy = json.loads((root / POLICY).read_text(encoding="utf-8"))
        listed = policy["home_only"]["guarded_paths"]
    except (OSError, ValueError, KeyError, TypeError):
        return None
    if not isinstance(listed, list) or not all(isinstance(entry, str) and entry for entry in listed):
        return None
    return listed


def _tracked(root: Path) -> list[str] | None:
    result = subprocess.run(["git", "-C", str(root), "ls-files", "-z"], capture_output=True, check=False)
    if result.returncode:
        return None
    return [f"{PRIVATE}/{name}" for name in result.stdout.decode("utf-8", "surrogateescape").split("\0") if name]


def private_fix_splits(root: Path, fix_roots: list[dict]) -> list[dict]:
    """The split of each private app directory of `fix_roots` (private_fix_roots's rows) that a guarded path touches
    without covering it: `{root, paths, truncated}`, by root. None without a readable policy or file list."""
    roots = sorted({row["root"] for row in fix_roots})
    guarded = _guarded(root) if roots else None
    files = _tracked(root) if guarded is not None else None
    if guarded is None or files is None:
        return []
    children = _children(files)
    rows = []
    left = SPLITS_TOTAL_MAX
    for directory in roots:
        if any(covers(pattern, directory) for pattern in guarded):
            continue
        if not any(touches(pattern, directory) for pattern in guarded):
            continue
        paths = split(guarded, directory, children)
        kept = paths[: min(SPLIT_MAX, left)]
        left -= len(kept)
        rows.append({"root": directory, "paths": kept, "truncated": len(kept) < len(paths)})
    return rows
