"""Runs a Git command that uses the network, with a time limit and retries (rule WORKFLOW).

    python3 .github/scripts/git_remote.py fetch --quiet --depth=1 origin deploy-state
    python3 .github/scripts/git_remote.py --attempts 1 --limit 10 fetch origin <a commit the step can do without>

GitHub now and then refuses one such command, or leaves it without an answer: Git itself then waits until the job's own
limit. Here an attempt ends after a minute, and three are made, 10 to 20 seconds apart, as actions/checkout spaces them.
A ref that the remote does not have, and a push that another one beat, are answers, so they end the command at once.
Only the last attempt's output is printed, and the exit status is its own (124 when it ran out of time, as timeout(1)
says it). Its own two options come first; all that follows is Git's, options before the command included.

.github/scripts/test_git_remote.py keeps the network commands of this repository's workflows here, and the private
repository's own check those of its programs. The private checkout has the same limits in its own step, beside the key.

Standard library only.
"""

import contextlib
import os
import random
import signal
import subprocess
import sys
import time
from collections.abc import Callable, Mapping, Sequence

ATTEMPTS = 3
LIMIT = 60.0
GRACE = 10.0
TIMED_OUT = 124
# Git's words for a commit and for a name that the remote does not have, and for a push that is behind the remote.
ANSWERS = ("not our ref", "couldn't find remote ref", "[rejected]")


def attempt(command: Sequence[str], limit: float, env: Mapping[str, str]) -> subprocess.CompletedProcess[str]:
    """One run of `command`. After `limit` seconds it and the programs it started are asked to end, so that Git removes
    its lock files, and then killed: Git's own transport would otherwise go on, and hold the output open. An interrupt
    from the keyboard does not reach them in their group, so it kills them as well."""
    with subprocess.Popen(
        command,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env={**env, "LC_ALL": "C"},
        process_group=0,
    ) as process:
        try:
            try:
                out, err = process.communicate(timeout=limit)
                return subprocess.CompletedProcess(command, process.returncode, out, err)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGTERM)
            try:
                out, err = process.communicate(timeout=GRACE)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                out, err = process.communicate()
        except BaseException:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            raise
        return subprocess.CompletedProcess(command, TIMED_OUT, out, f"{err}no answer in {limit:g} seconds\n")


def run(
    *arguments: str,
    attempts: int = ATTEMPTS,
    limit: float = LIMIT,
    env: Mapping[str, str] | None = None,
    wait: Callable[[float], object] = time.sleep,
) -> subprocess.CompletedProcess[str]:
    """`git` with these arguments, in this program's environment or in `env`: the attempt that succeeded, or the last
    one."""
    for left in reversed(range(attempts)):
        result = attempt(["git", *arguments], limit, os.environ if env is None else env)
        if result.returncode == 0 or left == 0 or any(words in result.stderr for words in ANSWERS):
            break
        wait(random.uniform(10, 20))
    return result


def main() -> int:
    arguments = sys.argv[1:]
    attempts, limit = ATTEMPTS, LIMIT
    while arguments[:1] in (["--attempts"], ["--limit"]):
        option, value, *arguments = arguments
        if option == "--attempts":
            attempts = int(value)
        else:
            limit = float(value)
    result = run(*arguments, attempts=attempts, limit=limit)
    sys.stdout.write(result.stdout)
    sys.stderr.write(result.stderr)
    return result.returncode


if __name__ == "__main__":
    sys.exit(main())
