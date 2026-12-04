"""The private lane's decisions; the public log gets fixed codes, booleans and SHAs only.

The Private lane workflow (.github/workflows/private-deploy.yml) runs after each successful `CI and deploy` push run
on `main`, and on a dispatch. In `old` mode, the only mode so far, CI still releases the private application and Home
as before, and the lane runs in shadow: it plans the private release from the released parent as the triggering CI
run found it, compares Home's private inputs (catalogue and compiled ops policy) with the ones Home ran before that
run, runs a read-only private check, and reports whether it agrees with what CI did. It releases and deploys nothing.

The read-only check runs through Private release, whose `private-production` concurrency group CI's private jobs and
Private operations share. GitHub keeps one running and one waiting entry per group and cancels the waiting one when
another arrives, so select lets the check run only when main still points at the run's commit and no other CI run on
main and no Private operations run is queued, waiting or in progress (`reason=ready`).

`select` decides whether the run proceeds and with which SHAs, `home-plan` and `home-compare` decide whether Home's
private inputs changed, and `report` prints the shadow comparison. Every input arrives through the environment;
dispatch inputs are validated here, and the GitHub API is read with private_source.GitHub (GET only, retried).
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

# The mode CI and the lane run in when the owner has not chosen one; a later change makes `new` the default here.
DEFAULT_MODE = "old"
MODES = ("old", "new")

# The weekly freeze: no private production work from Saturday 16:00 to Sunday 06:00 in this zone (DST included).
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
CODES = {INPUT_INVALID, EVENT_INVALID, SOURCE_INVALID, UNAVAILABLE, RECEIPT_INVALID, HOME_INVALID, SHADOW_INCOMPLETE}

# Why a run proceeds or stops. It proceeds on `ready` (a main run with nothing else at the private release lock),
# `rehearsal` (a dispatch on another ref) and `private_busy` (another CI run on main, of any event, or a Private
# operations run is queued, waiting or in progress: the shadow runs, the read-only check, which needs `ready`, does
# not). It stops on `superseded` (main no longer points at the run's commit), `ci_busy` (a newer CI push run on main is
# in flight, and its own success starts the lane again, or the triggering run is running again) and `ci_not_green`
# (the triggering run's latest attempt has not succeeded).
REASONS = ("ready", "rehearsal", "private_busy", "superseded", "ci_busy", "ci_not_green")
PROCEEDS = ("ready", "rehearsal", "private_busy")
# The SHA outputs of select; each is a full SHA or empty.
SHA_OUTPUTS = ("revision", "released_parent", "released_private", "shadow_base", "home_before", "home_after",
               "home_revision")
OUTPUTS = ("mode", "proceed", "reason", "freeze", "attempt", "force_home", "old_release", "old_home", *SHA_OUTPUTS)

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


def home_receipts(api, repository, cutoff=None):
    """(before, after): the private_sha ('' for a receipt from before Home recorded one) and id of Home's newest
    successful receipt created before `cutoff`, and of its newest successful receipt now; None when there is none."""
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
        found = (private_sha if _sha(private_sha) else "", identifier)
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
        event not in ("workflow_run", "workflow_dispatch")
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
    else:
        if run_id:
            raise Refused(INPUT_INVALID)
        force = _boolean(force_home)
    if git.head() != sha:
        raise Refused(SOURCE_INVALID)
    values = dict.fromkeys(OUTPUTS, "")
    values.update(mode=DEFAULT_MODE, freeze=_text(freeze(now)), attempt=attempt, force_home=_text(force),
                  old_release="false", old_home="false", revision=git.gitlink(sha))
    if calibrate_base and not git.is_ancestor(calibrate_base, sha):
        raise Refused(INPUT_INVALID)
    api = _Cached(api)
    cutoff, number, reason = None, 0, None
    if ref != MAIN:
        reason = "rehearsal"
    else:
        if event == "workflow_run":
            number, cutoff, reason = ci_run(api, repository, run_id, sha)
        # A run started for an older commit (a late runner, or `Re-run all jobs`) is stale.
        if reason is None and main_head(api, repository) != sha:
            reason = "superseded"
        reason = reason or busy(api, repository, number, int(run_id) if run_id else None) or "ready"
    values.update(reason=reason, proceed=_text(reason in PROCEEDS))
    if values["proceed"] == "false":
        return values
    released_private, released_parent = released(api, repository, sha)
    if cutoff is not None:
        # What a lane run that started with the triggering CI run would have found: the newest release before it.
        shadow_base = released(api, repository, sha, cutoff)[1]
    else:
        shadow_base = calibrate_base or released_parent
    before, after = home_receipts(api, repository, cutoff)
    home_before, before_id = before or ("", None)
    home_after, after_id = after or ("", None)
    values.update(
        released_parent=released_parent,
        released_private=released_private,
        shadow_base=shadow_base,
        home_before=home_before,
        home_after=home_after,
        home_revision=compare_with or released_private,
        # The old path released for this event when a release record newer than the shadow base names a later
        # parent; it redeployed Home when Home's newest receipt is not the one from before the CI run.
        old_release=_text(released_parent != shadow_base and git.is_ancestor(shadow_base, released_parent)),
        old_home=_text(cutoff is not None and after_id != before_id),
    )
    return values


def home_plan(revision, before, force):
    """(compare, redeploy): whether the home job generates and compares both sets of inputs, and its answer when it
    does not. A forced run and a Home without a recorded private source redeploy; the same private commit does not."""
    if not _sha(revision) or (before and not _sha(before)):
        raise Refused(HOME_INVALID)
    if force or not before:
        return False, True
    if revision == before:
        return False, False
    return True, None


def digests(directory, side):
    """The SHA-256 of a side's generated catalogue and compiled policy (regular files only)."""
    values = []
    for name in HOME_FILES[side]:
        path = Path(directory) / name
        if path.is_symlink() or not path.is_file():
            raise Refused(HOME_INVALID)
        values.append(hashlib.sha256(path.read_bytes()).hexdigest())
    return tuple(values)


def home_compare(revision, before, force, directory):
    """Whether Home's private inputs differ between the lane's private commit and Home's current one."""
    compare, redeploy = home_plan(revision, before, force)
    if compare:
        redeploy = digests(directory, "r") != digests(directory, "h")
    return redeploy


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


def _write_outputs(path, values):
    for key, value in values.items():
        if "\n" in key + value:
            raise Refused(INPUT_INVALID)
    with open(path, "a") as output:
        output.writelines(f"{key}={value}\n" for key, value in values.items())


def main(argv=None, *, api=None, git=None, now=None, environment=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("select", "home-plan", "home-compare", "report"))
    parser.add_argument("--github-output", required=True)
    args = parser.parse_args(argv)
    environment = os.environ if environment is None else environment
    try:
        if args.operation == "select":
            api = api or private_source.GitHub(environment.get("GH_TOKEN", ""))
            values = select(environment, api, git or Git(), now or datetime.datetime.now(datetime.UTC))
            _write_outputs(args.github_output, values)
            print("PRIVATE_LANE_SELECT " + " ".join(
                f"{key}={values[key]}" for key in ("mode", "proceed", "reason", "freeze", "revision", "shadow_base")
            ))
            return 0
        revision, before = environment.get("LANE_HOME_REVISION", ""), environment.get("LANE_HOME_BEFORE", "")
        if args.operation in ("home-plan", "home-compare"):
            force = _boolean(environment.get("LANE_FORCE_HOME", ""))
            if args.operation == "home-plan":
                compare, _ = home_plan(revision, before, force)
                _write_outputs(args.github_output, {"compare": _text(compare)})
                return 0
            redeploy = home_compare(revision, before, force, environment.get("RUNNER_TEMP", ""))
            _write_outputs(args.github_output, {"redeploy": _text(redeploy)})
            print("PRIVATE_LANE_HOME redeploy=" + _text(redeploy))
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
            "home_before": before,
            "home_after": environment.get("LANE_HOME_AFTER", ""),
            "home_revision": revision,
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
