"""Decide whether a private pull request may merge: its pin pull request's CI must be green apart from the pin job.

`merge_ready.py --private-pr <n> --pin-pr <m>` runs it right before the private merge (docs/ci-cd.md "Public half
first"). It reads GitHub through `gh api` and never writes. The pin pull request is the parent one whose gitlink pins
the private pull request's head. The newest `CI and deploy` run of the pin's head must have finished with every job
green or skipped, `Private order` included, except the job that requires the pinned commit on the private main: that
one fails until the private pull request merges, and so do the two jobs that only gather it (the private check's last
job and `CI gate`). It prints one line, then up to MAX_LISTED failing jobs, one per line:

    PRIVATE_MERGE_READY private_pr=<n> pin_pr=<m> private_head=<sha> pin_head=<sha> run=<id> order=<ran|not_run>
    PRIVATE_MERGE_WAIT reason=NO_RUN|RUNNING ...
    PRIVATE_MERGE_REFUSED reason=PRIVATE_PR_NOT_OPEN|PIN_PR_NOT_OPEN|PIN_MISMATCH|RUN_CANCELLED ...
    PRIVATE_MERGE_REFUSED reason=PRIVATE_ORDER_FAILED|CHECKS_FAILED ... jobs=<n>

READY exits 0: merge the private pull request (a merge commit, `sha=<private_head>`), then re-pin the parent to its
merge commit. WAIT and REFUSED exit 1. A red `Private order` means the private change needs the pin's public files:
land them on main on their own first. A cancelled run (a newer push superseded it, or someone stopped it) proves
nothing: re-run it. Errors exit 2 with one `MERGE_READY_ERROR <code>` line on stderr.
"""

from __future__ import annotations

import json
import subprocess
from collections.abc import Callable
from typing import Any

MAX_LISTED = 20
WORKFLOW = "ci.yml"
PIN_JOB = "Private Bazel / Require the pinned private commit on the private main"
# They only gather the pin job's result, so they fail with it.
GATHERING_JOBS = frozenset({"Private Bazel / Build and test pinned private sources", "CI gate"})
ORDER_PREFIX = "Private order / "
GREEN = frozenset({"success", "skipped"})

Fetch = Callable[[str], Any]


class GitHubError(Exception):
    """A fixed error code for a GitHub read that failed or returned an unexpected shape."""


def gh_api(path: str) -> Any:
    """One GitHub REST read through the gh CLI."""
    try:
        result = subprocess.run(["gh", "api", path], capture_output=True, text=True, check=False)
    except OSError as error:
        raise GitHubError("GH_UNAVAILABLE") from error
    if result.returncode != 0:
        raise GitHubError("GH_FAILED")
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise GitHubError("GH_FAILED") from error


def open_head(fetch: Fetch, repo: str, number: int) -> str:
    """The head commit of an open pull request, or "" when it is closed or merged."""
    pull = fetch(f"repos/{repo}/pulls/{number}")
    if not isinstance(pull, dict) or "state" not in pull:
        raise GitHubError("UNEXPECTED_RESPONSE")
    return str(pull["head"]["sha"]) if pull["state"] == "open" else ""


def pinned(fetch: Fetch, repo: str, ref: str) -> str:
    entry = fetch(f"repos/{repo}/contents/private?ref={ref}")
    if not isinstance(entry, dict) or entry.get("type") != "submodule":
        raise GitHubError("NO_GITLINK")
    return str(entry["sha"])


def newest_run(fetch: Fetch, repo: str, head: str) -> dict[str, Any] | None:
    runs = fetch(f"repos/{repo}/actions/workflows/{WORKFLOW}/runs?head_sha={head}&event=push&per_page=20")
    candidates = [run for run in runs.get("workflow_runs", []) if run.get("head_sha") == head]
    return max(candidates, key=lambda run: int(run["id"]), default=None)


def jobs(fetch: Fetch, repo: str, run_id: int) -> list[dict[str, Any]]:
    """Every job of the run's latest attempt."""
    found: list[dict[str, Any]] = []
    page = 1
    while True:
        batch = fetch(f"repos/{repo}/actions/runs/{run_id}/jobs?filter=latest&per_page=100&page={page}")["jobs"]
        found.extend(batch)
        if len(batch) < 100:
            return found
        page += 1


def judge(run_jobs: list[dict[str, Any]]) -> tuple[str, list[str]]:
    """("", []) when the run is green apart from the pin job, else the refusal reason and the failing jobs."""
    pin_failed = any(job["name"] == PIN_JOB and job.get("conclusion") not in GREEN for job in run_jobs)
    failing = sorted(
        str(job["name"])
        for job in run_jobs
        if job["name"] != PIN_JOB
        and job.get("conclusion") not in GREEN
        and not (pin_failed and job["name"] in GATHERING_JOBS)
    )
    if any(name.startswith(ORDER_PREFIX) for name in failing):
        return "PRIVATE_ORDER_FAILED", failing
    return ("CHECKS_FAILED", failing) if failing else ("", [])


def decide(fetch: Fetch, *, private_pr: int, pin_pr: int, repo: str, private_repo: str) -> tuple[int, list[str]]:
    """The exit status and the lines to print."""
    ids = f"private_pr={private_pr} pin_pr={pin_pr}"
    private_head = open_head(fetch, private_repo, private_pr)
    if not private_head:
        return 1, [f"PRIVATE_MERGE_REFUSED reason=PRIVATE_PR_NOT_OPEN {ids}"]
    pin_head = open_head(fetch, repo, pin_pr)
    if not pin_head:
        return 1, [f"PRIVATE_MERGE_REFUSED reason=PIN_PR_NOT_OPEN {ids}"]
    ids += f" private_head={private_head} pin_head={pin_head}"
    gitlink = pinned(fetch, repo, pin_head)
    if gitlink != private_head:
        return 1, [f"PRIVATE_MERGE_REFUSED reason=PIN_MISMATCH {ids} pinned={gitlink}"]
    run = newest_run(fetch, repo, pin_head)
    if run is None:
        return 1, [f"PRIVATE_MERGE_WAIT reason=NO_RUN {ids}"]
    ids += f" run={run['id']}"
    if run.get("status") != "completed":
        return 1, [f"PRIVATE_MERGE_WAIT reason=RUNNING {ids}"]
    if run.get("conclusion") == "cancelled":
        return 1, [f"PRIVATE_MERGE_REFUSED reason=RUN_CANCELLED {ids}"]
    run_jobs = jobs(fetch, repo, int(run["id"]))
    reason, failing = judge(run_jobs)
    if reason:
        listed = [f"  {name}" for name in failing[:MAX_LISTED]]
        return 1, [f"PRIVATE_MERGE_REFUSED reason={reason} {ids} jobs={len(failing)}", *listed]
    order = any(job["name"].startswith(ORDER_PREFIX) and job.get("conclusion") == "success" for job in run_jobs)
    return 0, [f"PRIVATE_MERGE_READY {ids} order={'ran' if order else 'not_run'}"]


def ask(fetch: Fetch, *, private_pr: int, pin_pr: int, repo: str, private_repo: str) -> tuple[int, list[str]]:
    """decide(), with a response of an unexpected shape turned into a fixed error code."""
    try:
        return decide(fetch, private_pr=private_pr, pin_pr=pin_pr, repo=repo, private_repo=private_repo)
    except (KeyError, TypeError, ValueError, AttributeError) as error:
        raise GitHubError("UNEXPECTED_RESPONSE") from error
