"""What lives on GitHub besides the Git data (tools/code-backup/README.md "What it holds").

`export` reads one repository's pull requests, issues, comments, releases, labels, milestones, environments and rulesets
through GitHub's REST API with the workflow's own read-only token, keeping the fields a person would need again (the
text, who, when, which commits) and none of the API's URLs. Repository variables are not kept: a workflow can read
them only by printing them into its public log, and the repository's code names each one. `download_asset` fetches
one release asset from its public download address, checked against the size and SHA-256 digest the API reports.
Failures are fixed codes (jobkit), never an answer's text.
"""

from __future__ import annotations

import hashlib
import json
import re
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from typing import Any

from jobkit import JobError, Response, declare_codes, request

API_VERSION = "2022-11-28"
PAGE = 100
# A repository with more than this many pages of one list is refused rather than read without end.
MAX_PAGES = 200
MAX_PAGE_BYTES = 16 << 20
MAX_ASSET_BYTES = 32 << 20
NEXT = re.compile(r'<([^>]+)>;\s*rel="next"')
DIGEST = re.compile(r"sha256:([0-9a-f]{64})")
# A test's GitHub listens on this machine.
DOWNLOAD = re.compile(r"(?:https://|http://127\.0\.0\.1:\d+/)\S+")

declare_codes(
    {
        "github_refused": "GitHub's API refused a read the export needs",
        "github_unreachable": "GitHub's API did not answer",
        "github_invalid": "an API answer is not the documented shape",
        "github_too_long": "a list has more pages than the export reads",
        "asset_unreachable": "a release asset could not be downloaded",
        "asset_mismatch": "a downloaded release asset differs from the size or digest GitHub reports",
    }
)

Send = Callable[..., Response]


class Api:
    """GitHub's REST API for one repository, read with a bearer token, page by page."""

    def __init__(self, base: str, repository: str, token: str, *, transport: Send | None = None) -> None:
        self.base = base.rstrip("/")
        self.repository = repository
        self.token = token
        self.transport = transport
        self.requests = 0

    def _get(self, url: str) -> Response:
        self.requests += 1
        options: dict[str, Any] = {} if self.transport is None else {"transport": self.transport}
        return request(
            url,
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": "Bearer " + self.token,
                "X-GitHub-Api-Version": API_VERSION,
            },
            limit=MAX_PAGE_BYTES,
            **options,
        )

    def one(self, path: str, *, optional: bool = False) -> Any:
        """One object; with `optional`, None where the token may not read it (403, 404)."""
        answer = self._get(f"{self.base}/repos/{self.repository}{path}")
        if optional and answer.status in (403, 404):
            return None
        return _decode(answer)

    def pages(self, path: str, *, key: str | None = None, optional: bool = False) -> list[Any] | None:
        """Every item of a list, following GitHub's `Link: rel="next"` (`key` names the list in a wrapping object)."""
        separator = "&" if "?" in path else "?"
        url: str | None = f"{self.base}/repos/{self.repository}{path}{separator}per_page={PAGE}"
        items: list[Any] = []
        for _ in range(MAX_PAGES):
            if url is None:
                return items
            answer = self._get(url)
            if optional and answer.status in (403, 404):
                return None
            page = _decode(answer)
            page = page.get(key) if key is not None and isinstance(page, dict) else page
            if not isinstance(page, list):
                raise JobError("github_invalid")
            items.extend(page)
            found = NEXT.search(answer.headers.get("link", ""))
            url = found.group(1) if found else None
            if url is not None and not url.startswith(self.base + "/"):
                raise JobError("github_invalid")
        raise JobError("github_too_long")


def _decode(answer: Response) -> Any:
    if answer.status != 200:
        raise JobError("github_refused" if answer.status else "github_unreachable")
    if len(answer.body) > MAX_PAGE_BYTES:
        raise JobError("github_invalid")
    try:
        return json.loads(answer.body)
    except ValueError:
        raise JobError("github_invalid") from None


def _login(value: Any) -> str | None:
    return value.get("login") if isinstance(value, dict) else None


def _labels(value: Any) -> list[str]:
    return [label["name"] for label in value or [] if isinstance(label, dict) and "name" in label]


def _pull(item: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "number": item.get("number"),
        "title": item.get("title"),
        "body": item.get("body"),
        "state": item.get("state"),
        "draft": item.get("draft"),
        "user": _login(item.get("user")),
        "labels": _labels(item.get("labels")),
        "created_at": item.get("created_at"),
        "updated_at": item.get("updated_at"),
        "closed_at": item.get("closed_at"),
        "merged_at": item.get("merged_at"),
        "merge_commit_sha": item.get("merge_commit_sha"),
        "head": {"ref": (item.get("head") or {}).get("ref"), "sha": (item.get("head") or {}).get("sha")},
        "base": {"ref": (item.get("base") or {}).get("ref"), "sha": (item.get("base") or {}).get("sha")},
    }


def _issue(item: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "number": item.get("number"),
        "title": item.get("title"),
        "body": item.get("body"),
        "state": item.get("state"),
        "state_reason": item.get("state_reason"),
        "user": _login(item.get("user")),
        "labels": _labels(item.get("labels")),
        "milestone": (item.get("milestone") or {}).get("title"),
        "created_at": item.get("created_at"),
        "updated_at": item.get("updated_at"),
        "closed_at": item.get("closed_at"),
    }


def _number(url: Any) -> int | None:
    """The issue or pull request number at the end of an API URL (comments name theirs only that way)."""
    found = re.search(r"/(\d+)$", url) if isinstance(url, str) else None
    return int(found.group(1)) if found else None


def _comment(item: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": item.get("id"),
        "issue": _number(item.get("issue_url")),
        "user": _login(item.get("user")),
        "created_at": item.get("created_at"),
        "updated_at": item.get("updated_at"),
        "body": item.get("body"),
    }


def _review_comment(item: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "id": item.get("id"),
        "pull": _number(item.get("pull_request_url")),
        "in_reply_to": item.get("in_reply_to_id"),
        "user": _login(item.get("user")),
        "path": item.get("path"),
        "line": item.get("line"),
        "commit": item.get("commit_id"),
        "created_at": item.get("created_at"),
        "updated_at": item.get("updated_at"),
        "body": item.get("body"),
    }


def asset_digest(asset: Mapping[str, Any]) -> str | None:
    found = DIGEST.fullmatch(str(asset.get("digest") or ""))
    return found.group(1) if found else None


def _release(item: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "tag": item.get("tag_name"),
        "name": item.get("name"),
        "body": item.get("body"),
        "draft": item.get("draft"),
        "prerelease": item.get("prerelease"),
        "target": item.get("target_commitish"),
        "created_at": item.get("created_at"),
        "published_at": item.get("published_at"),
        "assets": [
            {
                "name": asset.get("name"),
                "size": asset.get("size"),
                "content_type": asset.get("content_type"),
                "sha256": asset_digest(asset),
            }
            for asset in item.get("assets") or []
            if isinstance(asset, dict)
        ],
    }


def export(api: Api, *, exported: str) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """The repository's GitHub-only records as one JSON-ready document, and its releases as the API lists them."""
    info = api.one("") or {}
    pulls = api.pages("/pulls?state=all&sort=created&direction=asc") or []
    issues = api.pages("/issues?state=all&sort=created&direction=asc") or []
    releases = api.pages("/releases") or []
    document = {
        "format": "github-metadata-v1",
        "repository": api.repository,
        "exported": exported,
        "info": {
            field: info.get(field)
            for field in (
                "description",
                "homepage",
                "topics",
                "default_branch",
                "visibility",
                "has_issues",
                "has_wiki",
                "allow_squash_merge",
                "allow_merge_commit",
                "allow_rebase_merge",
                "delete_branch_on_merge",
                "created_at",
            )
        },
        "pulls": [_pull(item) for item in pulls if isinstance(item, dict)],
        "issues": [_issue(item) for item in issues if isinstance(item, dict) and "pull_request" not in item],
        "issue_comments": [_comment(item) for item in api.pages("/issues/comments") or [] if isinstance(item, dict)],
        "review_comments": [
            _review_comment(item) for item in api.pages("/pulls/comments") or [] if isinstance(item, dict)
        ],
        "releases": [_release(item) for item in releases if isinstance(item, dict)],
        "labels": [
            {"name": item.get("name"), "color": item.get("color"), "description": item.get("description")}
            for item in api.pages("/labels") or []
            if isinstance(item, dict)
        ],
        "milestones": [
            {field: item.get(field) for field in ("number", "title", "description", "state", "due_on")}
            for item in api.pages("/milestones?state=all") or []
            if isinstance(item, dict)
        ],
        # Readable only with more than a read token on some plans: None when GitHub refuses.
        "environments": api.pages("/environments", key="environments", optional=True),
        "rulesets": api.pages("/rulesets", optional=True),
    }
    return document, [item for item in releases if isinstance(item, dict)]


class _NoAuthRedirect(urllib.request.HTTPRedirectHandler):
    """Release downloads redirect to GitHub's object storage; nothing secret is sent, so following them is safe."""


def download_asset(asset: Mapping[str, Any], *, opener: Callable[..., Any] | None = None) -> tuple[bytes, str]:
    """A public release asset's bytes and SHA-256, checked against the size and digest the API reports."""
    url, size = asset.get("browser_download_url"), asset.get("size")
    if not isinstance(url, str) or not DOWNLOAD.fullmatch(url) or not isinstance(size, int) or size <= 0:
        raise JobError("github_invalid")
    if size > MAX_ASSET_BYTES:
        raise JobError("asset_mismatch")
    fetch = opener or urllib.request.build_opener(_NoAuthRedirect()).open
    data = b""
    for _ in range(3):
        try:
            with fetch(urllib.request.Request(url, headers={"User-Agent": "personal-cloud-job/1"}), timeout=120) as got:
                data = got.read(MAX_ASSET_BYTES + 1)
            break
        except (OSError, urllib.error.URLError, TimeoutError):
            data = b""
    if not data:
        raise JobError("asset_unreachable")
    digest = hashlib.sha256(data).hexdigest()
    expected = asset_digest(asset)
    if len(data) != size or (expected is not None and expected != digest):
        raise JobError("asset_mismatch")
    return data, digest
