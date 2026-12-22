"""Decide whether a private pull request may merge: its pin pull request's CI must be green apart from the pin job.

`merge_ready.py --private-pr <n> --pin-pr <m> --merge` is how a private pull request merges (docs/ci-cd.md "Public
half first"); without `--merge` it only answers. It reads and writes GitHub through `gh api`. The pin pull request is
the parent one whose gitlink pins the private pull request's head, or an earlier commit of it from which the head
differs only in handoff notes (private_handoff.py): archiving the branch's note needs no new pin and no new run. The
newest `CI and deploy` run of the pin's head must have finished with every job green or skipped, `Private order`
included, except the job that requires the pinned commit on the private main: that one fails until the private pull
request merges, and so do the two jobs that only gather it (the private check's last job and `CI gate`). It prints one
line, then up to MAX_LISTED details (failing jobs, other changed files, handoff findings), one per line:

    PRIVATE_MERGE_READY private_pr=<n> pin_pr=<m> private_head=<sha> pin_head=<sha> [pinned=<sha> notes=<n>]
        run=<id> order=<ran|not_run>
    PRIVATE_MERGE_WAIT reason=NO_RUN|RUNNING ...
    PRIVATE_MERGE_REFUSED reason=PRIVATE_PR_NOT_OPEN|PIN_PR_NOT_OPEN|RUN_CANCELLED ...
    PRIVATE_MERGE_REFUSED reason=PIN_MISMATCH ... pinned=<sha> [files=<n>]
    PRIVATE_MERGE_REFUSED reason=HANDOFF_CHECK_FAILED ... pinned=<sha> findings=<n>
    PRIVATE_MERGE_REFUSED reason=PRIVATE_ORDER_FAILED|CHECKS_FAILED|NO_CHECKS ... jobs=<n>

READY exits 0, and with `--merge` the same call then merges exactly the head it judged (`sha=<private_head>`), so a
commit pushed meanwhile stops the merge instead of joining it:

    PRIVATE_MERGED private_pr=<n> private_head=<sha> commit=<sha>
    PRIVATE_MERGE_REFUSED reason=HEAD_MOVED|NOT_MERGEABLE private_pr=<n> private_head=<sha>

A merge commit holds the pinned commit: re-run the pin run's failed jobs and merge the parent. Only after
`--merge squash` must the parent pin the printed commit. WAIT and REFUSED exit 1. A red `Private order` means the
private change needs the pin's public files: land them on main on their own first. A cancelled run (a newer push
superseded it, or someone stopped it) proves nothing: re-run it. Neither does a run without a private check that passed
(NO_CHECKS), such as one GitHub ended with no jobs because the workflow file is invalid. Errors exit 2 with one
`MERGE_READY_ERROR <code>` line on stderr; after MERGE_FAILED ask again, because the merge may have gone through
(PRIVATE_PR_NOT_OPEN then).
"""

from __future__ import annotations

import json
import subprocess
from collections.abc import Callable, Mapping
from typing import Any

import private_handoff

MAX_LISTED = 20
WORKFLOW = "ci.yml"
PIN_JOB = "Private Bazel / Require the pinned private commit on the private main"
# They only gather the pin job's result, so they fail with it.
GATHERING_JOBS = frozenset({"Private Bazel / Build and test pinned private sources", "CI gate"})
CHECK_PREFIX = "Private Bazel / "
ORDER_PREFIX = "Private order / "
GREEN = frozenset({"success", "skipped"})
# GitHub's answers to a merge it does not make: the head is another commit now, or the merge is not possible.
MERGE_REFUSALS = {"(HTTP 409)": "HEAD_MOVED", "(HTTP 405)": "NOT_MERGEABLE"}

Fetch = Callable[[str], Any]
Put = Callable[[str, Mapping[str, str]], Any]
Merge = Callable[[str], tuple[int, str]]


class GitHubError(Exception):
    """A fixed error code for a GitHub call that failed or returned an unexpected shape."""


class MergeRefused(Exception):
    """GitHub did not merge; it carries one of MERGE_REFUSALS' reasons."""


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


def gh_put(path: str, fields: Mapping[str, str]) -> Any:
    """One GitHub REST PUT through the gh CLI."""
    arguments = [argument for name, value in fields.items() for argument in ("-f", f"{name}={value}")]
    try:
        result = subprocess.run(
            ["gh", "api", "-X", "PUT", path, *arguments], capture_output=True, text=True, check=False
        )
    except OSError as error:
        raise GitHubError("GH_UNAVAILABLE") from error
    if result.returncode != 0:
        for status, reason in MERGE_REFUSALS.items():
            if status in result.stderr:
                raise MergeRefused(reason)
        raise GitHubError("MERGE_FAILED")
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise GitHubError("MERGE_FAILED") from error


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


def commits(fetch: Fetch, repo: str, number: int) -> list[str]:
    """The pull request's commits, oldest first (GitHub lists at most 250)."""
    found: list[str] = []
    for page in range(1, 4):
        batch = fetch(f"repos/{repo}/pulls/{number}/commits?per_page=100&page={page}")
        found.extend(str(commit["sha"]) for commit in batch)
        if len(batch) < 100:
            break
    return found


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
    """("", []) when the run is green apart from the pin job and a private check passed in it, else the refusal reason
    and the failing jobs."""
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
    if failing:
        return "CHECKS_FAILED", failing
    checked = any(
        job["name"].startswith(CHECK_PREFIX) and job["name"] != PIN_JOB and job.get("conclusion") == "success"
        for job in run_jobs
    )
    return ("" if checked else "NO_CHECKS"), []


def matches_pin(fetch: Fetch, repo: str, number: int, head: str, gitlink: str) -> tuple[str, str, list[str]]:
    """(refusal reason, fields for the answer, details): whether the pinned commit's run speaks for the head."""
    if gitlink == head:
        return "", "", []
    if gitlink not in commits(fetch, repo, number):
        return "PIN_MISMATCH", f" pinned={gitlink}", []
    reason, found = private_handoff.compare(fetch, repo, gitlink, head)
    counted = {"": "notes", "PIN_MISMATCH": "files"}.get(reason, "findings")
    return reason, f" pinned={gitlink} {counted}={len(found)}", found if reason else []


def listed(details: list[str]) -> list[str]:
    return [f"  {detail}" for detail in details[:MAX_LISTED]]


def merger(put: Put, repo: str, number: int, method: str, message: str = "") -> Merge:
    """Merge the pull request at one head: (exit status, the line to print)."""

    def merge(head: str) -> tuple[int, str]:
        title, _, body = message.strip().partition("\n")
        fields = {"sha": head, "merge_method": method}
        if title:
            fields |= {"commit_title": title, "commit_message": body.strip()}
        ids = f"private_pr={number} private_head={head}"
        try:
            answer = put(f"repos/{repo}/pulls/{number}/merge", fields)
        except MergeRefused as refusal:
            return 1, f"PRIVATE_MERGE_REFUSED reason={refusal} {ids}"
        return 0, f"PRIVATE_MERGED {ids} commit={answer['sha']}"

    return merge


def decide(
    fetch: Fetch, *, private_pr: int, pin_pr: int, repo: str, private_repo: str, merge: Merge | None = None
) -> tuple[int, list[str]]:
    """The exit status and the lines to print; a READY head goes straight to `merge`, when given."""
    ids = f"private_pr={private_pr} pin_pr={pin_pr}"
    private_head = open_head(fetch, private_repo, private_pr)
    if not private_head:
        return 1, [f"PRIVATE_MERGE_REFUSED reason=PRIVATE_PR_NOT_OPEN {ids}"]
    pin_head = open_head(fetch, repo, pin_pr)
    if not pin_head:
        return 1, [f"PRIVATE_MERGE_REFUSED reason=PIN_PR_NOT_OPEN {ids}"]
    ids += f" private_head={private_head} pin_head={pin_head}"
    reason, fields, details = matches_pin(fetch, private_repo, private_pr, private_head, pinned(fetch, repo, pin_head))
    ids += fields
    if reason:
        return 1, [f"PRIVATE_MERGE_REFUSED reason={reason} {ids}", *listed(details)]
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
        return 1, [f"PRIVATE_MERGE_REFUSED reason={reason} {ids} jobs={len(failing)}", *listed(failing)]
    order = any(job["name"].startswith(ORDER_PREFIX) and job.get("conclusion") == "success" for job in run_jobs)
    ready = f"PRIVATE_MERGE_READY {ids} order={'ran' if order else 'not_run'}"
    if merge is None:
        return 0, [ready]
    status, line = merge(private_head)
    return status, [line] if status else [ready, line]


def ask(
    fetch: Fetch, *, private_pr: int, pin_pr: int, repo: str, private_repo: str, merge: Merge | None = None
) -> tuple[int, list[str]]:
    """decide(), with a response of an unexpected shape turned into a fixed error code."""
    try:
        return decide(fetch, private_pr=private_pr, pin_pr=pin_pr, repo=repo, private_repo=private_repo, merge=merge)
    except (KeyError, TypeError, ValueError, AttributeError) as error:
        raise GitHubError("UNEXPECTED_RESPONSE") from error
