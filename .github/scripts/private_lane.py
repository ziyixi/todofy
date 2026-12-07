"""The private lane's decisions; the public log gets fixed codes, booleans and SHAs only.

The Private lane workflow (.github/workflows/private-deploy.yml) runs after each successful `CI and deploy` push run
on `main`, daily as a backstop and on a dispatch. The repository variable `PRIVATE_LANE` (`new` unless the owner sets
`old`, the rollback; anything else is `PRIVATE_LANE_MODE_INVALID`) says where the private release runs:

- `old`: CI releases the private application and Home as before, and the lane runs in shadow. It plans the private
  release from the released parent as the triggering CI run found it, compares Home's private inputs (catalogue and
  compiled ops policy) with the ones Home ran before that run, runs a read-only private check and reports whether it
  agrees with what CI did. It releases and deploys nothing, and its daily run does nothing (`old_mode_schedule`).
- `new`: CI marks its run (its `Private release in the private lane` job) and leaves the private release to the lane,
  and Home too when the pinned private source is not released yet (`Defer Home to the private lane`). The lane plans
  the release from the released parent, `admit` lets it go (main still at the run's commit, CI green there and, when
  a release is needed, nothing else at the private release lock; the weekly freeze no longer holds a release), it
  releases, then redeploys Home when Home is owed a deferred deploy, Home's private inputs differ from the released
  ones or the dispatch forces it, and `settle` checks that every step it needed did so.

A CI-triggered run takes the triggering run's mode (new when its marker job succeeded), so a switch while runs are in
flight follows what CI did; the daily run and a dispatch on `main` read the variable. A dispatch on another ref is a
rehearsal: new-mode logic that releases and deploys nothing.

The read-only check and the release run through Private release, whose `private-production` concurrency group CI's
private jobs and Private operations share. GitHub keeps one running and one waiting entry per group and cancels the
waiting one when another arrives, so the check runs only when main still points at the run's commit and no other CI
run on main and no Private operations run is queued, waiting or in progress (`reason=ready`), and admit defers a
release (`busy`) in the same case.

`select` decides whether the run proceeds and with which SHAs, `home-plan` and `home-compare` decide whether Home is
redeployed, `report` prints the shadow comparison, `admit` and `settle` gate and check a new-mode run, and `mode` reads
the variable. `reconcile` is Personal cloud reconcile's reading of a completed lane run on `main` in new mode: a
failure it reports, a settled or deferred run it reconciles, any other run it passes over (still reporting a failure
no later lane run has decided past), and `standing` is the same report for a reconcile run the lane did not start.
Every input arrives through the environment; dispatch inputs are validated here, and the GitHub API is read with
private_source.GitHub (GET only, retried).
"""

import argparse
import datetime
import hashlib
import os
import re
import subprocess
import sys
from pathlib import Path
from zoneinfo import ZoneInfo

import private_source

# The mode CI and the lane run in when the owner has not chosen one; `old` stays the explicit rollback. The literal
# defaults in the Private lane's concurrency group and Personal cloud reconcile's condition equal this value.
DEFAULT_MODE = "new"
MODES = ("old", "new")
# The CI jobs that mark a new-mode run: the private release moved to the lane, and Home deferred to it.
MARKER = "Private release in the private lane"
HOME_MARKER = "Defer Home to the private lane"
# A CI run's jobs are read a page at a time (each job's latest attempt); more pages than this fail closed.
JOB_PAGES = 5
JOBS_PER_PAGE = 100
# The CI runs on main read for a deferred Home deploy, newest first, and for CI's result at a commit.
OWED_RUNS = 30
GREEN_RUNS = 50

# The weekly freeze, Saturday 16:00 to Sunday 06:00 in this zone (DST included). select reports it, and only the
# read-only private check stays out of it; admit no longer defers a release for it.
FREEZE_ZONE = ZoneInfo("America/Los_Angeles")
FREEZE_START = (5, datetime.time(16, 0))
FREEZE_END = (6, datetime.time(6, 0))

CI_WORKFLOW = ".github/workflows/ci.yml"
OPS_WORKFLOW = "private-ops.yml"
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
SHADOW_INCOMPLETE = "PRIVATE_LANE_SHADOW_INCOMPLETE"
MODE_INVALID = "PRIVATE_LANE_MODE_INVALID"
SHADOW_ONLY = "PRIVATE_LANE_INPUT_SHADOW_ONLY"
NOT_SETTLED = "PRIVATE_LANE_NOT_SETTLED"
CODES = {INPUT_INVALID, EVENT_INVALID, SOURCE_INVALID, UNAVAILABLE, RECEIPT_INVALID, HOME_INVALID, SHADOW_INCOMPLETE,
         MODE_INVALID, SHADOW_ONLY, NOT_SETTLED}

# Why a run proceeds or stops. It proceeds on `ready` (a main run with nothing else at the private release lock),
# `rehearsal` (a dispatch on another ref) and `private_busy` (another CI run on main, of any event, or a Private
# operations run is queued, waiting or in progress: the shadow runs, the read-only check, which needs `ready`, does
# not, and admit defers a release). It stops on `superseded` (main no longer points at the run's commit), `ci_busy` (a
# newer CI push run on main is in flight, and its own success starts the lane again, or the triggering run is running
# again), `ci_not_green` (the triggering run's latest attempt has not succeeded) and `old_mode_schedule` (the daily
# backstop in old mode, where CI releases).
REASONS = ("ready", "rehearsal", "private_busy", "superseded", "ci_busy", "ci_not_green", "old_mode_schedule")
PROCEEDS = ("ready", "rehearsal", "private_busy")
# admit's answers: only `ready` goes. `busy` defers a needed release to the next CI run, the daily backstop or a
# dispatch; `superseded` and `ci_not_green` leave the run to the newer commit or to the CI run's own repair. admit no
# longer answers `freeze` (a needed release goes ahead in the weekly freeze); it stays a valid answer and deferral so
# the workflow's deferral and settle conditions and the lane metrics still read it.
ADMIT_REASONS = ("ready", "superseded", "ci_not_green", "busy", "freeze")
DEFERRALS = ("busy", "freeze")
# Why Home is redeployed (or `current`, not), in this precedence.
HOME_REASONS = ("force_home", "owed", "digest", "current")
# A needed job's result as `needs.<job>.result` gives it.
RESULTS = ("success", "failure", "cancelled", "skipped")
# The SHA outputs of select; each is a full SHA or empty.
SHA_OUTPUTS = ("revision", "released_parent", "released_private", "shadow_base", "home_before", "home_after",
               "home_revision")
OUTPUTS = ("mode", "proceed", "reason", "freeze", "attempt", "force_home", "old_release", "old_home", "home_owed",
           *SHA_OUTPUTS)

# This workflow and the jobs of its runs that reconciliation and the private revision check read.
LANE_WORKFLOW = ".github/workflows/private-deploy.yml"
ADMIT_JOB = "Admit the private release"
REPORT_JOB = "Report the shadow comparison"
DEFERRED_JOB = "Private lane deferred"
SETTLED_JOB = "Private lane settled"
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
IGNORED = ("newer_run", "not_proceeded", "superseded", "shadow", "stopped", "ci_not_green", "running")
STANDING = "standing"

# The files the home job generates (relative to RUNNER_TEMP): the lane's (r) and Home's current (h) inputs.
HOME_FILES = {
    "r": ("lane-r-catalog.json", "lane-r-policy.json"),
    "h": ("lane-h-catalog.json", "lane-h-policy.json"),
}


class Refused(Exception):
    """A fixed public code; the only detail a failure carries."""


def _sha(value):
    return isinstance(value, str) and SHA.fullmatch(value) is not None


def _boolean(value, *, empty=None):
    """'true' or 'false' (and '' when `empty` gives its meaning); anything else is an invalid input."""
    if value == "" and empty is not None:
        return empty
    if value not in ("true", "false"):
        raise Refused(INPUT_INVALID)
    return value == "true"


def _text(value):
    return "true" if value else "false"


def _timestamp(value):
    if not isinstance(value, str) or not TIMESTAMP.fullmatch(value):
        return None
    return datetime.datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.UTC)


def freeze(now):
    """Whether `now` (an aware time) falls in the weekly freeze, Saturday 16:00 to Sunday 06:00 local time."""
    local = now.astimezone(FREEZE_ZONE)
    moment = (local.weekday(), local.time())
    return FREEZE_START <= moment < FREEZE_END


def mode(value):
    """The lane's mode from the `PRIVATE_LANE` variable: unset is DEFAULT_MODE, and only `old` or `new` is a mode."""
    if value == "":
        return DEFAULT_MODE
    if value not in MODES:
        raise Refused(MODE_INVALID)
    return value


class Git:
    """The checked-out parent repository (full history), read with git."""

    def __init__(self, root="."):
        self.root = str(root)

    def _run(self, *arguments):
        return subprocess.run(["git", "-C", self.root, *arguments], capture_output=True, text=True, check=False)

    def head(self):
        result = self._run("rev-parse", "HEAD")
        return result.stdout.strip() if result.returncode == 0 else ""

    def gitlink(self, commit):
        result = self._run("ls-tree", commit, "private")
        match = re.fullmatch(r"160000 commit ([0-9a-f]{40})\tprivate\n?", result.stdout)
        if result.returncode or match is None:
            raise Refused(SOURCE_INVALID)
        return match[1]

    def is_ancestor(self, older, newer):
        """Whether `older` is `newer` or one of its ancestors; a commit this history lacks is neither."""
        if self._run("cat-file", "-e", older + "^{commit}").returncode:
            return False
        return self._run("merge-base", "--is-ancestor", older, newer).returncode == 0


class _Cached:
    """The API with each path read once: select reads the same records for two points in time."""

    def __init__(self, api):
        self.api, self.answers = api, {}

    def __call__(self, path):
        if path not in self.answers:
            self.answers[path] = self.api(path)
        return self.answers[path]


class _Before:
    """The API as the private release records stood before `cutoff`: records created at or after it are left out, so
    private_source.released answers what a run that started at `cutoff` would have found."""

    def __init__(self, api, repository, cutoff):
        self.api, self.listing, self.cutoff = api, f"/repos/{repository}/deployments?environment=private&", cutoff

    def __call__(self, path):
        value = self.api(path)
        if not path.startswith(self.listing) or not isinstance(value, list):
            return value
        kept = []
        for record in value:
            created = _timestamp(record.get("created_at")) if isinstance(record, dict) else None
            if created is None:
                raise private_source.Refused(private_source.RECORD_INVALID)
            if created < self.cutoff:
                kept.append(record)
        return kept


def released(api, repository, sha, cutoff=None):
    """(private_sha, parent_sha) of the newest released private source on `sha`'s history (private_source.released),
    as it stood before `cutoff` when one is given."""
    return private_source.released(_Before(api, repository, cutoff) if cutoff else api, repository, sha)


def _get(api, path):
    """A lane read (CI runs, Home's receipts): any failure is the lane's own fixed code."""
    try:
        return api(path)
    except private_source.Refused:
        raise Refused(UNAVAILABLE) from None


def _list(value, key=None):
    if key is not None:
        value = value.get(key) if isinstance(value, dict) else None
    if not isinstance(value, list) or not all(isinstance(item, dict) for item in value):
        raise Refused(UNAVAILABLE)
    return value


def ci_run(api, repository, run_id, sha):
    """The triggering CI run: (run_number, created_at, status reason or None). The event must be a CI push run on
    this repository's main at `sha`; a run that is running again is busy, and one whose latest attempt did not succeed
    is not green."""
    run = _get(api, f"/repos/{repository}/actions/runs/{run_id}")
    if not isinstance(run, dict):
        raise Refused(UNAVAILABLE)
    path = run.get("path")
    head = run.get("head_repository")
    number, created = run.get("run_number"), _timestamp(run.get("created_at"))
    if (
        not isinstance(path, str)
        or path.split("@", 1)[0] != CI_WORKFLOW
        or run.get("event") != "push"
        or run.get("head_branch") != "main"
        or run.get("head_sha") != sha
        or not isinstance(head, dict)
        or head.get("full_name") != repository
        or type(number) is not int
        or created is None
    ):
        raise Refused(EVENT_INVALID)
    if run.get("status") != "completed":
        return number, created, "ci_busy"
    if run.get("conclusion") != "success":
        return number, created, "ci_not_green"
    return number, created, None


def main_head(api, repository):
    """The commit main points at now."""
    ref = _get(api, f"/repos/{repository}/git/ref/heads/main")
    target = ref.get("object") if isinstance(ref, dict) else None
    if not isinstance(target, dict) or target.get("type") != "commit" or not _sha(target.get("sha")):
        raise Refused(UNAVAILABLE)
    return target["sha"]


def active_runs(api, repository, workflow, branch=None):
    """The runs of `workflow` (on `branch`) that are queued, waiting, pending, requested or in progress; a run listed
    under one of those states that has completed since is left out."""
    found = {}
    for state in ACTIVE:
        query = (f"branch={branch}&" if branch else "") + f"status={state}&per_page={RUNS}"
        runs = _list(_get(api, f"/repos/{repository}/actions/workflows/{workflow}/runs?{query}"), "workflow_runs")
        for run in runs[:RUNS]:
            identifier, number, event, status = (run.get(key) for key in ("id", "run_number", "event", "status"))
            if (type(identifier) is not int or type(number) is not int or not isinstance(event, str)
                    or not isinstance(status, str)):
                raise Refused(UNAVAILABLE)
            if status != "completed":
                found[identifier] = run
    return list(found.values())


def busy(api, repository, after=0, triggering=None):
    """`ci_busy` when a CI push run on main numbered above `after` is in flight; `private_busy` when anything else that
    may hold or wait for the private release lock is: another CI run on main (any event and number; the triggering
    run's own state is ci_run's) or any Private operations run; otherwise None."""
    ci = [run for run in active_runs(api, repository, "ci.yml", "main") if run["id"] != triggering]
    if any(run["event"] == "push" and run["run_number"] > after for run in ci):
        return "ci_busy"
    if ci or active_runs(api, repository, OPS_WORKFLOW):
        return "private_busy"
    return None


def job_succeeded(api, repository, run_id, name):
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


def job_conclusions(api, repository, run_id, names, unlisted=None):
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


def ci_green(api, repository, sha, branch):
    """Whether the newest completed CI push or dispatch run on `branch` at `sha` (its latest attempt) succeeded."""
    query = f"head_sha={sha}&status=completed&per_page={GREEN_RUNS}"
    runs = _list(_get(api, f"/repos/{repository}/actions/workflows/ci.yml/runs?{query}"), "workflow_runs")
    kept = []
    for run in runs[:GREEN_RUNS]:
        if type(run.get("id")) is not int or run["id"] <= 0:
            raise Refused(UNAVAILABLE)
        if (run.get("head_sha") == sha and run.get("head_branch") == branch
                and run.get("event") in ("push", "workflow_dispatch") and run.get("status") == "completed"):
            kept.append(run)
    return bool(kept) and max(kept, key=lambda run: run["id"]).get("conclusion") == "success"


def home_owed(api, repository, git, sha, receipt):
    """Whether Home is owed a deploy: a CI run on main for a commit after Home's receipt (`receipt`, the public commit
    Home was released from) up to `sha` deferred Home to the lane (its HOME_MARKER job succeeded). The newest OWED_RUNS
    runs are read, newest first, until a push run at or before the receipt's commit: main is linear, so every run of
    a later commit came after it. Home is owed when they do not reach one, or when its receipt is not on `sha`'s
    history (none, an unknown commit)."""
    if not _sha(receipt) or not git.is_ancestor(receipt, sha):
        return True
    runs = _list(_get(api, f"/repos/{repository}/actions/workflows/ci.yml/runs?branch=main&per_page={OWED_RUNS}"),
                 "workflow_runs")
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


def home_receipts(api, repository, cutoff=None):
    """(before, after): the private_sha ('' for a receipt from before Home recorded one), id and public commit of
    Home's newest successful receipt created before `cutoff`, and of its newest successful receipt now; None when there
    is none."""
    base = "/repos/" + repository
    records = _list(_get(api, f"{base}/deployments?environment=production&task=deploy:{HOME_APP}&per_page={RECEIPTS}"))
    before = after = None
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
        identifier, created = record.get("id"), _timestamp(record.get("created_at"))
        if type(identifier) is not int or identifier <= 0 or created is None or not _sha(record.get("sha")):
            raise Refused(RECEIPT_INVALID)
        try:
            succeeded = private_source._succeeded(api, base, identifier)
        except private_source.Refused:
            raise Refused(UNAVAILABLE) from None
        if not succeeded:
            continue
        private_sha = payload.get("private_sha")
        found = (private_sha if _sha(private_sha) else "", identifier, record["sha"])
        if after is None:
            after = found
        if cutoff is None or created < cutoff:
            before = found
            break
    if cutoff is None:
        before = after
    return before, after


def select(environment, api, git, now):
    """The select job's outputs for this event (see OUTPUTS)."""
    event = environment.get("GITHUB_EVENT_NAME", "")
    repository = environment.get("GITHUB_REPOSITORY", "")
    sha = environment.get("GITHUB_SHA", "")
    ref = environment.get("GITHUB_REF", "")
    attempt = environment.get("GITHUB_RUN_ATTEMPT", "")
    run_id = environment.get("LANE_CI_RUN_ID", "")
    calibrate_base = environment.get("LANE_CALIBRATE_BASE", "")
    compare_with = environment.get("LANE_COMPARE_WITH", "")
    force_home = environment.get("LANE_FORCE_HOME", "")
    if (
        event not in ("workflow_run", "workflow_dispatch", "schedule")
        or not REPOSITORY.fullmatch(repository)
        or not _sha(sha)
        or not re.fullmatch(r"[1-9][0-9]{0,4}", attempt)
        or (calibrate_base and not _sha(calibrate_base))
        or (compare_with and not _sha(compare_with))
    ):
        raise Refused(INPUT_INVALID)
    if event == "workflow_run":
        # The calibration inputs exist only on a dispatch; the run is the triggering CI run.
        if calibrate_base or compare_with or force_home or ref != MAIN or not re.fullmatch(r"[1-9][0-9]{0,19}", run_id):
            raise Refused(INPUT_INVALID)
        force = False
    elif event == "schedule":
        # The daily backstop has no inputs and runs on the default branch.
        if calibrate_base or compare_with or force_home or run_id or ref != MAIN:
            raise Refused(INPUT_INVALID)
        force = False
    else:
        if run_id:
            raise Refused(INPUT_INVALID)
        force = _boolean(force_home)
    if git.head() != sha:
        raise Refused(SOURCE_INVALID)
    values = dict.fromkeys(OUTPUTS, "")
    values.update(freeze=_text(freeze(now)), attempt=attempt, force_home=_text(force), old_release="false",
                  old_home="false", home_owed="false", revision=git.gitlink(sha))
    if calibrate_base and not git.is_ancestor(calibrate_base, sha):
        raise Refused(INPUT_INVALID)
    api = _Cached(api)
    cutoff, number, reason = None, 0, None
    if ref != MAIN:
        # New-mode logic on another ref; its release and Home deploy need main, so nothing ships.
        lane_mode, reason = "new", "rehearsal"
    else:
        if event == "workflow_run":
            number, cutoff, reason = ci_run(api, repository, run_id, sha)
            # The triggering run's own mode: CI left the private release to the lane only when its marker succeeded.
            lane_mode = "new" if job_succeeded(api, repository, run_id, MARKER) else "old"
        else:
            lane_mode = mode(environment.get("PRIVATE_LANE", ""))
            if event == "schedule" and lane_mode == "old":
                reason = "old_mode_schedule"
        if lane_mode == "new" and (calibrate_base or compare_with):
            # Calibration belongs to the shadow (and to rehearsals); a new-mode run on main releases from main only.
            raise Refused(SHADOW_ONLY)
        # A run started for an older commit (a late runner, or `Re-run all jobs`) is stale.
        if reason is None and main_head(api, repository) != sha:
            reason = "superseded"
        reason = reason or busy(api, repository, number, int(run_id) if run_id else None) or "ready"
    values.update(mode=lane_mode, reason=reason, proceed=_text(reason in PROCEEDS))
    if values["proceed"] == "false":
        return values
    # The shadow models what a lane run that started with the triggering CI run would have found; new mode (and a
    # rehearsal) works from what is released now.
    shadow = lane_mode == "old" and cutoff is not None
    released_private, released_parent = released(api, repository, sha)
    if shadow:
        # What a lane run that started with the triggering CI run would have found: the newest release before it.
        shadow_base = released(api, repository, sha, cutoff)[1]
    else:
        shadow_base = calibrate_base or released_parent
    before, after = home_receipts(api, repository, cutoff if shadow else None)
    home_before, before_id, _ = before or ("", None, "")
    home_after, after_id, home_source = after or ("", None, "")
    values.update(
        released_parent=released_parent,
        released_private=released_private,
        shadow_base=shadow_base,
        home_before=home_before,
        home_after=home_after,
        home_revision=compare_with or released_private,
    )
    if lane_mode == "old":
        values.update(
            # The old path released for this event when a release record newer than the shadow base names a later
            # parent; it redeployed Home when Home's newest receipt is not the one from before the CI run.
            old_release=_text(released_parent != shadow_base and git.is_ancestor(shadow_base, released_parent)),
            old_home=_text(shadow and after_id != before_id),
        )
    elif not compare_with:
        # A calibration's compare_with measures Home's inputs by digest, so it never counts Home as owed; new mode on
        # main refuses compare_with above, so only a rehearsal skips the rule.
        values["home_owed"] = _text(home_owed(api, repository, git, sha, home_source))
    return values


def lane_revision(lane_mode, release_result, gitlink, revision):
    """The private commit the lane compares and Home deploys: in new mode (a rehearsal too) the gitlink once this run
    released it, else `revision` (the newest released one, or a calibration's compare_with); in old mode, where the lane
    releases nothing, `revision`. The home job never runs after a failed or cancelled release."""
    if lane_mode not in MODES or release_result not in RESULTS:
        raise Refused(HOME_INVALID)
    if lane_mode == "old" and release_result != "skipped":
        raise Refused(HOME_INVALID)
    if release_result in ("failure", "cancelled"):
        raise Refused(HOME_INVALID)
    if release_result == "success":
        if not _sha(gitlink):
            raise Refused(HOME_INVALID)
        return gitlink
    return revision


def home_plan(revision, before, force, owed=False):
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


def home_reason(force, owed, redeploy):
    """Why Home is redeployed (HOME_REASONS): forced, owed, or its private inputs differ (a Home without a recorded
    private source counts as differing); `current` when it is not."""
    if force:
        return "force_home"
    if owed:
        return "owed"
    return "digest" if redeploy else "current"


def digests(directory, side):
    """The SHA-256 of a side's generated catalogue and compiled policy (regular files only)."""
    values = []
    for name in HOME_FILES[side]:
        path = Path(directory) / name
        if path.is_symlink() or not path.is_file():
            raise Refused(HOME_INVALID)
        values.append(hashlib.sha256(path.read_bytes()).hexdigest())
    return tuple(values)


def home_compare(revision, before, force, directory, owed=False):
    """Whether Home is redeployed: forced, owed, or its private inputs differ between the lane's private commit and
    Home's current one."""
    compare, redeploy = home_plan(revision, before, force, owed)
    if compare:
        redeploy = digests(directory, "r") != digests(directory, "h")
    return redeploy


def _planned(plan_result, release_required, base, sha, code):
    """Whether the plan selected a release: its answer, or none when it was skipped from the source itself; any other
    plan result is `code`."""
    if plan_result == "success":
        if release_required not in ("true", "false"):
            raise Refused(code)
        return release_required == "true"
    if plan_result == "skipped" and _sha(sha) and base == sha:
        return False
    raise Refused(code)


def _main_inputs(environment):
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


def admit(environment, api, now=None):
    """The admit job's outputs (go, reason, attempt, release_required) for a new-mode run or a rehearsal: main still at
    the run's commit (not asked in a rehearsal), the newest completed CI run there green and, when the plan selected a
    release, nothing else at the private release lock (new releases take priority over the weekly freeze window). A
    rehearsal answers as main would."""
    del now
    repository, sha, ref, attempt = _main_inputs(environment)
    required = _planned(environment.get("LANE_PLAN_RESULT", ""), environment.get("LANE_RELEASE_REQUIRED", ""),
                        environment.get("LANE_SHADOW_BASE", ""), sha, INPUT_INVALID)
    api = _Cached(api)
    if ref == MAIN and main_head(api, repository) != sha:
        reason = "superseded"
    elif not ci_green(api, repository, sha, ref.removeprefix("refs/heads/")):
        reason = "ci_not_green"
    elif required and busy(api, repository):
        reason = "busy"
    else:
        reason = "ready"
    return {"go": _text(reason == "ready"), "reason": reason, "attempt": attempt, "release_required": _text(required)}


def settle(values):
    """The line `Private lane settled` prints when a new-mode run did everything it needed: the plan ran (or was
    skipped from the source itself), admit went, the release succeeded when the plan selected one and was skipped
    otherwise, home compared against the private commit the run ended with, and Home's archive and deploy succeeded
    when it was redeployed and were skipped otherwise. A rehearsal needs admit to have answered and its release and
    Home deploy skipped. Anything else, a cancelled release included, is NOT_SETTLED."""
    try:
        rehearsal = values["reason"] == "rehearsal"
        if values["mode"] != "new" or not _sha(values["sha"]):
            raise Refused(NOT_SETTLED)
        required = _planned(values["plan_result"], values["release_required"], values["shadow_base"], values["sha"],
                            NOT_SETTLED)
        if values["admit_result"] != "success" or values["admit_go"] not in ("true", "false"):
            raise Refused(NOT_SETTLED)
        go = values["admit_go"] == "true"
        release = values["release_result"]
        if rehearsal:
            release_ok = release == "skipped"
        else:
            release_ok = go and release == ("success" if required else "skipped")
        if not release_ok or values["home_result"] != "success":
            raise Refused(NOT_SETTLED)
        expected = lane_revision("new", release, values["gitlink"], values["home_revision"])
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


def report(values):
    """(line, agree) of the shadow comparison; refuses when the plan or the home comparison did not complete."""
    try:
        event = values["event"]
        if values["plan_result"] == "success":
            lane_release = _boolean(values["release_required"])
        elif values["plan_result"] == "skipped" and _sha(values["sha"]) and values["shadow_base"] == values["sha"]:
            lane_release = False
        else:
            raise Refused(SHADOW_INCOMPLETE)
        if values["home_result"] != "success":
            raise Refused(SHADOW_INCOMPLETE)
        lane_home = _boolean(values["redeploy"])
        old_release, old_home = _boolean(values["old_release"]), _boolean(values["old_home"])
        force = _boolean(values["force_home"])
        before, after, revision = values["home_before"], values["home_after"], values["home_revision"]
    except (KeyError, Refused):
        raise Refused(SHADOW_INCOMPLETE) from None
    if any(value and not _sha(value) for value in (before, after, revision)):
        raise Refused(SHADOW_INCOMPLETE)
    # Whether Home's private inputs really changed over the CI run: its receipt after the run against its receipt
    # before it. The home job compared exactly the lane's commit with the one before, so when the receipt after the run
    # names the lane's commit, the answer is its comparison; any other receipt after the run is unknown here.
    if event != "workflow_run" or after == before:
        truth = False
    elif not before:
        truth = True
    elif after == revision and not force:
        truth = lane_home
    else:
        truth = None
    agree = truth is not None and old_release == lane_release and (lane_home or not truth)
    fields = {
        "old_release": _text(old_release),
        "lane_release": _text(lane_release),
        "old_home": _text(old_home),
        "lane_home": _text(lane_home),
        "truth_home": "unknown" if truth is None else _text(truth),
        "agree": _text(agree),
    }
    return "PRIVATE_LANE_SHADOW " + " ".join(f"{key}={value}" for key, value in fields.items()), agree


def lane_runs(api, repository):
    """The newest LANE_RUNS lane runs on main, newest first (by id)."""
    runs = _list(_get(api, f"/repos/{repository}/actions/workflows/private-deploy.yml/runs?branch=main"
                           f"&per_page={LANE_RUNS}"), "workflow_runs")
    kept = []
    for run in runs[:LANE_RUNS]:
        identifier, status = run.get("id"), run.get("status")
        if type(identifier) is not int or identifier <= 0 or not isinstance(status, str):
            raise Refused(UNAVAILABLE)
        if run.get("head_branch") == "main":
            kept.append(run)
    return sorted(kept, key=lambda run: run["id"], reverse=True)


def decision(api, repository, run):
    """What lane run `run` on main decided about the private release (one of DECISIONS), from its own jobs, or None.

    - `failure`: it failed, timed out or never started, or it was cancelled after admit answered (`success` or
      `failure`): it proceeded in new mode and did not finish;
    - `settled` or `deferred`: it succeeded and `Private lane settled` or `Private lane deferred` succeeded;
    - `in_flight`: it is queued or running and its admit job is listed, neither skipped nor cancelled: it proceeded,
      and its own completion decides;
    - None: it decided nothing. It concluded skipped (a CI completion the lane does not follow), was stopped by select
      or superseded at admit, ran in old mode (the shadow), was cancelled before admit (a pending run another
      replaced), or is still short of admit, which may yet skip it."""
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


def newest_decision(api, repository, runs):
    """The decision of the newest of `runs` (newest first) that decided something, or None."""
    for run in runs:
        found = decision(api, repository, run)
        if found is not None:
            return found
    return None


def reconcile(environment, api):
    """(result, reason) for Personal cloud reconcile after a lane run on main completed (RECONCILE_RESULTS, IGNORED).

    - succeeded with `Private lane settled` or `Private lane deferred`: `success` when the newest completed CI run at
      its commit succeeded (else `ci_not_green`); no other run is read, since a newer run's own reconcile is newer;
    - failed, timed out or failed to start, or cancelled after admit answered: `failure` (its conclusion, or
      `cancelled`), unless a newer lane run on main decided (see decision): `newer_run` when that run settled,
      deferred or is still running past admit, `standing` when it failed;
    - any other run is passed over: superseded at admit (`superseded`), an old-mode shadow run (`shadow`), a run
      select stopped (`stopped`: ci_busy, superseded, ci_not_green, the old-mode daily run), one cancelled before
      admit (`not_proceeded`) or one running again (`running`, `Re-run all jobs`: its own completion is reconciled).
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
        jobs = job_conclusions(api, repository, run_id, (ADMIT_JOB, REPORT_JOB, DEFERRED_JOB, SETTLED_JOB))
        if conclusion == "cancelled":
            proceeded = jobs[ADMIT_JOB] in ("success", "failure")
            own, reason = ("failure", "cancelled") if proceeded else (None, "not_proceeded")
        elif jobs[SETTLED_JOB] == "success" or jobs[DEFERRED_JOB] == "success":
            settled = "settled" if jobs[SETTLED_JOB] == "success" else "deferred"
            return ("success", settled) if ci_green(api, repository, sha, "main") else ("ignore", "ci_not_green")
        elif jobs[ADMIT_JOB] == "success":
            own, reason = None, "superseded"
        elif jobs[REPORT_JOB] == "success":
            own, reason = None, "shadow"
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


def standing(environment, api):
    """(mode, failed) for a Personal cloud reconcile run the lane did not start (the daily run, or a CI completion it
    follows): in new mode whether the newest lane run on main that decided (see decision) failed. Its reconcile then
    fails too, so a run that compares only infrastructure never concludes success over a lane failure that stands.
    Old mode reads nothing: the lane only shadows CI there."""
    repository = environment.get("GITHUB_REPOSITORY", "")
    if not REPOSITORY.fullmatch(repository):
        raise Refused(INPUT_INVALID)
    lane_mode = mode(environment.get("PRIVATE_LANE", ""))
    if lane_mode == "old":
        return lane_mode, False
    api = _Cached(api)
    return lane_mode, newest_decision(api, repository, lane_runs(api, repository)) == "failure"


def _write_outputs(path, values):
    for key, value in values.items():
        if "\n" in key + value:
            raise Refused(INPUT_INVALID)
    with open(path, "a") as output:
        output.writelines(f"{key}={value}\n" for key, value in values.items())


def _home_inputs(environment):
    """(revision, before, force, owed) of the home job's steps: R from the mode and this run's release result."""
    revision = lane_revision(environment.get("LANE_MODE", ""), environment.get("LANE_RELEASE_RESULT", ""),
                             environment.get("LANE_GITLINK", ""), environment.get("LANE_HOME_REVISION", ""))
    force = _boolean(environment.get("LANE_FORCE_HOME", ""))
    owed = _boolean(environment.get("LANE_HOME_OWED", ""))
    return revision, environment.get("LANE_HOME_BEFORE", ""), force, owed


def main(argv=None, *, api=None, git=None, now=None, environment=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("mode", "select", "home-plan", "home-compare", "report", "admit",
                                              "settle", "reconcile", "standing"))
    parser.add_argument("--github-output", required=True)
    args = parser.parse_args(argv)
    environment = os.environ if environment is None else environment
    try:
        if args.operation == "mode":
            value = mode(environment.get("PRIVATE_LANE", ""))
            _write_outputs(args.github_output, {"mode": value})
            print("PRIVATE_LANE_MODE mode=" + value)
            return 0
        if args.operation == "select":
            api = api or private_source.GitHub(environment.get("GH_TOKEN", ""))
            values = select(environment, api, git or Git(), now or datetime.datetime.now(datetime.UTC))
            _write_outputs(args.github_output, values)
            print("PRIVATE_LANE_SELECT " + " ".join(
                f"{key}={values[key]}" for key in ("mode", "proceed", "reason", "freeze", "revision", "shadow_base")
            ))
            return 0
        if args.operation == "admit":
            api = api or private_source.GitHub(environment.get("GH_TOKEN", ""))
            values = admit(environment, api, now or datetime.datetime.now(datetime.UTC))
            _write_outputs(args.github_output, values)
            rehearsal = environment.get("GITHUB_REF") != MAIN
            print("PRIVATE_LANE_ADMIT " + ("rehearsal=true " if rehearsal else "") + " ".join(
                f"{key}={values[key]}" for key in ("go", "reason", "release_required", "attempt")
            ))
            return 0
        if args.operation == "reconcile":
            api = api or private_source.GitHub(environment.get("GH_TOKEN", ""))
            result, reason = reconcile(environment, api)
            _write_outputs(args.github_output, {"result": result, "reason": reason})
            print(f"PRIVATE_LANE_RECONCILE result={result} reason={reason}")
            return 0
        if args.operation == "standing":
            api = api or private_source.GitHub(environment.get("GH_TOKEN", ""))
            lane_mode, failed = standing(environment, api)
            _write_outputs(args.github_output, {"failed": _text(failed)})
            print(f"PRIVATE_LANE_STANDING mode={lane_mode} failed={_text(failed)}")
            return 0
        if args.operation == "settle":
            line = settle({
                "mode": environment.get("LANE_MODE", ""),
                "reason": environment.get("LANE_REASON", ""),
                "sha": environment.get("GITHUB_SHA", ""),
                "plan_result": environment.get("LANE_PLAN_RESULT", ""),
                "release_required": environment.get("LANE_RELEASE_REQUIRED", ""),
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
            })
            _write_outputs(args.github_output, {"settled": "true"})
            print(("::notice::" if line.startswith("PRIVATE_LANE_SETTLED") else "") + line)
            return 0
        if args.operation in ("home-plan", "home-compare"):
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
        line, agree = report({
            "event": environment.get("GITHUB_EVENT_NAME", ""),
            "sha": environment.get("GITHUB_SHA", ""),
            "plan_result": environment.get("LANE_PLAN_RESULT", ""),
            "release_required": environment.get("LANE_RELEASE_REQUIRED", ""),
            "shadow_base": environment.get("LANE_SHADOW_BASE", ""),
            "home_result": environment.get("LANE_HOME_RESULT", ""),
            "redeploy": environment.get("LANE_REDEPLOY", ""),
            "old_release": environment.get("LANE_OLD_RELEASE", ""),
            "old_home": environment.get("LANE_OLD_HOME", ""),
            "force_home": environment.get("LANE_FORCE_HOME", ""),
            "home_before": environment.get("LANE_HOME_BEFORE", ""),
            "home_after": environment.get("LANE_HOME_AFTER", ""),
            "home_revision": environment.get("LANE_HOME_REVISION", ""),
        })
        # A disagreement is a warning for the owner's go/no-go; the shadow never fails the run on it.
        print(("::notice::" if agree else "::warning::") + line)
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
