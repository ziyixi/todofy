"""Select, compare and record a Worker release without exposing private configuration."""

import argparse
import json
import os
import re
import subprocess
import sys
import tomllib
from datetime import UTC, datetime
from pathlib import Path
from typing import NotRequired, TypedDict

import busy_times
import placeholders
import release_unit
from api import COMPARE_PAGE, Api, ReleaseError
from cloudflare import digest, observe, routes_differences, verify, verify_resources
from deployments import identity, last_good, receipt, record_success, release_units

ROOT = Path(__file__).resolve().parents[2]
# The assets-only website has no Worker script: website-release.yml publishes it with its own recipe and receipt.
WORKERS = {unit: paths for unit, paths in release_units(ROOT).items() if unit != "website"}
# The release wrapper stamps these from the selected source; they are never an owner's operational switch.
BUILD_IDENTITIES = {"BUILD_SHA", "BUILD_TREE"}
# Operational switches whose deploy wrapper reads an unset or empty GitHub variable as a value: the Worker gets that
# value, so the release checks it. Home's passkey recovery is off and its registration window closed unless set
# (dashboard/deploy/deploy-vars.mjs passkeyRecovery, registrationWindow); every other switch must be set.
OPERATIONAL_DEFAULTS = {"DASHBOARD_PASSKEY_RECOVERY": "off", "DASHBOARD_PASSKEY_REGISTRATION_UNTIL": "closed"}
# A receipt reads at most this many 100-job pages of one CI run.
MAX_JOB_PAGES = 5
SHA = re.compile(r"[0-9a-f]{40}")
MIGRATION = re.compile(r"[0-9A-Za-z][0-9A-Za-z_.-]*\.sql")
# Home registers the private application from a private commit (.github/actions/private-catalog); its receipt records
# that commit as `private_sha`, so a repair restores the same private inputs.
PRIVATE_SOURCE_APP = "dashboard"
MANUAL = {
    "SECRET_MISSING",
    "BINDING_TYPE_CHANGED",
    "BINDING_UNDECLARED",
    "OPERATIONAL_SWITCH_CHANGED",
    "STATEFUL_BINDING_CHANGED",
    "DOMAIN_REMOVAL_REQUIRED",
    "DOMAIN_OWNERSHIP_CONFLICT",
    "ROUTE_REMOVAL_REQUIRED",
    "ROUTE_OWNERSHIP_CONFLICT",
    "D1_AHEAD_OF_SOURCE",
}
# Exact non-secret bindings and variables each Worker (by its name in wrangler.toml) no longer declares while its live
# version still has them: a normal release removes them, a repair still stops. A change that renames or removes one adds
# it here, or that Worker's next release stops; retired.py checks it on a branch. Remove an entry in a later change,
# after a verified release.
# Secrets never go here: a deploy keeps the secrets it does not name; RETIRED_SECRETS removes those.
RETIRED_BINDINGS: dict[str, set[str]] = {}
# Secrets no code reads any more that a Worker may still hold: allowed live, never required, in no secret manifest. The
# Worker's next release deletes them (release.py), and a later preflight names the ones it no longer holds
# (RETIRED_SECRETS_GONE); remove those here.
RETIRED_SECRETS: dict[str, tuple[str, ...]] = {}


def read_toml(path: Path) -> dict:
    return tomllib.loads(path.read_text())


def secret_manifest(source: Path, worker: object) -> dict:
    """Read only the declaration of the selected Worker from the verified release source."""
    if not isinstance(worker, str) or re.fullmatch(r"[a-z][a-z0-9-]{0,63}", worker) is None:
        raise ReleaseError("WORKER_SECRETS_UNDECLARED")
    manifest = source / "tools/cloud-config/secrets" / (worker + ".json")
    if not manifest.is_file():
        raise ReleaseError("WORKER_SECRETS_UNDECLARED")
    return json.loads(manifest.read_text())


def release_inputs(source: Path, app: str) -> tuple[dict, dict, list[dict], dict]:
    profile = read_toml(source / "config/cloud.toml")
    resources = read_toml(source / "config/resources.toml")
    target_profile = read_toml(ROOT / "config/cloud.toml")
    target_resources = read_toml(ROOT / "config/resources.toml")
    if any(profile.get(key) != target_profile.get(key) for key in ("repository", "zone", "access_issuer")) or any(
        resources.get(key) != target_resources.get(key) for key in ("account_id", "zone_id")
    ):
        raise ReleaseError("RELEASE_ENVIRONMENT_CHANGED")
    configs = [read_toml(source / path) for path in WORKERS[app]]
    desired = json.loads((source / "dashboard/worker/src/drift-desired.json").read_text())["workers"]
    for config in configs:
        if config["account_id"] != resources["account_id"]:
            raise ReleaseError("RELEASE_ENVIRONMENT_CHANGED")
        wanted = desired[config["name"]]
        bindings = {binding["name"]: binding for binding in wanted["bindings"]}
        spec = secret_manifest(source, config["name"])
        for name in spec["required"] + spec["optional"]:
            bindings[name] = {
                "name": name,
                "type": "secret_text",
                "optional": name in spec["optional"],
            }
        for name in RETIRED_SECRETS.get(config["name"], ()):
            bindings.setdefault(name, {"name": name, "type": "secret_text", "optional": True})
        wanted["bindings"] = list(bindings.values())
    return profile, resources, configs, desired


def operational_values(app: str, desired: dict) -> dict[str, str]:
    prefix = app.upper().replace("-", "_")
    result = {}
    for item in desired["bindings"]:
        name = item["name"]
        if item.get("source") == "deploy" and item["type"] == "plain_text" and name not in BUILD_IDENTITIES:
            variable = prefix + "_" + name
            value = os.environ.get(variable) or OPERATIONAL_DEFAULTS.get(variable)
            if value is None:
                raise ReleaseError("OPERATIONAL_INPUT_MISSING")
            result[name] = value
    return result


def source_tree(source: Path) -> str:
    """The code tree of the selected source checkout: what a BUILD_TREE binding must answer."""
    try:
        result = subprocess.run(
            ["git", "-C", str(source), "rev-parse", "HEAD^{tree}"],
            capture_output=True,
            text=True,
            check=True,
        )
    except (OSError, subprocess.CalledProcessError) as error:
        raise ReleaseError("RELEASE_SOURCE_TREE_UNAVAILABLE") from error
    tree = result.stdout.strip()
    if not re.fullmatch(r"[0-9a-f]{40}", tree):
        raise ReleaseError("RELEASE_SOURCE_TREE_UNAVAILABLE")
    return tree


def declared_tree(source: Path, configs: list[dict], desired: dict) -> str | None:
    """The source tree when one of the release's Workers declares BUILD_TREE; otherwise None."""
    if any(binding["name"] == "BUILD_TREE" for config in configs for binding in desired[config["name"]]["bindings"]):
        return source_tree(source)
    return None


def _latest_jobs(github: Api, repository: str, run_id: int) -> list[object]:
    """Every job of the run's latest execution, page by page; an incomplete listing fails closed.

    A main run has about 55 jobs: filter=all would list a rerun's attempts twice and exceed one page,
    filter=latest lists each job's most recent attempt, and paging covers a run that outgrows one page.
    """
    jobs = []
    for page in range(1, MAX_JOB_PAGES + 1):
        listing = github.call(
            "/repos/"
            + repository
            + "/actions/runs/"
            + str(run_id)
            + "/jobs?filter=latest&per_page=100&page="
            + str(page)
        )
        if not isinstance(listing, dict) or not isinstance(listing.get("jobs"), list):
            raise ReleaseError("RECEIPT_CI_GATE_NOT_VERIFIED")
        jobs += listing["jobs"]
        total = listing.get("total_count", len(jobs))
        if type(total) is not int:
            raise ReleaseError("RECEIPT_CI_GATE_NOT_VERIFIED")
        if not listing["jobs"] or len(jobs) >= total:
            break
    if total > len(jobs):
        raise ReleaseError("RECEIPT_CI_GATE_NOT_VERIFIED")
    return jobs


def _checked_receipt_source(github: Api, repository: str, sha: str, main_sha: str) -> None:
    if sha != main_sha:
        comparison = github.call("/repos/" + repository + "/compare/" + sha + "..." + main_sha + COMPARE_PAGE)
        if (
            not isinstance(comparison, dict)
            or comparison.get("status") != "ahead"
            or comparison.get("merge_base_commit", {}).get("sha") != sha
        ):
            raise ReleaseError("RECEIPT_SOURCE_NOT_MAIN")
    listing = github.call(
        "/repos/"
        + repository
        + "/actions/workflows/ci.yml/runs?head_sha="
        + sha
        + "&event=push&branch=main&per_page=50"
    )
    if not isinstance(listing, dict) or not isinstance(listing.get("workflow_runs"), list):
        raise ReleaseError("RECEIPT_CI_GATE_NOT_VERIFIED")
    runs = [
        value
        for value in listing["workflow_runs"]
        if isinstance(value, dict)
        and type(value.get("id")) is int
        and value["id"] > 0
        and value.get("head_sha") == sha
        and value.get("head_branch") == "main"
        and value.get("event") == "push"
        and value.get("status") == "completed"
    ]
    if not runs:
        raise ReleaseError("RECEIPT_CI_GATE_NOT_VERIFIED")
    run = max(runs, key=lambda value: value["id"])
    jobs = _latest_jobs(github, repository, run["id"])
    gates = [
        value
        for value in jobs
        if isinstance(value, dict)
        and type(value.get("id")) is int
        and value.get("name") == "CI gate"
        and value.get("status") == "completed"
        and value.get("head_sha", sha) == sha
    ]
    if not gates or max(gates, key=lambda value: value["id"]).get("conclusion") != "success":
        raise ReleaseError("RECEIPT_CI_GATE_NOT_VERIFIED")


# GitHub's listing of one commit's runs can lack a run that just completed: on 2026-12-30 a repair's release, 58 seconds
# after its green CI, was refused for that and went live an hour later. The listing of main's newest runs, which Deploy
# plans by, had it by then, so both are read, and again after each of these waits while neither has a completed run.
CI_LISTED_SECONDS = (5, 10, 20, 30)
RECENT_CI_RUNS = 20


def require_green_ci(github: Api, repository: str, sha: str) -> None:
    """The newest completed main push or dispatch run of CI at the source, and its latest attempt, must have succeeded;
    one that failed is refused at once, a source without one after CI_LISTED_SECONDS. No listing is filtered by status,
    which GitHub's index can apply half an hour and more after a run completed."""
    listings = (f"head_sha={sha}&branch=main&per_page=50", f"branch=main&per_page={RECENT_CI_RUNS}")
    for wait in (0, *CI_LISTED_SECONDS):
        if wait:
            github.sleep(wait)
        if runs := [run for query in listings for run in _completed_ci_runs(github, repository, sha, query)]:
            if max(runs, key=lambda run: (run["id"], run.get("run_attempt") or 1)).get("conclusion") != "success":
                raise ReleaseError("RELEASE_CI_NOT_GREEN")
            return
    raise ReleaseError("RELEASE_CI_NOT_GREEN")


def _completed_ci_runs(github: Api, repository: str, sha: str, query: str) -> list[dict]:
    listing = github.call("/repos/" + repository + "/actions/workflows/ci.yml/runs?" + query)
    if not isinstance(listing, dict) or not isinstance(listing.get("workflow_runs"), list):
        raise ReleaseError("RELEASE_CI_NOT_GREEN")
    return [
        value
        for value in listing["workflow_runs"]
        if isinstance(value, dict)
        and type(value.get("id")) is int
        and value["id"] > 0
        and value.get("head_sha") == sha
        and value.get("head_branch") == "main"
        and value.get("event") in {"push", "workflow_dispatch"}
        and value.get("status") == "completed"
    ]


def _on_history(github: Api, repository: str, older: str, newer: str) -> bool:
    """Whether `older` is `newer` or one of its ancestors."""
    if older == newer:
        return True
    comparison = github.call("/repos/" + repository + "/compare/" + older + "..." + newer + COMPARE_PAGE)
    status = comparison.get("status") if isinstance(comparison, dict) else None
    if status not in {"ahead", "identical", "behind", "diverged"}:
        raise ReleaseError("RELEASE_SOURCE_NOT_VERIFIED")
    return status in {"ahead", "identical"}


def forward_source(github: Api, repository: str, app: str, source_sha: str) -> bool:
    """A forward release's source check under the release lock: the source must be on main's history, and it is
    superseded (False) when the app's newest verified release is from a commit that is not the source or one of its
    ancestors, a newer one; an app with no verified release yet takes any source on main."""
    current = github.call("/repos/" + repository + "/git/ref/heads/main")
    head = current.get("object", {}).get("sha") if isinstance(current, dict) else None
    if not isinstance(head, str) or not SHA.fullmatch(head):
        raise ReleaseError("RELEASE_SOURCE_NOT_VERIFIED")
    if not _on_history(github, repository, source_sha, head):
        raise ReleaseError("RELEASE_SOURCE_NOT_MAIN")
    try:
        released = last_good(github, repository, app)["sha"]
    except ReleaseError as error:
        if str(error) != "VERIFIED_DEPLOYMENT_MISSING":
            raise
        return True
    return _on_history(github, repository, released, source_sha)


def _recorded_private_sha(app: str, saved: dict) -> str:
    """The private commit Home's receipt recorded, or empty for any other app or a receipt from before it did."""
    payload = saved.get("payload")
    value = payload.get("private_sha") if app == PRIVATE_SOURCE_APP and isinstance(payload, dict) else None
    return value if isinstance(value, str) and SHA.fullmatch(value) else ""


class SelectedSource(TypedDict):
    """select_source's answer: the release's source commit, Home's recorded private commit (or empty), and
    `superseded` for a forward release that a newer commit already runs or a reconcile comparison that main moved
    past."""

    source_sha: str
    private_sha: str
    superseded: NotRequired[bool]


def select_source(
    app: str,
    source_sha: str,
    repair: bool,
    github: Api,
    expected_main_sha: str = "",
    *,
    record_only: bool = False,
    deployment_id: str = "",
    require_ci_success: bool = False,
    forward: bool = False,
) -> SelectedSource:
    """The release's source, {"source_sha", "private_sha", "superseded"}: `private_sha` is Home's recorded private
    commit for a repair or a receipt (empty when the receipt has none, so the release reads the source's gitlink
    instead), and empty for a normal release, which reads the newest released private source. A forward release (the
    Private lane's Home deploy) may name a source older than the caller's commit: it must be on main, and it is
    `superseded` (released by nothing) when the app already runs a newer commit. Reconcile's comparison (a repair,
    check-only or not, for `expected_main_sha`) is `superseded` when main moved on to another commit while it waited
    for the app's lock: it compares nothing, as reconcile passes over a newer main before any lock, and its source is
    that reviewed main revision, which nothing releases."""
    repository = os.environ["GITHUB_REPOSITORY"]
    if require_ci_success and (repair or record_only):
        raise ReleaseError("RELEASE_MODE_INVALID")
    if forward and (repair or record_only or expected_main_sha):
        raise ReleaseError("RELEASE_MODE_INVALID")
    if expected_main_sha:
        identity(repository, app, expected_main_sha)
        current = github.call("/repos/" + repository + "/git/ref/heads/main")
        ref = current.get("object") if isinstance(current, dict) else None
        head = ref.get("sha") if isinstance(ref, dict) else None
        if head != expected_main_sha:
            # A receipt completion the owner asked for, or an answer that names no commit, still stops.
            if not repair or record_only or not isinstance(head, str) or not SHA.fullmatch(head):
                raise ReleaseError("RECONCILE_MAIN_CHANGED")
            return {"source_sha": expected_main_sha, "private_sha": "", "superseded": True}
    if record_only:
        if repair or not expected_main_sha or os.environ.get("GITHUB_SHA") != expected_main_sha:
            raise ReleaseError("RECORD_ONLY_MODE_INVALID")
        saved = receipt(github, repository, app, deployment_id)
        if source_sha and source_sha != saved["sha"]:
            raise ReleaseError("DEPLOYMENT_EVIDENCE_MISMATCH")
        _checked_receipt_source(github, repository, saved["sha"], expected_main_sha)
        return {"source_sha": saved["sha"], "private_sha": _recorded_private_sha(app, saved)}
    if repair:
        record = last_good(github, repository, app)
        if source_sha and source_sha != record["sha"]:
            raise ReleaseError("REPAIR_TARGET_CHANGED")
        return {"source_sha": record["sha"], "private_sha": _recorded_private_sha(app, record)}
    identity(repository, app, source_sha)
    if forward:
        if not forward_source(github, repository, app, source_sha):
            return {"source_sha": source_sha, "private_sha": "", "superseded": True}
    elif source_sha != os.environ["GITHUB_SHA"]:
        raise ReleaseError("RELEASE_SOURCE_UNCHECKED")
    if require_ci_success:
        require_green_ci(github, repository, source_sha)
    return {"source_sha": source_sha, "private_sha": ""}


def prepare(
    app: str,
    source_sha: str,
    repair: bool,
    github: Api,
    expected_main_sha: str = "",
    *,
    record_only: bool = False,
    deployment_id: str = "",
    require_ci_success: bool = False,
    forward: bool = False,
) -> str:
    """The release's source SHA; see select_source."""
    return select_source(
        app,
        source_sha,
        repair,
        github,
        expected_main_sha,
        record_only=record_only,
        deployment_id=deployment_id,
        require_ci_success=require_ci_success,
        forward=forward,
    )["source_sha"]


def migrations_ahead(cloud: Api, directory: Path, config: dict) -> list[dict[str, str]]:
    """The Worker's D1 databases whose newest applied migration the selected source (`directory` holds its Wrangler
    config) does not have. A release that migrated a database and then failed a check stays live without a receipt
    (worker_rollback.py), because the older code may not read the new schema: a repair must not put it back either."""
    ahead = []
    for binding in config.get("d1_databases", []):
        answer = cloud.call(
            "/accounts/" + config["account_id"] + "/d1/database/" + binding["database_id"] + "/query",
            method="POST",
            body={"sql": "SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1"},
        )
        rows = answer[0].get("results") if isinstance(answer, list) and answer and isinstance(answer[0], dict) else None
        if not isinstance(rows, list) or len(rows) > 1:
            raise ReleaseError("D1_MIGRATIONS_INVALID")
        for row in rows:
            name = row.get("name") if isinstance(row, dict) else None
            if not isinstance(name, str) or not MIGRATION.fullmatch(name):
                raise ReleaseError("D1_MIGRATIONS_INVALID")
            if not (directory / binding.get("migrations_dir", "migrations") / name).is_file():
                ahead.append({"field": binding["binding"], "reason": "D1_AHEAD_OF_SOURCE"})
    return ahead


def never_released(changes: list[dict[str, str]], desired: dict) -> bool:
    """Whether the live Worker has none of its bindings: the stand-in the release of a Worker that calls it uploaded
    (placeholders.py), which its own first release replaces, secrets included."""
    missing = {
        change["field"]
        for change in changes
        if change["reason"] in {"BINDING_MISSING", "DEPLOY_SECRET_MISSING", "SECRET_MISSING"}
    }
    required = {binding["name"] for binding in desired["bindings"] if not binding.get("optional")}
    return bool(required) and required <= missing


def unreleased(github: Api, repository: str, app: str) -> bool:
    """Whether the application has no verified release yet."""
    try:
        last_good(github, repository, app)
    except ReleaseError as error:
        if str(error) != "VERIFIED_DEPLOYMENT_MISSING":
            raise
        return True
    return False


# The release workflow's test (.github/scripts/test_worker_release_workflow.py) passes the two clients positionally.
def preflight(  # noqa: PLR0917
    source: Path, app: str, sha: str, repair: bool, cloud: Api, github: Api, check_only: bool = False
) -> bool:
    profile, resources, configs, desired = release_inputs(source, app)
    accepted = last_good(github, profile["repository"], app) if repair else None
    baseline = accepted["payload"] if accepted else None
    if accepted and accepted["sha"] != sha:
        raise ReleaseError("REPAIR_TARGET_CHANGED")
    if check_only and not repair and unreleased(github, profile["repository"], app):
        # The recipe's check on `main` finds nothing live to compare with, and the application's storage may not exist
        # yet. Its own first release checks both; until then it holds back no other application.
        print(json.dumps({"state": "unreleased", "changes": []}))
        return False
    actual_resources = verify_resources(cloud, resources, configs)
    if baseline and actual_resources != baseline.get("persistent_resources"):
        raise ReleaseError("PERSISTENT_RESOURCE_IDENTITY_CHANGED")
    tree = declared_tree(source, configs, desired)
    changes = []
    # Only a normal release can use the exact moves reviewed for that Worker.
    units = {} if repair else {unit.name: unit for unit in release_unit.workers(source, app)}
    for path, config in zip(WORKERS[app], configs, strict=True):
        saved = next(
            (item for item in (baseline or {}).get("workers", []) if item["script"] == config["name"]),
            None,
        )
        if repair and (saved is None or saved.get("config_hash") != digest(config)):
            raise ReleaseError("REPAIR_CONFIG_CHANGED")
        try:
            seen = observe(
                cloud,
                config,
                desired[config["name"]],
                resources,
                sha,
                baseline=saved,
                operational=operational_values(app, desired[config["name"]]),
                tree=tree,
            )
            found = seen["changes"]
            if gone := set(RETIRED_SECRETS.get(config["name"], ())) - seen["names"]:
                print("RETIRED_SECRETS_GONE", config["name"], *sorted(gone), file=sys.stderr)
        except ReleaseError as error:
            if str(error) != "PROVIDER_HTTP_404" or repair:
                raise
            found = [{"field": "script", "reason": "FIRST_DEPLOYMENT"}]
        if not repair and never_released(found, desired[config["name"]]):
            for change in found:
                if change["reason"] == "SECRET_MISSING":
                    change["reason"] = "FIRST_DEPLOYMENT"
        if repair and any(change["reason"] == "BUILD_IDENTITY_CHANGED" for change in found):
            found += migrations_ahead(cloud, (source / path).parent, config)
        unit = units.get(config["name"])
        found += routes_differences(
            cloud,
            resources["account_id"],
            resources["zone_id"],
            config["name"],
            desired[config["name"]],
            remove=unit.remove_hosts if unit else (),
            take=unit.take_hosts if unit else (),
        )
        changes += [{"script": config["name"], **change} for change in found]
    if not repair:
        # Normal releases apply the owner's GitHub variables; repair cannot change live switches.
        for change in changes:
            if change["reason"] == "OPERATIONAL_SWITCH_CHANGED":
                change["reason"] = "OPERATIONAL_RELEASE_UPDATE"
            if change["reason"] == "BINDING_UNDECLARED" and change["field"] in RETIRED_BINDINGS.get(
                change["script"], ()
            ):
                # An explicit retirement; a repair still cannot remove it.
                change["reason"] = "RETIRED_BINDING"
    if any(item["reason"] in MANUAL for item in changes):
        print(json.dumps({"state": "manual_required", "changes": changes}))
        raise ReleaseError("REPAIR_MANUAL_REQUIRED")
    print(json.dumps({"state": "repairable" if changes else "clean", "changes": changes}))
    return not check_only and (not repair or bool(changes))


def admit(app: str, required: bool, cloud: Api, *, repair: bool, through_busy_times: bool) -> dict[str, str]:
    """preflight's outputs. A rollout that would fall into a busy time of the unit is not required now: it waits, and
    `busy_until` says until when (busy_times.py). An urgent one goes through."""
    account, now = read_toml(ROOT / "config/resources.toml")["account_id"], datetime.now(UTC)
    if required and not through_busy_times:
        room = busy_times.REPAIR_ROOM if repair else busy_times.ROOM
        if until := busy_times.waits(cloud, account, app, now, room=room):
            return {"required": "false", "busy_until": until}
    if repair and not required:
        busy_times.check(cloud, account, app, now)
    return {"required": str(required).lower()}


def record(
    source: Path,
    app: str,
    sha: str,
    cloud: Api,
    github: Api,
    *,
    resume_id: int | None = None,
    private_sha: str | None = None,
) -> dict[str, object]:
    """Verify the release and write its receipt. Home's names the private commit it was registered from; a resumed
    receipt keeps what it recorded, which a receipt from before that record does not have."""
    if private_sha is not None and (
        app != PRIVATE_SOURCE_APP or not isinstance(private_sha, str) or not SHA.fullmatch(private_sha)
    ):
        raise ReleaseError("RELEASE_PRIVATE_SOURCE_INVALID")
    if app == PRIVATE_SOURCE_APP and private_sha is None and resume_id is None:
        raise ReleaseError("RELEASE_PRIVATE_SOURCE_INVALID")
    profile, resources, configs, desired = release_inputs(source, app)
    evidence: list[dict[str, object]] = []
    persistent = verify_resources(cloud, resources, configs)
    tree = declared_tree(source, configs, desired)
    for config in configs:
        item = verify(
            cloud,
            config,
            desired[config["name"]],
            resources,
            sha,
            operational=operational_values(app, desired[config["name"]]),
            tree=tree,
        )
        if routes_differences(
            cloud,
            resources["account_id"],
            resources["zone_id"],
            config["name"],
            desired[config["name"]],
        ):
            raise ReleaseError("WORKER_ROUTES_NOT_VERIFIED")
        evidence.append(item)
    run_url = "https://github.com/" + profile["repository"] + "/actions/runs/" + os.environ["GITHUB_RUN_ID"]
    proof: dict[str, object] = {"workers": evidence, "persistent_resources": persistent}
    if private_sha is not None:
        proof["private_sha"] = private_sha
    identifier = record_success(
        github,
        profile["repository"],
        app,
        sha,
        evidence=proof,
        run_url=run_url,
        resume_id=resume_id,
    )
    return {
        "deployment_id": identifier,
        "app": app,
        "source_sha": sha,
        "verified": True,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("prepare", "preflight", "placeholders", "record"))
    parser.add_argument("--app", required=True, choices=sorted(WORKERS))
    parser.add_argument("--source-sha", default="")
    parser.add_argument("--source-root", type=Path, default=ROOT)
    parser.add_argument("--repair", action="store_true")
    parser.add_argument("--check-only", action="store_true")
    parser.add_argument("--expected-main-sha", default="")
    parser.add_argument("--record-only", action="store_true")
    parser.add_argument("--deployment-id", default="")
    # Opt-in for a release started outside CI: the newest completed CI run at the source must have succeeded.
    parser.add_argument("--require-ci-success", action="store_true")
    # The Private lane's Home deploy: a source on main other than the caller's commit, never older than the app's
    # release.
    parser.add_argument("--forward", action="store_true")
    # An urgent release or repair: it does not wait for the end of a busy time (busy_times.py).
    parser.add_argument("--through-busy-times", action="store_true")
    args = parser.parse_args()
    try:
        if os.environ.get("GITHUB_REF") != "refs/heads/main":
            raise ReleaseError("MAIN_REQUIRED")
        if args.record_only and (args.repair or args.check_only or args.operation == "preflight"):
            raise ReleaseError("RECORD_ONLY_MODE_INVALID")
        if args.deployment_id and not args.record_only:
            raise ReleaseError("RECORD_ONLY_MODE_INVALID")
        if (args.require_ci_success or args.forward) and args.operation != "prepare":
            raise ReleaseError("RELEASE_MODE_INVALID")
        if args.operation == "placeholders" and (args.repair or args.check_only or args.record_only):
            raise ReleaseError("RELEASE_MODE_INVALID")
        github = Api("github", os.environ.get("GH_TOKEN", ""))
        if args.operation == "prepare":
            selected = select_source(
                args.app,
                args.source_sha,
                args.repair,
                github,
                args.expected_main_sha,
                record_only=args.record_only,
                deployment_id=args.deployment_id,
                require_ci_success=args.require_ci_success,
                forward=args.forward,
            )
            output = {"source_sha": selected["source_sha"]}
            if args.app == PRIVATE_SOURCE_APP:
                output["private_sha"] = selected["private_sha"]
            if args.forward or (args.repair and args.expected_main_sha):
                output["superseded"] = str(selected.get("superseded", False)).lower()
                if selected.get("superseded"):
                    event = "release_superseded" if args.forward else "reconcile_superseded"
                    print(json.dumps({"event": event, "app": args.app}))
        else:
            identity(os.environ["GITHUB_REPOSITORY"], args.app, args.source_sha)
            cloud = Api("cloudflare", os.environ.get("CLOUDFLARE_API_TOKEN", ""))
            if args.operation == "placeholders":
                # Only a normal release: a repair redeploys a Worker whose bound Workers already exist.
                _, resources, configs, _ = release_inputs(args.source_root.resolve(), args.app)
                counts = placeholders.ensure(cloud, resources["account_id"], configs)
                print(json.dumps({"event": "worker_placeholders", **counts}))
                return 0
            if args.operation == "preflight":
                required = preflight(
                    args.source_root.resolve(),
                    args.app,
                    args.source_sha,
                    args.repair,
                    cloud=cloud,
                    github=github,
                    check_only=args.check_only,
                )
                output = admit(
                    args.app, required, cloud, repair=args.repair, through_busy_times=args.through_busy_times
                )
            else:
                # A new receipt names the private commit the release step registered (Home only); completing a
                # saved receipt copies the commit it recorded.
                private_sha = os.environ.get("RELEASE_PRIVATE_SOURCE") or None
                if args.record_only:
                    saved = select_source(
                        args.app,
                        args.source_sha,
                        False,
                        github,
                        args.expected_main_sha,
                        record_only=True,
                        deployment_id=args.deployment_id,
                    )
                    private_sha = saved["private_sha"] or None
                print(
                    json.dumps(
                        record(
                            args.source_root.resolve(),
                            args.app,
                            args.source_sha,
                            cloud,
                            github,
                            private_sha=private_sha,
                            resume_id=int(args.deployment_id) if args.record_only else None,
                        )
                    )
                )
                return 0
        with open(os.environ["GITHUB_OUTPUT"], "a") as handle:
            handle.writelines(name + "=" + value + "\n" for name, value in output.items())
        if args.operation == "prepare":
            with open(os.environ["GITHUB_ENV"], "a") as handle:
                handle.write("BUILD_SOURCE_SHA=" + output["source_sha"] + "\n")
        return 0
    except (ReleaseError, KeyError, OSError, ValueError) as error:
        code = str(error) if isinstance(error, ReleaseError) else "RELEASE_INPUT_INVALID"
        print(json.dumps({"error_code": code}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
