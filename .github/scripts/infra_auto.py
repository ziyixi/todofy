"""Whether "Infra auto apply" applies after a reconcile run, and from which commit (infra/README.md "Apply").

The workflow starts after each completed Personal cloud reconcile run on main. It applies only when:

- that run's comparison job succeeded and its "Require resolved infrastructure drift" job failed: the comparison found
  drift the routine repair did not fix (a failed comparison, a pass or a skip leaves nothing to apply here);
- that run is not the check this workflow dispatches after its own apply, so one drift that comes straight back gets
  one automatic apply, not a loop;
- main's history has a commit whose CI succeeded (private_lane.newest_green: the newest one up to the checked-out
  head), the commit the apply then plans and applies;
- that commit is the newest successful "Infra apply" dispatch's commit or comes after it, so an automatic apply never
  takes the account back behind a reviewed one;
- that commit has this workflow, so its infra_state.py knows `apply --auto`.

infra_state.py apply --auto then applies only a plan that deletes, replaces and forgets nothing.

    python3 .github/scripts/infra_auto.py --github-output "$GITHUB_OUTPUT"

Environment: GITHUB_REPOSITORY, GITHUB_REF (main), GITHUB_SHA (the checked-out head, full history), GH_TOKEN (Actions
read), RECONCILE_RUN (the triggering run's id). Outputs: `proceed` (true or false), `reason` (a fixed code) and, when
proceeding, `source`. Standard library only.
"""

from __future__ import annotations

import argparse
import os
import re
import sys
from collections.abc import Mapping
from pathlib import Path

import private_lane
import private_source

WORKFLOW = ".github/workflows/infra-auto-apply.yml"
INFRA_JOB, INFRA_RESULT = "Infrastructure comparison and routine repair", "Require resolved infrastructure drift"
SELF = "github-actions[bot]"  # the job token's actor: this workflow's own follow-up check
APPLY_RUNS = 20  # Infra apply's newest runs, of each listing below, read for the newest successful dispatch
JOBS_PER_PAGE = 100
NO_DRIFT, OWN_CHECK, NOT_GREEN, BEHIND, TOO_OLD, PROCEED = (
    "INFRA_AUTO_NO_DRIFT",
    "INFRA_AUTO_AFTER_OWN_CHECK",
    "INFRA_AUTO_NOT_GREEN",
    "INFRA_AUTO_BEHIND_REVIEWED_APPLY",
    "INFRA_AUTO_SOURCE_TOO_OLD",
    "INFRA_AUTO_PROCEED",
)
INVALID, UNAVAILABLE = "INFRA_AUTO_INPUT_INVALID", "INFRA_AUTO_UNAVAILABLE"


class Refused(Exception):
    """A fixed public code."""


class Git(private_lane.Git):
    """The checked-out history, and whether a commit has a file."""

    def has(self, commit: str, path: str) -> bool:
        return self._run("cat-file", "-e", f"{commit}:{path}").returncode == 0


def _list(api: private_source.Api, path: str, key: str) -> list[dict]:
    try:
        value = api(path)
    except private_source.Refused:
        raise Refused(UNAVAILABLE) from None
    items = value.get(key) if isinstance(value, dict) else None
    if not isinstance(items, list) or not all(isinstance(item, dict) for item in items):
        raise Refused(UNAVAILABLE)
    return items


def drifted(api: private_source.Api, repository: str, run: str) -> bool:
    """Whether the reconcile run compared successfully and its result job failed: drift left for an apply."""
    jobs = _list(api, f"/repos/{repository}/actions/runs/{run}/jobs?per_page={JOBS_PER_PAGE}", "jobs")
    conclusions = {str(job.get("name")): job.get("conclusion") for job in jobs}
    return conclusions.get(INFRA_JOB) == "success" and conclusions.get(INFRA_RESULT) == "failure"


def own_check(api: private_source.Api, repository: str, run: str) -> bool:
    """Whether the reconcile run is a dispatch by the job token: the check this workflow starts after an apply."""
    try:
        value = api(f"/repos/{repository}/actions/runs/{run}")
    except private_source.Refused:
        raise Refused(UNAVAILABLE) from None
    if not isinstance(value, dict) or value.get("path") != ".github/workflows/personal-cloud-reconcile.yml":
        raise Refused(UNAVAILABLE)
    actor = value.get("triggering_actor")
    login = actor.get("login") if isinstance(actor, dict) else None
    return value.get("event") == "workflow_dispatch" and login == SELF


def reviewed_apply(api: private_source.Api, repository: str) -> str | None:
    """The commit of the newest successful "Infra apply" dispatch on main, the newest reviewed apply.

    GitHub's listing filtered by status lags the runs (main's newest green CI run was still missing from it 25 minutes
    after it succeeded, 2026-12-15), so an apply that just succeeded is read from the plain listing and the filtered
    one only reaches further back; each run is judged by its own event, status and conclusion."""
    base = f"/repos/{repository}/actions/workflows/infra-apply.yml/runs?branch=main"
    runs = _list(api, f"{base}&per_page={APPLY_RUNS}", "workflow_runs")
    runs += _list(api, f"{base}&status=success&per_page={APPLY_RUNS}", "workflow_runs")
    newest: tuple[int, str] | None = None
    for run in runs:
        identifier, head = run.get("id"), run.get("head_sha")
        if (
            type(identifier) is int
            and run.get("event") == "workflow_dispatch"
            and run.get("status") == "completed"
            and run.get("conclusion") == "success"
            and isinstance(head, str)
            and re.fullmatch(r"[0-9a-f]{40}", head)
            and (newest is None or identifier > newest[0])
        ):
            newest = (identifier, head)
    return None if newest is None else newest[1]


def select(environment: Mapping[str, str], api: private_source.Api, git: Git) -> dict[str, str]:
    repository, sha = environment.get("GITHUB_REPOSITORY", ""), environment.get("GITHUB_SHA", "")
    run = environment.get("RECONCILE_RUN", "")
    if (
        not private_lane.REPOSITORY.fullmatch(repository)
        or not re.fullmatch(r"[0-9a-f]{40}", sha)
        or environment.get("GITHUB_REF") != private_lane.MAIN
        or not re.fullmatch(r"[1-9][0-9]{0,19}", run)
    ):
        raise Refused(INVALID)
    if git.head() != sha:
        raise Refused(INVALID)
    if own_check(api, repository, run):
        return {"proceed": "false", "reason": OWN_CHECK}
    if not drifted(api, repository, run):
        return {"proceed": "false", "reason": NO_DRIFT}
    source = private_lane.newest_green(api, repository, git, sha)
    if source is None:
        return {"proceed": "false", "reason": NOT_GREEN}
    reviewed = reviewed_apply(api, repository)
    if reviewed is not None and not git.is_ancestor(reviewed, source):
        return {"proceed": "false", "reason": BEHIND}
    if not git.has(source, WORKFLOW):
        return {"proceed": "false", "reason": TOO_OLD}
    return {"proceed": "true", "reason": PROCEED, "source": source}


def main(
    argv: list[str] | None = None,
    environment: Mapping[str, str] | None = None,
    api: private_source.Api | None = None,
    git: Git | None = None,
) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--github-output", type=Path)
    args = parser.parse_args(argv)
    environment = os.environ if environment is None else environment
    try:
        api = api or private_source.GitHub(environment.get("GH_TOKEN", ""))
        values = select(environment, api, git or Git())
    except (Refused, private_lane.Refused, private_source.Refused) as error:
        print(f"INFRA_AUTO_ERROR {error}", flush=True)
        return 1
    if args.github_output is not None:
        with args.github_output.open("a", encoding="utf-8") as handle:
            handle.writelines(f"{key}={value}\n" for key, value in values.items())
    print("INFRA_AUTO " + " ".join(f"{key}={value}" for key, value in sorted(values.items())), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
