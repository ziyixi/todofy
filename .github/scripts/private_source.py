"""Find the newest released private source on a parent source's history; the public log gets codes and SHAs only.

A private release records a GitHub deployment in the `private` environment with the workflow token. Its payload names
the released private commit (`private_sha`) and the parent commit whose gitlink pinned it (`parent_sha`, also the
record's ref). Home's release and the resource reconciliation read their private inputs from the newest such record
that succeeded, whose parent is the selected parent source or one of its ancestors and pins that private commit. A
record that claims to be one but is malformed, pins another commit or names an older parent than the verified record
before it fails closed; a record of anyone else, an unfinished or failed release and a parent off the source's history
are skipped.

`forward` is Private release's check inside the private release lock, before any private action, for a caller that
releases a source other than main's head (the Private lane, Private operations `release`): the source must be on main's
history and be the newest released parent on main or descend from it, so a release never puts an older pin back.
"""

import argparse
import http.client
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Sequence
from typing import Any, TypeGuard

SHA = re.compile(r"[0-9a-f]{40}")
REPOSITORY = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")
# Private release records are written with the workflow token, so their creator is github-actions[bot]; a record by
# any other creator is skipped.
CREATOR = "github-actions[bot]"
RECORDS = 100
STATUSES = 10
ATTEMPTS = 3
RETRY_SECONDS = (2, 5)
# GitHub Actions can answer `/actions/runs/<id>/jobs` for a freshly created or completed run with 404 while its jobs
# index catches up (observed 2026-12-25 across Deploy, Deploy state and Private lane); every other 404 fails at once.
JOBS_RETRY_SECONDS = (2, 5, 15)
ACTIONS_RUN_JOBS = re.compile(r"/repos/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/actions/runs/[1-9][0-9]*/jobs(?:\?.*)?\Z")
TIMEOUT_SECONDS = 20
MAX_BYTES = 4_000_000
# A comparison's second page of one commit keeps `status` without the changed files: GitHub lists up to 300 of them,
# with their patches, only on the first page, which grows with every busy commit (1.09 MB for 11 on 2026-12-15, when
# the private release's 1 MB reader failed on it). tools/cloud-release and tools/deploy-state read the same page.
COMPARE_STATUS_PAGE = "?per_page=1&page=2"

UNRELEASED = "PRIVATE_SOURCE_UNRELEASED"
UNAVAILABLE = "PRIVATE_SOURCE_UNAVAILABLE"
RECORD_INVALID = "PRIVATE_SOURCE_RECORD_INVALID"
INPUT_INVALID = "PRIVATE_SOURCE_INPUT_INVALID"
NOT_ON_MAIN = "PRIVATE_SOURCE_NOT_ON_MAIN"
SUPERSEDED = "PRIVATE_SOURCE_SUPERSEDED"
CODES = {UNRELEASED, UNAVAILABLE, RECORD_INVALID, INPUT_INVALID, NOT_ON_MAIN, SUPERSEDED}
TRANSPORT = (OSError, http.client.HTTPException)
# A GET of a GitHub API path ("/repos/..."): its decoded JSON body, unvalidated until the reader checks its shape.
type Api = Callable[[str], object]


class Refused(Exception):
    """A fixed public code; the only detail a failure carries."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        # A redirect would carry the token to another address.
        return None


class GitHub:
    """GET-only GitHub API reads with the job token: three attempts, 2 s and 5 s apart, on 429, 5xx or a transport
    failure; `/actions/runs/<id>/jobs` also retries transient 404s (2 s, 5 s and 15 s apart) for freshly completed
    runs. Any other answer (a redirect or any other 404, for example) fails at once. Bodies never reach the log."""

    def __init__(
        self,
        token: str,
        *,
        base: str | None = None,
        opener: urllib.request.OpenerDirector | None = None,
        sleep: Callable[[float], object] = time.sleep,
    ) -> None:
        if not token:
            raise Refused(INPUT_INVALID)
        self.token = token
        self.base = (base or os.environ.get("GITHUB_API_URL") or "https://api.github.com").rstrip("/")
        self.opener = opener or urllib.request.build_opener(_NoRedirect)
        self.sleep = sleep

    def __call__(self, path: str) -> object:
        if not path.startswith("/repos/") or any(character in path for character in "\r\n #"):
            raise Refused(INPUT_INVALID)
        request = urllib.request.Request(
            self.base + path,
            method="GET",
            headers={
                "Authorization": "Bearer " + self.token,
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
                "User-Agent": "personal-cloud-private-source",
            },
        )
        jobs_listing = ACTIONS_RUN_JOBS.fullmatch(path) is not None
        waits = JOBS_RETRY_SECONDS if jobs_listing else RETRY_SECONDS
        for attempt in range(len(waits) + 1):
            last = attempt == len(waits)
            try:
                with self.opener.open(request, timeout=TIMEOUT_SECONDS) as response:
                    if response.status != 200:
                        raise Refused(UNAVAILABLE)
                    body = response.read(MAX_BYTES + 1)
                if len(body) > MAX_BYTES:
                    raise Refused(UNAVAILABLE)
                try:
                    return json.loads(body)
                except (ValueError, RecursionError):
                    raise Refused(UNAVAILABLE) from None
            except urllib.error.HTTPError as failure:
                failure.close()
                retryable = failure.code == 429 or failure.code >= 500 or (jobs_listing and failure.code == 404)
                if last or not retryable:
                    raise Refused(UNAVAILABLE) from None
            except TRANSPORT:
                if last:
                    raise Refused(UNAVAILABLE) from None
            self.sleep(waits[attempt])
        raise Refused(UNAVAILABLE)


def _sha(value: object) -> TypeGuard[str]:
    return isinstance(value, str) and SHA.fullmatch(value) is not None


def _identity(record: object) -> tuple[int, str, str] | None:
    """(id, private_sha, parent_sha) of a workflow's private release record; None for anyone else's record."""
    if not isinstance(record, dict):
        raise Refused(RECORD_INVALID)
    creator = record.get("creator")
    if not isinstance(creator, dict) or creator.get("login") != CREATOR:
        return None
    payload = record.get("payload")
    payload = payload if isinstance(payload, dict) else {}
    identifier, private_sha, parent_sha = record.get("id"), payload.get("private_sha"), payload.get("parent_sha")
    if (
        type(identifier) is not int
        or identifier <= 0
        or not _sha(private_sha)
        or not _sha(parent_sha)
        or record.get("sha") != parent_sha
    ):
        raise Refused(RECORD_INVALID)
    return identifier, private_sha, parent_sha


def _succeeded(api: Api, base: str, identifier: int) -> bool:
    """Whether the record's newest status is a success, or inactive (a later success) after its own success."""
    statuses = api(f"{base}/deployments/{identifier}/statuses?per_page={STATUSES}")
    if not isinstance(statuses, list) or not all(isinstance(status, dict) for status in statuses):
        raise Refused(UNAVAILABLE)
    states = [status.get("state") for status in statuses[:STATUSES]]
    return bool(states) and (states[0] == "success" or (states[0] == "inactive" and "success" in states[1:]))


def _contains(api: Api, base: str, older: str, newer: str) -> bool:
    """Whether `older` is `newer` or one of its ancestors."""
    comparison = api(f"{base}/compare/{older}...{newer}" + COMPARE_STATUS_PAGE)
    status = comparison.get("status") if isinstance(comparison, dict) else None
    if status not in ("ahead", "identical", "behind", "diverged"):
        raise Refused(UNAVAILABLE)
    return status in ("ahead", "identical")


def _gitlink(api: Api, base: str, ref: str) -> str:
    pinned = api(f"{base}/contents/private?ref={ref}")
    if not isinstance(pinned, dict) or pinned.get("type") != "submodule" or not _sha(pinned.get("sha")):
        raise Refused(RECORD_INVALID)
    return pinned["sha"]


def _verified(api: Api, base: str, record: object, source_sha: str) -> tuple[str, str, bool] | None:
    """(private_sha, parent_sha, deferred) when the record is a successful release on source's history, else None."""
    identity = _identity(record)
    if identity is None:
        return None
    identifier, private_sha, parent_sha = identity
    if not _succeeded(api, base, identifier) or not _contains(api, base, parent_sha, source_sha):
        return None
    if _gitlink(api, base, parent_sha) != private_sha:
        raise Refused(RECORD_INVALID)
    payload = record.get("payload") if isinstance(record, dict) else None
    deferred = isinstance(payload, dict) and payload.get("deferred") is True
    return private_sha, parent_sha, deferred


def released_state(api: Api, repository: object, source_sha: str) -> tuple[str, str, bool]:
    """(private_sha, parent_sha, deferred) of the newest verified private release record on `source_sha`'s history.

    The newest 100 records are read newest first. The newest verified record must not name an older parent than the
    next verified record does. `deferred` is True when that release deferred one or more private apps.
    """
    if not isinstance(repository, str) or not REPOSITORY.fullmatch(repository) or not _sha(source_sha):
        raise Refused(INPUT_INVALID)
    base = "/repos/" + repository
    try:
        records = api(f"{base}/deployments?environment=private&per_page={RECORDS}")
        if not isinstance(records, list):
            raise Refused(UNAVAILABLE)
        newest = None
        for record in records[:RECORDS]:
            found = _verified(api, base, record, source_sha)
            if found is None:
                continue
            if newest is None:
                newest = found
                continue
            if found[1] != newest[1] and _contains(api, base, newest[1], found[1]):
                raise Refused(RECORD_INVALID)
            return newest
    except (KeyError, TypeError, AttributeError, ValueError):
        raise Refused(RECORD_INVALID) from None
    if newest is None:
        raise Refused(UNRELEASED)
    return newest


def released(api: Api, repository: object, source_sha: str) -> tuple[str, str]:
    """(private_sha, parent_sha) of the newest verified private release record on `source_sha`'s history."""
    private_sha, parent_sha, _ = released_state(api, repository, source_sha)
    return private_sha, parent_sha


def forward(api: Api, repository: str, source_sha: str) -> None:
    """Refuses unless `source_sha` may be released now: main's head or one of its ancestors (NOT_ON_MAIN), and the
    newest released parent on main's history is it or one of its ancestors (SUPERSEDED). Nothing released yet passes."""
    if not isinstance(repository, str) or not REPOSITORY.fullmatch(repository) or not _sha(source_sha):
        raise Refused(INPUT_INVALID)
    base = "/repos/" + repository
    try:
        ref = api(f"{base}/git/ref/heads/main")
        target = ref.get("object") if isinstance(ref, dict) else None
        if not isinstance(target, dict) or target.get("type") != "commit" or not _sha(target.get("sha")):
            raise Refused(UNAVAILABLE)
        head = target["sha"]
        if head != source_sha and not _contains(api, base, source_sha, head):
            raise Refused(NOT_ON_MAIN)
    except (KeyError, TypeError, AttributeError, ValueError):
        raise Refused(UNAVAILABLE) from None
    try:
        _, parent = released(api, repository, head)
    except Refused as refused:
        if str(refused) == UNRELEASED:
            return
        raise
    try:
        if not _contains(api, base, parent, source_sha):
            raise Refused(SUPERSEDED)
    except (KeyError, TypeError, AttributeError, ValueError):
        raise Refused(UNAVAILABLE) from None


def pending(api: Api, repository: str, source_sha: str, gitlink: str) -> bool:
    """Whether the pinned gitlink differs from the released private source; any failure to read it counts as pending."""
    try:
        private_sha, _ = released(api, repository, source_sha)
    except Exception:  # noqa: BLE001 - Fail closed: an unknown released source is not the gitlink.
        return True
    # A released source is always a full SHA, so an invalid gitlink differs from it too.
    return private_sha != gitlink


def main(argv: Sequence[str] | None = None, api: Api | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("released", "pending", "forward"))
    parser.add_argument("--source-sha", required=True)
    parser.add_argument("--gitlink", default="")
    args = parser.parse_args(argv)
    repository = os.environ.get("GITHUB_REPOSITORY", "")
    try:
        if args.operation != "pending" and args.gitlink:
            raise Refused(INPUT_INVALID)
        api = api or GitHub(os.environ.get("GH_TOKEN", ""))
        if args.operation == "forward":
            forward(api, repository, args.source_sha)
            print("PRIVATE_SOURCE_FORWARD")
            return 0
        if args.operation == "pending":
            waiting = pending(api, repository, args.source_sha, args.gitlink)
            print("pending=" + str(waiting).lower())
            return 0
        private_sha, parent_sha = released(api, repository, args.source_sha)
    except Refused as refused:
        code = str(refused) if str(refused) in CODES else UNAVAILABLE
        print("::error::" + code)
        return 1
    except Exception:  # noqa: BLE001 - Unexpected details may carry private response content.
        print("::error::" + UNAVAILABLE)
        return 1
    print("private_sha=" + private_sha)
    print("parent_sha=" + parent_sha)
    return 0


if __name__ == "__main__":
    sys.exit(main())
