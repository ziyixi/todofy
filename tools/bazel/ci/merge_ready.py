"""Decide whether a green branch can be squash-merged onto a `main` that moved, or must take `main` in first.

Run it after the branch head's `CI gate` passed, right before the squash merge:

    git fetch origin main <branch>
    python3 tools/bazel/ci/merge_ready.py <head> [--main origin/main]

The candidate main commit must match the tip advertised by origin, including when --main names an
explicit revision. MAIN_STALE means fetch and decide again. MAIN_UNAVAILABLE means the remote check
could not be completed. A standalone local repository with no remotes can compare against its own
branch by explicitly passing --main main. The command prints one line and exits with its status:

    MERGE_READY reason=UP_TO_DATE head=<sha> main=<sha>
    MERGE_READY reason=NO_SHARED_FILES head=<sha> main=<sha> main_commits=<n>
    MERGE_MAIN_FIRST reason=CONFLICT head=<sha> main=<sha> main_commits=<n>
    MERGE_MAIN_FIRST reason=SHARED_FILES head=<sha> main=<sha> main_commits=<n> files=<n>
    MERGE_MAIN_FIRST reason=ALREADY_ON_MAIN head=<sha> main=<sha>

MERGE_READY exits 0: squash-merge the head (`sha=<head>`) now, without merging `main` in and waiting for CI again.
`main`'s own CI then plans the cumulative diff on the merged tree, as it does for every push it cannot reuse, and
releases only what passes. MERGE_MAIN_FIRST exits 1: merge `origin/main` into the branch (never rebase) and wait for
`CI gate` once more; SHARED_FILES lists up to MAX_LISTED of the shared paths, one per line after the decision.
Usage and Git errors exit 2 with one `MERGE_READY_ERROR <code>` line on stderr.

Shared files mean that the branch (merge base to head) and `main` (merge base to its tip) both changed a path, also
when Git merges them without a conflict: that is where two changes most often meet in one check (a registry with a
cap, a lockfile, the same document section). Changes to different files still meet in a check that reads both;
`main`'s run catches those before anything releases, and the merging session fixes `main` at once.
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from collections.abc import Sequence

MAX_LISTED = 20


class GitError(Exception):
    """A fixed error code for a Git command that failed or a revision that does not resolve."""


def git(*args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(["git", *args], capture_output=True, text=True, check=False)
    if check and result.returncode != 0:
        raise GitError("GIT_FAILED")
    return result


def commit(revision: str) -> str:
    result = git("rev-parse", "--verify", "--quiet", "--end-of-options", revision + "^{commit}", check=False)
    if result.returncode != 0 or not result.stdout.strip():
        raise GitError("UNKNOWN_REVISION")
    return result.stdout.strip()


def verify_main(revision: str, expected: str) -> None:
    """Check the advertised tip without moving any local refs or exposing the remote's diagnostics."""
    if revision == "main" and not git("remote").stdout.strip():
        return
    tip = git("ls-remote", "--refs", "--exit-code", "origin", "refs/heads/main", check=False)
    if tip.returncode != 0 or not tip.stdout.strip():
        raise GitError("MAIN_UNAVAILABLE")
    if tip.stdout.splitlines() != [f"{expected}\trefs/heads/main"]:
        raise GitError("MAIN_STALE")


def is_ancestor(older: str, newer: str) -> bool:
    result = git("merge-base", "--is-ancestor", older, newer, check=False)
    if result.returncode not in (0, 1):
        raise GitError("GIT_FAILED")
    return result.returncode == 0


def changed_paths(base: str, tip: str) -> set[str]:
    """Every path the range changed; a rename counts as its old and its new path."""
    listing = git("diff", "--name-only", "--no-renames", "-z", base, tip, "--").stdout
    return {path for path in listing.split("\0") if path}


def merges_cleanly(head: str, main: str) -> bool:
    result = git("merge-tree", "--write-tree", "--no-messages", head, main, check=False)
    if result.returncode not in (0, 1):
        raise GitError("MERGE_TREE_UNAVAILABLE")
    return result.returncode == 0


def decide(head_revision: str, main_revision: str) -> tuple[int, list[str]]:
    """The exit status and the lines to print."""
    head = commit(head_revision)
    main = commit(main_revision)
    verify_main(main_revision, main)
    ids = f"head={head} main={main}"
    if is_ancestor(main, head):
        return 0, [f"MERGE_READY reason=UP_TO_DATE {ids}"]
    if is_ancestor(head, main):
        return 1, [f"MERGE_MAIN_FIRST reason=ALREADY_ON_MAIN {ids}"]
    base = git("merge-base", head, main).stdout.strip()
    if not base:
        raise GitError("NO_MERGE_BASE")
    behind = int(git("rev-list", "--count", f"{base}..{main}").stdout.strip())
    ids += f" main_commits={behind}"
    if not merges_cleanly(head, main):
        return 1, [f"MERGE_MAIN_FIRST reason=CONFLICT {ids}"]
    shared = sorted(changed_paths(base, head) & changed_paths(base, main))
    if shared:
        listed = [f"  {path}" for path in shared[:MAX_LISTED]]
        return 1, [f"MERGE_MAIN_FIRST reason=SHARED_FILES {ids} files={len(shared)}", *listed]
    return 0, [f"MERGE_READY reason=NO_SHARED_FILES {ids}"]


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("head", help="the branch head whose CI gate passed")
    parser.add_argument("--main", default="origin/main", help="the main tip to merge onto (default: origin/main)")
    try:
        args = parser.parse_args(argv)
    except SystemExit as exit_:
        if exit_.code == 0:
            return 0
        print("MERGE_READY_ERROR USAGE", file=sys.stderr)
        return 2
    try:
        status, lines = decide(args.head, args.main)
    except GitError as error:
        print(f"MERGE_READY_ERROR {error}", file=sys.stderr)
        return 2
    except OSError:
        print("MERGE_READY_ERROR GIT_UNAVAILABLE", file=sys.stderr)
        return 2
    print("\n".join(lines))
    return status


if __name__ == "__main__":
    sys.exit(main())
