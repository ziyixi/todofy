"""`infra/` as a release unit of Deploy: applied before any Worker releases, so a new application finds its bucket,
database and login (infra/README.md "Apply").

The unit's entry in desired.json names the green commit whose `infra/` tree last changed (`source`, `tree`), what an
earlier Deploy run applied (`applied`) and, when a reconcile found drift that is left, the time it said so (`after`).
judge() then finds the unit due as it does any other: when the newest apply is older than that commit or that drift.
What counts as applied is the newer of Deploy's own apply and a reviewed "Infra apply" dispatch; a commit behind a
reviewed one is never applied again.

A plan that the automatic apply holds (it would delete, replace, forget or create again) also counts as applied, with
`held`: the reconcile keeps reporting it, and each such report has Deploy plan once more. A run that infra_newest.py
turned away under the lock applied nothing and counts for nothing.

Drift is read from the reconciles that a schedule, a person or GitHub's own events started, never from one that a job's
token dispatched, such as the check after an apply: one drift that comes straight back gets one apply, not a loop.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping

import state
from api import Reader

UNIT = "infra"
PATH = "infra"
# Steps of deploy.yml's job: the plan and apply, skipped for a commit that infra_newest.py turns away, and the one that
# runs only for a plan that is held.
APPLY_STEP = "Plan and apply a plan that removes nothing (redacted summary only)"
HELD_STEP = "Say that the plan is held for a reviewed Infra apply"
SHA = re.compile(r"[0-9a-f]{40}")
INSTANT = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z")


def _apply(source: object, at: object, run: object, held: object = False) -> dict | None:
    if isinstance(source, str) and SHA.fullmatch(source) and isinstance(at, str) and INSTANT.fullmatch(at):
        found = {"source": source, "verified_at": at, "run": run if isinstance(run, str) else None}
        return found | {"held": True} if held is True else found
    return None


def _passed(job: Mapping) -> set[str]:
    steps = job.get("steps")
    found = [step for step in steps if isinstance(step, dict)] if isinstance(steps, list) else []
    return {str(step.get("name")) for step in found if step.get("conclusion") == "success"}


def own_apply(api: Reader, repository: str, previous: Mapping | None, run: int | None, conclusion: str | None) -> dict:
    """What Deploy applied last: the previous record's green commit when the run it names (`run`) applied it, else what
    that record already knew; nothing before the first one."""
    record = previous or {}
    if conclusion == "success":
        path = f"/repos/{repository}/actions/runs/{run}/jobs?per_page=100"
        for job in state.read_list(api, path, "jobs"):
            passed = _passed(job) if job.get("name") == f"{UNIT} deploy" else set()
            if APPLY_STEP in passed:
                source = record.get("green", {}).get("source")
                found = _apply(source, job.get("completed_at"), job.get("html_url"), HELD_STEP in passed)
                if found:
                    return found
    known = record.get("units", {}).get(UNIT, {}).get("applied") or {}
    return _apply(*(known.get(key) for key in ("source", "verified_at", "run", "held"))) or {}


def reviewed_apply(api: Reader, repository: str) -> dict:
    """The newest successful "Infra apply" dispatch on main."""
    for run in state.runs(api, repository, "infra-apply.yml", "success"):
        if run.get("event") == "workflow_dispatch":
            return _apply(run.get("head_sha"), run.get("updated_at"), run.get("html_url")) or {}
    return {}


def drift_found(api: Reader, repository: str) -> str | None:
    """When the newest reconcile that counts here found drift, or None when it found none."""
    verdict = state.reconcile_verdict(api, repository, own_checks=False) or {}
    left = verdict.get("infrastructure") == "failure" and verdict.get("comparison") == "success"
    at = verdict.get("finished_at")
    return at if left and isinstance(at, str) and INSTANT.fullmatch(at) else None


def unit(
    api: Reader,
    repository: str,
    *,
    green: Mapping[str, str],
    tree: str,
    before: Mapping | None,
    own: dict,
    ancestor: Callable[[str, str], bool],
) -> tuple[dict, dict]:
    """The unit's entry and what counts as observed, in the shape of a release receipt."""
    same = before is not None and before.get("tree") == tree and SHA.fullmatch(str(before.get("source"))) is not None
    origin = before if before is not None and same else green
    entry: dict = {"kind": "infra", "source": origin["source"], "tree": tree, "run": origin.get("run")}
    if own:
        entry["applied"] = own
    # Of one commit the later apply counts, so that drift found before it is settled; else the newer commit.
    first, last = sorted((own, reviewed_apply(api, repository)), key=lambda found: found.get("verified_at", ""))
    applied = last if not first or ancestor(first["source"], last["source"]) else first
    if applied and ancestor(applied["source"], green["source"]) and (after := drift_found(api, repository)):
        entry["after"] = after
    return entry, {"kind": "infra", **{key: applied[key] for key in ("source", "verified_at") if key in applied}}
