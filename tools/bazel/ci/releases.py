"""Turn affected Bazel release targets into the existing Actions publication decisions."""

from __future__ import annotations

import argparse
import datetime as dt
import io
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from collections.abc import Callable, Mapping, Sequence
from http.client import HTTPMessage
from pathlib import Path
from typing import IO, TextIO

import plan

Release = dict[str, str]

# Sleeps between the three attempts of one read.
GET_RETRY_DELAYS = (2, 5)
REQUEST_TIMEOUT = 20
# Heavy runs' job listings have returned 502 at 100 per page.
JOB_PAGE_SIZE = 50
MAX_JOB_PAGES = 10
OBJECT_ID = re.compile(r"[0-9a-f]{40}")
GATE = "CI gate"
PRIVATE_CHECK = "Private Bazel / Build and test pinned private sources"
PRIVATE_PLAN = "Private Bazel / Plan and check private targets"
PRIVATE_SHARDS = "Private Bazel / Test private targets shard "
# ci.yml's job of one group of the plan.
GROUP_JOB = "Bazel ({group})"

# Reuse rule on main pushes. `tree`, the default, reuses a green branch run of the same code tree (a squash merge keeps
# the branch's tree); `sha`, the rollback, reuses only an exact-SHA green branch run, exactly as before tree reuse.
# The repository variable CI_REUSE_MODE overrides the default.
REUSE_MODES = ("sha", "tree")
DEFAULT_REUSE_MODE = "tree"
# Any other CI_REUSE_MODE stops the run with this fixed code; the value itself is never printed.
REUSE_MODE_INVALID = "REUSE_MODE_INVALID"
# The tree lookup reads at most this many candidate runs, newest first, within this many seconds overall.
REUSE_CANDIDATES = 5
REUSE_BUDGET_SECONDS = 25
PLAN_ZIP_MAX_BYTES = 4 * 1024 * 1024
# Decision reasons. Every lookup error, and a spent time budget, is REUSE_LOOKUP_FAILED: scope none, never a failure.
SAME_BASE = "SAME_TREE_SAME_BASE"
OTHER_BASE = "SAME_TREE_OTHER_BASE"
NOT_MAIN_PUSH = "NOT_MAIN_PUSH"
# sha mode outside the Changes step (no --shadow): nothing would read the decision, so the lookup is not repeated.
NOT_COMPUTED = "NOT_COMPUTED"
NO_GREEN_TREE_RUN = "NO_GREEN_TREE_RUN"
NO_USABLE_PLAN = "NO_USABLE_PLAN"
REUSE_LOOKUP_FAILED = "REUSE_LOOKUP_FAILED"
# The one machine-readable log line per baseline step (`metrics.py reuse` aggregates it from public logs): public
# commit and tree IDs, a run ID, the scope and a reason code; never a branch name, URL or token.
SHADOW_PREFIX = "REUSE_SHADOW "
# Incremental branch plans: a branch push's nearest first-parent ancestor (not on main) whose run proved a leaf. The
# run may be red, or cancelled by this push: each group that passed there counts, and plan.py drops its leaves whose
# inputs are the same here.
INCREMENTAL_DEPTH = 20
INCREMENTAL_COMMITS = 12
INCREMENTAL_PREFIX = "INCREMENTAL "
PRIVATE_INCREMENTAL_PREFIX = "PRIVATE_INCREMENTAL "
# Merged scope: a main push whose tree no green branch run has (main moved on before the merge) reads the pull
# requests squash-merged since its base, newest first and at most MERGED_PULLS, for a green run at each one's head.
# plan.py then drops the leaves such a run proved whose inputs are the same at that head as here.
MERGED = "merged"
MERGED_PULLS = 4
MERGED_ONTO_NEWER_MAIN = "MERGED_ONTO_NEWER_MAIN"
MERGED_PREFIX = "MERGED_HEADS "
PRIVATE_MERGED_PREFIX = "PRIVATE_MERGED_HEADS "
SHADOW_KEYS = ("mode", "tree", "base", "scope", "reason", "run_id", "branch_head_sha")
# The kinds with a built artifact, each reused (or built) as one unit with its own run ID output.
ARTIFACT_KINDS = ("worker", "image", "extension")
# The artifact matrix builds every selected Worker archive in one job, `Build artifact (worker, selected)`: one Bazel
# invocation (artifact.py build-all) and one repository cache download instead of one runner per Worker. The entry's
# `apps` decide which of ci.yml's per-Worker upload steps run; `builds` name each one's declared archive target.
WORKER_BATCH = "selected"
# Tree reuse takes an artifact from the branch run only while it has at least this long left before GitHub expires it
# (7 days after that run). "Re-run failed jobs" on a main deploy reuses the Changes outputs and downloads it again.
REUSE_ARTIFACT_MARGIN = dt.timedelta(hours=24)
# The fast lane: a main push in tree mode with full scope, whose verified plan reruns and releases nothing on main
# (plan.fast_lane_refusal) and whose exact repository cache entry exists, skips the Bazel set-up, the Target
# Determinator install and the repository cache download and save in Changes. The Changes baseline logs one line:
# `REUSE_FAST_LANE=true`, or `REUSE_FAST_LANE=false reason=<code>` with one of these codes or plan.FAST_LANE_REFUSALS.
FAST_LANE_LINE = "REUSE_FAST_LANE="
SHA_MODE = "SHA_MODE"
SCOPE_NOT_FULL = "SCOPE_NOT_FULL"
REPOSITORY_CACHE_MISS = "REPOSITORY_CACHE_MISS"
# Any error reading the verified plan or main's trailers: no fast lane, never a failed step.
FAST_LANE_CHECK_FAILED = "FAST_LANE_CHECK_FAILED"


def github_request(
    path: str,
    *,
    opener: Callable = urllib.request.urlopen,
    sleep: Callable[[float], None] = time.sleep,
    deadline: float | None = None,
    clock: Callable[[], float] = time.monotonic,
    limit: int | None = None,
) -> bytes:
    """Read only. Server errors and lost connections get three attempts; 4xx and exhaustion raise as before.

    With a deadline (a `clock` reading), no attempt starts or waits past it and each attempt's timeout ends at it.
    """
    request = urllib.request.Request(
        os.environ.get("GITHUB_API_URL", "https://api.github.com") + path,
        headers={
            "Authorization": "Bearer " + os.environ["GH_TOKEN"],
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        },
        method="GET",
    )
    for delay in (*GET_RETRY_DELAYS, None):
        timeout: float = REQUEST_TIMEOUT
        if deadline is not None:
            timeout = min(timeout, deadline - clock())
            if timeout <= 0:
                raise TimeoutError("The GitHub read deadline passed")
        try:
            with opener(request, timeout=timeout) as response:
                body = response.read() if limit is None else response.read(limit + 1)
                if limit is not None and len(body) > limit:
                    raise ValueError("The GitHub response exceeds its size bound")
                return body
        except urllib.error.HTTPError as error:
            if error.code < 500 or delay is None:
                raise
            error.close()
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            if delay is None:
                raise
        if deadline is not None and clock() + delay >= deadline:
            raise TimeoutError("The GitHub read deadline passed")
        sleep(delay)
    raise AssertionError("unreachable")


def github_get(
    path: str,
    *,
    opener: Callable = urllib.request.urlopen,
    sleep: Callable[[float], None] = time.sleep,
    deadline: float | None = None,
    clock: Callable[[], float] = time.monotonic,
) -> dict:
    return json.loads(github_request(path, opener=opener, sleep=sleep, deadline=deadline, clock=clock))


class AnonymousRedirect(urllib.request.HTTPRedirectHandler):
    """An artifact download redirects to a signed storage URL, which must never receive the GitHub token."""

    # The signature is urllib's: the override must accept what HTTPRedirectHandler passes positionally.
    def redirect_request(  # noqa: PLR0917
        self,
        req: urllib.request.Request,
        fp: IO[bytes],
        code: int,
        msg: str,
        headers: HTTPMessage,
        newurl: str,
    ) -> urllib.request.Request | None:
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected is not None:
            redirected.remove_header("Authorization")
        return redirected


def bounded_reads(
    seconds: float = REUSE_BUDGET_SECONDS,
    *,
    opener: Callable = urllib.request.urlopen,
    download_opener: Callable | None = None,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> tuple[Callable[[str], dict], Callable[[str], bytes]]:
    """A JSON reader and an artifact downloader that share one wall-clock budget, for the reuse lookup only."""
    deadline = clock() + seconds
    download_opener = download_opener or urllib.request.build_opener(AnonymousRedirect).open

    def get(path: str) -> dict:
        return github_get(path, opener=opener, sleep=sleep, deadline=deadline, clock=clock)

    def download(path: str) -> bytes:
        return github_request(
            path,
            opener=download_opener,
            sleep=sleep,
            deadline=deadline,
            clock=clock,
            limit=PLAN_ZIP_MAX_BYTES,
        )

    return get, download


def run_jobs(repository: str, run_id: str, get: Callable[[str], dict]) -> list[dict]:
    """The latest attempt's jobs, paged until total_count. A bounded, incomplete listing only refuses reuse."""
    jobs: list[dict] = []
    for page in range(1, MAX_JOB_PAGES + 1):
        data = get(f"/repos/{repository}/actions/runs/{run_id}/jobs?filter=latest&per_page={JOB_PAGE_SIZE}&page={page}")
        batch = data["jobs"]
        jobs += batch
        if len(batch) < JOB_PAGE_SIZE or len(jobs) >= data.get("total_count", len(jobs)):
            break
    return jobs


def select(
    catalog: list[Release],
    affected: list[Release],
    requested: str = "",
    *,
    recipes: Sequence[dict] = (),
    release_all: bool = False,
) -> list[Release]:
    """The releases of the affected units, each on its own.

    On a push, a changed shared recipe really releases only its canary (recipe_checks() checks its other users), and
    the Release-All trailer releases every Worker. A dispatch names its releases and ignores both."""
    if requested:
        names = {item["app"] for item in catalog}
        if requested == "both":
            names = {"todofy", "mail-hero"}
        elif requested != "all":
            if requested not in names:
                raise ValueError("The requested application has no release target")
            names = {requested}
        affected = [item for item in catalog if item["app"] in names]
    else:
        canaries = {(recipe["kind"], recipe["canary"]) for recipe in recipes}
        affected = [
            *affected,
            *(
                item
                for item in catalog
                if (release_all and item["kind"] == "worker") or (item["kind"], item["app"]) in canaries
            ),
        ]
    selected = {(item["kind"], item["app"]): item for item in affected}
    return [selected[key] for key in sorted(selected)]


def recipe_checks(
    catalog: list[Release],
    selected: list[Release],
    recipes: list[dict],
    *,
    release_all: bool = False,
) -> list[Release]:
    """The changed recipes' users that are not really releasing: each runs the recipe's check_only preflight.
    Release-All releases every Worker instead, so nothing is left to check."""
    if release_all:
        return []
    releasing = {(item["kind"], item["app"]) for item in selected}
    users = {(recipe["kind"], app) for recipe in recipes for app in recipe["users"]}
    return [
        item
        for item in sorted(catalog, key=lambda item: (item["kind"], item["app"]))
        if (item["kind"], item["app"]) in users - releasing
    ]


def job_name(release: Release) -> str:
    app = WORKER_BATCH if release["kind"] == "worker" else release["app"]
    return f"Build artifact ({release['kind']}, {app})"


def artifact_matrix(artifacts: list[Release]) -> list[dict]:
    """The artifact job's matrix: one entry per image and extension, and one for all the Worker archives."""
    workers = [item for item in artifacts if item["kind"] == "worker"]
    entries: list[dict] = [item for item in artifacts if item["kind"] != "worker"]
    if workers:
        entries.append(
            {
                "app": WORKER_BATCH,
                "apps": [item["app"] for item in workers],
                "builds": [{"app": item["app"], "target": item["target"]} for item in workers],
                "kind": "worker",
            }
        )
    return entries


def artifact_name(release: Release, sha: str, tree: str) -> str:
    """Images and the Recall extension embed the commit; a Worker archive depends only on its code tree."""
    if release["kind"] == "image":
        return f"{release['app']}-image-{sha}"
    if release["kind"] == "extension":
        return f"recall-extensions-{sha}"
    return f"worker-{release['app']}-{tree}"


def reusable_artifacts(
    repository: str,
    run_id: str,
    sha: str,
    tree: str,
    artifacts: list[Release],
    *,
    get: Callable[[str], dict],
) -> dict:
    """Reuse only a green branch run of this workflow and this exact source revision (and so its tree)."""
    if not artifacts:
        return {}
    workflow = get(f"/repos/{repository}/actions/runs/{run_id}")["workflow_id"]
    query = urllib.parse.urlencode({"head_sha": sha, "event": "push", "per_page": 50})
    runs = get(f"/repos/{repository}/actions/workflows/{workflow}/runs?{query}")["workflow_runs"]
    required = {"CI gate", *(job_name(item) for item in artifacts)}
    candidates = [
        run
        for run in runs
        if str(run["id"]) != run_id
        and run["head_sha"] == sha
        and run["head_branch"] != "main"
        and run["event"] == "push"
        and run["workflow_id"] == workflow
        and run["conclusion"] == "success"
    ]
    for run in candidates[:5]:
        jobs = run_jobs(repository, run["id"], get)
        passed = {job["name"] for job in jobs if job["status"] == "completed" and job["conclusion"] == "success"}
        if required <= passed:
            listing = get(f"/repos/{repository}/actions/runs/{run['id']}/artifacts?per_page=100")["artifacts"]
            available = {item["name"] for item in listing if not item["expired"]}
            if {artifact_name(item, sha, tree) for item in artifacts} <= available:
                return {"id": str(run["id"]), "url": run["html_url"]}
    return {}


def expires_after(expires_at: object, deadline: dt.datetime) -> bool:
    """Whether GitHub's `expires_at` (ISO 8601) lies after the deadline; a missing or malformed time does not."""
    if not isinstance(expires_at, str):
        return False
    try:
        moment = dt.datetime.fromisoformat(expires_at)
    except ValueError:
        return False
    return moment.tzinfo is not None and moment > deadline


def tree_reusable_artifacts(
    repository: str,
    run_id: str,
    reuse_run: str,
    sha: str,
    tree: str,
    *,
    artifacts: list[Release],
    get: Callable[[str], dict],
    now: dt.datetime | None = None,
) -> dict[str, dict]:
    """The artifact kinds main takes from the reused branch run of its code tree: {kind: {"id", "url"}}.

    The run is proven again from GitHub's records (this workflow, a successful branch push whose head commit has this
    tree and whose latest `CI gate` passed). Worker archives depend only on the tree: they are reused all or nothing,
    when that run's Worker build job succeeded and every selected `worker-<app>-<tree>` artifact is listed;
    otherwise main builds them all. Images and the Recall extension embed the commit, so they are reused only when the
    run built this very commit, under the same all-or-nothing rule per kind; otherwise main builds them. An artifact
    counts as listed only while unexpired with at least REUSE_ARTIFACT_MARGIN left, so a re-run of a failed main
    deploy, which reuses these outputs, can still download it.
    """
    if not artifacts or not reuse_run.isdigit() or reuse_run == str(run_id):
        return {}
    workflow = get(f"/repos/{repository}/actions/runs/{run_id}")["workflow_id"]
    run = get(f"/repos/{repository}/actions/runs/{reuse_run}")
    if not (
        str(run["id"]) == reuse_run
        and run["workflow_id"] == workflow
        and run["event"] == "push"
        and run["conclusion"] == "success"
        and run["head_branch"] not in (None, "main")
        and tree_of(repository, run["head_sha"], get) == tree
    ):
        return {}
    passed = passed_jobs(run_jobs(repository, reuse_run, get))
    if GATE not in passed:
        return {}
    listing = get(f"/repos/{repository}/actions/runs/{reuse_run}/artifacts?per_page=100")["artifacts"]
    deadline = (now or dt.datetime.now(dt.UTC)) + REUSE_ARTIFACT_MARGIN
    available = {
        item["name"]
        for item in listing
        if item.get("expired") is False and expires_after(item.get("expires_at"), deadline)
    }
    source = {"id": reuse_run, "url": run["html_url"]}
    reused = {}
    for kind in ARTIFACT_KINDS:
        items = [item for item in artifacts if item["kind"] == kind]
        if not items or (kind != "worker" and run["head_sha"] != sha):
            continue
        if (
            all(job_name(item) in passed for item in items)
            and {artifact_name(item, sha, tree) for item in items} <= available
        ):
            reused[kind] = source
    return reused


def reusable_private_check(
    repository: str,
    run_id: str,
    sha: str,
    get: Callable[[str], dict] = github_get,
) -> bool:
    """Reuse an exact-SHA green branch workflow run's pinned private build and tests."""
    workflow = get(f"/repos/{repository}/actions/runs/{run_id}")["workflow_id"]
    query = urllib.parse.urlencode({"head_sha": sha, "event": "push", "per_page": 50})
    runs = get(f"/repos/{repository}/actions/workflows/{workflow}/runs?{query}")["workflow_runs"]
    required = {
        "CI gate",
        "Private Bazel / Build and test pinned private sources",
    }
    candidates = [
        run
        for run in runs
        if str(run["id"]) != run_id
        and run["head_sha"] == sha
        and run["head_branch"] != "main"
        and run["event"] == "push"
        and run["workflow_id"] == workflow
        and run["conclusion"] == "success"
    ]
    for run in candidates[:5]:
        jobs = run_jobs(repository, run["id"], get)
        passed = {job["name"] for job in jobs if job["status"] == "completed" and job["conclusion"] == "success"}
        if required <= passed:
            return True
    return False


class ReuseModeError(ValueError):
    """An unknown CI_REUSE_MODE: the run stops with REUSE_MODE_INVALID instead of guessing."""


def reuse_mode(env: Mapping[str, str]) -> str:
    """CI_REUSE_MODE, unset or empty meaning the default. Any other value stops the run instead of guessing."""
    mode = env.get("CI_REUSE_MODE") or DEFAULT_REUSE_MODE
    if mode not in REUSE_MODES:
        raise ReuseModeError(
            f"{REUSE_MODE_INVALID}: CI_REUSE_MODE must be 'sha' or 'tree' (unset means '{DEFAULT_REUSE_MODE}')"
        )
    return mode


def tree_of(repository: str, sha: str, get: Callable[[str], dict]) -> str:
    """The code tree GitHub records for a commit; artifact names never stand in for it."""
    if not OBJECT_ID.fullmatch(sha):
        return ""
    return get(f"/repos/{repository}/git/commits/{sha}")["tree"]["sha"]


def passed_jobs(jobs: list[dict]) -> set[str]:
    return {job["name"] for job in jobs if job["status"] == "completed" and job["conclusion"] == "success"}


def branch_runs(
    repository: str,
    run_id: str,
    tree: str,
    get: Callable[[str], dict],
    *,
    limit: int = REUSE_CANDIDATES,
    green: bool = True,
) -> list[dict]:
    """Green branch push runs of this workflow whose head commit has this code tree, newest first.

    A `bazel-plan-<tree>` artifact only nominates a run: a branch runs its own ci.yml, so its artifact and job names
    prove nothing. GitHub's run record must show this workflow, a push, success and a branch other than main, its
    head commit must really have this tree (so it ran this same ci.yml), and its latest `CI gate` must have passed.
    Only the newest `limit` nominated runs are read. Without `green` the run may also be red, cancelled or unfinished:
    `passed` then names the jobs that proved something.
    """
    workflow = get(f"/repos/{repository}/actions/runs/{run_id}")["workflow_id"]
    name = f"bazel-plan-{tree}"
    query = urllib.parse.urlencode({"name": name, "per_page": 100})
    listing = get(f"/repos/{repository}/actions/artifacts?{query}")["artifacts"]
    nominated: dict[str, str] = {}
    for artifact in sorted(listing, key=lambda item: item.get("created_at") or "", reverse=True):
        origin = artifact.get("workflow_run") or {}
        candidate = str(origin.get("id") or "")
        if (
            artifact.get("name") != name
            or artifact.get("expired") is not False
            or origin.get("head_branch") in (None, "main")
            or not candidate.isdigit()
            or candidate == str(run_id)
            or candidate in nominated
        ):
            continue
        nominated[candidate] = str(artifact["id"])
        if len(nominated) == limit:
            break
    runs = []
    for candidate, plan_artifact in nominated.items():
        run = get(f"/repos/{repository}/actions/runs/{candidate}")
        if not (
            str(run["id"]) == candidate
            and run["workflow_id"] == workflow
            and run["event"] == "push"
            and (run["conclusion"] == "success" or not green)
            and run["head_branch"] not in (None, "main")
        ):
            continue
        if tree_of(repository, run["head_sha"], get) != tree:
            continue
        passed = passed_jobs(run_jobs(repository, candidate, get))
        if green and GATE not in passed:
            continue
        runs.append(
            {
                "id": candidate,
                "url": run["html_url"],
                "head_sha": run["head_sha"],
                "plan_artifact": plan_artifact,
                "private_check": PRIVATE_CHECK in passed,
                "green": run["conclusion"] == "success" and GATE in passed,
                "passed": passed,
            }
        )
    return runs


def branch_plan(repository: str, artifact_id: str, download: Callable[[str], bytes]) -> dict:
    archive = download(f"/repos/{repository}/actions/artifacts/{artifact_id}/zip")
    with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
        return json.loads(bundle.read("bazel-plan.json"))


def not_reused(reason: str) -> dict:
    return {
        "scope": "none",
        "reason": reason,
        "run_id": "",
        "run_url": "",
        "branch_head_sha": "",
        "private_check": False,
    }


def reuse_decision(
    repository: str,
    run_id: str,
    tree: str,
    base: str,
    *,
    get: Callable[[str], dict],
    download: Callable[[str], bytes],
    documents: dict[str, dict] | None = None,
) -> dict:
    """Which green branch run of this code tree a main push could reuse, read-only.

    full: the branch plan has this tree, a `main_always` list and the same base as this main run, so it covered the
    same cumulative diff. partial: same tree and plan, another base. none: no such run. The newest full run wins even
    when a newer partial one exists (stacked branches after a failed main run), so the plans of all proven runs are
    read until one is full. Any error reading GitHub or a plan is none with REUSE_LOOKUP_FAILED, so an optimization
    never fails or blocks a run. With `documents`, every usable plan read is kept there by run ID, so the plan step
    acts on exactly the plan this decision verified.
    """

    def reused(run: dict, full: bool) -> dict:
        return {
            "scope": "full" if full else "partial",
            "reason": SAME_BASE if full else OTHER_BASE,
            "run_id": run["id"],
            "run_url": run["url"],
            "branch_head_sha": run["head_sha"],
            "private_check": run["private_check"],
        }

    try:
        if not OBJECT_ID.fullmatch(tree):
            return not_reused(REUSE_LOOKUP_FAILED)
        runs = branch_runs(repository, run_id, tree, get)
        other_base = None
        for run in runs:
            plan = branch_plan(repository, run["plan_artifact"], download)
            if not isinstance(plan, dict) or plan.get("tree") != tree or not isinstance(plan.get("main_always"), list):
                continue
            if documents is not None:
                documents[run["id"]] = plan
            if plan.get("base") == base:
                return reused(run, True)
            other_base = other_base or run
        if other_base:
            return reused(other_base, False)
        return not_reused(NO_USABLE_PLAN if runs else NO_GREEN_TREE_RUN)
    except Exception:  # noqa: BLE001 - a failed lookup only means "rebuild everything", never a failed run.
        return not_reused(REUSE_LOOKUP_FAILED)


def merged_commits(head: str, base: str) -> list[str]:
    """main's newest first-parent commits since the base, nearest first: each squash merge of one pull request."""
    command = ["git", "rev-list", "--first-parent", f"--max-count={MERGED_PULLS}", head]
    if base:
        command += ["--not", base]
    return subprocess.run(command, capture_output=True, text=True, check=True).stdout.split()


def fetch_pull_head(number: int, head: str) -> bool:
    """Make a merged pull request's head commit local for Target Determinator, from its public pull ref (the branch
    is deleted on merge). False when it is still missing: that head is then left out, never a failed step."""

    def present() -> bool:
        return (
            subprocess.run(["git", "cat-file", "-e", head + "^{commit}"], capture_output=True, check=False).returncode
            == 0
        )

    if present():
        return True
    subprocess.run(
        ["git", "fetch", "--no-tags", "--no-write-fetch-head", "--quiet", "origin", f"refs/pull/{number}/head"],
        capture_output=True,
        check=False,
    )
    return present()


def merged_pull(commit: str, pulls: object) -> dict | None:
    """The pull request a main commit squash-merged into main, or None (a direct push, or not that commit's merge)."""
    if not isinstance(pulls, list):
        return None
    for pull in pulls:
        if (
            isinstance(pull, dict)
            and pull.get("merge_commit_sha") == commit
            and pull.get("merged_at")
            and (pull.get("base") or {}).get("ref") == "main"
            and isinstance(pull.get("number"), int)
            and OBJECT_ID.fullmatch(str((pull.get("head") or {}).get("sha")))
        ):
            return pull
    return None


def merged_heads(
    repository: str,
    run_id: str,
    commits: list[str],
    *,
    get: Callable[[str], dict],
    download: Callable[[str], bytes],
    fetch: Callable[[int, str], bool] = fetch_pull_head,
) -> list[dict]:
    """The merged pull requests' heads with a green branch run and its push plan, in the order of `commits`.

    Each commit's pull request comes from GitHub's record of the merge (merge_commit_sha is that very commit); its head
    tree's green branch runs are proven as for full scope (branch_runs), and the first with a readable push plan
    of that tree is kept, once its head commit is local. A failed read ends the lookup with the heads found so far:
    each of them stands alone, so a partial list only saves less.
    """
    heads: list[dict] = []
    outcome = "complete"
    try:
        for commit in commits:
            pull = merged_pull(commit, get(f"/repos/{repository}/commits/{commit}/pulls"))
            if pull is None:
                continue
            head = pull["head"]["sha"]
            tree = tree_of(repository, head, get)
            for run in branch_runs(repository, run_id, tree, get):
                try:
                    document = plan.verified_document(branch_plan(repository, run["plan_artifact"], download))
                except (ValueError, KeyError, zipfile.BadZipFile):
                    continue
                if document["tree"] != tree:
                    continue
                if fetch(pull["number"], head):
                    heads.append({"head": head, "run_id": run["id"], "run_url": run["url"], "plan": document})
                break
    except Exception:  # noqa: BLE001 - a failed lookup only means fewer reused leaves, never a failed run.
        outcome = "LOOKUP_FAILED"
    print(f"{MERGED_PREFIX}commits={len(commits)} heads={len(heads)} lookup={outcome}", flush=True)
    return heads


def merged_decision(env: Mapping[str, str], base: str) -> dict | None:
    """Merged scope, or None: it names the newest head's run, and the plan step reads every head (write_verified_plan).

    Its reads have their own budget (bounded_reads), after the tree decision's."""
    try:
        commits = merged_commits(env["GITHUB_SHA"], base)
    except (subprocess.CalledProcessError, OSError):
        return None
    get, download = bounded_reads()
    heads = merged_heads(env["GITHUB_REPOSITORY"], env["GITHUB_RUN_ID"], commits, get=get, download=download)
    if not heads:
        return None
    return {
        "scope": MERGED,
        "reason": MERGED_ONTO_NEWER_MAIN,
        "run_id": heads[0]["run_id"],
        "run_url": heads[0]["run_url"],
        "branch_head_sha": heads[0]["head"],
        "private_check": False,
        "merged": heads,
    }


def successful_main_base(commits: list[str], repository: str, run_id: str, get: Callable[[str], dict]) -> str:
    """A failed publication stays in the cumulative release diff on the next push."""
    workflow = get(f"/repos/{repository}/actions/runs/{run_id}")["workflow_id"]
    successful: set[str] = set()
    for page in range(1, 4):
        query = urllib.parse.urlencode(
            {
                "branch": "main",
                "event": "push",
                "status": "success",
                "per_page": 100,
                "page": page,
            }
        )
        runs = get(f"/repos/{repository}/actions/workflows/{workflow}/runs?{query}")["workflow_runs"]
        successful.update(
            run["head_sha"]
            for run in runs
            if run["workflow_id"] == workflow
            and run["head_branch"] == "main"
            and run["event"] == "push"
            and run["conclusion"] == "success"
            and str(run["id"]) != run_id
        )
        if len(runs) < 100:
            break
    return next((commit for commit in commits if commit in successful), "")


def baseline(env: dict[str, str], get: Callable[[str], dict] = github_get) -> str:
    if env.get("GITHUB_EVENT_NAME") == "workflow_dispatch":
        return ""
    head = env["GITHUB_SHA"]
    if env.get("GITHUB_REF") != "refs/heads/main":
        result = subprocess.run(
            ["git", "merge-base", "origin/main", head],
            capture_output=True,
            text=True,
            check=False,
        )
        return result.stdout.strip() if result.returncode == 0 else ""
    commits = subprocess.check_output(
        ["git", "rev-list", "--date-order", "--max-count=150", head + "^@"], text=True
    ).splitlines()
    return successful_main_base(commits, env["GITHUB_REPOSITORY"], env["GITHUB_RUN_ID"], get)


def main_push(env: Mapping[str, str]) -> bool:
    return env.get("GITHUB_EVENT_NAME") == "push" and env.get("GITHUB_REF") == "refs/heads/main"


def source_tree(head: str) -> str:
    """The checked-out commit's code tree, or empty: a missing tree only leaves the reuse lookup unanswered."""
    try:
        result = subprocess.run(
            ["git", "rev-parse", "--verify", "--quiet", head + "^{tree}"],
            capture_output=True,
            text=True,
            check=False,
        )
    except OSError:
        return ""
    tree = result.stdout.strip()
    return tree if result.returncode == 0 and OBJECT_ID.fullmatch(tree) else ""


def branch_ancestors(env: Mapping[str, str]) -> list[str]:
    """A branch push's first-parent ancestors that are not on main, nearest first (after `git merge origin/main` the
    first parent is the branch's previous head)."""
    return subprocess.run(
        [
            "git",
            "rev-list",
            "--first-parent",
            f"--max-count={INCREMENTAL_DEPTH}",
            env["GITHUB_SHA"] + "^",
            "--not",
            "origin/main",
        ],
        capture_output=True,
        text=True,
        check=True,
    ).stdout.split()


def passed_plan(document: dict, passed: set[str]) -> dict:
    """A run's plan with only the groups whose job passed: what the run proved (plan.checked_leaves)."""
    groups = {
        group: members for group, members in document["groups"].items() if GROUP_JOB.format(group=group) in passed
    }
    return {**document, "groups": groups}


def earlier_runs(
    env: Mapping[str, str], get: Callable[[str], dict], download: Callable[[str], bytes]
) -> tuple[dict | None, str]:
    """A branch push's earlier runs for an incremental plan, or (None, reason) for a full plan.

    The candidates are the runs of this workflow (branch_runs) at the nearest INCREMENTAL_COMMITS of branch_ancestors,
    with a readable push plan of that commit's tree. `nearest` is the first that proved a leaf, however it ended: a
    group's job passes only when each of its leaves did, and the plan also names the leaves it left out because the run
    before it had proved them, so one commit stands for the whole branch. `green` is the first whose `CI gate` passed,
    or None: only that one passed the clean VPS drill it needed. A failed lookup ends the search with what it found.
    """
    if env.get("GITHUB_EVENT_NAME") != "push" or main_push(env):
        return None, "NOT_BRANCH_PUSH"
    repository = env["GITHUB_REPOSITORY"]
    commits: list[str] = []
    nearest = None
    line = ""
    try:
        commits = branch_ancestors(env)
        for commit in commits[:INCREMENTAL_COMMITS]:
            tree = source_tree(commit)
            if not tree:
                continue
            for run in branch_runs(repository, env["GITHUB_RUN_ID"], tree, get, green=nearest is not None):
                try:
                    document = plan.verified_document(branch_plan(repository, run["plan_artifact"], download))
                except (ValueError, KeyError, zipfile.BadZipFile):
                    continue
                proven = passed_plan(document, run["passed"])
                if document["tree"] != tree:
                    continue
                found = {"head": commit, "run_id": run["id"], "plan": proven}
                if nearest is None and plan.checked_leaves(proven):
                    nearest = found
                    line = f"run={run['id']} groups={len(proven['groups'])}/{len(document['groups'])}"
                if run["green"]:
                    return {"nearest": nearest or found, "green": found}, f"{line or 'run=' + run['id']} green={commit}"
    except Exception:  # noqa: BLE001 - a failed lookup only means more to run, never a failed run.
        if nearest is None:
            return None, "LOOKUP_FAILED"
    if nearest is None:
        return None, "NO_PROVEN_ANCESTOR" if commits else "NO_BRANCH_ANCESTOR"
    return {"nearest": nearest, "green": None}, f"{line} green=none"


def private_tests_passed(jobs: list[dict]) -> bool:
    """Whether a finished branch run planned its private checks and every private test it planned passed.

    The run itself may be red: until the pinned private commit is on the private main its pin job fails on purpose,
    and so does the private check that gathers the jobs. That job starts last, so once it ended by itself every shard
    is listed; a skipped shard entry is a plan without shards. A listing as long as the bound may be cut short."""
    if len(jobs) >= MAX_JOB_PAGES * JOB_PAGE_SIZE:
        return False
    results = {job["name"]: job["conclusion"] for job in jobs if job["status"] == "completed"}
    shards = [job["conclusion"] for job in jobs if job["name"].startswith(PRIVATE_SHARDS)]
    return (
        results.get(PRIVATE_CHECK) in ("success", "failure")
        and results.get(PRIVATE_PLAN) == "success"
        and (set(shards) == {"skipped"} or set(shards) == {"success"})
    )


def private_test_run(repository: str, workflow: int, commit: str, get: Callable[[str], dict]) -> str:
    """The ID of a branch push run of this workflow for this commit that passed its private tests, or empty."""
    query = urllib.parse.urlencode({"head_sha": commit, "event": "push", "per_page": 5})
    for run in get(f"/repos/{repository}/actions/workflows/{workflow}/runs?{query}")["workflow_runs"]:
        if (
            run["workflow_id"] == workflow
            and run["event"] == "push"
            and run["head_sha"] == commit
            and run["head_branch"] not in (None, "main")
            and private_tests_passed(run_jobs(repository, str(run["id"]), get))
        ):
            return str(run["id"])
    return ""


def private_ancestor(env: Mapping[str, str], get: Callable[[str], dict]) -> tuple[str, str]:
    """A branch push's nearest earlier commit whose run of this workflow passed its private tests, or ("", reason).

    Private Bazel's plan then keeps only the private leaves whose inputs also changed since that commit, as plan.py
    does for the public ones (verified_ancestor). Any failed lookup means a full private plan."""
    if env.get("GITHUB_EVENT_NAME") != "push" or main_push(env):
        return "", "NOT_BRANCH_PUSH"
    repository = env["GITHUB_REPOSITORY"]
    try:
        commits = branch_ancestors(env)
        workflow = get(f"/repos/{repository}/actions/runs/{env['GITHUB_RUN_ID']}")["workflow_id"]
        for commit in commits[:INCREMENTAL_COMMITS]:
            if run := private_test_run(repository, workflow, commit, get):
                return commit, f"run={run}"
    except Exception:  # noqa: BLE001 - a failed lookup only means a full plan, never a failed run.
        return "", "LOOKUP_FAILED"
    return "", "NO_GREEN_ANCESTOR" if commits else "NO_BRANCH_ANCESTOR"


def planned_since(number: int, head: str, main: str, base: str) -> bool:
    """Whether a merged pull request left main at the base or before it. Its run planned from the commit where it left,
    so only then did it plan every private leaf that changed since the base: one that left later never looked at what
    main had changed until then, although its head has those inputs too. No base, no head: nothing to rely on."""
    if not base or not fetch_pull_head(number, head):
        return False
    left = subprocess.run(["git", "merge-base", main, head], capture_output=True, text=True, check=False).stdout.strip()
    ancestor = ["git", "merge-base", "--is-ancestor", left, base]
    return bool(left) and subprocess.run(ancestor, capture_output=True, check=False).returncode == 0


def private_merged(env: Mapping[str, str], values: Mapping[str, str], get: Callable[[str], dict]) -> list[str]:
    """The heads of the pull requests merged into main since the base whose runs passed their private tests, nearest
    first: Private Bazel's plan drops the private leaves whose inputs one of them already had. The public plans name
    the leaves they checked (merged_heads); a private one cannot, so only a run that planned from the base or before it
    counts (planned_since). Tree mode only, and nothing when the private sources are already verified. A failed read
    ends the lookup with the heads found so far."""
    if not main_push(env) or reuse_mode(env) != "tree" or values["private_verified"] == "true":
        return []
    repository = env["GITHUB_REPOSITORY"]
    heads: list[str] = []
    commits: list[str] = []
    outcome = "complete"
    try:
        commits = merged_commits(env["GITHUB_SHA"], values["base"])
        workflow = get(f"/repos/{repository}/actions/runs/{env['GITHUB_RUN_ID']}")["workflow_id"]
        for commit in commits:
            pull = merged_pull(commit, get(f"/repos/{repository}/commits/{commit}/pulls"))
            if pull is None:
                continue
            head = pull["head"]["sha"]
            planned = planned_since(pull["number"], head, env["GITHUB_SHA"], values["base"])
            if planned and private_test_run(repository, workflow, head, get):
                heads.append(head)
    except Exception:  # noqa: BLE001 - a failed lookup only means fewer reused leaves, never a failed run.
        outcome = "LOOKUP_FAILED"
    print(f"{PRIVATE_MERGED_PREFIX}commits={len(commits)} heads={len(heads)} lookup={outcome}", flush=True)
    return heads


def incremental_line(ancestor: str, reason: str, prefix: str = INCREMENTAL_PREFIX) -> str:
    if ancestor:
        return f"{prefix}ancestor={ancestor} {reason}"
    return f"{prefix}none reason={reason}"


def baseline_outputs(
    env: dict[str, str], *, shadow: bool = False, documents: dict[str, dict] | None = None
) -> tuple[dict[str, str], dict]:
    """The baseline step's outputs, and the tree reuse decision (reported in both modes) behind its reuse_* values.

    `base`, `proto_breaking` and `private_verified` come first and exactly as before. The tree decision is computed
    on main pushes in addition and read-only: in tree mode, which acts on it, and in sha mode only with `shadow`
    (the Changes step, whose log `metrics.py reuse` reads), so the private preparation does not repeat a lookup
    nobody reads. In sha mode the reuse_* outputs stay none and empty and the lookup runs exactly as in the shadow; in
    tree mode they carry the decision, and a full-scope branch run whose private check passed also verifies the
    private sources. reuse_scope is never empty, so a consumer can fail closed on any other value. In tree mode,
    `documents` (when given) receives the plans the decision read, by run ID, and only then (the Changes step) does a
    main push without a green run of its tree look for merged scope (merged_decision), whose heads the report carries.
    """
    mode = reuse_mode(env)
    base = baseline(env)
    changed = (
        not base
        or subprocess.run(
            ["git", "diff", "--quiet", base, env["GITHUB_SHA"], "--", "proto"],
            check=False,
        ).returncode
        != 0
    )
    private_verified = main_push(env) and reusable_private_check(
        env["GITHUB_REPOSITORY"], env["GITHUB_RUN_ID"], env["GITHUB_SHA"]
    )
    tree = source_tree(env["GITHUB_SHA"])
    if not main_push(env):
        decision = not_reused(NOT_MAIN_PUSH)
    elif mode == "tree" and documents is not None:
        get, download = bounded_reads()
        decision = reuse_decision(
            env["GITHUB_REPOSITORY"],
            env["GITHUB_RUN_ID"],
            tree,
            base,
            get=get,
            download=download,
            documents=documents,
        )
        if decision["reason"] in (NO_GREEN_TREE_RUN, NO_USABLE_PLAN):
            decision = merged_decision(env, base) or decision
    elif mode == "tree" or shadow:
        get, download = bounded_reads()
        decision = reuse_decision(
            env["GITHUB_REPOSITORY"], env["GITHUB_RUN_ID"], tree, base, get=get, download=download
        )
    else:
        decision = not_reused(NOT_COMPUTED)
    applied = decision if mode == "tree" else not_reused(decision["reason"])
    if mode == "tree" and decision["scope"] == "full" and decision["private_check"]:
        private_verified = True
    values = {
        "base": base,
        "proto_breaking": str(changed).lower(),
        "private_verified": str(private_verified).lower(),
        "reuse_scope": applied["scope"],
        "reuse_run_id": applied["run_id"],
        "reuse_run_url": applied["run_url"],
    }
    return values, {"mode": mode, "tree": tree, "base": base, **decision}


def fast_lane(
    env: Mapping[str, str],
    values: Mapping[str, str],
    report: Mapping[str, str],
    documents: Mapping[str, dict],
    cache_hit: str,
) -> str:
    """The fixed reason this push does not take the fast lane, or "" when it does. Any doubt keeps the normal path.

    The fast lane needs a main push in tree mode with full scope, the lookup-only probe's exact hit on the repository
    cache key (`cache_hit` is its `cache-hit` output; a miss takes the normal path, which saves the entry), and the
    plan this decision verified (this tree and base) with nothing to run or release on main, Release-All read over
    main's own range as plan.py reads it. The plan step re-checks the same document and refuses anything else.
    """
    if not main_push(env):
        return NOT_MAIN_PUSH
    if report["mode"] != "tree":
        return SHA_MODE
    if values["reuse_scope"] != "full":
        return SCOPE_NOT_FULL
    if cache_hit != "true":
        return REPOSITORY_CACHE_MISS
    try:
        document = plan.verified_document(documents[values["reuse_run_id"]])
        plan.same_tree_and_base(document, report["tree"], values["base"])
        return plan.fast_lane_refusal(document, plan.release_all(values["base"]))
    except Exception:  # noqa: BLE001 - a failed check only means "take the normal path".
        return FAST_LANE_CHECK_FAILED


def fast_lane_line(reason: str) -> str:
    return FAST_LANE_LINE + ("false reason=" + reason if reason else "true")


def shadow_line(shadow: Mapping[str, str]) -> str:
    return SHADOW_PREFIX + json.dumps({key: shadow[key] for key in SHADOW_KEYS}, sort_keys=True, separators=(",", ":"))


def shadow_summary(shadow: Mapping[str, str]) -> str:
    run = (
        f"[{shadow['run_id']}]({shadow['run_url']}) at `{shadow['branch_head_sha'][:12]}`"
        if shadow["run_id"]
        else "none"
    )
    if shadow["mode"] == "sha":
        effect = (
            "Shadow only: `CI_REUSE_MODE` is `sha` (the rollback), so reuse still needs an exact-SHA branch run and"
            " nothing acts on this decision."
        )
    else:
        effect = (
            "`CI_REUSE_MODE` is `tree` (the default) and main acts on this decision: `full` reruns only the"
            " `main_always` checks, `partial` also the checks that branch run did not prove, `merged` the checks"
            " whose inputs changed since the head of each merged pull request's green run (the newest one shown),"
            " `none` the whole plan. Worker archives come from a `full` or `partial` run when all of them are"
            " available there; images and the extension only when it built this very commit."
        )
    return (
        "### Tree reuse decision\n\n"
        f"{effect}\n\n"
        "| Scope | Reason | Branch run | Tree | Base |\n"
        "| --- | --- | --- | --- | --- |\n"
        f"| {shadow['scope']} | `{shadow['reason']}` | {run} | `{shadow['tree'][:12] or 'unknown'}` "
        f"| `{shadow['base'][:12] or 'none'}` |\n"
    )


def report_shadow(shadow: dict, summary_path: str = "", stream: TextIO | None = None) -> None:
    """One `REUSE_SHADOW {json}` log line always; a step summary when a main push made the lookup. Neither can fail
    the step."""
    print(shadow_line(shadow), file=stream or sys.stdout, flush=True)
    if not summary_path or shadow["reason"] in (NOT_MAIN_PUSH, NOT_COMPUTED):
        return
    try:
        with open(summary_path, "a", encoding="utf-8") as handle:
            handle.write(shadow_summary(shadow))
    except OSError:
        pass


def outputs(
    catalog: list[Release],
    selected: list[Release],
    reused: dict,
    *,
    checks: Sequence[Release] = (),
    release_all: bool = False,
    tree_reuse: dict[str, dict] | None = None,
) -> dict[str, str]:
    """The select step's outputs.

    `reused` is the exact-SHA rule's run, which supplies every artifact or none; `tree_reuse` (tree mode) names the
    run each artifact kind comes from (tree_reusable_artifacts), and the matrix keeps only the kinds main builds.
    Every output the exact-SHA rule had keeps its value and order; the image and extension run IDs come last, so the
    image and extension jobs never fetch from a run that did not build this commit's image or extension.
    """
    values = {item["app"].replace("-", "_") + "_deploy": "false" for item in catalog if item["kind"] != "extension"}
    values["recall_extension_publish"] = "false"
    for item in selected:
        key = "recall_extension_publish" if item["kind"] == "extension" else item["app"].replace("-", "_") + "_deploy"
        values[key] = "true"
    artifacts = [item for item in selected if item["kind"] != "website"]
    if tree_reuse is None:
        # The exact-SHA rule: one run supplies every artifact or none, and the matrix lists them all either way.
        by_kind = dict.fromkeys(ARTIFACT_KINDS, reused) if reused else {}
        matrix = artifacts
        build = bool(artifacts) and not reused
    else:
        if reused or set(tree_reuse) - set(ARTIFACT_KINDS):
            raise ValueError("Tree reuse names artifact kinds and replaces the exact-SHA run")
        by_kind = tree_reuse
        matrix = [item for item in artifacts if item["kind"] not in by_kind]
        build = bool(matrix)
    worker = by_kind.get("worker", {})
    image = by_kind.get("image", {})
    extension = by_kind.get("extension", {})
    values.update(
        {
            # Worker archives (the Worker deploys and recipe checks read these two).
            "artifact_run_id": worker.get("id", ""),
            "artifact_run_url": worker.get("url", ""),
            "artifacts_reused": str(bool(by_kind)).lower(),
            "has_artifacts": str(build).lower(),
            "artifact_matrix": json.dumps({"include": artifact_matrix(matrix)}, separators=(",", ":")),
            # Check-only jobs need no archive; ci.yml runs them only when the matrix is not empty.
            "recipe_check": str(bool(checks)).lower(),
            "recipe_check_matrix": json.dumps(
                {"include": [{"app": item["app"]} for item in checks]},
                separators=(",", ":"),
            ),
            "release_all": str(release_all).lower(),
            "image_artifact_run_id": image.get("id", ""),
            "extension_artifact_run_id": extension.get("id", ""),
            "extension_artifact_run_url": extension.get("url", ""),
        }
    )
    return values


def tree_artifacts(reuse_run: str, tree: str, artifacts: list[Release]) -> dict[str, dict]:
    """Tree mode's artifact reuse from the baseline's run, within the lookup's time budget. A failed read only means
    main builds every artifact, never a failed step."""
    try:
        return tree_reusable_artifacts(
            os.environ["GITHUB_REPOSITORY"],
            os.environ["GITHUB_RUN_ID"],
            reuse_run,
            os.environ["GITHUB_SHA"],
            tree,
            artifacts=artifacts,
            get=bounded_reads()[0],
        )
    except Exception:  # noqa: BLE001 - a failed lookup only means "build every artifact here".
        print("REUSE_ARTIFACTS_LOOKUP_FAILED: main builds every selected artifact", flush=True)
        return {}


def write_verified_plan(
    path: Path, values: Mapping[str, str], documents: Mapping[str, dict], merged: Sequence[dict] = ()
) -> None:
    """Write the branch plan a full or partial decision verified, or merged scope's heads (newest first, each with its
    run and plan), for the plan step; nothing for scope none."""
    scope = values["reuse_scope"]
    if scope == "none":
        return
    if scope == MERGED:
        if not merged or merged[0]["run_id"] != values["reuse_run_id"]:
            raise RuntimeError("A merged decision has no verified heads")
        content: object = [{key: head[key] for key in ("head", "run_id", "plan")} for head in merged]
    else:
        content = documents.get(values["reuse_run_id"])
        if scope not in ("full", "partial") or not isinstance(content, dict):
            raise RuntimeError("A reuse decision has no verified plan")
    path.write_text(json.dumps(content, indent=2) + "\n", encoding="utf-8")


def write_outputs(values: dict[str, str]) -> None:
    lines = "\n".join(key + "=" + value for key, value in values.items()) + "\n"
    if output := os.environ.get("GITHUB_OUTPUT"):
        with open(output, "a", encoding="utf-8") as handle:
            handle.write(lines)
    print(lines, end="")


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("baseline", "select"))
    parser.add_argument("--plan", type=Path)
    parser.add_argument("--app", default="")
    parser.add_argument(
        "--shadow",
        action="store_true",
        help="baseline: decide tree reuse on main pushes even when CI_REUSE_MODE does not act on it, to record it",
    )
    parser.add_argument(
        "--verified-plan",
        type=Path,
        help="baseline: write the branch plan a full or partial tree decision verified here, for plan.py",
    )
    parser.add_argument(
        "--repository-cache-hit",
        help="baseline with --verified-plan: the lookup-only probe's cache-hit for the exact repository cache key; only"
        " 'true' allows the fast lane",
    )
    parser.add_argument(
        "--private-ancestor",
        action="store_true",
        help="baseline: also name a branch push's nearest earlier commit whose run passed its private tests, or a main"
        " push's merged pull request heads whose runs did",
    )
    parser.add_argument(
        "--reuse-run",
        default="",
        help="select: the baseline's reuse_run_id; empty keeps the exact-SHA artifact rule",
    )
    args = parser.parse_args(argv)
    if args.reuse_run and (args.command != "select" or not args.reuse_run.isdigit()):
        parser.error("--reuse-run takes the baseline's numeric reuse_run_id, for release selection")
    if args.verified_plan is not None and args.command != "baseline":
        parser.error("--verified-plan only applies to the baseline")
    if args.repository_cache_hit is not None and args.verified_plan is None:
        parser.error("--repository-cache-hit only applies to the Changes baseline, with --verified-plan")
    if args.command == "baseline":
        documents: dict[str, dict] | None = {} if args.verified_plan is not None else None
        try:
            values, shadow = baseline_outputs(dict(os.environ), shadow=args.shadow, documents=documents)
        except ReuseModeError as error:
            parser.exit(2, f"::error::{error}\n")
        report_shadow(shadow, os.environ.get("GITHUB_STEP_SUMMARY", ""))
        if documents is not None:
            write_verified_plan(args.verified_plan, values, documents, shadow.get("merged", ()))
            # Only the Changes baseline decides the fast lane; its other outputs keep their values and order.
            reason = fast_lane(os.environ, values, shadow, documents, args.repository_cache_hit or "")
            print(fast_lane_line(reason), flush=True)
            # A branch push also writes its earlier runs for an incremental plan, to the same file, which only a main
            # push's reuse has written, and names the green one, whose run passed the clean VPS drill.
            earlier, why = earlier_runs(os.environ, *bounded_reads())
            print(incremental_line(earlier["nearest"]["head"] if earlier else "", why), flush=True)
            if earlier:
                args.verified_plan.write_text(json.dumps(earlier, indent=2) + "\n", encoding="utf-8")
            ancestor = earlier["green"]["head"] if earlier and earlier["green"] else ""
            values = {**values, "fast_lane": str(not reason).lower(), "verified_ancestor": ancestor}
        if args.private_ancestor:
            ancestor, why = private_ancestor(os.environ, bounded_reads()[0])
            print(incremental_line(ancestor, why, PRIVATE_INCREMENTAL_PREFIX), flush=True)
            merged = private_merged(os.environ, values, bounded_reads()[0])
            values = {**values, "private_ancestor": ancestor, "private_merged": " ".join(merged)}
        write_outputs(values)
    else:
        if args.plan is None:
            parser.error("--plan is required for release selection")
        plan = json.loads(args.plan.read_text())
        # A dispatch keeps its named releases: no canary, no recipe check, no Release-All.
        recipes = [] if args.app else plan["recipes"]
        release_all = not args.app and plan["release_all"]
        selected = select(
            plan["release_catalog"],
            plan["releases"],
            args.app,
            recipes=recipes,
            release_all=release_all,
        )
        checks = recipe_checks(plan["release_catalog"], selected, recipes, release_all=release_all)
        reused, tree_reuse = {}, None
        if main_push(os.environ):
            artifacts = [item for item in selected if item["kind"] != "website"]
            if args.reuse_run:
                tree_reuse = tree_artifacts(args.reuse_run, plan["tree"], artifacts)
            else:
                reused = reusable_artifacts(
                    os.environ["GITHUB_REPOSITORY"],
                    os.environ["GITHUB_RUN_ID"],
                    os.environ["GITHUB_SHA"],
                    plan["tree"],
                    artifacts,
                    get=github_get,
                )
        write_outputs(
            outputs(
                plan["release_catalog"],
                selected,
                reused,
                checks=checks,
                release_all=release_all,
                tree_reuse=tree_reuse,
            )
        )


if __name__ == "__main__":
    main()
