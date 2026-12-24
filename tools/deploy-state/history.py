"""`history.json`: when each release unit went live over the last DAYS days, for Home's 发布 page.

releases.json says what runs now and the next release replaces it; this file keeps the releases themselves. The Deploy
state job (state.py --publish) adds every newly verified release it reads to the branch's file, under the `main` commit
it was built from: when that commit was merged, when main's CI finished it, and per unit when the release was verified
and, after failed ones, at which attempt. A private sub-unit goes by its opaque id. A release a later one replaced
before the job ran is missing; the job runs after every CI, Deploy and private lane run.

A commit's two times are read once, when its first release is added. One that GitHub does not answer stays null.
"""

from __future__ import annotations

import base64
import json
import re
from collections.abc import Mapping
from datetime import UTC, datetime, timedelta

from api import Reader, ReleaseError, http_status

FILE = "history.json"
DESIRED = "desired.json"  # the Deploy workflow's file (desired.py), which counts the failed releases
FORMAT = "release-history-v1"
DAYS = 15  # a page of 14 days and today's
COMMITS_MAX = 600  # newest kept; Home reads the file whole (dashboard/worker/src/release-ledger.ts)
LOOKUPS_MAX = 20  # new commits whose times one record reads; any others keep null
SHA = re.compile(r"[0-9a-f]{40}")
UNIT = re.compile(r"[a-z][a-z0-9-]{0,39}|[0-9a-f]{16}")
INSTANT = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z")


def _instant(value: object) -> str | None:
    return value if isinstance(value, str) and INSTANT.fullmatch(value) else None


def read(api: Reader, repository: str, held: Mapping[str, str]) -> dict[str, dict]:
    """The commits of the branch's file (`held`: its files' blob identities) by SHA; none before the first record or
    from a file of another format."""
    if FILE not in held:
        return {}
    blob = api.call(f"/repos/{repository}/git/blobs/{held[FILE]}")
    try:
        return parse(base64.b64decode(blob["content"]).decode()) if isinstance(blob, dict) else {}
    except (KeyError, TypeError, ValueError):
        return {}


def attempts(api: Reader, repository: str, held: Mapping[str, str]) -> dict[tuple[str, str], int]:
    """Per unit and commit whose release failed first, the attempt that succeeds or succeeded: desired.json's `failures`
    (a failed release leaves no receipt, so releases.json cannot tell) and, after the success, `retried`. A unit can
    stand in both: it runs a retried commit while the release of the next one fails."""
    if DESIRED not in held:
        return {}
    blob = api.call(f"/repos/{repository}/git/blobs/{held[DESIRED]}")
    try:
        desired = json.loads(base64.b64decode(blob["content"])) if isinstance(blob, dict) else {}
        done = {(unit, entry["source"]): entry["attempt"] for unit, entry in desired.get("retried", {}).items()}
        return done | {(unit, entry["source"]): entry["count"] + 1 for unit, entry in desired["failures"].items()}
    except (AttributeError, KeyError, TypeError, ValueError):
        return {}


def parse(text: str) -> dict[str, dict]:
    """The commits of a history file by SHA; none from another format."""
    found = json.loads(text)
    if not isinstance(found, dict) or found.get("format") != FORMAT or not isinstance(found.get("commits"), list):
        return {}
    return {row["source"]: {key: row[key] for key in row if key != "source"} for row in found["commits"]}


def observed(units: Mapping[str, dict], retries: Mapping[tuple[str, str], int]) -> list[tuple[str, str, str, int]]:
    """The verified releases releases.json names now: unit, `main` commit, when it was verified and the attempt."""
    found = []
    for unit, row in units.items():
        subunits = row.get("private_units")
        if subunits:
            released = row.get("released_source")
            found += [
                (name, released, sub.get("verified_at"), 1)
                for name, sub in subunits.items()
                if sub.get("action") == "released"
            ]
        else:
            source = row.get("source")
            found.append((unit, source, row.get("verified_at"), retries.get((unit, str(source)), 1)))
    return [
        (unit, source, at, attempt)
        for unit, source, at, attempt in found
        if UNIT.fullmatch(unit) and isinstance(source, str) and SHA.fullmatch(source) and _instant(at)
    ]


def commit_times(api: Reader, repository: str, source: str) -> dict[str, str | None]:
    """When `source` was merged into main and when main's CI finished it."""
    times: dict[str, str | None] = {"merged_at": None, "checked_at": None}
    try:
        # The commit object: /commits/<sha> adds the patch of every changed file, too large to read for a big commit.
        commit = api.call(f"/repos/{repository}/git/commits/{source}")
        committer = commit.get("committer", {}) if isinstance(commit, dict) else {}
        times["merged_at"] = _instant(committer.get("date"))
        query = f"branch=main&event=push&head_sha={source}&per_page=5"
        answer = api.call(f"/repos/{repository}/actions/workflows/ci.yml/runs?{query}")
        runs = answer.get("workflow_runs", []) if isinstance(answer, dict) else []
        done = [run for run in runs if run.get("conclusion") == "success"]
        times["checked_at"] = _instant(done[0].get("updated_at")) if done else None
    except ReleaseError as error:
        if http_status(error) not in {404, 422}:
            raise
    return times


def extend(
    api: Reader,
    repository: str,
    commits: Mapping[str, dict],
    units: Mapping[str, dict],
    now: datetime,
    *,
    retries: Mapping[tuple[str, str], int] | None = None,
) -> dict[str, dict]:
    """`commits` with every release `units` (releases.json) names that is not in it, without those past DAYS."""
    since = (now.astimezone(UTC) - timedelta(days=DAYS)).strftime("%Y-%m-%dT%H:%M:%SZ")
    kept = {source: {**row, "units": dict(row["units"])} for source, row in commits.items()}
    lookups = 0
    for unit, source, at, attempt in observed(units, retries or {}):
        if at < since:
            continue
        if source not in kept:
            lookups += 1
            times = commit_times(api, repository, source) if lookups <= LOOKUPS_MAX else {}
            kept[source] = {"merged_at": None, "checked_at": None, **times, "units": {}}
        # A release stays as first verified: a receipt written again for the same commit is not a new release.
        if unit not in kept[source]["units"]:
            kept[source]["units"][unit] = at
            if attempt > 1:
                kept[source]["attempts"] = {**kept[source].get("attempts", {}), unit: attempt}
    return prune(kept, since)


def prune(commits: Mapping[str, dict], since: str) -> dict[str, dict]:
    """The commits whose newest release is of `since` or later, newest first, at most COMMITS_MAX."""
    newest = {source: max(row["units"].values()) for source, row in commits.items()}
    order = sorted((source for source in commits if newest[source] >= since), key=lambda source: newest[source])
    return {source: commits[source] for source in reversed(order[-COMMITS_MAX:])}


def render(commits: Mapping[str, dict]) -> str:
    """The file: one line per commit, newest first."""
    rows = [json.dumps({"source": source, **row}, sort_keys=True) for source, row in commits.items()]
    return '{\n"format": "' + FORMAT + '",\n"commits": [\n' + ",\n".join(rows) + "\n]\n}\n"
