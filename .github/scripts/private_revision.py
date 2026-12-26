"""Compare the private application's live source identities with the reconciled main's pinned gitlink.

The scheduled reconciliation runs this after generating the private catalogue from the same source. The probe
address comes only from that catalogue: its enabled anonymous `/healthz` checks on its own Worker domains. An
answer that names `worker_sha` or `collector_sha` must report both; one that names neither comes from another private
service, which the private release does not ship, and is left out, but at least one answer must report them. They
match when both equal the pinned gitlink, or, after a pinned change that selected no private publication
(documentation, for example), when both equal the source of the newest verified private deployment record on this
main's history; either way the private lane must have settled the current pin. The public log receives one fixed code;
addresses, response bodies and provider output stay off it.

What settles a pin is the private lane, the only path that releases the private application: the newest Private lane
run on this main's history whose `Private lane settled` job succeeded, even when the live sources match the pin. The
source it worked on (the commit its `Private lane source <sha>` job names, which may be older than the run's own
commit; the run's commit for a run without that job) must pin the current gitlink. Short of that, a deferral of this
pin while less than 36 hours have passed since its first deferral since the settled run (unless a lane run at the pin
failed after its newest deferral), or a CI or lane run still in flight on main, is a warning, and the newest successful
CI push run on main, last updated more than an hour ago with no lane run created since it started, is
`PRIVATE_REVISION_LANE_MISSING`.
"""

import argparse
import datetime
import hashlib
import http.client
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable
from email.message import Message
from pathlib import Path
from typing import Any

import private_catalog
import private_lane
import private_source

SHA = re.compile(r"[0-9a-f]{40}")
SHA256 = re.compile(r"[0-9a-f]{64}")
IDENTITIES = ("worker_sha", "collector_sha")
MAX_BODY_BYTES = 65536
ATTEMPTS = 3
RETRY_SECONDS = 10
# CI, whose successful main push runs the private lane follows; the newest SETTLING_RUNS are read.
CI_WORKFLOW = "ci.yml"
SETTLING_RUNS = 5
# The private lane's runs on main, how long a deferred release may wait, and how long after a successful CI run was
# last updated its lane run must exist (created after the CI run started, allowing for the two clocks).
LANE_WORKFLOW = "private-deploy.yml"
LANE_RUNS = 30
DEFERRAL_WINDOW = datetime.timedelta(hours=36)
LANE_GRACE = datetime.timedelta(minutes=60)
LANE_ALLOWANCE = datetime.timedelta(minutes=2)

MATCHES_PIN = "PRIVATE_REVISION_MATCHES_PIN"
MATCHES_RELEASE = "PRIVATE_REVISION_MATCHES_RELEASE"
SOURCE_INVALID = "PRIVATE_REVISION_SOURCE_INVALID"
CATALOG_INVALID = "PRIVATE_REVISION_CATALOG_INVALID"
PROBE_MISSING = "PRIVATE_REVISION_PROBE_MISSING"
UNAVAILABLE = "PRIVATE_REVISION_UNAVAILABLE"
RECORD_INVALID = "PRIVATE_REVISION_RECORD_INVALID"
RELEASE_UNVERIFIED = "PRIVATE_REVISION_RELEASE_UNVERIFIED"
RELEASE_PENDING = "PRIVATE_REVISION_RELEASE_PENDING"
MISMATCH = "PRIVATE_REVISION_MISMATCH"
CHECK_FAILED = "PRIVATE_REVISION_CHECK_FAILED"
RELEASE_DEFERRED = "PRIVATE_REVISION_RELEASE_DEFERRED"
RELEASE_IN_FLIGHT = "PRIVATE_REVISION_RELEASE_IN_FLIGHT"
LANE_MISSING = "PRIVATE_REVISION_LANE_MISSING"
# Codes that leave the comparison open without failing it: the private lane has yet to settle the pin.
WARNINGS = (RELEASE_DEFERRED, RELEASE_IN_FLIGHT)
TRANSPORT = (OSError, http.client.HTTPException)
# A GitHub API read: the decoded JSON answer, read by indexing. A malformed answer raises KeyError, TypeError or
# AttributeError, which the readers turn into RECORD_INVALID.
type Api = Callable[[str], Any]
# One probe of a `/healthz` address: the source identities it reports.
type Probe = Callable[[str], set[str]]


class Refused(Exception):
    """A fixed public code; the only detail a failure carries."""


def probe_urls(catalogue: Any) -> list[str]:
    """The catalogue's enabled anonymous `/healthz` checks, each on one of its own Worker domains."""
    try:
        domains = {
            domain.lower() for worker in catalogue["desired"]["workers"].values() for domain in worker["custom_domains"]
        }
        urls = set()
        for entry in catalogue["registry"]["entries"]:
            status = entry.get("status")
            if not isinstance(status, dict) or status.get("type") != "public_http" or status.get("enabled") is not True:
                continue
            parts = urllib.parse.urlsplit(status["url"])
            if parts.path not in ("/healthz", "/healthz/ops"):
                continue
            if (
                parts.scheme != "https"
                or parts.netloc != parts.hostname
                or parts.query
                or parts.fragment
                or parts.hostname not in domains
            ):
                raise Refused(CATALOG_INVALID)
            urls.add("https://" + parts.hostname + "/healthz")
    except (KeyError, TypeError, AttributeError, ValueError):
        raise Refused(CATALOG_INVALID) from None
    if not urls:
        raise Refused(PROBE_MISSING)
    return sorted(urls)


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        # An Access login redirect is not an identity answer.
        return None


def _document(headers: Message | None, read: Callable[[int], bytes]) -> object:
    body = read(MAX_BODY_BYTES + 1)
    if headers is None or headers.get_content_type() != "application/json" or len(body) > MAX_BODY_BYTES:
        raise Refused(UNAVAILABLE)
    try:
        return json.loads(body)
    except (ValueError, RecursionError):
        raise Refused(UNAVAILABLE) from None


def _identities(document: object) -> set[str] | None:
    """Source identities (`worker_sha`+`collector_sha` or `build`), empty set when none is named, or None."""
    if not isinstance(document, dict):
        return None
    if any(name in document for name in IDENTITIES):
        values = [document.get(name) for name in IDENTITIES]
        shas = [value for value in values if isinstance(value, str) and SHA.fullmatch(value)]
        return set(shas) if len(shas) == len(values) else None
    if "build" in document:
        build = document.get("build")
        return {build} if isinstance(build, str) and SHA.fullmatch(build) else None
    return set()


def live_sources(
    url: str, opener: urllib.request.OpenerDirector | None = None, sleep: Callable[[float], object] = time.sleep
) -> set[str]:
    """Both source identities from one anonymous probe, or none from a service that does not report them.

    A degraded 503 JSON answer still reports them; one without both (a briefly unreachable collector, for example)
    is retried like a gateway error. A JSON answer, 200 or 503, that names neither identity comes from another
    private service (released on its own, outside the private release) and yields an empty set.
    """
    opener = opener or urllib.request.build_opener(_NoRedirect)
    request = urllib.request.Request(
        url,
        headers={"Accept": "application/json", "User-Agent": "personal-cloud-reconcile"},
    )
    for attempt in range(ATTEMPTS):
        retry = attempt + 1 < ATTEMPTS
        try:
            with opener.open(request, timeout=10) as response:
                if response.status != 200:
                    raise Refused(UNAVAILABLE)
                sources = _identities(_document(response.headers, response.read))
            if sources is None:
                raise Refused(UNAVAILABLE)
            return sources
        except urllib.error.HTTPError as failure:
            sources = None
            try:
                if (
                    failure.code == 503
                    and failure.headers is not None
                    and failure.headers.get_content_type() == "application/json"
                ):
                    sources = _identities(_document(failure.headers, failure.read))
            finally:
                failure.close()
            if sources is not None:
                return sources
            if failure.code not in (502, 503, 504) or not retry:
                raise Refused(UNAVAILABLE) from None
        except TRANSPORT:
            if not retry:
                raise Refused(UNAVAILABLE) from None
        sleep(RETRY_SECONDS)
    raise Refused(UNAVAILABLE)


def github(path: str) -> Any:
    """One GitHub API answer; a redirect is refused so that the token never reaches another host."""
    request = urllib.request.Request(
        os.environ.get("GITHUB_API_URL", "https://api.github.com") + path,
        headers={
            "Authorization": "Bearer " + os.environ["GH_TOKEN"],
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        },
    )
    with urllib.request.build_opener(_NoRedirect).open(request, timeout=20) as response:
        return json.load(response)


def _on_history(api: Api, base: str, older: str, newer: str) -> bool:
    """Whether `older` is `newer` or one of its ancestors."""
    status = api(f"{base}/compare/{older}...{newer}" + private_source.COMPARE_STATUS_PAGE)["status"]
    return status in ("ahead", "identical")


def _gitlink(api: Api, base: str, ref: str) -> str:
    pinned = api(f"{base}/contents/private?ref={ref}")
    if pinned["type"] != "submodule" or not SHA.fullmatch(pinned["sha"]):
        raise Refused(RECORD_INVALID)
    return pinned["sha"]


def _validated_endpoints(raw: object) -> dict[str, str] | None:
    if raw is None:
        return None
    if (
        not isinstance(raw, dict)
        or not raw
        or not all(
            isinstance(key, str) and SHA256.fullmatch(key) and isinstance(val, str) and SHA.fullmatch(val)
            for key, val in raw.items()
        )
    ):
        raise Refused(RECORD_INVALID)
    return dict(raw)


def _publishing(api: Api, repository: str, record: dict, source_sha: str) -> bool:
    """Only publishing units identify the current writer. Held and deferred units keep older run IDs."""
    if (record.get("creator") or {}).get("login") != private_source.CREATOR:
        return False
    units = record["payload"].get("units")
    if not isinstance(units, dict):
        return False
    runs = {unit.get("run_id") for unit in units.values() if unit["action"] == "released"}
    if len(runs) != 1:
        return False
    cached = private_lane._Cached(api)
    for run in private_lane.lane_runs(cached, repository):
        if str(run["id"]) in runs and run["status"] == "in_progress":
            admitted = private_lane.job_conclusions(cached, repository, run["id"], (private_lane.ADMIT_JOB,))
            return (
                admitted[private_lane.ADMIT_JOB] == "success"
                and private_lane.lane_source(cached, repository, run) == source_sha
            )
    return False


def _compared_record(
    api: Api, repository: str, source_sha: str, pinned: str | None
) -> tuple[str, str, dict[str, str] | None, bool]:
    """Only a comparison with the checked-out pin can observe a rollout which has yet to finish."""
    base = "/repos/" + repository
    try:
        records = api(base + "/deployments?environment=private&per_page=1")
        if not isinstance(records, list) or len(records) != 1:
            raise Refused(RECORD_INVALID)
        record = records[0]
        payload = record["payload"]
        private_sha, parent_sha = payload["private_sha"], payload["parent_sha"]
        if (
            type(record["id"]) is not int
            or not isinstance(private_sha, str)
            or not SHA.fullmatch(private_sha)
            or not isinstance(parent_sha, str)
            or not SHA.fullmatch(parent_sha)
            or record["sha"] != parent_sha
        ):
            raise Refused(RECORD_INVALID)
        endpoints = _validated_endpoints(payload.get("endpoints"))
        states = [status["state"] for status in api(f"{base}/deployments/{record['id']}/statuses?per_page=10")]
        # A later success marks an earlier one inactive; the newest record is only verified by its own success.
        publishing = (
            states == ["in_progress"]
            and parent_sha == source_sha
            and private_sha == pinned
            and endpoints is not None
            and _publishing(api, repository, record, source_sha)
        )
        verified = states and (states[0] == "success" or (states[0] == "inactive" and "success" in states[1:]))
        if not verified and not publishing:
            raise Refused(RELEASE_UNVERIFIED)
        if not _on_history(api, base, parent_sha, source_sha):
            raise Refused(RECORD_INVALID)
        if _gitlink(api, base, parent_sha) != private_sha:
            raise Refused(RECORD_INVALID)
    except Refused:
        raise
    except (KeyError, TypeError, AttributeError, ValueError, private_lane.Refused, *TRANSPORT):
        raise Refused(RECORD_INVALID) from None
    return private_sha, parent_sha, endpoints, publishing


def released_record(api: Api, repository: str, source_sha: str) -> tuple[str, str, dict[str, str] | None]:
    """The newest verified record on this main, with its parent's gitlink and expected endpoints."""
    return _compared_record(api, repository, source_sha, None)[:3]


def released_source(api: Api, repository: str, source_sha: str) -> tuple[str, str]:
    """The newest private deployment record's private source and parent commit."""
    private_sha, parent_sha, _ = released_record(api, repository, source_sha)
    return private_sha, parent_sha


def _ci_runs(api: Api, base: str) -> list[dict[str, Any]]:
    """The newest successful main push runs of CI, newest first, each naming when its latest attempt started
    (`run_started_at`)."""
    query = urllib.parse.urlencode({"branch": "main", "event": "push", "status": "success", "per_page": SETTLING_RUNS})
    runs = api(f"{base}/actions/workflows/{CI_WORKFLOW}/runs?{query}")["workflow_runs"][:SETTLING_RUNS]
    for run in runs:
        if (
            type(run["id"]) is not int
            or not SHA.fullmatch(run["head_sha"])
            or run["head_branch"] != "main"
            or run["event"] != "push"
            or run["conclusion"] != "success"
            or private_lane._timestamp(run["run_started_at"]) is None
        ):
            raise Refused(RECORD_INVALID)
    return runs


def _created(run: dict[str, Any]) -> datetime.datetime:
    created = private_lane._timestamp(run["created_at"])
    if created is None:
        raise Refused(RECORD_INVALID)
    return created


def lane_settled(
    api: Api, repository: str, source_sha: str, pinned: str, release_parent: str | None, *, now: datetime.datetime
) -> bool:
    """Whether the private lane settled the pin; otherwise a fixed code says why not.

    The newest lane run on this main's history whose `Private lane settled` job succeeded must have worked on a source
    (private_lane.lane_source) that pins the current gitlink and, when the live sources are an earlier release
    (`release_parent`), is on that release's history. A run's source, not its own commit, is what it released. A run
    that neither settled nor deferred (superseded at admit, or one from before the lane released) is passed over.
    Short of a settled pin, a deferral of this pin and then a CI or lane run in flight on main are warnings; anything
    else is pending. The deferral warning lasts DEFERRAL_WINDOW from the pin's first deferral since the settled run,
    however recent its newest deferral is. Only a failed lane run at this pin (private_lane.decision: failed, or
    cancelled after admit answered) that is newer than every deferral counted ends it: the release was tried after its
    newest deferral and did not settle. A failure between two deferrals ends neither; the older deferral still counts,
    and the window still counts from the first deferral since the settled run.

    `PRIVATE_REVISION_LANE_MISSING` fails first: the newest successful CI push run on main was last updated
    (`updated_at`) more than LANE_GRACE ago and no lane run was created at or after that run started (`run_started_at`,
    less LANE_ALLOWANCE for the two clocks). The lane run a CI completion creates always comes after the run started.
    GitHub moves `updated_at` after a run completed (deleting its logs, for one), which only delays the check.
    """
    base = "/repos/" + repository
    query = urllib.parse.urlencode({"branch": "main", "per_page": LANE_RUNS})
    # A run's job listing tells both what it decided and which source it worked on: each path is read once.
    api = private_lane._Cached(api)
    try:
        runs = api(f"{base}/actions/workflows/{LANE_WORKFLOW}/runs?{query}")["workflow_runs"][:LANE_RUNS]
        for run in runs:
            if (
                type(run["id"]) is not int
                or not SHA.fullmatch(run["head_sha"])
                or run["head_branch"] != "main"
                or not isinstance(run["status"], str)
            ):
                raise Refused(RECORD_INVALID)
            _created(run)
        ci = _ci_runs(api, base)
        if ci:
            # GitHub moves `updated_at` after a run completed (deleting its logs, for one), so it only starts the
            # grace; the lane run a CI completion creates always comes after that CI run started.
            updated = private_lane._timestamp(ci[0]["updated_at"])
            started = private_lane._timestamp(ci[0]["run_started_at"])
            if updated is None or started is None:
                raise Refused(RECORD_INVALID)
            if now - updated > LANE_GRACE and not any(_created(run) >= started - LANE_ALLOWANCE for run in runs):
                raise Refused(LANE_MISSING)
        gitlinks = {}

        def gitlink(head: str) -> str:
            if head not in gitlinks:
                gitlinks[head] = _gitlink(api, base, head)
            return gitlinks[head]

        deferrals: list[datetime.datetime] = []
        failed = False
        for run in runs:
            # A run that did not succeed never settled; one for a main newer than this source does not describe it.
            conclusion = run.get("conclusion")
            if run["status"] != "completed" or conclusion not in ("success", "cancelled", *private_lane.LANE_FAILED):
                continue
            head = run["head_sha"]
            if conclusion != "success":
                # Newer than every deferral counted so far (runs come newest first): a failed try at this pin ends them.
                if not deferrals and not failed and _on_history(api, base, head, source_sha):
                    failed = (
                        private_lane.decision(api, repository, run) == "failure"
                        and gitlink(private_lane.lane_source(api, repository, run)) == pinned
                    )
                continue
            if not _on_history(api, base, head, source_sha):
                continue
            jobs = private_lane.job_conclusions(
                api, repository, run["id"], (private_lane.SETTLED_JOB, private_lane.DEFERRED_JOB)
            )
            if jobs[private_lane.SETTLED_JOB] == "success":
                # What the run released is its source's gitlink, which may be older than its own commit's.
                source = private_lane.lane_source(api, repository, run)
                if gitlink(source) == pinned and (
                    release_parent is None or _on_history(api, base, release_parent, source)
                ):
                    return True
                break
            if (
                jobs[private_lane.DEFERRED_JOB] == "success"
                and not failed
                and gitlink(private_lane.lane_source(api, repository, run)) == pinned
            ):
                deferrals.append(_created(run))
        if deferrals and now - min(deferrals) <= DEFERRAL_WINDOW:
            raise Refused(RELEASE_DEFERRED)
        if private_lane.active_runs(api, repository, CI_WORKFLOW, "main") or private_lane.active_runs(
            api, repository, LANE_WORKFLOW, "main"
        ):
            raise Refused(RELEASE_IN_FLIGHT)
    except (KeyError, TypeError, AttributeError, ValueError, private_lane.Refused, *TRANSPORT):
        raise Refused(RECORD_INVALID) from None
    raise Refused(RELEASE_PENDING)


def check(
    source_root: str | Path,
    catalogue_file: str | Path,
    *,
    repository: str,
    api: Api = github,
    probe: Probe = live_sources,
    now: datetime.datetime | None = None,
) -> str:
    try:
        pinned = private_catalog.revision(source_root)
        source_sha = private_catalog.git(source_root, "rev-parse", "HEAD")
    except ValueError:
        raise Refused(SOURCE_INVALID) from None
    if not SHA.fullmatch(source_sha) or not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository or ""):
        raise Refused(SOURCE_INVALID)
    try:
        catalogue = json.loads(Path(catalogue_file).read_text())
    except (OSError, ValueError):
        raise Refused(CATALOG_INVALID) from None
    probed: dict[str, set[str]] = {}
    for url in probe_urls(catalogue):
        found = probe(url)
        if found:
            probed[url] = found
    if not probed:
        # Every registered `/healthz` belongs to a service that reports no source identity.
        raise Refused(PROBE_MISSING)
    now = now or datetime.datetime.now(datetime.UTC)
    if all(shas == {pinned} for shas in probed.values()):
        # The lane must also have settled the pin.
        lane_settled(api, repository, source_sha, pinned, None, now=now)
        return MATCHES_PIN
    released, release_parent, endpoints, publishing = _compared_record(api, repository, source_sha, pinned)
    raw_keys = catalogue.get("endpoint_keys")
    endpoint_keys = raw_keys if isinstance(raw_keys, dict) else {}
    if endpoints is not None:
        for url, shas in probed.items():
            salted = endpoint_keys.get(url)
            expected = endpoints.get(salted) if isinstance(salted, str) and SHA256.fullmatch(salted) else None
            if expected is None:
                expected = endpoints.get(hashlib.sha256(url.encode()).hexdigest())
            if expected is None or shas != {expected}:
                raise Refused(MISMATCH)
    elif any(shas != {released} for shas in probed.values()):
        raise Refused(MISMATCH)
    if publishing:
        raise Refused(RELEASE_IN_FLIGHT)
    # A pin that advanced past the release counts only once a lane run on the release's history has settled it.
    lane_settled(api, repository, source_sha, pinned, release_parent, now=now)
    return MATCHES_RELEASE


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-root", required=True)
    parser.add_argument("--catalog-file", required=True)
    args = parser.parse_args()
    try:
        code = check(args.source_root, args.catalog_file, repository=os.environ.get("GITHUB_REPOSITORY", ""))
    except Refused as refused:
        code = str(refused)
    except Exception:  # noqa: BLE001 - Unexpected details may name private addresses.
        code = CHECK_FAILED
    if code in (MATCHES_PIN, MATCHES_RELEASE):
        print("::notice::" + code)
        return 0
    if code in WARNINGS:
        print("::warning::" + code)
        return 0
    print("::error::" + code)
    return 1


if __name__ == "__main__":
    sys.exit(main())
