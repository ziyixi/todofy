"""The private lane's decisions; the public log gets fixed codes, booleans and SHAs only.

The Private lane workflow (.github/workflows/private-deploy.yml) is the only path that releases the private
application. It runs after each successful `CI and deploy` push run on `main`, when Deploy finds the private
application behind its desired commit (a dispatch on `main`), daily as a backstop and on a manual dispatch.
CI leaves the private release to it, and Home's deploy too when the pinned private source is not released yet (CI's
`Defer Home to the private lane` job). A run works on its source: the newest commit on main's history (up to the run's
commit) whose own newest completed CI run on main succeeded, which must be the released parent or descend from it, so
the lane keeps releasing while main moves faster than CI and never puts an older pin back. The lane plans the release
from the released parent, `admit` lets it go (the source still on main, CI green there and, when a release is needed,
nothing at the private release lock), it releases, then redeploys Home from the source when Home is owed a deferred
deploy, Home's private inputs (catalogue and compiled ops policy) differ from the released ones or the dispatch forces
it, and `settle` checks that every step it needed did so. A dispatch on another ref is a rehearsal: the same logic for
that ref's commit, releasing and deploying nothing.

The release runs through Private release, whose `private-production` concurrency group the Deploy workflow's two
callers (LOCK_JOBS: Observer workload access and Data-plane tunnel secret sync, before a VPS release) and Private
operations share. GitHub keeps one running and one waiting entry per group and cancels the waiting one when another
arrives, so admit defers a needed release (`busy`) while something else holds or waits for it: a Private operations run
in flight, or a Deploy run in flight on main that has reached either of those jobs.
A host converge holds the lane back too (contracts/host-converge-v1): while Deploy's `VPS host converge` job or a
run of the converge-only dispatch (HOST_JOB, HOST_WORKFLOW) is in flight on main, admit defers a needed release (`busy`)
and `source` refuses (PRIVATE_HOST_CONVERGE_ACTIVE). The converge job in turn asks `host-lock` before it starts an
attempt: it waits, with HOST_LOCK_PAUSES and at most HOST_LOCK_SECONDS, while anything holds or waits for the private
release lock (lock_busy's runs, a lane run between admit and its release, or Private administration), and otherwise
answers PRIVATE_LANE_BUSY and lets the job skip the attempt. Nothing private waits for the converge job's
`vps-production` group, so the two never wait on each other.
`source` is the same choice of source for Private operations and Private administration. Both note
(PRIVATE_LANE_QUEUED, `queued`) when main's head pins another private commit than the source's: a newer pin that waits
behind this run for its own CI on main, so a log that releases an older pin says which one comes next.

`select` decides whether the run proceeds and with which SHAs, `home-plan` and `home-compare` decide whether Home is
redeployed, and `admit` and `settle` gate and check the run. `reconcile` is Personal cloud reconcile's reading of a
completed lane run on `main`: a failure it reports, a settled or deferred run it reconciles, any other run it passes
over (still reporting a failure no later lane run has decided past), and `standing` is the same report for a reconcile
run the lane did not start. Every input arrives through the environment; dispatch inputs are validated here, and the
GitHub API is read with private_source.GitHub (GET only, retried).
"""

import argparse
import datetime
import hashlib
import os
import re
import subprocess
import sys
import time
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any, TypeGuard

import private_source

# The CI job that marks a run whose Home deploy it deferred to the lane.
HOME_MARKER = "Defer Home to the private lane"
# A CI run's jobs are read a page at a time (each job's latest attempt); more pages than this fail closed.
JOB_PAGES = 5
JOBS_PER_PAGE = 100
# The CI runs on main read for a deferred Home deploy, newest first; for CI's result at a commit; and the newest
# ones read for the run's source. No run list is filtered by status: GitHub's status-filtered listing can lag the
# runs by half an hour and more, so the completed runs are picked from the plain listing.
OWED_RUNS = 30
GREEN_RUNS = 50

CI_WORKFLOW = ".github/workflows/ci.yml"
OPS_WORKFLOW = "private-ops.yml"
# CI's jobs that take the private release lock (through Private release), each listed once its needs have finished; the
# reusable workflow's own job is listed under it as "<name> / <job>". They share their needs, so both are listed
# together, and one of them waits as the group's pending entry while the other runs (test_private_release_workflow.py
# holds this to ci.yml's private-release.yml callers).
LOCK_JOBS = ("Observer workload access", "Data-plane tunnel secret sync")
LOCK_WORKFLOW = "deploy.yml"  # the workflow whose runs call LOCK_JOBS
# A host converge: Deploy's job (in LOCK_WORKFLOW's runs, listed once the VPS releases before it finished) and the
# converge-only dispatch, whose one job has the same name (test_deploy_state_workflow.py holds both names to this).
HOST_JOB = "VPS host converge"
HOST_WORKFLOW = "vps-host-converge.yml"
ADMIN_WORKFLOW = "private-admin.yml"
LANE_FILE = "private-deploy.yml"  # LANE_WORKFLOW's file, whose runs' admit and release jobs hold the lock
RELEASE_JOB = "Private deploy"
# The newest runs of a workflow read for the host checks, from the plain listing (no status filter, which can lag).
HOST_RUNS = 30
# How long a host converge job waits for the private release lock, and its pauses (the last one repeats); never past
# its own deadline less the time an attempt needs (tools/vps-release/host_converge.py START_RESERVE_SECONDS).
HOST_LOCK_SECONDS = 600
HOST_LOCK_PAUSES = (30, 60, 120, 240)
HOST_START_RESERVE_SECONDS = 600
MAIN = "refs/heads/main"
# The states of a run that may hold or wait for the private release lock; each is read on its own, so a re-run of an
# old run counts as much as a new one. RUNS is the page read per workflow and state.
ACTIVE = ("queued", "in_progress", "waiting", "requested", "pending")
RUNS = 100
# Home's receipts: Worker release records of the dashboard app, newest first, one page.
HOME_APP = "dashboard"
RECEIPTS = 100
RECEIPT_FORMAT = "personal-cloud-release-v1"

SHA = re.compile(r"[0-9a-f]{40}")
REPOSITORY = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")
TIMESTAMP = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")

INPUT_INVALID = "PRIVATE_LANE_INPUT_INVALID"
EVENT_INVALID = "PRIVATE_LANE_EVENT_INVALID"
SOURCE_INVALID = "PRIVATE_LANE_SOURCE_INVALID"
UNAVAILABLE = "PRIVATE_LANE_UNAVAILABLE"
RECEIPT_INVALID = "PRIVATE_LANE_RECEIPT_INVALID"
HOME_INVALID = "PRIVATE_LANE_HOME_INVALID"
NOT_SETTLED = "PRIVATE_LANE_NOT_SETTLED"
NOT_GREEN = "PRIVATE_LANE_NOT_GREEN"
HOST_ACTIVE = "PRIVATE_HOST_CONVERGE_ACTIVE"
# host-lock's notice when the private release lock stayed busy (contracts/host-converge-v1's GitHub-side code).
LANE_BUSY = "PRIVATE_LANE_BUSY"
CODES = {
    HOST_ACTIVE,
    INPUT_INVALID,
    EVENT_INVALID,
    SOURCE_INVALID,
    UNAVAILABLE,
    RECEIPT_INVALID,
    HOME_INVALID,
    NOT_SETTLED,
    NOT_GREEN,
}

# Why a run proceeds or stops. It proceeds on `ready` (a main run with a source) and `rehearsal` (a dispatch on another
# ref). It stops on `superseded` (a newer commit than the source is already released), `ci_busy` (the triggering run
# is running again) and `ci_not_green` (the triggering run's latest attempt has not succeeded, or no commit among the
# newest completed CI runs on main is green). A CI run still in flight on main does not stop it: the run releases the
# newest green commit now, and admit alone looks at the private release lock.
REASONS = ("ready", "rehearsal", "superseded", "ci_busy", "ci_not_green")
PROCEEDS = ("ready", "rehearsal")
# admit's answers: only `ready` goes. `busy` defers a needed release to the next CI run, the next Deploy run (which
# starts the lane while the private application is behind), the daily backstop or a dispatch; `superseded` (the
# source is no longer on main) and `ci_not_green` leave the run to the next one or to the CI run's own repair.
ADMIT_REASONS = ("ready", "superseded", "ci_not_green", "busy")
DEFERRALS = ("busy",)
# Why Home is redeployed (or `current`, not), in this precedence.
HOME_REASONS = ("force_home", "owed", "digest", "current")
# A needed job's result as `needs.<job>.result` gives it.
RESULTS = ("success", "failure", "cancelled", "skipped")
# The SHA outputs of select; each is a full SHA or empty. `source` is the public commit the run releases and Home
# deploys from, `revision` its gitlink, and `shadow_base` the plan's base, the released parent.
SHA_OUTPUTS = (
    "source",
    "revision",
    "released_parent",
    "released_private",
    "shadow_base",
    "home_before",
    "home_revision",
)
OUTPUTS = ("proceed", "reason", "force_home", "home_owed", "release_deferred", *SHA_OUTPUTS)

# This workflow and the jobs of its runs that reconciliation and the private revision check read.
LANE_WORKFLOW = ".github/workflows/private-deploy.yml"
ADMIT_JOB = "Admit the private release"
DEFERRED_JOB = "Private lane deferred"
SETTLED_JOB = "Private lane settled"
# The job whose name carries a run's source ("Private lane source <sha>").
SOURCE_JOB = "Private lane source"
# The newest lane runs on main read for the newest run that decided, newest first.
LANE_RUNS = 30
# The conclusions of a lane run that failed.
LANE_FAILED = ("failure", "timed_out", "startup_failure")
# What a lane run decided about the private release (decision): it failed, it settled or deferred the release, or it
# is still running past admit, so its own completion decides.
DECISIONS = ("failure", "settled", "deferred", "in_flight")
# A job a run's listing does not hold (yet), unlike a listed job still running, whose conclusion is None.
UNLISTED = "unlisted"
# reconcile's answers. `failure`: the newest lane run on main that decided failed: this run (its conclusion, or
# `cancelled` after admit answered) or another (`standing`); `success`: this run settled, or admit deferred its
# release, and CI is green at its commit; `ignore`: any other run, passed over with one of IGNORED.
RECONCILE_RESULTS = ("failure", "success", "ignore")
IGNORED = ("newer_run", "not_proceeded", "superseded", "stopped", "ci_not_green", "running")
STANDING = "standing"

# The files the home job generates (relative to RUNNER_TEMP): the lane's (r) and Home's current (h) inputs.
HOME_FILES = {
    "r": ("lane-r-catalog.json", "lane-r-policy.json"),
    "h": ("lane-h-catalog.json", "lane-h-policy.json"),
}


class Refused(Exception):
    """A fixed public code; the only detail a failure carries."""


def _sha(value: object) -> TypeGuard[str]:
    return isinstance(value, str) and SHA.fullmatch(value) is not None


def _boolean(value: str, *, empty: bool | None = None) -> bool:
    """'true' or 'false' (and '' when `empty` gives its meaning); anything else is an invalid input."""
    if value == "" and empty is not None:
        return empty
    if value not in ("true", "false"):
        raise Refused(INPUT_INVALID)
    return value == "true"


def _text(value: object) -> str:
    return "true" if value else "false"


def _timestamp(value: object) -> datetime.datetime | None:
    """A GitHub API timestamp as a UTC datetime, or None (private_revision reads CI and lane runs' times with it)."""
    if not isinstance(value, str) or not TIMESTAMP.fullmatch(value):
        return None
    return datetime.datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.UTC)


class Git:
    """The checked-out parent repository (full history), read with git."""

    def __init__(self, root: str | Path = ".") -> None:
        self.root = str(root)

    def _run(self, *arguments: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(["git", "-C", self.root, *arguments], capture_output=True, text=True, check=False)

    def head(self) -> str:
        result = self._run("rev-parse", "HEAD")
        return result.stdout.strip() if result.returncode == 0 else ""

    def gitlink(self, commit: str) -> str:
        result = self._run("ls-tree", commit, "private")
        match = re.fullmatch(r"160000 commit ([0-9a-f]{40})\tprivate\n?", result.stdout)
        if result.returncode or match is None:
            raise Refused(SOURCE_INVALID)
        return match[1]

    def is_ancestor(self, older: str, newer: str) -> bool:
        """Whether `older` is `newer` or one of its ancestors; a commit this history lacks is neither."""
        if self._run("cat-file", "-e", older + "^{commit}").returncode:
            return False
        return self._run("merge-base", "--is-ancestor", older, newer).returncode == 0


class _Cached[Answer]:
    """The API with each path read once; its answers keep the wrapped reader's type."""

    def __init__(self, api: Callable[[str], Answer]) -> None:
        self.api = api
        self.answers: dict[str, Answer] = {}

    def __call__(self, path: str) -> Answer:
        if path not in self.answers:
            self.answers[path] = self.api(path)
        return self.answers[path]


def _get(api: private_source.Api, path: str) -> object:
    """A lane read (CI runs, Home's receipts): any failure is the lane's own fixed code."""
    try:
        return api(path)
    except private_source.Refused:
        raise Refused(UNAVAILABLE) from None


def _list(value: object, key: str | None = None) -> list[dict[str, Any]]:
    if key is not None:
        value = value.get(key) if isinstance(value, dict) else None
    if not isinstance(value, list) or not all(isinstance(item, dict) for item in value):
        raise Refused(UNAVAILABLE)
    return value


def ci_run(api: private_source.Api, repository: str, run_id: str, git: Git, sha: str) -> str | None:
    """The triggering CI run's status reason, or None. The event must be a CI push run on this repository's main at
    `sha` or one of its ancestors (main moves on while CI runs); a run that is running again is busy, and one whose
    latest attempt did not succeed is not green."""
    run = _get(api, f"/repos/{repository}/actions/runs/{run_id}")
    if not isinstance(run, dict):
        raise Refused(UNAVAILABLE)
    path = run.get("path")
    head = run.get("head_repository")
    number = run.get("run_number")
    if (
        not isinstance(path, str)
        or path.split("@", 1)[0] != CI_WORKFLOW
        or run.get("event") != "push"
        or run.get("head_branch") != "main"
        or not _sha(run.get("head_sha"))
        or not git.is_ancestor(run["head_sha"], sha)
        or not isinstance(head, dict)
        or head.get("full_name") != repository
        or type(number) is not int
    ):
        raise Refused(EVENT_INVALID)
    if run.get("status") != "completed":
        return "ci_busy"
    if run.get("conclusion") != "success":
        return "ci_not_green"
    return None


def main_head(api: private_source.Api, repository: str) -> str:
    """The commit main points at now."""
    ref = _get(api, f"/repos/{repository}/git/ref/heads/main")
    target = ref.get("object") if isinstance(ref, dict) else None
    if not isinstance(target, dict) or target.get("type") != "commit" or not _sha(target.get("sha")):
        raise Refused(UNAVAILABLE)
    return target["sha"]


def active_runs(
    api: private_source.Api, repository: str, workflow: str, branch: str | None = None
) -> list[dict[str, Any]]:
    """The runs of `workflow` (on `branch`) that are queued, waiting, pending, requested or in progress; a run listed
    under one of those states that has completed since is left out."""
    found = {}
    for state in ACTIVE:
        query = (f"branch={branch}&" if branch else "") + f"status={state}&per_page={RUNS}"
        runs = _list(_get(api, f"/repos/{repository}/actions/workflows/{workflow}/runs?{query}"), "workflow_runs")
        for run in runs[:RUNS]:
            identifier, number, event, status = (run.get(key) for key in ("id", "run_number", "event", "status"))
            if (
                type(identifier) is not int
                or type(number) is not int
                or not isinstance(event, str)
                or not isinstance(status, str)
            ):
                raise Refused(UNAVAILABLE)
            if status != "completed":
                found[identifier] = run
    return list(found.values())


def lock_job_waiting(api: private_source.Api, repository: str, run_id: int, names: Sequence[str] = LOCK_JOBS) -> bool:
    """Whether run `run_id` has reached one of `names` (Deploy's LOCK_JOBS by default, or the reusable workflow's job
    under one) and that job has not completed: it holds or waits for the private release lock. Every page is read until
    such a job or the end; a run with more than JOB_PAGES pages of jobs fails closed."""
    for page in range(1, JOB_PAGES + 1):
        path = f"/repos/{repository}/actions/runs/{run_id}/jobs?filter=latest&per_page={JOBS_PER_PAGE}&page={page}"
        jobs = _list(_get(api, path), "jobs")
        for job in jobs[:JOBS_PER_PAGE]:
            name = job.get("name")
            if not isinstance(name, str):
                raise Refused(UNAVAILABLE)
            if lock_job(name, names) and job.get("status") != "completed":
                return True
        if len(jobs) < JOBS_PER_PAGE:
            return False
    raise Refused(UNAVAILABLE)


def lock_job(name: str, names: Sequence[str] = LOCK_JOBS) -> bool:
    """Whether a listed job's name is one of `names` or the reusable workflow's job under one."""
    return any(name == lock or name.startswith(lock + " / ") for lock in names)


def lock_busy(api: private_source.Api, repository: str) -> bool:
    """Whether something holds or waits for the private release lock: a Private operations run in flight, or a Deploy
    run in flight on main (any event) that has reached one of its LOCK_JOBS. A Deploy run short of those jobs is not: a
    release that starts first holds the lock, and Deploy's lock jobs then queue behind it. Once they are listed, one of
    them already holds or waits for the lock, and a release arriving then would replace (cancel) a waiting one."""
    if active_runs(api, repository, OPS_WORKFLOW):
        return True
    return any(
        lock_job_waiting(api, repository, run["id"]) for run in active_runs(api, repository, LOCK_WORKFLOW, "main")
    )


def in_flight(api: private_source.Api, repository: str, workflow: str, branch: str | None = "main") -> list[int]:
    """The IDs of `workflow`'s runs (on `branch`) that have not completed, from the plain listing of its newest
    HOST_RUNS runs."""
    query = (f"branch={branch}&" if branch else "") + f"per_page={HOST_RUNS}"
    runs = _list(_get(api, f"/repos/{repository}/actions/workflows/{workflow}/runs?{query}"), "workflow_runs")
    found = []
    for run in runs[:HOST_RUNS]:
        if type(run.get("id")) is not int or not isinstance(run.get("status"), str):
            raise Refused(UNAVAILABLE)
        if run["status"] != "completed":
            found.append(run["id"])
    return found


def host_converge_active(api: private_source.Api, repository: str) -> bool:
    """Whether a host converge is in flight on main: a run of the converge-only dispatch, or a Deploy run whose host
    converge job is listed and has not completed."""
    if in_flight(api, repository, HOST_WORKFLOW):
        return True
    return any(lock_job_waiting(api, repository, run, (HOST_JOB,)) for run in in_flight(api, repository, LOCK_WORKFLOW))


def lane_at_lock(api: private_source.Api, repository: str, run_id: int) -> bool:
    """Whether lane run `run_id` is at the private release lock: its admit job is listed and has not completed, its
    release job (or the reusable workflow's job under it) is listed and has not completed, or admit succeeded and the
    release job is not listed yet. Every page is read; more than JOB_PAGES pages fail closed."""
    admitted = released = False
    for page in range(1, JOB_PAGES + 1):
        path = f"/repos/{repository}/actions/runs/{run_id}/jobs?filter=latest&per_page={JOBS_PER_PAGE}&page={page}"
        jobs = _list(_get(api, path), "jobs")
        for job in jobs[:JOBS_PER_PAGE]:
            name = job.get("name")
            if not isinstance(name, str):
                raise Refused(UNAVAILABLE)
            if lock_job(name, (ADMIT_JOB, RELEASE_JOB)) and job.get("status") != "completed":
                return True
            admitted = admitted or (name == ADMIT_JOB and job.get("conclusion") == "success")
            released = released or lock_job(name, (RELEASE_JOB,))
        if len(jobs) < JOBS_PER_PAGE:
            return admitted and not released
    raise Refused(UNAVAILABLE)


def host_lock_busy(api: private_source.Api, repository: str, own_run: int) -> bool:
    """Whether something holds or waits for the private release lock, for a host converge job (in run `own_run`):
    a Private operations or Private administration run in flight, another Deploy run on main at its LOCK_JOBS, or a
    lane run on main at its admit or release job (lane_at_lock)."""
    if in_flight(api, repository, OPS_WORKFLOW, None) or in_flight(api, repository, ADMIN_WORKFLOW, None):
        return True
    deploys = in_flight(api, repository, LOCK_WORKFLOW)
    if any(run != own_run and lock_job_waiting(api, repository, run) for run in deploys):
        return True
    return any(lane_at_lock(api, repository, run) for run in in_flight(api, repository, LANE_FILE))


def host_lock(
    environment: Mapping[str, str],
    api: private_source.Api,
    *,
    clock: Callable[[], float] = time.time,
    sleep: Callable[[float], None] = time.sleep,
) -> bool:
    """Whether the private release lock is free for a host converge attempt: asked again after each of
    HOST_LOCK_PAUSES (the last repeating) while it is busy or cannot be read, until HOST_LOCK_SECONDS have passed or
    the job's deadline (HOST_DEADLINE, wall-clock seconds) less HOST_START_RESERVE_SECONDS is reached."""
    repository = environment.get("GITHUB_REPOSITORY", "")
    run = environment.get("GITHUB_RUN_ID", "")
    deadline = environment.get("HOST_DEADLINE", "")
    if (
        not REPOSITORY.fullmatch(repository)
        or not re.fullmatch(r"[1-9][0-9]{0,19}", run)
        or not re.fullmatch(r"[1-9][0-9]{0,11}", deadline)
    ):
        raise Refused(INPUT_INVALID)
    until = min(clock() + HOST_LOCK_SECONDS, int(deadline) - HOST_START_RESERVE_SECONDS)
    attempt = 0
    while True:
        try:
            if not host_lock_busy(api, repository, int(run)):
                return True
        except (Refused, private_source.Refused):
            pass
        left = until - clock()
        if left <= 0:
            return False
        sleep(min(HOST_LOCK_PAUSES[min(attempt, len(HOST_LOCK_PAUSES) - 1)], left))
        attempt += 1


def job_succeeded(api: private_source.Api, repository: str, run_id: int, name: str) -> bool:
    """Whether CI run `run_id`'s job `name` succeeded in its latest attempt (a job `Re-run failed jobs` kept counts).
    Every page is read until the job or the end; a run with more than JOB_PAGES pages of jobs fails closed."""
    for page in range(1, JOB_PAGES + 1):
        path = f"/repos/{repository}/actions/runs/{run_id}/jobs?filter=latest&per_page={JOBS_PER_PAGE}&page={page}"
        jobs = _list(_get(api, path), "jobs")
        for job in jobs[:JOBS_PER_PAGE]:
            if not isinstance(job.get("name"), str):
                raise Refused(UNAVAILABLE)
            if job["name"] == name:
                return job.get("conclusion") == "success"
        if len(jobs) < JOBS_PER_PAGE:
            return False
    raise Refused(UNAVAILABLE)


def job_conclusions(
    api: private_source.Api, repository: str, run_id: int | str, names: Sequence[str], unlisted: str | None = None
) -> dict[str, object]:
    """The conclusion of each of `names` among run `run_id`'s jobs in their latest attempt (None for a listed job that
    has not concluded, `unlisted` for a job not listed). Every page is read until all are found or the end; more than
    JOB_PAGES pages fail closed."""
    found = {}
    for page in range(1, JOB_PAGES + 1):
        path = f"/repos/{repository}/actions/runs/{run_id}/jobs?filter=latest&per_page={JOBS_PER_PAGE}&page={page}"
        jobs = _list(_get(api, path), "jobs")
        for job in jobs[:JOBS_PER_PAGE]:
            if not isinstance(job.get("name"), str):
                raise Refused(UNAVAILABLE)
            if job["name"] in names and job["name"] not in found:
                found[job["name"]] = job.get("conclusion")
        if len(found) == len(names) or len(jobs) < JOBS_PER_PAGE:
            return {name: found.get(name, unlisted) for name in names}
    raise Refused(UNAVAILABLE)


def newest_green(api: private_source.Api, repository: str, git: Git, sha: str) -> str | None:
    """The newest commit on `sha`'s history whose newest completed CI push or dispatch run on main (its latest attempt)
    succeeded, among the GREEN_RUNS newest CI runs on main; None when there is none. main is linear, so of
    two such commits one is the other's ancestor."""
    query = f"branch=main&per_page={GREEN_RUNS}"
    runs = _list(_get(api, f"/repos/{repository}/actions/workflows/ci.yml/runs?{query}"), "workflow_runs")
    newest: dict[str, dict[str, Any]] = {}
    for run in runs[:GREEN_RUNS]:
        identifier, head = run.get("id"), run.get("head_sha")
        if type(identifier) is not int or identifier <= 0 or not _sha(head):
            raise Refused(UNAVAILABLE)
        if (
            run.get("head_branch") == "main"
            and run.get("event") in ("push", "workflow_dispatch")
            and run.get("status") == "completed"
            and (head not in newest or identifier > newest[head]["id"])
        ):
            newest[head] = run
    source = None
    for head, run in newest.items():
        if (
            run.get("conclusion") == "success"
            and git.is_ancestor(head, sha)
            and (source is None or git.is_ancestor(source, head))
        ):
            source = head
    return source


def on_main(api: private_source.Api, repository: str, sha: str) -> bool:
    """Whether `sha` is main's head or one of its ancestors."""
    head = main_head(api, repository)
    if head == sha:
        return True
    comparison = _get(api, f"/repos/{repository}/compare/{sha}...{head}" + private_source.COMPARE_STATUS_PAGE)
    status = comparison.get("status") if isinstance(comparison, dict) else None
    if status not in ("ahead", "identical", "behind", "diverged"):
        raise Refused(UNAVAILABLE)
    return status in ("ahead", "identical")


def ci_green(api: private_source.Api, repository: str, sha: str, branch: str) -> bool:
    """Whether the newest completed CI push or dispatch run on `branch` at `sha` (its latest attempt) succeeded."""
    query = f"head_sha={sha}&per_page={GREEN_RUNS}"
    runs = _list(_get(api, f"/repos/{repository}/actions/workflows/ci.yml/runs?{query}"), "workflow_runs")
    kept = []
    for run in runs[:GREEN_RUNS]:
        if type(run.get("id")) is not int or run["id"] <= 0:
            raise Refused(UNAVAILABLE)
        if (
            run.get("head_sha") == sha
            and run.get("head_branch") == branch
            and run.get("event") in ("push", "workflow_dispatch")
            and run.get("status") == "completed"
        ):
            kept.append(run)
    return bool(kept) and max(kept, key=lambda run: run["id"]).get("conclusion") == "success"


def home_owed(api: private_source.Api, repository: str, git: Git, sha: str, receipt: str) -> bool:
    """Whether Home is owed a deploy: a CI run on main for a commit after Home's receipt (`receipt`, the public commit
    Home was released from) up to `sha` deferred Home to the lane (its HOME_MARKER job succeeded). The newest OWED_RUNS
    runs are read, newest first, until a push run at or before the receipt's commit: main is linear, so every run of
    a later commit came after it. Home is owed when they do not reach one, or when its receipt is not on `sha`'s
    history (none, an unknown commit)."""
    if not _sha(receipt) or not git.is_ancestor(receipt, sha):
        return True
    runs = _list(
        _get(api, f"/repos/{repository}/actions/workflows/ci.yml/runs?branch=main&per_page={OWED_RUNS}"),
        "workflow_runs",
    )
    for run in runs[:OWED_RUNS]:
        identifier, head, event = run.get("id"), run.get("head_sha"), run.get("event")
        if type(identifier) is not int or identifier <= 0 or not _sha(head) or not isinstance(event, str):
            raise Refused(UNAVAILABLE)
        if head != receipt and git.is_ancestor(receipt, head) and git.is_ancestor(head, sha):
            if job_succeeded(api, repository, identifier, HOME_MARKER):
                return True
        elif event == "push" and git.is_ancestor(head, receipt):
            return False
    return True


def home_receipt(api: private_source.Api, repository: str) -> tuple[str, str] | None:
    """(private_sha, public commit) of Home's newest successful receipt (private_sha '' for a receipt from before Home
    recorded one); None when there is none."""
    base = "/repos/" + repository
    records = _list(_get(api, f"{base}/deployments?environment=production&task=deploy:{HOME_APP}&per_page={RECEIPTS}"))
    for record in records[:RECEIPTS]:
        creator = record.get("creator")
        payload = record.get("payload")
        if (
            not isinstance(creator, dict)
            or creator.get("login") != private_source.CREATOR
            or not isinstance(payload, dict)
            or payload.get("format") != RECEIPT_FORMAT
        ):
            continue
        identifier = record.get("id")
        if type(identifier) is not int or identifier <= 0 or not _sha(record.get("sha")):
            raise Refused(RECEIPT_INVALID)
        try:
            succeeded = private_source._succeeded(api, base, identifier)
        except private_source.Refused:
            raise Refused(UNAVAILABLE) from None
        if not succeeded:
            continue
        private_sha = payload.get("private_sha")
        return private_sha if _sha(private_sha) else "", record["sha"]
    return None


def select(environment: Mapping[str, str], api: private_source.Api, git: Git) -> dict[str, str]:
    """The select job's outputs for this event (see OUTPUTS)."""
    event = environment.get("GITHUB_EVENT_NAME", "")
    repository = environment.get("GITHUB_REPOSITORY", "")
    sha = environment.get("GITHUB_SHA", "")
    ref = environment.get("GITHUB_REF", "")
    attempt = environment.get("GITHUB_RUN_ATTEMPT", "")
    run_id = environment.get("LANE_CI_RUN_ID", "")
    force_home = environment.get("LANE_FORCE_HOME", "")
    if (
        event not in ("workflow_run", "workflow_dispatch", "schedule")
        or not REPOSITORY.fullmatch(repository)
        or not _sha(sha)
        or not re.fullmatch(r"[1-9][0-9]{0,4}", attempt)
    ):
        raise Refused(INPUT_INVALID)
    if event == "workflow_run":
        # force_home exists only on a dispatch; the run is the triggering CI run.
        if force_home or ref != MAIN or not re.fullmatch(r"[1-9][0-9]{0,19}", run_id):
            raise Refused(INPUT_INVALID)
        force = False
    elif event == "schedule":
        # The daily backstop has no inputs and runs on the default branch.
        if force_home or run_id or ref != MAIN:
            raise Refused(INPUT_INVALID)
        force = False
    else:
        if run_id:
            raise Refused(INPUT_INVALID)
        force = _boolean(force_home)
    if git.head() != sha:
        raise Refused(SOURCE_INVALID)
    values = dict.fromkeys(OUTPUTS, "")
    values.update(force_home=_text(force), home_owed="false", release_deferred="false")
    api = _Cached(api)
    reason: str | None
    source: str | None
    history: str | None
    if ref != MAIN:
        # Another ref: a rehearsal of that ref's commit, whose release and Home deploy need main, so nothing ships.
        reason, source, history = "rehearsal", sha, sha
    else:
        reason = ci_run(api, repository, run_id, git, sha) if event == "workflow_run" else None
        source = history = None
        if reason is None:
            # The newest green commit, not main's head: main moves on while CI runs, and its head is rarely green yet.
            source = newest_green(api, repository, git, sha)
            reason = "ready" if source else "ci_not_green"
        if source:
            # What is released is read on main's history now, so a release of a commit newer than this run's own
            # (a re-run of an old run) still counts.
            history = main_head(api, repository)
    if source:
        values.update(source=source, revision=git.gitlink(source))
    values.update(reason=reason, proceed=_text(reason in PROCEEDS))
    # A run that proceeds (ready or a rehearsal) always has a source and the history its release is read on.
    if values["proceed"] == "false" or source is None or history is None:
        return values
    # The run (a rehearsal too) works from what is released now: it plans from the released parent and compares
    # Home's private inputs with the released private commit's. Gitlinks only move forward: a source older than the
    # released parent (off this checkout's history included) is superseded.
    released_private, released_parent, deferred = private_source.released_state(api, repository, history)
    if not git.is_ancestor(released_parent, source):
        values.update(reason="superseded", proceed="false")
        return values
    home_before, home_source = home_receipt(api, repository) or ("", "")
    # What the newest release left deferred is still owed however far main has moved on since: its plan compares the
    # released parent with the source, so it never selects it again. Only the daily run and a dispatch retry it, and the
    # release asks each time whether the private application is still busy.
    catch_up = deferred and event in ("schedule", "workflow_dispatch")
    values.update(
        released_parent=released_parent,
        released_private=released_private,
        shadow_base=released_parent,
        home_before=home_before,
        home_revision=released_private,
        home_owed=_text(home_owed(api, repository, git, source, home_source)),
        release_deferred=_text(catch_up),
    )
    return values


def queued(environment: Mapping[str, str], api: private_source.Api, values: Mapping[str, str]) -> str | None:
    """The PRIVATE_LANE_QUEUED line when main's head pins another private commit than the one this run works on
    (`values`' source and revision, select's or source's): that newer pin waits for its own CI on main to succeed,
    and the lane run that follows it releases it. None when main's head is the source, pins the same commit, or is
    not readable now (the line is only a note: the run's outputs are already written)."""
    source, revision = values.get("source", ""), values.get("revision", "")
    repository = environment.get("GITHUB_REPOSITORY", "")
    if environment.get("GITHUB_REF") != MAIN or not _sha(source) or not _sha(revision):
        return None
    try:
        head = main_head(api, repository)
        pinned = revision if head == source else private_source._gitlink(api, "/repos/" + repository, head)
    except (Refused, private_source.Refused):
        return None
    if pinned == revision:
        return None
    return f"PRIVATE_LANE_QUEUED revision={pinned} commit={head} source={source}"


def checked_source(environment: Mapping[str, str], api: private_source.Api, git: Git) -> dict[str, str]:
    """{source, revision} for a Private operations or Private administration dispatch on main: the newest green commit
    on the checked-out commit's history (newest_green) and its gitlink; NOT_GREEN when there is none, HOST_ACTIVE while
    a host converge is in flight."""
    repository = environment.get("GITHUB_REPOSITORY", "")
    sha = environment.get("GITHUB_SHA", "")
    if not REPOSITORY.fullmatch(repository) or not _sha(sha) or environment.get("GITHUB_REF", "") != MAIN:
        raise Refused(INPUT_INVALID)
    if git.head() != sha:
        raise Refused(SOURCE_INVALID)
    if host_converge_active(api, repository):
        raise Refused(HOST_ACTIVE)
    source = newest_green(_Cached(api), repository, git, sha)
    if source is None:
        raise Refused(NOT_GREEN)
    return {"source": source, "revision": git.gitlink(source)}


def lane_revision(release_result: str, gitlink: str, revision: str) -> str:
    """The private commit the lane compares and Home deploys: the gitlink once this run released it, else `revision`
    (the newest released one). The home job never runs after a failed or cancelled release."""
    if release_result not in RESULTS:
        raise Refused(HOME_INVALID)
    if release_result in ("failure", "cancelled"):
        raise Refused(HOME_INVALID)
    if release_result == "success":
        if not _sha(gitlink):
            raise Refused(HOME_INVALID)
        return gitlink
    return revision


def home_plan(revision: str, before: str, force: bool, owed: bool = False) -> tuple[bool, bool | None]:
    """(compare, redeploy): whether the home job generates and compares both sets of inputs, and its answer when it
    does not. A forced run, a Home owed a deferred deploy and a Home without a recorded private source redeploy; the
    same private commit does not."""
    if not _sha(revision) or (before and not _sha(before)):
        raise Refused(HOME_INVALID)
    if force or owed or not before:
        return False, True
    if revision == before:
        return False, False
    return True, None


def home_reason(force: bool, owed: bool, redeploy: bool | None) -> str:
    """Why Home is redeployed (HOME_REASONS): forced, owed, or its private inputs differ (a Home without a recorded
    private source counts as differing); `current` when it is not."""
    if force:
        return "force_home"
    if owed:
        return "owed"
    return "digest" if redeploy else "current"


def digests(directory: str | Path, side: str) -> tuple[str, ...]:
    """The SHA-256 of a side's generated catalogue and compiled policy (regular files only)."""
    values = []
    for name in HOME_FILES[side]:
        path = Path(directory) / name
        if path.is_symlink() or not path.is_file():
            raise Refused(HOME_INVALID)
        values.append(hashlib.sha256(path.read_bytes()).hexdigest())
    return tuple(values)


def home_compare(revision: str, before: str, force: bool, directory: str | Path, owed: bool = False) -> bool | None:
    """Whether Home is redeployed: forced, owed, or its private inputs differ between the lane's private commit and
    Home's current one."""
    compare, redeploy = home_plan(revision, before, force, owed)
    if compare:
        redeploy = digests(directory, "r") != digests(directory, "h")
    return redeploy


def _planned(
    plan_result: str, release_required: str, base: str, sha: str, code: str, *, deferred: bool = False
) -> bool:
    """Whether this run releases: the plan's answer (nothing when it was skipped from the source itself), or the
    catch-up of a release the newest one left `deferred`; any other plan result is `code`."""
    if plan_result == "success":
        if release_required not in ("true", "false"):
            raise Refused(code)
        return release_required == "true" or deferred
    if plan_result == "skipped" and _sha(sha) and base == sha:
        return deferred
    raise Refused(code)


def _main_inputs(environment: Mapping[str, str]) -> tuple[str, str, str, str]:
    """(repository, sha, ref, attempt) of the run, validated."""
    repository = environment.get("GITHUB_REPOSITORY", "")
    sha = environment.get("GITHUB_SHA", "")
    ref = environment.get("GITHUB_REF", "")
    attempt = environment.get("GITHUB_RUN_ATTEMPT", "")
    if (
        not REPOSITORY.fullmatch(repository)
        or not _sha(sha)
        or not re.fullmatch(r"refs/heads/[A-Za-z0-9._/-]+", ref)
        or not re.fullmatch(r"[1-9][0-9]{0,4}", attempt)
    ):
        raise Refused(INPUT_INVALID)
    return repository, sha, ref, attempt


def admit(environment: Mapping[str, str], api: private_source.Api) -> dict[str, str]:
    """The admit job's outputs (go, reason, attempt, release_required): the run's source still on main (not asked in a
    rehearsal, whose source is its own commit), the newest completed CI run there green and, when the plan selected a
    release, nothing at the private release lock (lock_busy) and no host converge in flight (host_converge_active). A
    rehearsal answers as main would."""
    repository, sha, ref, attempt = _main_inputs(environment)
    source = environment.get("LANE_SOURCE", "")
    if not _sha(source) or (ref != MAIN and source != sha):
        raise Refused(INPUT_INVALID)
    deferred_flag = environment.get("LANE_RELEASE_DEFERRED", "")
    if deferred_flag not in ("", "true", "false"):
        raise Refused(INPUT_INVALID)
    required = _planned(
        environment.get("LANE_PLAN_RESULT", ""),
        environment.get("LANE_RELEASE_REQUIRED", ""),
        environment.get("LANE_SHADOW_BASE", ""),
        source,
        INPUT_INVALID,
        deferred=deferred_flag == "true",
    )
    api = _Cached(api)
    if ref == MAIN and not on_main(api, repository, source):
        reason = "superseded"
    elif not ci_green(api, repository, source, ref.removeprefix("refs/heads/")):
        reason = "ci_not_green"
    elif required and (lock_busy(api, repository) or host_converge_active(api, repository)):
        reason = "busy"
    else:
        reason = "ready"
    return {"go": _text(reason == "ready"), "reason": reason, "attempt": attempt, "release_required": _text(required)}


def settle(values: Mapping[str, str]) -> str:
    """The line `Private lane settled` prints when a run did everything it needed: the plan ran (or was
    skipped from the source itself), admit went, the release succeeded when the plan selected one and was skipped
    otherwise, home compared against the private commit the run ended with, and Home's archive and deploy succeeded
    when it was redeployed and were skipped otherwise. A rehearsal needs admit to have answered and its release and
    Home deploy skipped. Anything else, a cancelled release included, is NOT_SETTLED."""
    try:
        rehearsal = values["reason"] == "rehearsal"
        if not _sha(values["sha"]) or not _sha(values["source"]) or (rehearsal and values["source"] != values["sha"]):
            raise Refused(NOT_SETTLED)
        deferred_flag = values.get("release_deferred", "")
        if deferred_flag not in ("", "true", "false"):
            raise Refused(NOT_SETTLED)
        required = _planned(
            values["plan_result"],
            values["release_required"],
            values["shadow_base"],
            values["source"],
            NOT_SETTLED,
            deferred=deferred_flag == "true",
        )
        if values["admit_result"] != "success" or values["admit_go"] not in ("true", "false"):
            raise Refused(NOT_SETTLED)
        go = values["admit_go"] == "true"
        release = values["release_result"]
        release_ok = (release == "skipped") if rehearsal else (go and release == ("success" if required else "skipped"))
        if not release_ok or values["home_result"] != "success":
            raise Refused(NOT_SETTLED)
        expected = lane_revision(release, values["gitlink"], values["home_revision"])
        if not _sha(expected) or values["home_used"] != expected:
            raise Refused(NOT_SETTLED)
        redeploy = _boolean(values["redeploy"])
        if values["home_reason"] not in HOME_REASONS or (values["home_reason"] == "current") == redeploy:
            raise Refused(NOT_SETTLED)
        artifact = "success" if redeploy else "skipped"
        deploy = "success" if redeploy and not rehearsal else "skipped"
        if values["artifact_result"] != artifact or values["deploy_result"] != deploy:
            raise Refused(NOT_SETTLED)
    except (KeyError, Refused):
        raise Refused(NOT_SETTLED) from None
    fields = f"release={_text(required)} redeploy={_text(redeploy)} home={values['home_reason']}"
    if rehearsal:
        return f"PRIVATE_LANE_REHEARSED go={_text(go)} {fields}"
    return f"PRIVATE_LANE_SETTLED {fields}"


def lane_source(api: private_source.Api, repository: str, run: Mapping[str, Any]) -> str:
    """The source lane run `run` worked on: the SHA its `Private lane source <sha>` job names, or, for a run without one
    (from before the lane named its source, when it worked on its own commit only), the run's own commit. Every page
    is read until the job or the end; more than JOB_PAGES pages fail closed."""
    pattern = re.compile(re.escape(SOURCE_JOB) + r" ([0-9a-f]{40})")
    for page in range(1, JOB_PAGES + 1):
        path = f"/repos/{repository}/actions/runs/{run['id']}/jobs?filter=latest&per_page={JOBS_PER_PAGE}&page={page}"
        jobs = _list(_get(api, path), "jobs")
        for job in jobs[:JOBS_PER_PAGE]:
            name = job.get("name")
            if not isinstance(name, str):
                raise Refused(UNAVAILABLE)
            match = pattern.fullmatch(name)
            if match:
                return match[1]
        if len(jobs) < JOBS_PER_PAGE:
            return run["head_sha"]
    raise Refused(UNAVAILABLE)


def lane_runs(api: private_source.Api, repository: str) -> list[dict[str, Any]]:
    """The newest LANE_RUNS lane runs on main, newest first (by id)."""
    runs = _list(
        _get(api, f"/repos/{repository}/actions/workflows/private-deploy.yml/runs?branch=main&per_page={LANE_RUNS}"),
        "workflow_runs",
    )
    kept = []
    for run in runs[:LANE_RUNS]:
        identifier, status = run.get("id"), run.get("status")
        if type(identifier) is not int or identifier <= 0 or not isinstance(status, str):
            raise Refused(UNAVAILABLE)
        if run.get("head_branch") == "main":
            kept.append(run)
    return sorted(kept, key=lambda run: run["id"], reverse=True)


def decision(api: private_source.Api, repository: str, run: Mapping[str, Any]) -> str | None:
    """What lane run `run` on main decided about the private release (one of DECISIONS), from its own jobs, or None.

    - `failure`: it failed, timed out or never started, or it was cancelled after admit answered (`success` or
      `failure`): it proceeded and did not finish;
    - `settled` or `deferred`: it succeeded and `Private lane settled` or `Private lane deferred` succeeded;
    - `in_flight`: it is queued or running and its admit job is listed, neither skipped nor cancelled: it proceeded,
      and its own completion decides;
    - None: it decided nothing. It concluded skipped (a CI completion the lane does not follow), was stopped by select
      or superseded at admit, never reached admit (a run from before the lane released, which only compared), was
      cancelled before admit (a pending run another replaced), or is still short of admit, which may yet skip it."""
    status, conclusion = run.get("status"), run.get("conclusion")
    if status != "completed":
        admit_job = job_conclusions(api, repository, run["id"], (ADMIT_JOB,), unlisted=UNLISTED)[ADMIT_JOB]
        return "in_flight" if admit_job not in (UNLISTED, "skipped", "cancelled") else None
    if conclusion in LANE_FAILED:
        return "failure"
    if conclusion not in ("success", "cancelled"):
        return None
    jobs = job_conclusions(api, repository, run["id"], (ADMIT_JOB, DEFERRED_JOB, SETTLED_JOB))
    if conclusion == "cancelled":
        return "failure" if jobs[ADMIT_JOB] in ("success", "failure") else None
    if jobs[SETTLED_JOB] == "success":
        return "settled"
    if jobs[DEFERRED_JOB] == "success":
        return "deferred"
    return None


def newest_decision(api: private_source.Api, repository: str, runs: Sequence[Mapping[str, Any]]) -> str | None:
    """The decision of the newest of `runs` (newest first) that decided something, or None."""
    for run in runs:
        found = decision(api, repository, run)
        if found is not None:
            return found
    return None


def reconcile(environment: Mapping[str, str], api: private_source.Api) -> tuple[str, str]:
    """(result, reason) for Personal cloud reconcile after a lane run on main completed (RECONCILE_RESULTS, IGNORED).

    - succeeded with `Private lane settled` or `Private lane deferred`: `success` when the newest completed CI run at
      its commit succeeded (else `ci_not_green`); no other run is read, since a newer run's own reconcile is newer;
    - failed, timed out or failed to start, or cancelled after admit answered: `failure` (its conclusion, or
      `cancelled`), unless a newer lane run on main decided (see decision): `newer_run` when that run settled,
      deferred or is still running past admit, `standing` when it failed;
    - any other run is passed over: superseded at admit (`superseded`), one that never reached admit (`stopped`:
      select stopped it with ci_busy, superseded or ci_not_green), one cancelled before admit (`not_proceeded`) or one
      running again (`running`, `Re-run all jobs`: its own completion is reconciled).
      Such a run compares nothing, and its reconcile would otherwise conclude success over a failure that still
      stands: when the newest lane run on main that decided (this one when it is running past admit) failed, the
      answer is `failure` with `standing`."""
    repository = environment.get("GITHUB_REPOSITORY", "")
    run_id = environment.get("LANE_RUN_ID", "")
    sha = environment.get("LANE_RUN_SHA", "")
    if not REPOSITORY.fullmatch(repository) or not re.fullmatch(r"[1-9][0-9]{0,19}", run_id) or not _sha(sha):
        raise Refused(INPUT_INVALID)
    api = _Cached(api)
    run = _get(api, f"/repos/{repository}/actions/runs/{run_id}")
    if not isinstance(run, dict):
        raise Refused(UNAVAILABLE)
    path, head = run.get("path"), run.get("head_repository")
    if (
        not isinstance(path, str)
        or path.split("@", 1)[0] != LANE_WORKFLOW
        or run.get("id") != int(run_id)
        or run.get("head_branch") != "main"
        or run.get("head_sha") != sha
        or not isinstance(head, dict)
        or head.get("full_name") != repository
    ):
        raise Refused(EVENT_INVALID)
    status, conclusion = run.get("status"), run.get("conclusion")
    if status != "completed":
        own, reason = decision(api, repository, run), "running"
    elif conclusion in LANE_FAILED:
        own, reason = "failure", conclusion
    elif conclusion in ("cancelled", "success"):
        jobs = job_conclusions(api, repository, run_id, (ADMIT_JOB, DEFERRED_JOB, SETTLED_JOB))
        if conclusion == "cancelled":
            proceeded = jobs[ADMIT_JOB] in ("success", "failure")
            own, reason = ("failure", "cancelled") if proceeded else (None, "not_proceeded")
        elif jobs[SETTLED_JOB] == "success" or jobs[DEFERRED_JOB] == "success":
            settled = "settled" if jobs[SETTLED_JOB] == "success" else "deferred"
            return ("success", settled) if ci_green(api, repository, sha, "main") else ("ignore", "ci_not_green")
        elif jobs[ADMIT_JOB] == "success":
            own, reason = None, "superseded"
        else:
            own, reason = None, "stopped"
    else:
        raise Refused(EVENT_INVALID)
    runs = [listed for listed in lane_runs(api, repository) if listed["id"] != int(run_id)]
    newest = newest_decision(api, repository, [listed for listed in runs if listed["id"] > int(run_id)])
    if newest is None:
        newest = own or newest_decision(api, repository, [listed for listed in runs if listed["id"] < int(run_id)])
        if newest == "failure":
            return "failure", reason if own == "failure" else STANDING
    elif newest == "failure":
        return "failure", STANDING
    return "ignore", "newer_run" if own == "failure" else reason


def standing(environment: Mapping[str, str], api: private_source.Api) -> bool:
    """Whether the newest lane run on main that decided (see decision) failed, for a Personal cloud reconcile run the
    lane did not start (the daily run, or one after a CI run the lane does not follow, such as a dispatch). Its
    reconcile then fails too, so a run that compares only infrastructure never concludes success over a lane failure
    that stands."""
    repository = environment.get("GITHUB_REPOSITORY", "")
    if not REPOSITORY.fullmatch(repository):
        raise Refused(INPUT_INVALID)
    api = _Cached(api)
    return newest_decision(api, repository, lane_runs(api, repository)) == "failure"


def _note_queued(environment: Mapping[str, str], api: private_source.Api, values: Mapping[str, str]) -> None:
    line = queued(environment, api, values)
    if line is not None:
        print("::notice::" + line)


def _write_outputs(path: str, values: Mapping[str, str]) -> None:
    for key, value in values.items():
        if "\n" in key + value:
            raise Refused(INPUT_INVALID)
    with open(path, "a") as output:
        output.writelines(f"{key}={value}\n" for key, value in values.items())


def _home_inputs(environment: Mapping[str, str]) -> tuple[str, str, bool, bool]:
    """(revision, before, force, owed) of the home job's steps: R from this run's release result."""
    revision = lane_revision(
        environment.get("LANE_RELEASE_RESULT", ""),
        environment.get("LANE_GITLINK", ""),
        environment.get("LANE_HOME_REVISION", ""),
    )
    force = _boolean(environment.get("LANE_FORCE_HOME", ""))
    owed = _boolean(environment.get("LANE_HOME_OWED", ""))
    return revision, environment.get("LANE_HOME_BEFORE", ""), force, owed


def _host_lock_main(output: str, environment: Mapping[str, str], api: private_source.Api, **clock: Any) -> int:
    """host-lock's step: `free`, and a notice PRIVATE_LANE_BUSY when the lock stayed busy. It never fails the job."""
    try:
        free = host_lock(environment, api, **clock)
    except (Refused, private_source.Refused) as refused:
        print(f"::warning title=VPS host converge::{refused}")
        free = False
    else:
        print(f"PRIVATE_HOST_LOCK free={_text(free)}" if free else f"::notice title=VPS host converge::{LANE_BUSY}")
    _write_outputs(output, {"free": _text(free)})
    return 0


def main(
    argv: Sequence[str] | None = None,
    *,
    api: private_source.Api | None = None,
    git: Git | None = None,
    environment: Mapping[str, str] | None = None,
) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "operation",
        choices=(
            "select",
            "source",
            "home-plan",
            "home-compare",
            "admit",
            "settle",
            "reconcile",
            "standing",
            "host-lock",
        ),
    )
    parser.add_argument("--github-output", required=True)
    args = parser.parse_args(argv)
    environment = os.environ if environment is None else environment
    if args.operation == "host-lock":
        return _host_lock_main(
            args.github_output, environment, api or private_source.GitHub(environment.get("GH_TOKEN", ""))
        )
    try:
        if args.operation == "select":
            api = api or private_source.GitHub(environment.get("GH_TOKEN", ""))
            values = select(environment, api, git or Git())
            _write_outputs(args.github_output, values)
            print(
                "PRIVATE_LANE_SELECT "
                + " ".join(f"{key}={values[key]}" for key in ("proceed", "reason", "source", "revision", "shadow_base"))
            )
            _note_queued(environment, api, values)
            return 0
        if args.operation == "source":
            api = api or private_source.GitHub(environment.get("GH_TOKEN", ""))
            values = checked_source(environment, api, git or Git())
            _write_outputs(args.github_output, values)
            print(f"PRIVATE_LANE_SOURCE source={values['source']} revision={values['revision']}")
            _note_queued(environment, api, values)
            return 0
        if args.operation == "admit":
            api = api or private_source.GitHub(environment.get("GH_TOKEN", ""))
            values = admit(environment, api)
            _write_outputs(args.github_output, values)
            rehearsal = environment.get("GITHUB_REF") != MAIN
            print(
                "PRIVATE_LANE_ADMIT "
                + ("rehearsal=true " if rehearsal else "")
                + " ".join(f"{key}={values[key]}" for key in ("go", "reason", "release_required", "attempt"))
            )
            return 0
        if args.operation == "reconcile":
            api = api or private_source.GitHub(environment.get("GH_TOKEN", ""))
            result, reason = reconcile(environment, api)
            _write_outputs(args.github_output, {"result": result, "reason": reason})
            print(f"PRIVATE_LANE_RECONCILE result={result} reason={reason}")
            return 0
        if args.operation == "standing":
            api = api or private_source.GitHub(environment.get("GH_TOKEN", ""))
            failed = standing(environment, api)
            _write_outputs(args.github_output, {"failed": _text(failed)})
            print(f"PRIVATE_LANE_STANDING failed={_text(failed)}")
            return 0
        if args.operation == "settle":
            line = settle(
                {
                    "reason": environment.get("LANE_REASON", ""),
                    "sha": environment.get("GITHUB_SHA", ""),
                    "source": environment.get("LANE_SOURCE", ""),
                    "plan_result": environment.get("LANE_PLAN_RESULT", ""),
                    "release_required": environment.get("LANE_RELEASE_REQUIRED", ""),
                    "release_deferred": environment.get("LANE_RELEASE_DEFERRED", ""),
                    "shadow_base": environment.get("LANE_SHADOW_BASE", ""),
                    "admit_result": environment.get("LANE_ADMIT_RESULT", ""),
                    "admit_go": environment.get("LANE_ADMIT_GO", ""),
                    "release_result": environment.get("LANE_RELEASE_RESULT", ""),
                    "gitlink": environment.get("LANE_GITLINK", ""),
                    "home_revision": environment.get("LANE_HOME_REVISION", ""),
                    "home_result": environment.get("LANE_HOME_RESULT", ""),
                    "home_used": environment.get("LANE_HOME_USED", ""),
                    "redeploy": environment.get("LANE_REDEPLOY", ""),
                    "home_reason": environment.get("LANE_HOME_REASON", ""),
                    "artifact_result": environment.get("LANE_HOME_ARTIFACT_RESULT", ""),
                    "deploy_result": environment.get("LANE_HOME_DEPLOY_RESULT", ""),
                }
            )
            _write_outputs(args.github_output, {"settled": "true"})
            print(("::notice::" if line.startswith("PRIVATE_LANE_SETTLED") else "") + line)
            return 0
        revision, before, force, owed = _home_inputs(environment)
        if args.operation == "home-plan":
            compare, _ = home_plan(revision, before, force, owed)
            _write_outputs(args.github_output, {"compare": _text(compare), "revision": revision})
            return 0
        redeploy = home_compare(revision, before, force, environment.get("RUNNER_TEMP", ""), owed)
        reason = home_reason(force, owed, redeploy)
        _write_outputs(args.github_output, {"redeploy": _text(redeploy), "reason": reason})
        print(f"PRIVATE_LANE_HOME redeploy={_text(redeploy)} reason={reason}")
        return 0
    except (Refused, private_source.Refused) as refused:
        code = str(refused)
        print("::error::" + (code if code in CODES or code in private_source.CODES else UNAVAILABLE))
        return 1
    except Exception:  # noqa: BLE001 - Unexpected details may carry private response content.
        print("::error::" + UNAVAILABLE)
        return 1


if __name__ == "__main__":
    sys.exit(main())
