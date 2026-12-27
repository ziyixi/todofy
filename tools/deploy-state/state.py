"""`deploy-state`: what production runs now, recorded on the branch `deploy-state` (README.md).

Desired state is `main`. Observed state is what GitHub's own records say runs now: each release unit's newest verified
receipt (task `deploy:<unit>` in the production environment, the receipts tools/cloud-release/deployments.py writes),
the private application's newest settled source (the private lane's; a release record of environment `private` when
none is in reach), main's newest finished CI, reconcile and Infra apply runs, Deploy's newest apply of infra/, and the
live Actions variables, which the workflow passes by name (DEPLOY_STATE_VAR_<NAME>) and this job compares with
config/github-variables.toml.

`--publish` commits the record to the orphan branch `deploy-state` through the Git Data API, only when a file changed,
and carries over the Deploy workflow's `desired.json` (desired.py) unchanged.
The workflow's own token makes that commit, and its pushes start no workflow, so recording never loops. Without it the
job only reads and prints (every branch run). Output is fixed codes, counts and public identifiers; a provider failure
prints its code only (tools/cloud-release/api.py). Exit 1: a variable differs from the file (after publishing);
exit 2: a read or the commit failed (nothing published).
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import re
import sys
import tomllib
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Protocol

import history
from api import Api, Reader, ReleaseError, http_status
from deployments import VPS_UNITS, release_units

ROOT = Path(__file__).resolve().parents[2]
DECLARED = ROOT / "config" / "github-variables.toml"
BRANCH = "deploy-state"
FORMAT = "deploy-state-v1"
# The assets-only website has no Worker script: website-release.yml writes its own receipt (task website-release).
WEBSITE = "website"
RECEIPTS = 10  # receipts read per unit, newest first
STATUS_READS = 3  # receipts per unit whose statuses are read before the unit counts as never verified
RUN_PAGE = 20  # a workflow's newest runs on main read per lookup
# Reconcile runs read for the newest that judged infrastructure drift: most runs after the lane skip or pass over
# (their result job skips), so a page of them and up to JOB_READS job reads of those that decided.
RECONCILE_PAGE = 50
JOB_READS = 8
INFRA_JOB, INFRA_RESULT = "Infrastructure comparison and routine repair", "Require resolved infrastructure drift"
# The comparison job's step that compares: skipped when the job found a newer main under its lock (superseded), and
# then the result job passes without a verdict.
INFRA_COMPARE = "Classify drift without silently approving sensitive changes"
DECIDED = frozenset({"success", "failure"})
JOB_TOKEN = "github-actions[bot]"  # the account a workflow's own token acts as
PENDING_PAGE = 5  # main's newest CI runs read for one still running
# The private lane (.github/workflows/private-deploy.yml, the only path that releases the private application): its
# newest runs on main, of which the newest LANE_JOB_READS that did not skip have their jobs read for the newest that
# settled. A run names the parent commit it worked on in a job ("Private lane source <sha>"); one without that job
# stopped before it decided anything. .github/scripts/private_lane.py holds the same names.
LANE_WORKFLOW = "private-deploy.yml"
LANE_PAGE = 20
LANE_JOB_READS = 6
LANE_SOURCE = re.compile(r"Private lane source ([0-9a-f]{40})")
LANE_SETTLED, LANE_DEFERRED, LANE_ADMIT = "Private lane settled", "Private lane deferred", "Admit the private release"
LANE_FAILED = frozenset({"failure", "timed_out", "startup_failure"})
# A release job: "<unit> deploy" or "<unit> deploy / <variant>", the unit by its ID or in words ("Dashboard").
DEPLOY_JOB = re.compile(r"(?P<unit>[A-Za-z][A-Za-z -]*?) deploy(?: / .+)?")
# Of a unit's jobs in one run (a reusable workflow's receipt-only and release variants), the one that says most.
JOB_RANK = ("failure", "timed_out", "cancelled", "success", "skipped")
SHA = re.compile(r"[0-9a-f]{40}")
NAME = re.compile(r"[A-Z][A-Z0-9_]*")
INSTANT = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z")
OPAQUE_ID = re.compile(r"[0-9a-f]{16}")
PRIVATE_CODE = re.compile(r"[a-z][a-z0-9_]{0,31}")
PRIVATE_RUN_ID = re.compile(r"[1-9][0-9]{0,19}")
# What the private lane's receipt says it did with an application (release-ledger.ts in dashboard/worker has the same).
PRIVATE_ACTIONS = frozenset({"released", "unchanged", "held", "deferred"})
PRIVATE_WORKFLOW_CONCLUSIONS = frozenset(
    {"success", "failure", "timed_out", "cancelled", "startup_failure", "skipped", "other"}
)
PRIVATE_UNITS_MAX = 16
PRIVATE_WORKFLOWS_MAX = 16
PRIVATE_DURATION_MAX = 86400
ENV_PREFIX = "DEPLOY_STATE_VAR_"
# The file the Deploy workflow writes (desired.py); a record of what runs carries it over unchanged.
DESIRED_FILES = frozenset({"desired.json"})
# A setting in a new format waits for the release that reads it (docs/ci-cd.md, Settings): when the version that a
# setting's reader runs changes, the workflow that publishes the setting runs again. Each workflow names the paths in
# releases.json of the readers whose version changes trigger it.
SETTINGS_WORKFLOWS = {
    "settings.yml": (("model-router", "source"), ("newsletter", "images", "newsletter")),
}
README = """# deploy-state

Production state of this repository, written only by two workflows (`tools/deploy-state/` on `main`): what runs, by
Deploy state (`.github/workflows/deploy-state.yml`), and what should run, by Deploy (`.github/workflows/deploy.yml`).
The hand-written desired state is `main` (`config/deploy.toml` names who releases and the holds). Each commit is one
change of either side; nothing else writes here and nothing is built from here.

- `desired.json` (Deploy): the commit each release unit should run, folded from main's green CI runs and the holds,
  and per unit whether production runs it (`converged`, `due`, `held`, `unknown`, `untracked`).
- `releases.json`: each release unit's running source commit and when it was verified, from the release receipts;
  for `private`, the parent commit the private lane last settled.
- `history.json`: the releases of the last two weeks by the `main` commit they were built from: when it was merged and
  checked, and when each unit went live.
- `checks.json`: main's newest finished CI with each release unit's deploy job in it, a newer CI run still running,
  the newest reconcile (infrastructure drift), the newest Infra apply run and Deploy's newest apply of infra/.
- `variables.json`: each Actions variable's live value (a SHA-256 for keys) and whether it matches
  `config/github-variables.toml`.
"""


class StateError(ValueError):
    """A fixed diagnostic safe for public Actions logs."""


class Writer(Protocol):
    """What the branch commit needs: reads and JSON writes of provider paths (an Api)."""

    def call(self, path: str, *, method: str = "GET", body: object = None) -> object: ...


@dataclass(frozen=True)
class Variable:
    name: str
    scope: str
    value: str | None = None
    same: tuple[str, ...] = ()
    past_instant: bool = False
    digest: str | None = None


def load_declared(path: Path = DECLARED) -> dict[str, Variable]:
    tables = tomllib.loads(path.read_text()).get("variables")
    if not isinstance(tables, dict) or not tables:
        raise StateError("DECLARED_VARIABLES_INVALID")
    declared = {}
    for name, table in tables.items():
        if not NAME.fullmatch(name) or not isinstance(table, dict) or not isinstance(table.get("why"), str):
            raise StateError("DECLARED_VARIABLE_INVALID")
        if set(table) - {"scope", "value", "same", "past_instant", "digest", "why"}:
            raise StateError("DECLARED_VARIABLE_INVALID")
        value, digest, same = table.get("value"), table.get("digest"), table.get("same", [])
        valid = (
            table.get("scope") in {"repository", "environment"}
            and (isinstance(value, str)) != (digest in {"required", "optional"})
            and (value is None or digest is None)
            and isinstance(same, list)
            and all(isinstance(item, str) for item in same)
            and isinstance(table.get("past_instant", False), bool)
            and (value is not None or (not same and "past_instant" not in table))
        )
        if not valid:
            raise StateError("DECLARED_VARIABLE_INVALID")
        declared[name] = Variable(
            name, table["scope"], value, tuple(same), table.get("past_instant", False), table.get("digest")
        )
    return declared


def _past(value: str, now: datetime) -> bool:
    if not INSTANT.fullmatch(value):
        return False
    try:
        return datetime.fromisoformat(value) <= now
    except ValueError:
        return False


def matches(variable: Variable, live: str, now: datetime) -> bool:
    if variable.digest is not None:
        return bool(live) or variable.digest == "optional"
    return live == variable.value or live in variable.same or (variable.past_instant and _past(live, now))


def observe_variables(
    declared: dict[str, Variable], environ: dict[str, str], now: datetime
) -> tuple[dict[str, dict], list[str]]:
    """Each declared variable's record, and the names whose live value differs from the declaration."""
    records, drift = {}, []
    for name, variable in sorted(declared.items()):
        if ENV_PREFIX + name not in environ:
            raise StateError("VARIABLE_NOT_PASSED")
        live = environ[ENV_PREFIX + name]
        record: dict[str, object] = {"scope": variable.scope}
        if variable.digest is None:
            record["value"] = live
        else:
            record["sha256"] = hashlib.sha256(live.encode()).hexdigest() if live else None
        if matches(variable, live, now):
            record["state"] = "match"
        else:
            record["state"] = "drift"
            if variable.value is not None:
                record["expected"] = variable.value
            drift.append(name)
        records[name] = record
    return records, drift


def units(root: Path = ROOT) -> list[str]:
    return sorted(set(release_units(root)) | set(VPS_UNITS))


def read_list(api: Reader, path: str, key: str | None = None) -> list[dict]:
    value = api.call(path)
    if key is not None:
        value = value.get(key) if isinstance(value, dict) else None
    if not isinstance(value, list) or not all(isinstance(item, dict) for item in value):
        raise StateError("GITHUB_LIST_INVALID")
    return value


def _verified(statuses: list[dict]) -> dict | None:
    """The success status that verified a receipt: the newest status, or a success an inactive one followed."""
    states = [status.get("state") for status in statuses]
    if states[:1] == ["success"] or (states[:1] == ["inactive"] and "success" in states[1:]):
        return statuses[states.index("success")]
    return None


def _receipt(unit: str, record: dict) -> bool:
    payload = record.get("payload")
    return (
        isinstance(payload, dict)
        and type(record.get("id")) is int
        and isinstance(record.get("sha"), str)
        and bool(SHA.fullmatch(record["sha"]))
        and (
            payload.get("task") == "website-release" and isinstance(payload.get("identity"), dict)
            if unit == WEBSITE
            else payload.get("format") == "personal-cloud-release-v1"
        )
    )


def _evidence(payload: dict) -> dict:
    """The public identities of what a receipt verified: Worker versions, the VPS release and its images, or the
    website's code and content identity."""
    if payload.get("task") == "website-release":
        identity = payload["identity"]
        return {"kind": "website", "code": identity.get("codeSha"), "content": identity.get("contentHash")}
    runtime = payload.get("runtime")
    if isinstance(runtime, dict):
        targets = [target for target in runtime.get("targets", []) if isinstance(target, dict)]
        return {
            "kind": "vps",
            "release": runtime.get("release"),
            "images": {target.get("workload_key"): target.get("image_digest") for target in targets},
        }
    workers = [worker for worker in payload.get("workers", []) if isinstance(worker, dict)]
    return {"kind": "worker", "versions": {worker.get("script"): worker.get("version_id") for worker in workers}}


def release(api: Reader, repository: str, unit: str) -> dict:
    """One unit's running release: its newest verified receipt, and a newer unverified one when there is one."""
    base = "/repos/" + repository + "/deployments"
    task = "website-release" if unit == WEBSITE else "deploy:" + unit
    records = read_list(api, base + "?environment=production&task=" + task + "&per_page=" + str(RECEIPTS))
    receipts = [record for record in records if _receipt(unit, record)]
    pending = None
    for record in receipts[:STATUS_READS]:
        statuses = read_list(api, base + "/" + str(record["id"]) + "/statuses?per_page=10")
        verified = _verified(statuses)
        if verified is None:
            pending = pending or {
                "source": record["sha"],
                "state": statuses[0].get("state") if statuses else "none",
                "created_at": record.get("created_at"),
            }
            continue
        found = {
            "source": record["sha"],
            "verified_at": verified.get("created_at"),
            "run": verified.get("log_url"),
            **_evidence(record["payload"]),
        }
        return found | ({"unverified": pending} if pending else {})
    return {"state": "none"} | ({"unverified": pending} if pending else {})


def _lane_run(api: Reader, repository: str, run: dict) -> tuple[str | None, str | None]:
    """A lane run's source and what it decided: `settled`, `failure` (it failed, or was cancelled after admit
    answered), `deferred` (behind the private release lock), `in_progress`, or None (it decided nothing: no source job,
    superseded at admit, or cancelled before admit answered)."""
    path = f"/repos/{repository}/actions/runs/{run['id']}/jobs?filter=latest&per_page=100"
    jobs = {str(job.get("name")): job.get("conclusion") for job in read_list(api, path, "jobs")}
    source = next((match[1] for name in jobs if (match := LANE_SOURCE.fullmatch(name))), None)
    if source is None:
        return None, None
    conclusion = run.get("conclusion")
    if run.get("status") != "completed":
        return source, "in_progress"
    if conclusion in LANE_FAILED or (conclusion == "cancelled" and jobs.get(LANE_ADMIT) in {"success", "failure"}):
        return source, "failure"
    if conclusion == "success" and jobs.get(LANE_SETTLED) == "success":
        return source, "settled"
    if conclusion == "success" and jobs.get(LANE_DEFERRED) == "success":
        return source, "deferred"
    return source, None


def _private_unit_row(raw: object) -> dict | None:
    """One obfuscated private sub-unit from a verified receipt payload; fixed enums, SHAs and timestamps only."""
    if not isinstance(raw, dict):
        return None
    action, reason = raw.get("action"), raw.get("reason")
    if action not in PRIVATE_ACTIONS or not isinstance(reason, str) or not PRIVATE_CODE.fullmatch(reason):
        return None
    source, desired = raw.get("source"), raw.get("desired")
    if source is not None and (not isinstance(source, str) or not SHA.fullmatch(source)):
        return None
    if desired is not None and (not isinstance(desired, str) or not SHA.fullmatch(desired)):
        return None
    row: dict[str, object] = {"source": source, "action": action, "reason": reason}
    if desired is not None:
        row["desired"] = desired
    verified_at = raw.get("verified_at")
    if isinstance(verified_at, str) and INSTANT.fullmatch(verified_at):
        row["verified_at"] = verified_at
    run_id = raw.get("run_id")
    if isinstance(run_id, str) and PRIVATE_RUN_ID.fullmatch(run_id):
        row["run_id"] = run_id
    duration_s = raw.get("duration_s")
    if type(duration_s) is int and 0 <= duration_s <= PRIVATE_DURATION_MAX:
        row["duration_s"] = duration_s
    hold_until = raw.get("hold_until")
    if isinstance(hold_until, str) and INSTANT.fullmatch(hold_until):
        row["hold_until"] = hold_until
    return row


def _private_units(raw: object) -> dict[str, dict]:
    """Obfuscated per-unit status map keyed by 16-hex HMAC identifiers; invalid entries are dropped."""
    if not isinstance(raw, dict):
        return {}
    kept: dict[str, dict] = {}
    for key in sorted(k for k in raw if isinstance(k, str) and OPAQUE_ID.fullmatch(k)):
        if len(kept) >= PRIVATE_UNITS_MAX:
            break
        row = _private_unit_row(raw[key])
        if row is not None:
            kept[key] = row
    return kept


def _private_workflows(raw: object) -> dict[str, dict]:
    """Obfuscated private workflow health map keyed by 16-hex HMAC identifiers; invalid entries are dropped."""
    if not isinstance(raw, dict):
        return {}
    kept: dict[str, dict] = {}
    for key in sorted(k for k in raw if isinstance(k, str) and OPAQUE_ID.fullmatch(k)):
        if len(kept) >= PRIVATE_WORKFLOWS_MAX:
            break
        entry = raw[key]
        if not isinstance(entry, dict):
            continue
        conclusion = entry.get("conclusion")
        if conclusion is not None and conclusion not in PRIVATE_WORKFLOW_CONCLUSIONS:
            continue
        at = entry.get("at")
        if at is not None and (not isinstance(at, str) or not INSTANT.fullmatch(at)):
            continue
        row: dict[str, object] = {"conclusion": conclusion, "at": at}
        if entry.get("disabled") is True:
            row["disabled"] = True
        kept[key] = row
    return kept


def _private_receipt_extras(record: dict | None) -> dict[str, object]:
    """Validated opaque sub-unit and workflow maps carried by a verified private deployment receipt, and the parent
    commit that receipt released."""
    payload = record.get("payload") if record is not None else None
    if record is None or not isinstance(payload, dict):
        return {}
    extras: dict[str, object] = {}
    units_map = _private_units(payload.get("units"))
    if units_map:
        extras |= {"private_units": units_map, "released_source": record["sha"]}
    workflows_map = _private_workflows(payload.get("workflows"))
    if workflows_map:
        extras["private_workflows"] = workflows_map
    return extras


def _released_record(api: Reader, repository: str) -> tuple[dict | None, dict | None]:
    """The private application's newest successful release record and its verifying status."""
    base = "/repos/" + repository + "/deployments"
    for record in read_list(api, base + "?environment=private&per_page=" + str(STATUS_READS)):
        if type(record.get("id")) is not int or not SHA.fullmatch(str(record.get("sha"))):
            raise StateError("GITHUB_DEPLOYMENT_INVALID")
        verified = _verified(read_list(api, base + "/" + str(record["id"]) + "/statuses?per_page=10"))
        if verified is not None:
            return record, verified
    return None, None


def _released(api: Reader, repository: str) -> dict:
    """The private application's newest successful release record: parent commit and validated opaque unit summaries."""
    record, verified = _released_record(api, repository)
    if record is not None and verified is not None:
        return {
            "kind": "private",
            "source": record["sha"],
            "verified_at": verified.get("created_at"),
        } | _private_receipt_extras(record)
    return {"kind": "private", "state": "none"}


def private_release(api: Reader, repository: str) -> dict:
    """The private application's running source: the parent commit the newest settled lane run worked on (it released
    every private change up to that commit, or found none to release), when it settled and its run; `unverified` for a
    newer lane run still in progress (`in_progress`), deferred behind the private release lock (`deferred`) or failed
    (`failure`, with `run_id` and `ended_at` for desired.py's backoff). Without a settled run among the newest it reads,
    the newest successful private release record stands in (an older commit, never a newer one). Validated opaque
    per-unit and private-workflow summaries from the newest verified private receipt are attached when present."""
    path = f"/repos/{repository}/actions/workflows/{LANE_WORKFLOW}/runs?branch=main&per_page={LANE_PAGE}"
    runs = [
        run
        for run in read_list(api, path, "workflow_runs")
        if type(run.get("id")) is int and run.get("head_branch") == "main" and run.get("conclusion") != "skipped"
    ]
    pending: dict | None = None
    for run in sorted(runs, key=lambda run: run["id"], reverse=True)[:LANE_JOB_READS]:
        source, decision = _lane_run(api, repository, run)
        if decision == "settled":
            record, _ = _released_record(api, repository)
            found = {
                "kind": "private",
                "source": source,
                "verified_at": run.get("updated_at"),
                "run": run.get("html_url"),
            } | _private_receipt_extras(record)
            return found | ({"unverified": pending} if pending else {})
        if decision is not None and pending is None:
            pending = {"source": source, "state": decision, "created_at": run.get("created_at"), "run_id": run["id"]}
            if decision == "failure":
                pending["ended_at"] = run.get("updated_at")
    return _released(api, repository) | ({"unverified": pending} if pending else {})


def releases(api: Reader, repository: str, root: Path = ROOT) -> dict:
    found = {unit: release(api, repository, unit) for unit in units(root)}
    found["private"] = private_release(api, repository)
    return {"format": FORMAT, "units": found}


def _run(run: dict) -> dict:
    return {
        "source": run.get("head_sha"),
        "event": run.get("event"),
        "conclusion": run.get("conclusion"),
        "finished_at": run.get("updated_at"),
        "run": run.get("html_url"),
    }


def runs(api: Reader, repository: str, workflow: str, status: str, page: int = RUN_PAGE) -> list[dict]:
    """The completed (`status` completed) or successful (success) runs among a workflow's `page` newest on main. The
    listing is not filtered by status: GitHub's status-filtered listing can lag the runs by half an hour and more."""
    path = f"/repos/{repository}/actions/workflows/{workflow}/runs?branch=main&per_page={page}"
    runs = read_list(api, path, "workflow_runs")
    if status == "success":
        return [run for run in runs if run.get("conclusion") == "success"]
    return [run for run in runs if run.get("conclusion") is not None]


def deploy_jobs(api: Reader, repository: str, run: dict, known: set[str]) -> dict[str, str]:
    """Each release unit's deploy job conclusion in one CI run (skipped: the run did not release it)."""
    jobs = read_list(api, f"/repos/{repository}/actions/runs/{run.get('id')}/jobs?per_page=100", "jobs")
    found: dict[str, str] = {}
    for job in jobs:
        match = DEPLOY_JOB.fullmatch(str(job.get("name", "")))
        conclusion = job.get("conclusion")
        if match is None or conclusion not in JOB_RANK:
            continue
        unit = match["unit"].lower().replace(" ", "-")
        current = found.get(unit)
        if unit in known and (current is None or JOB_RANK.index(conclusion) < JOB_RANK.index(current)):
            found[unit] = conclusion
    return dict(sorted(found.items()))


def pending_ci(api: Reader, repository: str, decided: dict | None) -> dict | None:
    """main's newest CI run still running that is newer than the newest decided one: what is converging now."""
    path = f"/repos/{repository}/actions/workflows/ci.yml/runs?branch=main&per_page={PENDING_PAGE}"
    newest = (decided or {}).get("id", 0)
    for run in read_list(api, path, "workflow_runs"):
        if run.get("status") != "completed" and isinstance(run.get("id"), int) and run["id"] > newest:
            return {"source": run.get("head_sha"), "started_at": run.get("run_started_at"), "run": run.get("html_url")}
    return None


def _superseded(job: dict) -> bool:
    """Whether a reconcile's comparison job passed over a newer main it found under its lock: it compared nothing."""
    if job.get("name") != INFRA_JOB:
        return False
    steps = {step.get("name"): step.get("conclusion") for step in job.get("steps") or [] if isinstance(step, dict)}
    return steps.get(INFRA_COMPARE) == "skipped"


def _own_check(run: dict) -> bool:
    """Whether a job's own token dispatched the run, as Deploy does after an apply."""
    actor = run.get("triggering_actor")
    return run.get("event") == "workflow_dispatch" and isinstance(actor, dict) and actor.get("login") == JOB_TOKEN


def reconcile_verdict(api: Reader, repository: str, *, own_checks: bool = True) -> dict | None:
    """The newest reconcile that judged infrastructure drift; without `own_checks`, of those that no job's token
    dispatched."""
    judged = [
        run
        for run in runs(api, repository, "personal-cloud-reconcile.yml", "completed", RECONCILE_PAGE)
        if run.get("conclusion") in DECIDED and (own_checks or not _own_check(run))
    ]
    for run in judged[:JOB_READS]:
        jobs = read_list(api, f"/repos/{repository}/actions/runs/{run.get('id')}/jobs?per_page=100", "jobs")
        named = {job.get("name"): job.get("conclusion") for job in jobs}
        if named.get(INFRA_RESULT) in DECIDED and not any(_superseded(job) for job in jobs):
            # comparison: the comparison job's own conclusion; a failure there (main moved on, an API error) means the
            # run reached no verdict, not that it found drift.
            return _run(run) | {"infrastructure": named[INFRA_RESULT], "comparison": named.get(INFRA_JOB)}
    return None


def automatic_apply(api: Reader, repository: str) -> dict | None:
    """The newest apply that Deploy made itself, which desired.json keeps (infra_unit.py); `skipped` when it held the
    plan and wrote nothing."""
    _, held = branch_head(api, repository)
    if history.DESIRED not in held:
        return None
    blob = api.call(f"/repos/{repository}/git/blobs/{held[history.DESIRED]}")
    try:
        found = json.loads(base64.b64decode(blob["content"])) if isinstance(blob, dict) else {}
        applied = found["units"]["infra"]["applied"]
        source, finished, run = (applied[key] for key in ("source", "verified_at", "run"))
        conclusion = "skipped" if applied.get("held") is True else "success"
    except (KeyError, TypeError, ValueError):
        return None
    return {"source": source, "event": None, "conclusion": conclusion, "finished_at": finished, "run": run}


def checks(api: Reader, repository: str, known: set[str] | None = None) -> dict:
    """main's newest decided CI run (and each release unit's deploy job in it), a newer one still running, the newest
    reconcile that judged infrastructure drift, the newest Infra apply and Deploy's newest own apply."""
    ci = next((run for run in runs(api, repository, "ci.yml", "completed") if run.get("conclusion") in DECIDED), None)
    applied = next(iter(runs(api, repository, "infra-apply.yml", "success")), None)
    return {
        "format": FORMAT,
        "ci": _run(ci) | {"deploy_jobs": deploy_jobs(api, repository, ci, known or set())} if ci else None,
        "ci_pending": pending_ci(api, repository, ci),
        "reconcile": reconcile_verdict(api, repository),
        "infra_apply": _run(applied) if applied else None,
        "infra_auto_apply": automatic_apply(api, repository),
    }


def render(value: object) -> str:
    return json.dumps(value, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def blob_sha(content: str) -> str:
    """Git's blob identity of a file, to see that the branch already holds it."""
    data = content.encode()
    return hashlib.sha1(b"blob " + str(len(data)).encode() + b"\0" + data, usedforsecurity=False).hexdigest()


def branch_head(api: Reader, repository: str) -> tuple[str | None, dict[str, str]]:
    """The branch's commit and its files' blob identities, or (None, {}) before the first record."""
    try:
        ref = api.call(f"/repos/{repository}/git/ref/heads/{BRANCH}")
    except ReleaseError as error:
        if http_status(error) == 404:
            return None, {}
        raise
    commit = ref.get("object", {}).get("sha") if isinstance(ref, dict) else None
    if not isinstance(commit, str) or not SHA.fullmatch(commit):
        raise StateError("DEPLOY_STATE_REF_INVALID")
    tree = api.call(f"/repos/{repository}/git/commits/{commit}")
    tree_sha = tree.get("tree", {}).get("sha") if isinstance(tree, dict) else None
    if not isinstance(tree_sha, str) or not SHA.fullmatch(tree_sha):
        raise StateError("DEPLOY_STATE_TREE_INVALID")
    entries = read_list(api, f"/repos/{repository}/git/trees/{tree_sha}?recursive=1", "tree")
    return commit, {str(entry.get("path")): str(entry.get("sha")) for entry in entries if entry.get("type") == "blob"}


def _commit(
    api: Writer, repository: str, files: dict[str, str], message: str, parent: str | None, *, kept: dict[str, str]
) -> str:
    """One commit whose tree is `files` (by content) and `kept` (another writer's files, by blob identity)."""
    entries = [
        {"path": path, "mode": "100644", "type": "blob", "content": content} for path, content in files.items()
    ] + [{"path": path, "mode": "100644", "type": "blob", "sha": sha} for path, sha in kept.items()]
    tree = api.call(
        f"/repos/{repository}/git/trees",
        method="POST",
        body={"tree": sorted(entries, key=lambda entry: entry["path"])},
    )
    tree_sha = tree.get("sha") if isinstance(tree, dict) else None
    commit = api.call(
        f"/repos/{repository}/git/commits",
        method="POST",
        body={"message": message, "tree": tree_sha, "parents": [parent] if parent else []},
    )
    commit_sha = commit.get("sha") if isinstance(commit, dict) else None
    if not isinstance(commit_sha, str) or not SHA.fullmatch(commit_sha):
        raise StateError("DEPLOY_STATE_COMMIT_INVALID")
    if parent:
        api.call(
            f"/repos/{repository}/git/refs/heads/{BRANCH}", method="PATCH", body={"sha": commit_sha, "force": False}
        )
    else:
        api.call(
            f"/repos/{repository}/git/refs", method="POST", body={"ref": "refs/heads/" + BRANCH, "sha": commit_sha}
        )
    return commit_sha


def publish(
    api: Writer,
    repository: str,
    files: dict[str, str],
    message: str,
    attempts: int = 3,
    *,
    keep: frozenset[str] = frozenset(),
) -> str | None:
    """Commit `files` and, of the branch's other files, those `keep` names (another writer's: DESIRED_FILES for this
    job) as the branch's whole tree; None when it already holds exactly that.

    A concurrent writer's commit (a 422 on the fast-forward-only ref update) is read again and retried."""
    for attempt in range(attempts):
        parent, held = branch_head(api, repository)
        kept = {path: sha for path, sha in held.items() if path in keep and path not in files}
        if held == {path: blob_sha(content) for path, content in files.items()} | kept:
            return None
        try:
            return _commit(api, repository, files, message, parent, kept=kept)
        except ReleaseError as error:
            if http_status(error) != 422 or attempt == attempts - 1:
                raise
    raise StateError("DEPLOY_STATE_PUBLISH_FAILED")


def recorded_units(api: Reader, repository: str) -> dict:
    """The units of the branch's releases.json; none before the first record or when it has another shape."""
    _, held = branch_head(api, repository)
    if "releases.json" not in held:
        return {}
    blob = api.call(f"/repos/{repository}/git/blobs/{held['releases.json']}")
    try:
        if not isinstance(blob, dict):
            raise TypeError(blob)
        found = json.loads(base64.b64decode(blob["content"]))["units"]
    except (KeyError, TypeError, ValueError):
        return {}
    return found if isinstance(found, dict) else {}


def _running(units: dict, path: tuple[str, ...]) -> object:
    value: object = units
    for key in path:
        value = value.get(key) if isinstance(value, dict) else None
    return value


def settings_to_publish(before: dict, now: dict) -> list[str]:
    """The settings workflows whose reader runs another version than the branch says."""
    return [
        workflow
        for workflow, paths in SETTINGS_WORKFLOWS.items()
        if any(_running(now, path) is not None and _running(now, path) != _running(before, path) for path in paths)
    ]


def _arguments(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--variables", action="store_true", help="compare DEPLOY_STATE_VAR_<NAME> with the file")
    parser.add_argument("--publish", action="store_true", help="commit the record to the deploy-state branch")
    parser.add_argument("--github-output", type=Path, help="write the settings workflows to run again here")
    return parser.parse_args(argv)


def _summary(found: dict, drift: list[str] | None) -> None:
    states = found["units"].values()
    print(
        "DEPLOY_STATE releases="
        + str(sum("source" in state for state in states))
        + " none="
        + str(sum(state.get("state") == "none" for state in states))
        + " unverified="
        + str(sum("unverified" in state for state in states)),
        flush=True,
    )
    if drift is not None:
        print("DEPLOY_STATE_VARIABLES drift=" + str(len(drift)), flush=True)
        for name in drift:
            print("DEPLOY_STATE_VARIABLE_DRIFT " + name, flush=True)


def main(argv: list[str] | None = None, environ: dict[str, str] | None = None) -> int:
    arguments = _arguments(sys.argv[1:] if argv is None else argv)
    environ = dict(os.environ) if environ is None else environ
    repository = environ.get("GITHUB_REPOSITORY", "")
    try:
        if not re.fullmatch(r"[\w.-]+/[\w.-]+", repository):
            raise StateError("REPOSITORY_INVALID")
        if arguments.publish and not arguments.variables:
            raise StateError("PUBLISH_NEEDS_VARIABLES")
        api = Api("github", environ.get("GITHUB_TOKEN", ""))
        found = releases(api, repository)
        files = {"README.md": README, "releases.json": render(found)}
        files["checks.json"] = render(checks(api, repository, set(found["units"])))
        drift = None
        if arguments.variables:
            records, drift = observe_variables(load_declared(), environ, datetime.now(UTC))
            files["variables.json"] = render({"format": FORMAT, "variables": records})
        _summary(json.loads(files["releases.json"]), drift)
        settings = settings_to_publish(recorded_units(api, repository), found["units"])
        if arguments.publish:
            _, held = branch_head(api, repository)
            kept = history.read(api, repository, held)
            attempts = history.attempts(api, repository, held)
            kept = history.extend(api, repository, kept, found["units"], datetime.now(UTC), retries=attempts)
            files[history.FILE] = history.render(kept)
            source = environ.get("GITHUB_SHA", "")
            message = "Record what production runs (main " + source[:12] + ")\n\nDeploy-State-Source: " + source + "\n"
            commit = publish(api, repository, files, message, keep=DESIRED_FILES)
            print("DEPLOY_STATE_PUBLISHED " + commit if commit else "DEPLOY_STATE_UNCHANGED", flush=True)
        if arguments.github_output:
            with arguments.github_output.open("a") as output:
                output.write("settings=" + " ".join(settings) + "\n")
    except (StateError, ReleaseError) as error:
        print("DEPLOY_STATE_ERROR " + str(error), flush=True)
        return 2
    return 1 if drift else 0


if __name__ == "__main__":
    sys.exit(main())
