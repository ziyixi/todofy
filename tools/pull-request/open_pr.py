"""Open a pushed branch's pull request as the machine account (docs/ci-cd.md#opening-a-pull-request).

    python3 tools/pull-request/open_pr.py --title "Say what the change does" --body-file body.md [--draft]
                                          [--branch <name>]

The branch is the checkout's own unless --branch names another; push it first. The pull request is opened by the Open
pull request workflow, not by this command's sign-in, which only starts the workflow and waits for the result. It
prints one line and exits with its status:

    PULL_REQUEST_OPEN number=<n> author=<login> <url>     0: opened now, or it was open already (its text is kept)
    PULL_REQUEST_WAITING branch=<name> <url>              1: not there yet; the workflow's runs are at <url>
    PULL_REQUEST_ERROR <code>                             2: NOT_PUSHED, BODY_TOO_LONG, NO_BRANCH or GITHUB_REFUSED

Edit the text later with `gh api -X PATCH repos/ziyixi/todofy/pulls/<n>`. Standard library and the `gh` command only.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlencode

REPOSITORY = "ziyixi/todofy"
WORKFLOW = "open-pull-request.yml"
# GitHub refuses a dispatch whose inputs are longer than this together.
MAX_INPUTS = 65_535
POLL_SECONDS = 5
# A runner is usually there within seconds; with the account's 20 jobs busy it takes minutes.
WAIT_SECONDS = 600


class OpenError(Exception):
    """A fixed error code for a pull request that cannot be asked for."""


def gh(*args: str, given: str | None = None) -> str:
    result = subprocess.run(["gh", "api", *args], input=given, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        print(result.stderr.strip(), file=sys.stderr)
        raise OpenError("NOT_PUSHED" if "HTTP 404" in result.stderr and "/branches/" in args[0] else "GITHUB_REFUSED")
    return result.stdout


def current_branch() -> str:
    result = subprocess.run(["git", "branch", "--show-current"], capture_output=True, text=True, check=False)
    if result.returncode != 0 or not result.stdout.strip():
        raise OpenError("NO_BRANCH")
    return result.stdout.strip()


def open_pull(branch: str) -> dict[str, Any] | None:
    """The branch's open pull request, if it has one."""
    query = urlencode({"state": "open", "base": "main", "head": f"{REPOSITORY.partition('/')[0]}:{branch}"})
    found = json.loads(gh(f"repos/{REPOSITORY}/pulls?{query}"))
    return found[0] if found else None


def request(branch: str, title: str, body: str, *, draft: bool) -> None:
    """Start the workflow that opens the pull request."""
    if len(branch) + len(title) + len(body) > MAX_INPUTS:
        raise OpenError("BODY_TOO_LONG")
    gh(f"repos/{REPOSITORY}/branches/{quote(branch, safe='')}")
    inputs = {"branch": branch, "title": title, "body": body, "draft": str(draft).lower()}
    call = json.dumps({"ref": "main", "inputs": inputs})
    gh(f"repos/{REPOSITORY}/actions/workflows/{WORKFLOW}/dispatches", "-X", "POST", "--input", "-", given=call)


def run(
    branch: str, title: str, body: str, *, draft: bool, sleep: Callable[[float], None] = time.sleep
) -> tuple[int, str]:
    """The exit status and the line to print."""
    pull = open_pull(branch)
    if pull is None:
        request(branch, title, body, draft=draft)
        for _ in range(WAIT_SECONDS // POLL_SECONDS):
            sleep(POLL_SECONDS)
            pull = open_pull(branch)
            if pull is not None:
                break
    if pull is None:
        runs = f"https://github.com/{REPOSITORY}/actions/workflows/{WORKFLOW}"
        return 1, f"PULL_REQUEST_WAITING branch={branch} {runs}"
    return 0, f"PULL_REQUEST_OPEN number={pull['number']} author={pull['user']['login']} {pull['html_url']}"


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--title", required=True, help="becomes the squash commit's title")
    parser.add_argument("--body-file", type=Path, required=True, help="the description, in Markdown")
    parser.add_argument("--branch", help="a pushed branch (default: the checkout's own)")
    parser.add_argument("--draft", action="store_true", help="open it as a draft")
    args = parser.parse_args(argv)
    try:
        status, line = run(args.branch or current_branch(), args.title, args.body_file.read_text(), draft=args.draft)
    except OpenError as error:
        print(f"PULL_REQUEST_ERROR {error}", file=sys.stderr)
        return 2
    print(line)
    return status


if __name__ == "__main__":
    sys.exit(main())
