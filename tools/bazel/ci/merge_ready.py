"""Decide whether a green branch can be squash-merged onto a `main` that moved, or must take `main` in first.

Run it after the branch head's `CI gate` passed, right before the squash merge:

    git fetch origin main <branch>
    python3 tools/bazel/ci/merge_ready.py <head> [--main origin/main]

This mode compares only Git history; it never reads GitHub. It prints one line and exits with its status:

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

A private pull request is asked about separately, before its merge and before the parent's re-pin (`private_merge.py`):

    python3 tools/bazel/ci/merge_ready.py --private-pr <private PR> --pin-pr <parent PR pinning its head>
"""

from __future__ import annotations

import argparse
import subprocess
import sys
from collections.abc import Sequence

import private_merge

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
    parser.add_argument("head", nargs="?", help="the branch head whose CI gate passed")
    parser.add_argument("--main", default="origin/main", help="the main tip to merge onto (default: origin/main)")
    parser.add_argument("--private-pr", type=int, help="ask instead whether this private pull request may merge")
    parser.add_argument("--pin-pr", type=int, help="the parent pull request that pins the private one's head")
    parser.add_argument("--repo", default="ziyixi/todofy", help="the parent repository")
    parser.add_argument("--private-repo", default="ziyixi/todofy-private", help="the private repository")
    try:
        args = parser.parse_args(argv)
    except SystemExit as exit_:
        return 0 if exit_.code == 0 else 2
    private = args.private_pr is not None or args.pin_pr is not None
    if private == (args.head is not None) or (private and None in (args.private_pr, args.pin_pr)):
        print("MERGE_READY_ERROR USAGE", file=sys.stderr)
        return 2
    try:
        if private:
            status, lines = private_merge.ask(
                private_merge.gh_api,
                private_pr=args.private_pr,
                pin_pr=args.pin_pr,
                repo=args.repo,
                private_repo=args.private_repo,
            )
        else:
            status, lines = decide(args.head, args.main)
    except (GitError, private_merge.GitHubError) as error:
        print(f"MERGE_READY_ERROR {error}", file=sys.stderr)
        return 2
    except OSError:
        print("MERGE_READY_ERROR GIT_UNAVAILABLE", file=sys.stderr)
        return 2
    print("\n".join(lines))
    return status


if __name__ == "__main__":
    sys.exit(main())
