"""Keeps runners free for main while many branches run (docs/ci-cd.md, "Runners for main").

The account runs at most 20 jobs at once and GitHub starts queued jobs in the order they were queued, so a main job
created during a burst of branch pushes waited behind all of theirs, once per stage of the run. When the account is
crowded, a branch run's heavy jobs take shared concurrency groups ("slots") instead of the account's queue: each slot
runs one job at a time and keeps the others in order (`queue: max`), so branches together hold at most SLOTS runners
and a main job finds a short queue.

`branch_slots.py USE...` writes `<use>_slots`, the groups for the jobs of each use by job index, or an empty value: on
main, on a dispatch, when few runs are unfinished, and when GitHub cannot be read. A job without a slot gets a group
of its own from its workflow and runs as soon as a runner is free. The log line is `BRANCH_SLOTS crowded=<true|false>
runs=<n>` or `BRANCH_SLOTS none reason=<code>`.
"""

from __future__ import annotations

import argparse
import json
import os
from collections.abc import Callable, Mapping
from pathlib import Path

import releases

# The runners branch runs share when the account is crowded: its 20 (GitHub Free) less four for main.
SLOTS = 16
# How many of the newest 100 runs must be unfinished for the account to count as crowded. Each has two or three jobs
# running or queued on average, so this is about when jobs start to wait.
CROWDED_RUNS = 10
UNFINISHED = ("queued", "in_progress")
# The first slot of each use, from the run's own: apart, so the few jobs of a usual run do not wait for each other.
USES = {"checks": 0, "artifacts": 5, "private": 8, "drill": 11, "private_order": 14}


def unfinished_runs(repository: str, get: Callable[[str], dict]) -> int:
    """The runs that hold or wait for runners. The list is read unfiltered: GitHub's status filter lags behind.

    A branch run whose jobs all wait for a slot reads `pending`, and counts: without it, the more runs waited, the
    fewer were counted, and the next push went ahead of them into the account's queue. On main `pending` is a whole run
    waiting for the one before it, with no job yet.
    """
    return sum(
        run["status"] in UNFINISHED or (run["status"] == "pending" and run["head_branch"] != "main")
        for run in get(f"/repos/{repository}/actions/runs?per_page=100")["workflow_runs"]
    )


def slots(run_number: int, use: str) -> list[str]:
    """The groups of one use's jobs by job index: every slot once, from a start that moves with the run."""
    start = run_number * 7 + USES[use]
    return [f"branch-runner-{(start + index) % SLOTS}" for index in range(SLOTS)]


def decide(env: Mapping[str, str], get: Callable[[str], dict]) -> tuple[bool, str]:
    if env.get("GITHUB_EVENT_NAME") != "push" or env.get("GITHUB_REF") == "refs/heads/main":
        return False, "none reason=NOT_BRANCH_PUSH"
    try:
        runs = unfinished_runs(env["GITHUB_REPOSITORY"], get)
    except Exception:  # noqa: BLE001 - a failed lookup only means no shared slots, never a failed run.
        return False, "none reason=LOOKUP_FAILED"
    crowded = runs >= CROWDED_RUNS
    return crowded, f"crowded={str(crowded).lower()} runs={runs}"


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("uses", nargs="+", choices=USES)
    parser.add_argument("--github-output", type=Path, required=True)
    args = parser.parse_args(argv)
    shared, line = decide(os.environ, releases.bounded_reads()[0])
    print("BRANCH_SLOTS " + line, flush=True)
    with args.github_output.open("a", encoding="utf-8") as output:
        for use in args.uses:
            value = json.dumps(slots(int(os.environ["GITHUB_RUN_NUMBER"]), use)) if shared else ""
            output.write(f"{use}_slots={value}\n")


if __name__ == "__main__":
    main()
