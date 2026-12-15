#!/usr/bin/env python3
"""The Private order run: check a pinned private commit with the merge base's public files.

A parent branch that moves the `private` gitlink and changes public files carries two halves, and its private half
merges first, into the private main. From then on every other branch that pins the private main checks it with that
branch's own public files, which lack this branch's public half until the parent change merges. When the private half
needs the public one, every other pin fails meanwhile (twice on 2026-12-15, for about an hour each). So CI checks such
a pin a second time, as those branches will (ci.yml's `Private order`: private-check.yml with `order: true`): on a
local commit that holds the merge base's tree with the branch's gitlink, the private planner keeping only the tests
whose inputs differ from the branch's own run (`plan.py --changed-from`). See docs/ci-cd.md, "Public half first".

    python3 tools/bazel/ci/private_order.py required --base <sha> --github-output <file>
    python3 tools/bazel/ci/private_order.py tree --base <sha> --github-output <file>

`required` runs in CI's private preparation, from the branch's checkout with its history. The order run is required
on a branch push whose merge base pins a private revision, whose own pin differs from it, and which changes a public
file outside the handoff files (each branch keeps its own there, and no private check reads them but the deny-list,
whose own rule is to pass against the current main first). It appends `order=true|false` and prints one line,
`PRIVATE_ORDER required=<true|false> reason=<required|not_branch|no_base|no_base_pin|no_pin|same_pin|
no_public_change>`.

`tree` runs in each job of the order run, right after its checkouts: it commits the base's tree with the branch's
gitlink (parent: the base), checks that commit out detached, the `private` checkout left as it is, and appends
`head=<the branch's commit>` for the planner; it prints `PRIVATE_ORDER_TREE base=<sha> head=<sha>`.

Either refuses a base that is not a full lower-case SHA, and `tree` a changed tracked file or a missing pin, with one
fixed code (`::error::PRIVATE_ORDER_INPUT_INVALID`, `::error::PRIVATE_ORDER_TREE_FAILED`) and status 2; git's own
output never reaches the log.
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
import tempfile
from collections.abc import Mapping
from pathlib import Path
from typing import NoReturn

PRIVATE = "private"
SHA = re.compile(r"[0-9a-f]{40}")
# The files a branch's handoff keeps; no private target reads them.
HANDOFF = ("handoff", "docs/history/handoff")
PUBLIC = [".", f":(exclude){PRIVATE}", *(f":(exclude){path}" for path in HANDOFF)]
INVALID = "::error::PRIVATE_ORDER_INPUT_INVALID"
TREE_FAILED = "::error::PRIVATE_ORDER_TREE_FAILED"
# The order commit is local and never pushed; a fixed identity and date keep it the same for the same inputs.
IDENTITY = {
    "GIT_AUTHOR_NAME": "Private order",
    "GIT_AUTHOR_EMAIL": "private-order@invalid",
    "GIT_AUTHOR_DATE": "1970-01-01T00:00:00+0000",
    "GIT_COMMITTER_NAME": "Private order",
    "GIT_COMMITTER_EMAIL": "private-order@invalid",
    "GIT_COMMITTER_DATE": "1970-01-01T00:00:00+0000",
}


class Refused(Exception):
    """A refused input or a failed git command; it carries its fixed code only."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> NoReturn:
        raise Refused(INVALID)


def git(root: Path, *args: str, environment: Mapping[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    """A git command in the parent; its output stays out of the log."""
    return subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True, check=False, env=environment)


def output(root: Path, *args: str, environment: Mapping[str, str] | None = None) -> str:
    """A git command's output, or Refused with the tree failure's code."""
    result = git(root, *args, environment=environment)
    if result.returncode:
        raise Refused(TREE_FAILED)
    return result.stdout.strip()


def pin(root: Path, commit: str) -> str:
    """The private revision a parent commit pins, or "" when it pins none."""
    entry = output(root, "ls-tree", commit, PRIVATE).split()
    if not entry:
        return ""
    if len(entry) != 4 or entry[:2] != ["160000", "commit"] or entry[3] != PRIVATE or not SHA.fullmatch(entry[2]):
        raise Refused(TREE_FAILED)
    return entry[2]


def branch_push(environment: Mapping[str, str]) -> bool:
    ref = environment.get("GITHUB_REF", "")
    return environment.get("GITHUB_EVENT_NAME") == "push" and ref.startswith("refs/heads/") and ref != "refs/heads/main"


def decide(root: Path, base: str, environment: Mapping[str, str]) -> str:
    """Why the order run is or is not required: "required" or the reason it is not."""
    if not branch_push(environment):
        return "not_branch"
    if not base:
        return "no_base"
    base_pin = pin(root, base)
    if not base_pin:
        return "no_base_pin"
    head_pin = pin(root, "HEAD")
    if not head_pin:
        return "no_pin"
    if head_pin == base_pin:
        return "same_pin"
    status = git(root, "diff", "--quiet", base, "HEAD", "--", *PUBLIC).returncode
    if status not in (0, 1):
        raise Refused(TREE_FAILED)
    return "required" if status else "no_public_change"


def order_tree(root: Path, base: str) -> str:
    """Check out a local commit holding the base's tree with HEAD's gitlink; HEAD's commit, which it replaced."""
    if output(root, "status", "--porcelain", "--untracked-files=no", "--ignore-submodules=all"):
        raise Refused(TREE_FAILED)
    head = output(root, "rev-parse", "--verify", "HEAD^{commit}")
    revision = pin(root, head)
    if not revision or not SHA.fullmatch(head):
        raise Refused(TREE_FAILED)
    with tempfile.TemporaryDirectory() as scratch:
        index = {**os.environ, "GIT_INDEX_FILE": str(Path(scratch) / "index")}
        output(root, "read-tree", base, environment=index)
        output(root, "update-index", "--add", "--cacheinfo", f"160000,{revision},{PRIVATE}", environment=index)
        tree = output(root, "write-tree", environment=index)
    commit = output(
        root, "commit-tree", tree, "-p", base, "-m", "Private order", environment={**os.environ, **IDENTITY}
    )
    output(root, "-c", "advice.detachedHead=false", "checkout", "--quiet", "--detach", commit)
    same_public = git(root, "diff", "--quiet", base, "HEAD", "--", ".", f":(exclude){PRIVATE}").returncode == 0
    if pin(root, "HEAD") != revision or not same_public:
        raise Refused(TREE_FAILED)
    return head


def main(argv: list[str] | None = None, environment: Mapping[str, str] | None = None) -> int:
    environment = os.environ if environment is None else environment
    try:
        parser = _Parser(add_help=False)
        parser.add_argument("command", choices=("required", "tree"))
        parser.add_argument("--base", required=True)
        parser.add_argument("--github-output", required=True)
        parser.add_argument("--root", default=".")
        args = parser.parse_args(argv)
        if args.base and not SHA.fullmatch(args.base):
            raise Refused(INVALID)
        root = Path(args.root)
        if args.command == "required":
            reason = decide(root, args.base, environment)
            required = str(reason == "required").lower()
            lines = [f"order={required}"]
            print(f"PRIVATE_ORDER required={required} reason={reason}")
        else:
            if not args.base:
                raise Refused(INVALID)
            head = order_tree(root, args.base)
            lines = [f"head={head}"]
            print(f"PRIVATE_ORDER_TREE base={args.base} head={head}")
        with open(args.github_output, "a", encoding="utf-8") as github_output:
            github_output.write("".join(line + "\n" for line in lines))
    except Refused as refused:
        print(refused.code)
        return 2
    except OSError:
        print(TREE_FAILED)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
