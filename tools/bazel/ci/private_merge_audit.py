"""Check that every private pull request merged in a window had a green pin run before it merged.

The weekly CI health run (docs/ci-health.md) asks it after the fact, because `merge_ready.py --private-pr` is a step
an agent takes, not a gate GitHub enforces. For each private pull request merged since `--since` (never before
RULE_START, when the rule reached main), it looks for a parent `CI and deploy` push run created before the merge
whose head pins the private pull request's head, or an earlier commit of it from which the head differs only in
handoff notes (private_handoff.py), and judges each such run as it stood at the merge time with the same
rule as `merge_ready.py --private-pr`: every job finished and green or skipped, `Private order` included, apart from
the pin job and the two jobs that only gather it. A job that finished after the merge counts as unfinished then.

A branch that carries other branches brings their pull requests along: GitHub marks each of them merged with it, though
only the carrier's head had a run. So a head without a green run of its own also passes when it is an ancestor of an
approved head (one of the window whose own run passed) and that head's run was created, and green, before this merge.
The time matters: every later head contains all earlier ones.

It reads GitHub through `gh api` (one read per branch commit of the window, several at once, and for a head without a
green run one per approved head until one covers it) and never writes. One line per merged private pull request, then a
summary:

    PRIVATE_MERGE_AUDIT private_pr=<n> merged_at=<time> head=<sha> verdict=OK run=<id> [covered_by=<approved head>]
    PRIVATE_MERGE_AUDIT ... verdict=NO_PIN_RUN|NO_CHECKS|UNFINISHED|ORDER_RED|CHECKS_RED run=<id|none>
    PRIVATE_MERGE_AUDIT_SUMMARY since=<time> merged=<n> ok=<n> flagged=<n>

When nothing passes, the verdict is that of the newest pin run created before the merge. Exit 0 when nothing is
flagged, 1 otherwise, 2 with one `PRIVATE_MERGE_AUDIT_ERROR <code>` line on stderr when GitHub cannot be read. A
re-run that finished after the merge replaces the attempt GitHub lists, so such a run reads UNFINISHED.
"""

from __future__ import annotations

import argparse
import sys
from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from typing import Any

from private_handoff import compare
from private_merge import GATHERING_JOBS, PIN_JOB, WORKFLOW, Fetch, GitHubError, commits, gh_api, jobs, judge

PAGE = 100
MAX_PAGES = 10  # GitHub lists at most 1,000 runs per filtered query, so runs are read one day at a time
READERS = 8
GATE = "CI gate"
# The rule reached main then; earlier merges predate it and are not checked.
RULE_START = "2026-12-15T10:53:00Z"


def pages(fetch: Fetch, path: str, key: str | None) -> Any:
    """Yield the items of a paged list read, newest first, page by page (at most MAX_PAGES)."""
    for page in range(1, MAX_PAGES + 1):
        answer = fetch(f"{path}&per_page={PAGE}&page={page}")
        batch = answer[key] if key else answer
        yield from batch
        if len(batch) < PAGE:
            return


def merged_pulls(fetch: Fetch, private_repo: str, since: str) -> list[dict[str, Any]]:
    """The private pull requests merged at or after `since`, oldest merge first."""
    found = []
    for pull in pages(fetch, f"repos/{private_repo}/pulls?state=closed&sort=updated&direction=desc", None):
        if str(pull["updated_at"]) < since:
            break
        if pull.get("merged_at") and str(pull["merged_at"]) >= since:
            found.append(pull)
    return sorted(found, key=lambda pull: str(pull["merged_at"]))


def branch_runs(fetch: Fetch, repo: str, since: str, until: datetime) -> list[dict[str, Any]]:
    """The parent's `CI and deploy` branch push runs created from the day before the window opened."""
    day = datetime.fromisoformat(since).date() - timedelta(days=1)
    found: list[dict[str, Any]] = []
    while day <= until.date():
        path = f"repos/{repo}/actions/workflows/{WORKFLOW}/runs?event=push&created={day.isoformat()}"
        found += [run for run in pages(fetch, path, "workflow_runs") if run.get("head_branch") != "main"]
        day += timedelta(days=1)
    return found


def gitlink(fetch: Fetch, repo: str, sha: str) -> str:
    entry = fetch(f"repos/{repo}/contents/private?ref={sha}")
    return str(entry["sha"]) if isinstance(entry, dict) and entry.get("type") == "submodule" else ""


def at_merge(run_jobs: list[dict[str, Any]], merged_at: str) -> str:
    """The verdict on a run's jobs as they stood when the private pull request merged.

    Only the jobs that started before `CI gate` did count: the deploy jobs after it are skipped on branches, or
    cancelled when the re-pin push supersedes the run after the merge.
    """
    gate = next((job for job in run_jobs if job["name"] == GATE), None)
    gate_start = str(gate.get("started_at") or "~") if gate else "~"
    checks = [job for job in run_jobs if job is not gate and str(job.get("started_at") or "") <= gate_start]
    unfinished = [
        job
        for job in checks
        if job["name"] != PIN_JOB
        and job["name"] not in GATHERING_JOBS
        and job.get("conclusion") != "skipped"
        and (not job.get("completed_at") or str(job["completed_at"]) > merged_at)
    ]
    if unfinished:
        return "UNFINISHED"
    reason, _ = judge(checks)
    return {"": "OK", "PRIVATE_ORDER_FAILED": "ORDER_RED", "CHECKS_FAILED": "CHECKS_RED"}.get(reason, reason)


def verdict_on(fetch: Fetch, repo: str, runs: list[dict[str, Any]], merged_at: str) -> tuple[str, str]:
    """The newest passing run's verdict, else the newest run's; only runs created before the merge count."""
    verdict, chosen = "NO_PIN_RUN", "none"
    before = [run for run in runs if str(run["created_at"]) < merged_at]
    for run in sorted(before, key=lambda run: int(run["id"]), reverse=True):
        found = at_merge(jobs(fetch, repo, int(run["id"])), merged_at)
        if found == "OK" or chosen == "none":
            verdict, chosen = found, str(run["id"])
        if found == "OK":
            break
    return verdict, chosen


def own_verdict(
    fetch: Fetch, repo: str, private_repo: str, pull: dict[str, Any], pins: dict[str, list[dict[str, Any]]]
) -> tuple[str, str]:
    """The verdict and run of a merged pull request by the runs that pinned its own commits."""
    merged_at, head = str(pull["merged_at"]), str(pull["head"]["sha"])
    verdict, chosen = verdict_on(fetch, repo, pins.get(head, []), merged_at)
    if verdict != "OK":
        # The newest earlier commit a run pinned speaks for the head when only handoff notes changed since.
        earlier = [sha for sha in commits(fetch, private_repo, int(pull["number"])) if sha != head and sha in pins]
        if earlier and not compare(fetch, private_repo, earlier[-1], head)[0]:
            found, run_id = verdict_on(fetch, repo, pins[earlier[-1]], merged_at)
            if found == "OK" or chosen == "none":
                verdict, chosen = found, run_id
    return verdict, chosen


def contains(fetch: Fetch, repo: str, head: str, commit: str) -> bool:
    """Whether the commit is the head or one of its ancestors. The second page keeps the status without the files."""
    return fetch(f"repos/{repo}/compare/{commit}...{head}?per_page=1&page=2")["status"] in ("ahead", "identical")


def covering(
    fetch: Fetch,
    repo: str,
    private_repo: str,
    pull: dict[str, Any],
    approved: list[tuple[dict[str, Any], dict[str, Any]]],
) -> tuple[str, str]:
    """The approved head that contains the pull request's and its run, green before this merge; else two empty strings.

    The nearest merge is asked first: a carrier merges a second or two before the pull requests it brings along.
    """
    merged_at, head = str(pull["merged_at"]), str(pull["head"]["sha"])
    merged = datetime.fromisoformat(merged_at)
    nearest = sorted(approved, key=lambda pair: abs(datetime.fromisoformat(str(pair[0]["merged_at"])) - merged))
    for carrier, run in nearest:
        sha = str(carrier["head"]["sha"])
        if (
            str(run["created_at"]) < merged_at
            and contains(fetch, private_repo, sha, head)
            and verdict_on(fetch, repo, [run], merged_at)[0] == "OK"
        ):
            return sha, str(run["id"])
    return "", ""


def audit(fetch: Fetch, *, since: str, until: datetime, repo: str, private_repo: str) -> tuple[int, list[str]]:
    """The exit status and the lines to print."""
    pulls = merged_pulls(fetch, private_repo, since)
    runs = branch_runs(fetch, repo, since, until) if pulls else []
    shas = sorted({str(run["head_sha"]) for run in runs})
    with ThreadPoolExecutor(max_workers=READERS) as pool:
        links = dict(zip(shas, pool.map(lambda sha: gitlink(fetch, repo, sha), shas), strict=True))
    pins: dict[str, list[dict[str, Any]]] = {}
    for run in runs:
        pins.setdefault(links[str(run["head_sha"])], []).append(run)
    verdicts = [own_verdict(fetch, repo, private_repo, pull, pins) for pull in pulls]
    by_id = {str(run["id"]): run for run in runs}
    approved = [
        (pull, by_id[chosen]) for pull, (verdict, chosen) in zip(pulls, verdicts, strict=True) if verdict == "OK"
    ]
    lines, flagged = [], 0
    for pull, (verdict, chosen) in zip(pulls, verdicts, strict=True):
        line = (
            f"PRIVATE_MERGE_AUDIT private_pr={pull['number']} merged_at={pull['merged_at']} head={pull['head']['sha']}"
        )
        carrier, run_id = ("", "") if verdict == "OK" else covering(fetch, repo, private_repo, pull, approved)
        if carrier:
            lines.append(f"{line} verdict=OK run={run_id} covered_by={carrier}")
            continue
        flagged += verdict != "OK"
        lines.append(f"{line} verdict={verdict} run={chosen}")
    lines.append(
        f"PRIVATE_MERGE_AUDIT_SUMMARY since={since} merged={len(pulls)} ok={len(pulls) - flagged} flagged={flagged}"
    )
    return (1 if flagged else 0), lines


def main(argv: Sequence[str] | None = None, fetch: Fetch = gh_api) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--days", type=int, default=7, help="the window, in days back from now (default: 7)")
    parser.add_argument("--since", help="the window's start as an ISO time (overrides --days)")
    parser.add_argument("--repo", default="ziyixi/todofy", help="the parent repository")
    parser.add_argument("--private-repo", default="ziyixi/todofy-private", help="the private repository")
    args = parser.parse_args(argv)
    now = datetime.now(UTC)
    since = max(args.since or (now - timedelta(days=args.days)).strftime("%Y-%m-%dT%H:%M:%SZ"), RULE_START)
    try:
        status, lines = audit(fetch, since=since, until=now, repo=args.repo, private_repo=args.private_repo)
    except GitHubError as error:
        print(f"PRIVATE_MERGE_AUDIT_ERROR {error}", file=sys.stderr)
        return 2
    except (KeyError, TypeError, ValueError, AttributeError):
        print("PRIVATE_MERGE_AUDIT_ERROR UNEXPECTED_RESPONSE", file=sys.stderr)
        return 2
    for line in lines:
        print(line)
    return status


if __name__ == "__main__":
    sys.exit(main())
