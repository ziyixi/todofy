"""Runs a Git command that uses the network, with a time limit and retries (rule WORKFLOW).

    python3 .github/scripts/git_remote.py fetch --quiet --depth=1 origin deploy-state
    python3 .github/scripts/git_remote.py --attempts 1 --limit 10 fetch origin <a commit the step can do without>

GitHub now and then refuses one such command, or leaves it without an answer: Git itself then waits until the job's own
limit. Here an attempt ends after a minute, and three are made, 10 to 20 seconds apart, as actions/checkout spaces them.
A ref that the remote does not have is an answer, so it ends the command at once. Only the last attempt's output is
printed, and the exit status is its own (124 when it ran out of time, as timeout(1) says it).

.github/scripts/test_git_remote.py keeps the network commands of this repository's workflows here. The private checkout
has the same limits in its own step, beside the key.

Standard library only.
"""

import argparse
import os
import random
import signal
import subprocess
import sys
import time
from collections.abc import Callable, Sequence

ATTEMPTS = 3
LIMIT = 60.0
GRACE = 10.0
TIMED_OUT = 124
# Git's words for a commit and for a name that the remote does not have.
MISSING = ("not our ref", "couldn't find remote ref")


def attempt(command: Sequence[str], limit: float) -> subprocess.CompletedProcess[str]:
    """One run of `command`. After `limit` seconds it and the programs it started are asked to end, so that Git removes
    its lock files, and then killed: Git's own transport would otherwise go on, and hold the output open."""
    with subprocess.Popen(
        command,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env={**os.environ, "LC_ALL": "C"},
        process_group=0,
    ) as process:
        try:
            out, err = process.communicate(timeout=limit)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGTERM)
            try:
                out, err = process.communicate(timeout=GRACE)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                out, err = process.communicate()
            return subprocess.CompletedProcess(command, TIMED_OUT, out, f"{err}no answer in {limit:g} seconds\n")
        return subprocess.CompletedProcess(command, process.returncode, out, err)


def run(
    *arguments: str, attempts: int = ATTEMPTS, limit: float = LIMIT, wait: Callable[[float], object] = time.sleep
) -> subprocess.CompletedProcess[str]:
    """`git` with these arguments: the attempt that succeeded, or the last one."""
    for left in reversed(range(attempts)):
        result = attempt(["git", *arguments], limit)
        if result.returncode == 0 or left == 0 or any(words in result.stderr for words in MISSING):
            break
        wait(random.uniform(10, 20))
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=(__doc__ or "").splitlines()[0])
    parser.add_argument("--attempts", type=int, choices=range(1, 6), default=ATTEMPTS)
    parser.add_argument("--limit", type=float, default=LIMIT, help="seconds for one attempt")
    parser.add_argument("command", help="fetch, push, …")
    parser.add_argument("arguments", nargs=argparse.REMAINDER)
    given = parser.parse_args()
    result = run(given.command, *given.arguments, attempts=given.attempts, limit=given.limit)
    sys.stdout.write(result.stdout)
    sys.stderr.write(result.stderr)
    return result.returncode


if __name__ == "__main__":
    sys.exit(main())
