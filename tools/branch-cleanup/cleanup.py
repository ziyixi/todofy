#!/usr/bin/env python3
"""Delete this repository's branches whose work is finished (docs/branch-hygiene.md "Finished branches").

The Branch cleanup workflow runs it with its own token. A branch goes only when nothing of its own would be lost and
nobody is working on it:

- `merged_pull_request`: a pull request from it merged at least a day ago with the branch's current commit;
- `in_default_branch`: the default branch already holds every commit of it, and its newest commit is at least two
  days old (a branch made from `main` a moment ago is someone's new work, not a leftover);
- `closed_pull_request`: a `claude/`, automated `codex/<task>-` (`ops-fix`, `docs`, `deps`, `rules`, `ci-health`,
  `review`, `security`), or `renovate/` branch whose pull request closed unmerged at least seven days ago with the
  branch's current commit. Manual interactive `codex/*` branches are never deleted on unmerged close. GitHub keeps that
  commit as the pull request's head, so the pull request page can restore the branch;
- `in_merged_pull_request`: another branch's pull request merged at least a day ago with every commit of it (its
  current commit is an ancestor of that pull request's head), as when work went on in a new branch and was
  squash-merged from there. The pull request search names the candidates and a comparison proves each one.

It never deletes the default branch, a kept name, a protected branch, a branch with an open pull request, or any
other branch with commits of its own: those are listed as kept with their reason. Without BRANCH_CLEANUP_APPLY=true
it only lists. Branch names of this repository are public; nothing else of a pull request is printed.

    GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/name python3 tools/branch-cleanup/cleanup.py
"""

from __future__ import annotations

import http.client
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

API_VERSION = "2022-11-28"
PAGE = 100
MAX_PAGES = 50
# Branches that hold something other than a change on its way to main: the Newsletter's published configuration and
# the observed deployment state (an orphan branch the Deploy state workflow writes).
KEPT_NAMES = frozenset({"published", "deploy-state"})
# Only these prefixes are deleted after an unmerged close: automated agent branches and Renovate's.
# Manual interactive `codex/*` branches stay outside CLOSED_PREFIXES so unmerged work is preserved.
CLOSED_PREFIXES = (
    "claude/",
    "codex/ops-fix-",
    "codex/docs-",
    "codex/deps-",
    "codex/rules-",
    "codex/ci-health-",
    "codex/review-",
    "codex/security-",
    "renovate/",
)
MERGED_AGE = timedelta(days=1)
CONTAINED_AGE = timedelta(days=2)
CLOSED_AGE = timedelta(days=7)

DELETE = "delete"
KEEP = "keep"

Send = Callable[[str, str], Any]


class ApiError(Exception):
    """GitHub refused or did not answer; carries a fixed code only."""


@dataclass(frozen=True)
class Pull:
    state: str
    head_sha: str
    merged_at: datetime | None
    closed_at: datetime | None
    number: int = 0


@dataclass(frozen=True)
class Branch:
    name: str
    sha: str
    protected: bool


def parse_time(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    return datetime.fromisoformat(value)


def http_send(token: str, base: str) -> Send:
    """A sender for GitHub's REST API: (method, path) -> decoded JSON (None for an empty answer)."""

    def send(method: str, path: str) -> Any:
        request = urllib.request.Request(
            base.rstrip("/") + path,
            method=method,
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": "Bearer " + token,
                "X-GitHub-Api-Version": API_VERSION,
                "User-Agent": "branch-cleanup/1",
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=30) as answer:
                body = answer.read()
        except urllib.error.HTTPError as error:
            raise ApiError(f"github_status_{error.code}") from None
        except (OSError, http.client.HTTPException):
            raise ApiError("github_unreachable") from None
        return json.loads(body) if body else None

    return send


def pages(send: Send, path: str) -> list[Any]:
    """Every item of a list, PAGE at a time, until a short page."""
    separator = "&" if "?" in path else "?"
    items: list[Any] = []
    for number in range(1, MAX_PAGES + 1):
        page = send("GET", f"{path}{separator}per_page={PAGE}&page={number}")
        if not isinstance(page, list):
            raise ApiError("github_invalid")
        items.extend(page)
        if len(page) < PAGE:
            return items
    raise ApiError("github_too_long")


def read_branches(send: Send, repository: str) -> list[Branch]:
    return [
        Branch(str(item["name"]), str(item["commit"]["sha"]), bool(item.get("protected")))
        for item in pages(send, f"/repos/{repository}/branches")
    ]


def read_pulls(send: Send, repository: str) -> dict[str, list[Pull]]:
    """Pull requests by head branch, only those whose head is in this repository (not a fork)."""
    found: dict[str, list[Pull]] = {}
    for item in pages(send, f"/repos/{repository}/pulls?state=all&sort=created&direction=desc"):
        head = item.get("head") or {}
        if (head.get("repo") or {}).get("full_name") != repository:
            continue
        pull = Pull(
            state=str(item.get("state")),
            head_sha=str(head.get("sha")),
            merged_at=parse_time(item.get("merged_at")),
            closed_at=parse_time(item.get("closed_at")),
            number=int(item.get("number") or 0),
        )
        found.setdefault(str(head.get("ref")), []).append(pull)
    return found


def by_pulls(branch: Branch, pulls: Iterable[Pull], now: datetime) -> tuple[str, str] | None:
    """The decision a branch's own pull requests make, or None when they make none. Only a pull request whose head is
    the branch's current commit counts: a commit pushed after it is work of its own."""
    pulls = list(pulls)
    if any(pull.state == "open" for pull in pulls):
        return KEEP, "open_pull_request"
    current = [pull for pull in pulls if pull.head_sha == branch.sha]
    for pull in current:
        if pull.merged_at is not None:
            return (
                (DELETE, "merged_pull_request") if now - pull.merged_at >= MERGED_AGE else (KEEP, "recent_pull_request")
            )
    if not branch.name.startswith(CLOSED_PREFIXES):
        return None
    for pull in current:
        if pull.closed_at is not None:
            return (
                (DELETE, "closed_pull_request") if now - pull.closed_at >= CLOSED_AGE else (KEEP, "recent_pull_request")
            )
    return None


def decide(
    branch: Branch,
    pulls: Iterable[Pull],
    default: str,
    contained: Callable[[Branch], tuple[bool, datetime | None]],
    now: datetime,
    *,
    absorbed: Callable[[Branch], datetime | None] | None = None,
) -> tuple[str, str]:
    """(DELETE or KEEP, reason) for one branch; `contained` says whether the default branch holds all of it and when
    its newest commit was made, and is asked only when nothing else decides; `absorbed` says when a merged pull request
    of another branch took all of it, and is asked only when the default branch does not hold it."""
    if branch.name == default or branch.name in KEPT_NAMES:
        return KEEP, "kept_name"
    if branch.protected:
        return KEEP, "protected"
    decided = by_pulls(branch, pulls, now)
    if decided is not None:
        return decided
    held, committed = contained(branch)
    if held:
        return (
            (DELETE, "in_default_branch") if committed and now - committed >= CONTAINED_AGE else (KEEP, "recent_branch")
        )
    merged_at = absorbed(branch) if absorbed else None
    if merged_at is None:
        return KEEP, "unmerged_work"
    return (DELETE, "in_merged_pull_request") if now - merged_at >= MERGED_AGE else (KEEP, "recent_pull_request")


def absorption(send: Send, repository: str, pulls: dict[str, list[Pull]]) -> Callable[[Branch], datetime | None]:
    """When the newest merged pull request holding every commit of a branch merged, or None. The search finds pull
    requests that contain the branch's current commit; only one whose head has that commit as an ancestor counts."""
    merged = {pull.number: pull for found in pulls.values() for pull in found if pull.merged_at and pull.number}

    def absorbed(branch: Branch) -> datetime | None:
        query = urllib.parse.quote(f"{branch.sha} repo:{repository} is:pr is:merged", safe=":/")
        try:
            found = send("GET", f"/search/issues?q={query}&per_page=10")
        except ApiError:
            return None  # the search is best effort: without it the branch is kept
        times = []
        for item in (found or {}).get("items") or []:
            pull = merged.get(int(item.get("number") or 0))
            if pull is not None and pull.merged_at is not None and holds(send, repository, branch.sha, pull.head_sha):
                times.append(pull.merged_at)
        return max(times, default=None)

    return absorbed


def holds(send: Send, repository: str, ancestor: str, head: str) -> bool:
    try:
        compare = send("GET", f"/repos/{repository}/compare/{ancestor}...{head}")
    except ApiError as error:
        if str(error) == "github_status_404":
            return False
        raise
    return isinstance(compare, dict) and compare.get("status") in {"ahead", "identical"}


def containment(send: Send, repository: str, default: str) -> Callable[[Branch], tuple[bool, datetime | None]]:
    def contained(branch: Branch) -> tuple[bool, datetime | None]:
        base = urllib.parse.quote(default, safe="")
        try:
            compare = send("GET", f"/repos/{repository}/compare/{base}...{branch.sha}")
        except ApiError as error:
            # GitHub answers 404 when the branch shares no history with the default branch (an orphan branch):
            # main holds none of it, so it is kept like any branch with commits of its own.
            if str(error) == "github_status_404":
                return False, None
            raise
        if not isinstance(compare, dict) or not isinstance(compare.get("ahead_by"), int):
            raise ApiError("github_invalid")
        commit = send("GET", f"/repos/{repository}/commits/{branch.sha}")
        committed = parse_time(((commit or {}).get("commit") or {}).get("committer", {}).get("date"))
        return compare["ahead_by"] == 0, committed

    return contained


def plan(send: Send, repository: str, now: datetime) -> list[tuple[Branch, str, str]]:
    default = str((send("GET", f"/repos/{repository}") or {}).get("default_branch") or "")
    if not default:
        raise ApiError("github_invalid")
    pulls = read_pulls(send, repository)
    contained = containment(send, repository, default)
    absorbed = absorption(send, repository, pulls)
    return [
        (branch, *decide(branch, pulls.get(branch.name, ()), default, contained, now, absorbed=absorbed))
        for branch in sorted(read_branches(send, repository), key=lambda branch: branch.name)
    ]


def apply(send: Send, repository: str, decisions: list[tuple[Branch, str, str]]) -> list[tuple[Branch, str, str]]:
    """Deletes the DELETE branches; one that GitHub refuses is kept as `delete_refused` and the rest go on."""
    done: list[tuple[Branch, str, str]] = []
    for branch, action, reason in decisions:
        if action != DELETE:
            done.append((branch, action, reason))
            continue
        try:
            send("DELETE", f"/repos/{repository}/git/refs/heads/{urllib.parse.quote(branch.name, safe='/')}")
        except ApiError:
            done.append((branch, KEEP, "delete_refused"))
            continue
        done.append((branch, "deleted", reason))
    return done


def summary(decisions: list[tuple[Branch, str, str]], applied: bool) -> str:
    lines = [
        "## Branch cleanup" + ("" if applied else " (list only)"),
        "",
        "| Branch | Action | Reason |",
        "| --- | --- | --- |",
    ]
    lines += [f"| `{branch.name}` | {action} | {reason} |" for branch, action, reason in decisions]
    return "\n".join(lines) + "\n"


def main(environ: dict[str, str] | None = None, send: Send | None = None, now: datetime | None = None) -> int:
    environ = dict(os.environ) if environ is None else environ
    repository = environ.get("GITHUB_REPOSITORY", "")
    token = environ.get("GITHUB_TOKEN", "")
    if not repository or (send is None and not token):
        print("::error::BRANCH_CLEANUP_INPUT_MISSING")
        return 2
    send = send or http_send(token, environ.get("GITHUB_API_URL", "https://api.github.com"))
    applied = environ.get("BRANCH_CLEANUP_APPLY") == "true"
    try:
        decisions = plan(send, repository, now or datetime.now(UTC))
        if applied:
            decisions = apply(send, repository, decisions)
    except ApiError as error:
        print(f"::error::BRANCH_CLEANUP_FAILED code={error}")
        return 1
    text = summary(decisions, applied)
    print(text)
    if environ.get("GITHUB_STEP_SUMMARY"):
        with open(environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as handle:
            handle.write(text)
    counts = {action: sum(1 for _, done, _ in decisions if done == action) for action in ("deleted", DELETE, KEEP)}
    print(f"BRANCH_CLEANUP deleted={counts['deleted']} to_delete={counts[DELETE]} kept={counts[KEEP]}")
    refused = any(reason == "delete_refused" for _, _, reason in decisions)
    return 1 if refused else 0


if __name__ == "__main__":
    sys.exit(main())
