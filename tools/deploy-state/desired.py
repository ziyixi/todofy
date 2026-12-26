"""Desired production state: the commit each release unit should run, written to `desired.json` on `deploy-state`.

The hand-written half lives on main in config/deploy.toml: who releases (`controller`) and the holds. The other half
follows from main's green CI runs. Each green `CI and deploy` push run on main uploads its plan (`bazel-plan-<tree>`),
whose base is the previous green run's commit, so the plans chain without gaps. Replaying a plan's release selection
(tools/bazel/ci/releases.py, the same functions CI calls) names the units whose release inputs changed in that range;
each of them should now run that run's commit. Folding every green run in order gives, per unit, the newest commit
that changed it. A green dispatch run on main (`gh workflow run ci.yml -f app=…`, after a deploy variable changed or
for a rebuild) names the Workers it built archives for: each should be released again, from a release verified after
the dispatch started (the VPS images it built count the same). A unit runs what it should when its receipt's commit
(state.py) is that commit or a newer one; the private application should run the newest green commit, and runs the
one the private lane last settled. `infra/` is applied before any of them when it changed or a reconcile found drift
(infra_unit.py). Each VPS unit also records the image it should run: the one CI published for that
commit (`ghcr.io/<repository>-<unit>:service-<commit>`, or `<unit>-<commit>` in the platform's package), pinned by
digest and kept only when its build provenance says main's CI built it from that commit, so a release
(tools/flux-release) never runs an image another run pushed under that tag. A public service with an unchanged
release can retain the verified running source and image. Its newer checked source and run remain in `same`.

The fold starts from what production runs (the first record, or after a gap in the chain the units the gap could have
changed: all of them), never from a guess. Output is fixed codes, counts, unit names and public commit IDs only:
`DEPLOY_DESIRED controller=… green=… folded=… due=… held=… unknown=… failed=…`, one `DEPLOY_DESIRED_DUE <unit>
desired=… observed=…` per unit that does not run what it should, `DEPLOY_RELEASE_FAILED`/`_RETRY` per release that
failed (it waits out a backoff before the same commit is released again; quarantine), `DEPLOY_DESIRED_PUBLISHED
<commit>` or `DEPLOY_DESIRED_UNCHANGED` with `--publish`, or `DEPLOY_DESIRED_ERROR <code>` (exit 2, nothing
published).
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import http.client
import io
import json
import os
import re
import subprocess
import sys
import tomllib
import urllib.error
import urllib.request
import zipfile
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import busy_times
import infra_unit
import releases
import same_content
import state
from api import Api, Reader, ReleaseError
from deployments import VPS_UNITS

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "cloud-config"))
from cloud_profile import image_package, image_tag

ROOT = Path(__file__).resolve().parents[2]
CONFIG = ROOT / "config" / "deploy.toml"
FILE = "desired.json"
FORMAT = "deploy-desired-v1"
# shadow: record only, nothing releases the controlled units; on: this workflow releases every controlled unit that
# does not run what it should.
CONTROLLERS = ("shadow", "on")
CI_WORKFLOW = "ci.yml"
GREEN_PAGE = 50  # main's newest green CI push runs read per record
# GitHub's run list filtered by status can lag minutes behind the run (2026-12-15: a run that succeeded at 10:15 was
# still missing from it at 10:22, so the Deploy run after it folded nothing). The newest runs of the event, unfiltered,
# are read too and kept when they succeeded.
RECENT_PAGE = 10
FOLD_MAX = 20  # green runs folded per record; the rest wait for the next one
HOLD_HORIZON = timedelta(days=30)
WHY_MAX = 200
EXTENSION_SUFFIX = "-extension"
# The deploy variable that lets the VPS units release (config/github-variables.toml); the workflow passes it by name.
VPS_SWITCH = "VPS_DEPLOY_ENABLED"
REGISTRY = "ghcr.io"
# The manifest kinds a digest lookup accepts (an index or a single image, OCI or Docker).
MANIFESTS = (
    "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, "
    "application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json"
)
IMAGE = re.compile(r"ghcr\.io/[a-z0-9._-]+/[a-z0-9._-]+@sha256:[0-9a-f]{64}")
REGISTRY_SECONDS = 20
MAX_REGISTRY_BYTES = 1 << 20
ATTESTATION_SECONDS = 120
# Home: the private lane also releases it (forward only), so a hold could not keep it in place.
HOME = "dashboard"
# The private application: the private lane (.github/workflows/private-deploy.yml) releases it from the newest green
# commit on main, so it should run that commit (and the private commit its tree pins, `gitlink`); it runs what the lane
# last settled (state.py private_release). Deploy starts the lane when it is behind; no hold applies to it.
PRIVATE = "private"
ARTIFACT_PAGE = 30  # a Worker archive's same-named artifacts read, newest first
DISPATCH_ARTIFACTS = 100  # one dispatch run's artifacts read (its archives, images, plan and logs)
SHA = re.compile(r"[0-9a-f]{40}")
UNIT = re.compile(r"[a-z][a-z0-9-]{0,40}")
# An opaque per-private-app hold target (`private:<16-hex HMAC>`): public deploy.toml names no private app.
PRIVATE_HOLD_UNIT = re.compile(r"private:[0-9a-f]{16}")
INSTANT = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z")
# A unit whose release of its desired commit failed (a check after the deploy failed and the Workers went back,
# tools/cloud-release/worker_rollback.py) is not released from that commit again until 1, 2, 4, … hours, at most a day,
# after the failed run ended; the hourly run a few minutes short of that already retries. A newer desired commit
# releases at once. (Not after its start: a release may wait most of an hour for its Pod.)
BACKOFF_FIRST = timedelta(hours=1)
BACKOFF_MAX = timedelta(hours=24)
BACKOFF_SLACK = timedelta(minutes=10)
FAILED_JOBS = frozenset({"failure", "timed_out"})  # a cancelled run is not the release's failure
# The deploy-state files the Deploy state workflow writes; a record of desired.json carries them over unchanged.
OBSERVED_FILES = frozenset({"README.md", "releases.json", "history.json", "checks.json", "variables.json"})
Download = Callable[[str], bytes]
Ancestry = Callable[[str, str], bool]
# A published image of one VPS unit for one commit, pinned by digest and provenance-checked (registry_images).
Images = Callable[[str, str], str]


class DesiredError(ValueError):
    """A fixed code safe for public Actions logs."""


@dataclass(frozen=True)
class Hold:
    unit: str
    until: datetime
    why: str
    source: str | None = None

    def record(self) -> dict:
        found = {"unit": self.unit, "until": self.until.strftime("%Y-%m-%dT%H:%M:%SZ"), "why": self.why}
        return found | ({"source": self.source} if self.source else {})


@dataclass(frozen=True)
class Config:
    controller: str
    holds: tuple[Hold, ...]


def kind_of(unit: str) -> str:
    """A release unit's kind: a VPS workload, the static website, the private application, `infra/` or a Worker."""
    if unit in {PRIVATE, infra_unit.UNIT}:
        return unit
    return "vps" if unit in VPS_UNITS else "website" if unit == state.WEBSITE else "worker"


def _hold(entry: object, known: set[str]) -> Hold:
    if not isinstance(entry, dict) or set(entry) - {"unit", "until", "why", "source"}:
        raise DesiredError("DEPLOY_HOLD_INVALID")
    unit, until, why, source = (entry.get(key) for key in ("unit", "until", "why", "source"))
    private_hold = isinstance(unit, str) and PRIVATE_HOLD_UNIT.fullmatch(unit) is not None
    if not isinstance(unit, str) or (unit not in known and not private_hold):
        raise DesiredError("DEPLOY_HOLD_UNIT_UNKNOWN")
    if unit == HOME:
        raise DesiredError("DEPLOY_HOLD_UNIT_UNCONTROLLED")
    if private_hold and source is not None:
        raise DesiredError("DEPLOY_HOLD_ROLLBACK_UNSUPPORTED")
    if not isinstance(until, str) or not INSTANT.fullmatch(until):
        raise DesiredError("DEPLOY_HOLD_UNTIL_INVALID")
    if not isinstance(why, str) or not why.strip() or len(why) > WHY_MAX:
        raise DesiredError("DEPLOY_HOLD_WHY_INVALID")
    if source is not None and (not isinstance(source, str) or not SHA.fullmatch(source)):
        raise DesiredError("DEPLOY_HOLD_SOURCE_INVALID")
    return Hold(unit, datetime.strptime(until, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC), why.strip(), source)


def load_config(text: str, known: set[str], now: datetime) -> Config:
    """config/deploy.toml, strictly: a hold of an unknown unit or of Home (the private lane releases it too), more than
    HOLD_HORIZON ahead, or with a `source` while the controller is on, is an error. So is a busy time that is not one:
    only the release itself reads it (tools/cloud-release/busy_times.py), so the record says nothing of it."""
    try:
        data = tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        raise DesiredError("DEPLOY_CONFIG_INVALID") from None
    if set(data) - {"controller", "hold", "busy"} or data.get("controller") not in CONTROLLERS:
        raise DesiredError("DEPLOY_CONFIG_INVALID")
    entries = data.get("hold", [])
    if not isinstance(entries, list):
        raise DesiredError("DEPLOY_HOLD_INVALID")
    holds = tuple(_hold(entry, known) for entry in entries)
    if len({hold.unit for hold in holds}) != len(holds):
        raise DesiredError("DEPLOY_HOLD_DUPLICATE")
    if any(hold.until > now + HOLD_HORIZON for hold in holds):
        raise DesiredError("DEPLOY_HOLD_TOO_LONG")
    # A release is forward only (worker-release.yml forward_only): it never moves a unit back to an older commit.
    if data["controller"] == "on" and any(hold.source for hold in holds):
        raise DesiredError("DEPLOY_HOLD_ROLLBACK_UNSUPPORTED")
    try:
        busy_times.parse(data.get("busy", []), {unit for unit in known if kind_of(unit) == "worker" and unit != HOME})
    except ReleaseError as error:
        raise DesiredError(str(error)) from None
    return Config(data["controller"], holds)


def unit_of(item: Mapping[str, str]) -> tuple[str, str]:
    """A plan release's (unit, kind): a Worker's or a VPS service's own release unit, the website, or the browser
    extension (published, never receipted)."""
    kind, app = item["kind"], item["app"]
    if kind == "image":
        if app not in VPS_UNITS:
            raise DesiredError("DEPLOY_PLAN_IMAGE_UNKNOWN")
        return app, "vps"
    if kind == "extension":
        return app + EXTENSION_SUFFIX, "extension"
    if kind not in {"worker", "website"}:
        raise DesiredError("DEPLOY_PLAN_KIND_UNKNOWN")
    return app, kind


def _retired(item: Mapping[str, str]) -> bool:
    """Whether an older run's plan releases the image of a VPS service main no longer has: nothing is released for it,
    and the runs after it still count."""
    if item["kind"] != "image" or item["app"] in VPS_UNITS or (ROOT / item["app"] / "app.toml").is_file():
        return False
    print("DEPLOY_PLAN_IMAGE_RETIRED", item["app"])
    return True


def _records(value: object) -> list[dict[str, str]]:
    """A plan list of string records (its catalog, releases or recipes); anything else is an invalid plan."""
    if not isinstance(value, list) or not all(isinstance(item, dict) for item in value):
        raise TypeError(value)
    return value


def plan_units(plan: Mapping[str, object]) -> tuple[dict[str, str], set[str]]:
    """The units a green run's plan releases ({unit: kind}), and the recipe users that only preflight, exactly as
    CI's own `releases.py select` makes them on a push."""
    try:
        catalog, wanted, recipes = (_records(plan[key]) for key in ("release_catalog", "releases", "recipes"))
        release_all = bool(plan["release_all"])
        selected = releases.select(catalog, wanted, recipes=recipes, release_all=release_all)
        checks = releases.recipe_checks(catalog, selected, recipes, release_all=release_all)
    except (KeyError, TypeError, StopIteration, ValueError):
        raise DesiredError("DEPLOY_PLAN_INVALID") from None
    released = dict(unit_of(item) for item in selected if not _retired(item))
    return released, {unit_of(item)[0] for item in checks} - set(released)


def green_runs(api: Reader, repository: str, event: str = "push") -> list[dict]:
    """main's green CI runs of one event (a push, or a dispatch), oldest first: {id, source, tree, run, created}."""
    base = f"/repos/{repository}/actions/workflows/{CI_WORKFLOW}/runs?branch=main&event={event}"
    listed = state.read_list(api, f"{base}&status=success&per_page={GREEN_PAGE}", "workflow_runs")
    listed += state.read_list(api, f"{base}&per_page={RECENT_PAGE}", "workflow_runs")
    found: dict[int, dict] = {}
    for run in listed:
        head = run.get("head_commit")
        source, tree = run.get("head_sha"), head.get("tree_id") if isinstance(head, dict) else None
        if (
            run.get("head_branch") == "main"
            and run.get("event") == event
            and run.get("conclusion") == "success"
            and type(run.get("id")) is int
            and isinstance(source, str)
            and SHA.fullmatch(source)
            and isinstance(tree, str)
            and SHA.fullmatch(tree)
        ):
            created = run.get("created_at")
            found[run["id"]] = {
                "id": run["id"],
                "source": source,
                "tree": tree,
                "run": run.get("html_url"),
                "created": created if isinstance(created, str) and INSTANT.fullmatch(created) else None,
            }
    return sorted(found.values(), key=lambda run: run["id"])


def dispatched(api: Reader, repository: str, run: Mapping[str, object], known: set[str]) -> list[str]:
    """The known units a green dispatch run built for: a Worker archive (`worker-<unit>-<tree>`) or a VPS image
    (`<unit>-image-<commit>`). These are the ones it names."""
    path = f"/repos/{repository}/actions/runs/{run['id']}/artifacts?per_page={DISPATCH_ARTIFACTS}"
    prefix, suffix = "worker-", f"-{run['tree']}"
    images = {f"{unit}-image-{run['source']}": unit for unit in VPS_UNITS}
    names = [str(item.get("name", "")) for item in state.read_list(api, path, "artifacts")]
    workers = {name[len(prefix) : -len(suffix)] for name in names if name.startswith(prefix) and name.endswith(suffix)}
    return sorted((workers | {images[name] for name in names if name in images}) & known)


def follow_dispatches(
    desired: dict,
    runs: list[dict],
    units_of: Callable[[dict], list[str]],
    ancestor: Ancestry,
    *,
    now: datetime | None = None,
) -> tuple[dict, list[str]]:
    """Apply the green dispatch runs after `desired["dispatch"]` (the newest one followed), oldest first and at most
    FOLD_MAX. A dispatch asks for its units to be released again after it started (a changed deploy variable, a
    rebuild): each should run the dispatch's commit, or the newer one it already should, from a release verified at
    or after the dispatch (`after`, judge)."""
    desired = json.loads(json.dumps(desired))
    events: list[str] = []
    for run in [run for run in runs if run["id"] > desired["dispatch"]][:FOLD_MAX]:
        named = units_of(run)
        for unit in named:
            current = desired["units"].get(unit, {})
            if unit in same_content.BUILD_INFO and "same" in current:
                current = current | current["same"]
            entry = {"kind": kind_of(unit), "source": run["source"], "run": run["run"]}
            if isinstance(current.get("source"), str) and not ancestor(current["source"], run["source"]):
                entry = {key: current.get(key) for key in ("kind", "source", "run")}
            after = run["created"]
            if not after and entry["kind"] == "vps":
                # An explicit rebuild must still demand a fresh receipt if the run had no usable timestamp.
                after = (now or datetime.now(UTC)).strftime("%Y-%m-%dT%H:%M:%SZ")
            desired["units"][unit] = entry | ({"after": after} if after else {})
        desired["dispatch"] = run["id"]
        events.append(f"DEPLOY_DESIRED_DISPATCH run={run['id']} units={len(named)}")
    return desired, events


def read_plan(api: Reader, repository: str, run: Mapping[str, object], download: Download) -> dict:
    """The plan a green run uploaded, or DEPLOY_PLAN_MISSING (expired after 7 days, or never uploaded)."""
    path = f"/repos/{repository}/actions/runs/{run['id']}/artifacts?name=bazel-plan-{run['tree']}"
    artifacts = [item for item in state.read_list(api, path, "artifacts") if not item.get("expired")]
    if not artifacts or type(artifacts[0].get("id")) is not int:
        raise DesiredError("DEPLOY_PLAN_MISSING")
    archive = download(f"/repos/{repository}/actions/artifacts/{artifacts[0]['id']}/zip")
    try:
        with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
            plan = json.loads(bundle.read("bazel-plan.json"))
    except (OSError, KeyError, ValueError, zipfile.BadZipFile):
        raise DesiredError("DEPLOY_PLAN_UNREADABLE") from None
    if not isinstance(plan, dict) or plan.get("tree") != run["tree"]:
        raise DesiredError("DEPLOY_PLAN_INVALID")
    return plan


def initial(observed: Mapping[str, dict], green: Mapping[str, object]) -> dict:
    """The first record: every unit should run what it runs, as of the newest green run (old CI released each green
    run's plan before it turned green)."""
    units = {
        unit: {"kind": found.get("kind", "worker"), "source": found["source"], "run": None}
        for unit, found in observed.items()
        if isinstance(found.get("source"), str) and unit != PRIVATE
    }
    return {"format": FORMAT, "green": dict(green), "units": units}


def fold(
    previous: dict,
    runs: list[dict],
    plan_of: Callable[[dict], dict],
    ancestor: Ancestry,
) -> tuple[dict, list[str], int]:
    """Fold the green runs after `previous["green"]` into it, oldest first and at most FOLD_MAX. A plan whose base is
    neither the folded commit nor an ancestor of it leaves a gap: every unit then should run that run's commit."""
    desired = json.loads(json.dumps(previous))
    events: list[str] = []
    folded = 0
    for run in [run for run in runs if run["id"] > desired["green"]["id"]][:FOLD_MAX]:
        if not ancestor(desired["green"]["source"], run["source"]):
            events.append("DEPLOY_DESIRED_SKIPPED run=" + str(run["id"]))
            continue
        plan = plan_of(run)
        released, checks = plan_units(plan)
        base, tip = plan.get("base"), desired["green"]["source"]
        if not isinstance(base, str) or not SHA.fullmatch(base) or not ancestor(base, tip):
            events.append("DEPLOY_DESIRED_CHAIN_RESET run=" + str(run["id"]))
            released = {unit: entry["kind"] for unit, entry in desired["units"].items()} | released
        for unit, kind in released.items():
            desired["units"][unit] = {"kind": kind, "source": run["source"], "run": run["run"]}
        for unit in checks:
            if unit in desired["units"]:
                desired["units"][unit]["check"] = {"source": run["source"], "run": run["run"]}
        desired["green"] = {key: run[key] for key in ("id", "source", "tree", "run")}
        folded += 1
    return desired, events, folded


def _private_owed(receipt: dict, active: Mapping[str, Hold]) -> bool:
    """A receipt can verify the right parent while leaving a unit behind. Only current holds still apply."""
    return any(
        row["action"] in {"deferred", "held"} and f"private:{opaque}" not in active
        for opaque, row in receipt.get("private_units", {}).items()
    )


def judge(
    desired: dict, observed: Mapping[str, dict], holds: tuple[Hold, ...], ancestor: Ancestry, now: datetime
) -> dict:
    """Per unit: `converged` (runs its desired commit or a newer one, from a release verified at or after a dispatch
    that named it), `due`, `held`, `unknown` (no verified receipt) or `untracked` (published without a receipt: the
    browser extension)."""
    active = {hold.unit: hold for hold in holds if hold.until > now}
    verdicts: dict[str, dict] = {}
    for unit in sorted(set(desired["units"]) | {name for name in observed if name != PRIVATE}):
        target = desired["units"].get(unit, {}).get("source")
        running = observed.get(unit, {}).get("source")
        hold = active.get(unit)
        if hold is not None:
            target = hold.source or running
        if unit not in observed:
            verdict = "untracked"
        elif not isinstance(running, str):
            verdict = "unknown"
        elif hold is not None and hold.source:
            verdict = "held" if running == hold.source else "due"
        elif unit == PRIVATE and hold is None and _private_owed(observed[unit], active):
            verdict = "due"
        elif target is None or target == running or ancestor(target, running):
            after = desired["units"].get(unit, {}).get("after")
            verified = observed[unit].get("verified_at")
            stale = isinstance(after, str) and not (isinstance(verified, str) and verified >= after)
            verdict = "held" if hold is not None else "due" if stale else "converged"
        else:
            verdict = "due"
        verdicts[unit] = {"state": verdict, "desired": target, "observed": running}
    return verdicts


def compare_ancestry(api: Reader, repository: str) -> Ancestry:
    """`older` is `newer` or one of its ancestors, by GitHub's comparison; each pair is asked once."""
    answers: dict[tuple[str, str], bool] = {}

    def ancestor(older: str, newer: str) -> bool:
        if older == newer:
            return True
        if (older, newer) not in answers:
            answer = api.call(f"/repos/{repository}/compare/{older}...{newer}" + "?per_page=1&page=2")
            status = answer.get("status") if isinstance(answer, dict) else None
            answers[(older, newer)] = status in {"ahead", "identical"}
        return answers[(older, newer)]

    return ancestor


def read_previous(api: Reader, repository: str) -> dict | None:
    """The branch's desired.json, or None before the first record or when its format is another one."""
    _, held = state.branch_head(api, repository)
    if FILE not in held:
        return None
    blob = api.call(f"/repos/{repository}/git/blobs/{held[FILE]}")
    try:
        if not isinstance(blob, dict):
            raise TypeError(blob)
        found = json.loads(base64.b64decode(blob["content"]))
    except (KeyError, TypeError, ValueError):
        raise DesiredError("DEPLOY_DESIRED_UNREADABLE") from None
    if not isinstance(found, dict) or found.get("format") != FORMAT:
        return None
    green = found.get("green")
    if not isinstance(green, dict) or type(green.get("id")) is not int or not isinstance(found.get("units"), dict):
        raise DesiredError("DEPLOY_DESIRED_UNREADABLE")
    return found


def registry_objects(name: str, opener: Callable[..., Any] = urllib.request.urlopen) -> same_content.Read:
    """One anonymous pull token for a package comparison. Never send it on a blob redirect."""
    token = None

    def read(kind: str, reference: str) -> bytes:
        nonlocal token
        try:
            if token is None:
                url = f"https://{REGISTRY}/token?service={REGISTRY}&scope=repository:{name}:pull"
                with opener(url, timeout=REGISTRY_SECONDS) as answer:
                    token = json.load(answer)["token"]
                if not isinstance(token, str) or not token:
                    raise ValueError
            headers = {"Accept": MANIFESTS} if kind == "manifests" else {}
            request = urllib.request.Request(f"https://{REGISTRY}/v2/{name}/{kind}/{reference}", headers=headers)
            request.add_unredirected_header("Authorization", f"Bearer {token}")
            with opener(request, timeout=REGISTRY_SECONDS) as answer:
                named = answer.headers.get("Docker-Content-Digest")
                body = answer.read(MAX_REGISTRY_BYTES + 1)
        except urllib.error.HTTPError as error:
            raise DesiredError("DEPLOY_IMAGE_MISSING" if error.code == 404 else "DEPLOY_IMAGE_UNREADABLE") from None
        except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError, RecursionError):
            raise DesiredError("DEPLOY_IMAGE_UNREADABLE") from None
        if len(body) > MAX_REGISTRY_BYTES or (
            named is not None and named != "sha256:" + hashlib.sha256(body).hexdigest()
        ):
            raise DesiredError("DEPLOY_IMAGE_UNREADABLE")
        return body

    return read


def registry_digest(name: str, tag: str, opener: Callable[..., Any] = urllib.request.urlopen) -> str:
    """Pin the manifest actually served for the tag, checking the registry's digest if present."""
    body = registry_objects(name, opener)("manifests", tag)
    try:
        manifest = json.loads(body)
    except (ValueError, RecursionError):
        raise DesiredError("DEPLOY_IMAGE_UNREADABLE") from None
    digest = "sha256:" + hashlib.sha256(body).hexdigest()
    if not isinstance(manifest, dict):
        raise DesiredError("DEPLOY_IMAGE_UNREADABLE")
    return digest


def attested(repository: str, image: str, source: str) -> bool:
    """Whether the image's build provenance says main's CI built it from `source` (gh attestation verify)."""
    command = [
        "gh",
        "attestation",
        "verify",
        "oci://" + image,
        "--repo",
        repository,
        "--signer-workflow",
        f"{repository}/.github/workflows/{CI_WORKFLOW}",
        "--source-ref",
        "refs/heads/main",
        "--source-digest",
        source,
    ]
    try:
        result = subprocess.run(command, capture_output=True, timeout=ATTESTATION_SECONDS, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return result.returncode == 0


def registry_images(repository: str, verify: Callable[[str, str, str], bool] = attested) -> Images:
    """The pinned image CI published for one VPS unit and commit: `ghcr.io/<repository>-<package>@<digest>` of the tag
    image.py gave it, only when its provenance checks out (else DEPLOY_IMAGE_UNVERIFIED)."""

    def find(unit: str, source: str) -> str:
        package = image_package(ROOT, unit)
        name = f"{repository.lower()}-{package}"
        image = f"{REGISTRY}/{name}@{registry_digest(name, f'{image_tag(package, unit)}-{source}')}"
        if not verify(repository, image, source):
            raise DesiredError("DEPLOY_IMAGE_UNVERIFIED")
        return image

    return find


def pinned(value: object, unit: str) -> bool:
    """Whether `value` names one pinned image in the package of `unit`'s images."""
    package = image_package(ROOT, unit)
    return isinstance(value, str) and IMAGE.fullmatch(value) is not None and value.split("@")[0].endswith("-" + package)


def attach_images(desired: dict, find: Images) -> list[str]:
    """Give each VPS unit the image its commit should run. An entry keeps the image it has (the fold and a dispatch
    replace the entry, and its image with it, whenever its commit or `after` changes); otherwise it is looked up. A
    unit whose image is missing or does not check out gets none, says why, and is looked up again by the next record."""
    events: list[str] = []
    for unit in VPS_UNITS:
        entry = desired["units"].get(unit)
        if not isinstance(entry, dict) or not isinstance(entry.get("source"), str) or pinned(entry.get("image"), unit):
            continue
        entry.pop("image", None)
        try:
            entry["image"] = find(unit, entry["source"])
        except DesiredError as error:
            events.append(f"{error} {unit} source={entry['source'][:12]}")
    return events


def is_running(unit: str, entry: Mapping[str, Any], observed: Mapping[str, Any]) -> bool:
    """An exact, verified receipt for this unit, without a newer pending release."""
    verified = observed.get("verified_at")
    source = entry.get("source")
    after = entry.get("after")
    return (
        entry.get("kind") == "vps"
        and observed.get("kind") == "vps"
        and isinstance(source, str)
        and SHA.fullmatch(source) is not None
        and source == observed.get("source")
        and "unverified" not in observed
        and isinstance(verified, str)
        and INSTANT.fullmatch(verified) is not None
        and (
            "after" not in entry
            or (isinstance(after, str) and INSTANT.fullmatch(after) is not None and verified >= after)
        )
        and re.fullmatch(
            r"releases/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}",
            str(observed.get("release")),
        )
        is not None
        and pinned(entry.get("image"), unit)
        and observed.get("images") == {unit: entry["image"].partition("@")[2]}
    )


def restore_unverified_targets(desired: dict, observed: Mapping[str, dict]) -> None:
    """If the receipt behind an earlier equality is gone, send the newer checked source through normal pinning."""
    for unit in same_content.BUILD_INFO:
        entry = desired["units"].get(unit, {})
        same = entry.get("same")
        if same is not None and not is_running(unit, entry, observed.get(unit, {})):
            desired["units"][unit] = {"kind": "vps", "source": same["source"], "run": same["run"]}


def keep_running(
    api: Reader, repository: str, desired: dict, previous: dict | None, observed: Mapping[str, dict]
) -> list[str]:
    """Only a newly selected, pinned image may be compared. A dispatch requests a release regardless."""
    events = []
    for unit in same_content.BUILD_INFO:
        before = (previous or {}).get("units", {}).get(unit, {})
        wanted = desired["units"].get(unit, {})
        if "after" in wanted or wanted.get("source") == before.get("source") or wanted.get("kind") != "vps":
            continue
        if not is_running(unit, before, observed.get(unit, {})) or not pinned(wanted.get("image"), unit):
            continue
        name = f"{repository.lower()}-{image_package(ROOT, unit)}"
        if not all(item["image"].startswith(f"{REGISTRY}/{name}@") for item in (before, wanted)):
            continue
        try:
            if not same_content.same_release(
                api, repository, unit, registry_objects(name), running=before, wanted=wanted
            ):
                continue
        except (same_content.ContentError, ReleaseError) as error:
            code = str(error) if isinstance(error, same_content.ContentError) else "SAME_CONTENT_FILES_UNREADABLE"
            events.append(f"DEPLOY_DESIRED_UNCOMPARED {unit} source={wanted['source'][:12]} {code}")
            continue
        desired["units"][unit] = before | {"same": {key: wanted[key] for key in ("source", "run")}}
        events.append(f"DEPLOY_DESIRED_SAME {unit} source={wanted['source'][:12]} runs={before['source'][:12]}")
    return events


def private_unit(desired: dict, gitlink: Callable[[str], str]) -> dict:
    """The private application's entry: the newest folded green commit, its run and the private commit its tree pins
    (`gitlink`, read once per green commit: an entry for the same commit is kept)."""
    green = desired["green"]
    entry = desired["units"].get(PRIVATE)
    if (
        isinstance(entry, dict)
        and entry.get("source") == green["source"]
        and isinstance(entry.get("gitlink"), str)
        and SHA.fullmatch(entry["gitlink"])
    ):
        return entry
    return {"kind": "private", "source": green["source"], "gitlink": gitlink(green["tree"]), "run": green["run"]}


def _failure(entry: object) -> bool:
    return (
        isinstance(entry, dict)
        and isinstance(entry.get("source"), str)
        and SHA.fullmatch(entry["source"]) is not None
        and type(entry.get("count")) is int
        and entry["count"] >= 1
        and isinstance(entry.get("at"), str)
        and INSTANT.fullmatch(entry["at"]) is not None
        and type(entry.get("run")) is int
    )


def last_attempts(
    api: Reader, repository: str, previous: Mapping[str, object] | None, known: set[str]
) -> tuple[int | None, str | None, dict[str, str]]:
    """The Deploy run that wrote the previous record and released from it (`run`; runs on main take turns, so it has
    finished): its id, when it ended and each unit's release job conclusion in it; nothing without one."""
    identifier = (previous or {}).get("run")
    if type(identifier) is not int:
        return None, None, {}
    found = api.call(f"/repos/{repository}/actions/runs/{identifier}")
    ended = found.get("updated_at") if isinstance(found, dict) else None
    if not isinstance(found, dict) or found.get("status") != "completed" or not isinstance(ended, str):
        return None, None, {}
    if not INSTANT.fullmatch(ended):
        return None, None, {}
    return identifier, ended, state.deploy_jobs(api, repository, found, known)


def failures(
    previous: Mapping[str, object] | None,
    identifier: int | None,
    ended: str | None,
    jobs: Mapping[str, str],
    verdicts: Mapping[str, dict],
) -> dict[str, dict]:
    """Per unit, the failed releases of one desired commit: carried over while no release job ran it, counted once
    for each failed job (a run read twice counts once), dropped after a successful one. A job that succeeded while
    the unit is still due to run the commit (`verdicts`) only waited for a busy time to end, which ends no failure."""
    previous = previous or {}
    carried = previous.get("failures")
    found = {
        unit: dict(entry)
        for unit, entry in (carried.items() if isinstance(carried, dict) else ())
        if isinstance(unit, str) and _failure(entry)
    }
    convergence = previous.get("convergence")
    attempted = convergence if isinstance(convergence, dict) else {}
    for unit, conclusion in sorted(jobs.items()):
        before = found.get(unit)
        if conclusion == "success":
            verdict = verdicts.get(unit, {})
            waited = verdict.get("state") in {"due", "unknown"} and verdict.get("desired") == (before or {}).get(
                "source"
            )
            if not waited:
                found.pop(unit, None)
            continue
        source = (attempted.get(unit) or {}).get("desired") if isinstance(attempted.get(unit), dict) else None
        if conclusion not in FAILED_JOBS or not isinstance(source, str) or not SHA.fullmatch(source):
            continue
        if before is not None and before["run"] == identifier:
            continue
        count = before["count"] + 1 if before is not None and before["source"] == source else 1
        found[unit] = {"source": source, "count": count, "at": ended, "run": identifier}
    return found


def lane_failure(found: dict[str, dict], observed: Mapping[str, object]) -> dict[str, dict]:
    """`found` (failures) with the private lane's newest failed run (state.py private_release `unverified`): one more
    failure for each failed run of the same source (a run read twice counts once), a first one for another source. It
    stays until the private application runs the commit it should or that commit changes (quarantine)."""
    pending = observed.get("unverified")
    if not isinstance(pending, dict) or pending.get("state") != "failure":
        return found
    source, at, run = pending.get("source"), pending.get("ended_at"), pending.get("run_id")
    if not (
        isinstance(source, str)
        and SHA.fullmatch(source)
        and isinstance(at, str)
        and INSTANT.fullmatch(at)
        and type(run) is int
    ):
        return found
    before = found.get(PRIVATE)
    if before is not None and before["run"] == run:
        return found
    count = before["count"] + 1 if before is not None and before["source"] == source else 1
    return found | {PRIVATE: {"source": source, "count": count, "at": at, "run": run}}


def retried(previous: Mapping[str, object] | None, found: Mapping[str, dict], verdicts: Mapping[str, dict]) -> dict:
    """Per unit that runs a commit whose release failed first: that commit and the attempt that succeeded, for
    history.json (the count itself ends with the success). It stays until the unit runs another commit. An entry of
    another shape is dropped: the count is only shown, so it must never stop a release."""
    carried = (previous or {}).get("retried")
    before = (previous or {}).get("failures")
    failed = {**(before if isinstance(before, dict) else {}), **found}
    kept = {
        unit: entry
        for unit, entry in (carried.items() if isinstance(carried, dict) else ())
        if isinstance(entry, dict) and type(entry.get("attempt")) is int and isinstance(entry.get("source"), str)
    }
    kept |= {unit: {"source": e["source"], "attempt": e["count"] + 1} for unit, e in failed.items() if _failure(e)}
    return {
        unit: entry
        for unit, entry in sorted(kept.items())
        if unit in verdicts and verdicts[unit].get("observed") == entry["source"]
    }


def retry_at(entry: Mapping[str, object]) -> datetime:
    count = int(str(entry["count"]))
    wait = min(BACKOFF_FIRST * 2 ** min(count - 1, 8), BACKOFF_MAX)
    return datetime.strptime(str(entry["at"]), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC) + wait - BACKOFF_SLACK


def quarantine(verdicts: dict, found: Mapping[str, dict], now: datetime) -> tuple[dict, dict, list[str]]:
    """`failed`: a unit whose release of the commit it is due to run failed, until its backoff ends. The failures
    kept are those of units still due to run that commit; the log lines say which wait and which retry."""
    kept: dict[str, dict] = {}
    events: list[str] = []
    for unit, entry in sorted(found.items()):
        verdict = verdicts.get(unit)
        if verdict is None or verdict["state"] not in {"due", "unknown"} or verdict["desired"] != entry["source"]:
            continue
        kept[unit] = entry
        retry = retry_at(entry)
        if now < retry:
            at = retry.strftime("%Y-%m-%dT%H:%M:%SZ")
            verdicts[unit] = verdict | {
                "state": "failed",
                "failures": entry["count"],
                "failed_at": entry["at"],
                "retry_at": at,
            }
            events.append(
                f"DEPLOY_RELEASE_FAILED {unit} source={entry['source'][:12]} failures={entry['count']} "
                f"retry_at={at} run={entry['run']}"
            )
        else:
            events.append(f"DEPLOY_RELEASE_RETRY {unit} source={entry['source'][:12]} failures={entry['count']}")
    return verdicts, kept, events


def record(
    api: Reader,
    repository: str,
    config: Config,
    download: Download,
    now: datetime,
    *,
    images: Images | None = None,
) -> tuple[dict, list[str], int]:
    """The new desired.json, its log lines and how many green runs it folded."""
    observed = state.releases(api, repository)["units"]
    runs = green_runs(api, repository)
    if not runs:
        raise DesiredError("DEPLOY_DESIRED_NO_GREEN_RUN")
    ancestor = compare_ancestry(api, repository)
    previous = read_previous(api, repository)
    events: list[str] = []
    folded = 0
    if previous is None:
        newest = runs[-1]
        desired = initial(observed, {key: newest[key] for key in ("id", "source", "tree", "run")})
        events.append("DEPLOY_DESIRED_INITIALIZED run=" + str(newest["id"]))
    else:
        desired, events, folded = fold(previous, runs, lambda run: read_plan(api, repository, run, download), ancestor)
    dispatches = green_runs(api, repository, "workflow_dispatch")
    if type((previous or {}).get("dispatch")) is not int:
        # Dispatches from before the first record (or before records followed them) are history, not requests.
        desired["dispatch"] = max((run["id"] for run in dispatches), default=0)
    else:
        known = set(observed) - {PRIVATE}
        desired, followed = follow_dispatches(
            desired, dispatches, lambda run: dispatched(api, repository, run, known), ancestor, now=now
        )
        events.extend(followed)
    restore_unverified_targets(desired, observed)
    events.extend(attach_images(desired, images or registry_images(repository)))
    events.extend(keep_running(api, repository, desired, previous, observed))
    desired["units"][PRIVATE] = private_unit(desired, lambda tree: private_gitlink(api, repository, tree))
    known = {*desired["units"], *observed, infra_unit.UNIT}
    identifier, ended, jobs = last_attempts(api, repository, previous, known)
    desired["units"][infra_unit.UNIT], observed[infra_unit.UNIT] = infra_unit.unit(
        api,
        repository,
        green=desired["green"],
        tree=tree_entry(api, repository, desired["green"]["tree"], infra_unit.PATH, "tree"),
        before=(previous or {}).get("units", {}).get(infra_unit.UNIT),
        own=infra_unit.own_apply(api, repository, previous, identifier, jobs.get(infra_unit.UNIT)),
        ancestor=ancestor,
    )
    verdicts = judge(desired, observed, config.holds, ancestor, now)
    found = lane_failure(failures(previous, identifier, ended, jobs, verdicts), observed.get(PRIVATE, {}))
    if previous is not None and previous["green"].get("source") != desired["green"]["source"]:
        # infra/ is applied from the newest green commit, and its gates read files outside it too: a new one may hold
        # the fix, so it does not wait for the backoff of the last.
        found.pop(infra_unit.UNIT, None)
    done = retried(previous, found, verdicts)
    verdicts, failed, waits = quarantine(verdicts, found, now)
    desired = {
        "format": FORMAT,
        "controller": config.controller,
        "green": desired["green"],
        "dispatch": desired["dispatch"],
        "units": dict(sorted(desired["units"].items())),
        "holds": [hold.record() for hold in config.holds],
        "failures": failed,
        "retried": done,
        "convergence": verdicts,
    }
    events.extend(waits)
    for unit, verdict in verdicts.items():
        if verdict["state"] == "due":
            events.append(
                f"DEPLOY_DESIRED_DUE {unit} desired={verdict['desired'][:12]} observed={verdict['observed'][:12]}"
            )
    events.extend("DEPLOY_HOLD_EXPIRED " + hold.unit for hold in config.holds if hold.until <= now)
    return desired, events, folded


def output_key(unit: str) -> str:
    return unit.replace("-", "_")


def commit_tree(api: Reader, repository: str, sha: str) -> str:
    answer = api.call(f"/repos/{repository}/git/commits/{sha}")
    tree = answer.get("tree", {}).get("sha") if isinstance(answer, dict) else None
    if not isinstance(tree, str) or not SHA.fullmatch(tree):
        raise DesiredError("DEPLOY_SOURCE_UNREADABLE")
    return tree


def artifact_run(api: Reader, repository: str, unit: str, tree: str) -> int | None:
    """The run whose Worker archive `worker-<unit>-<tree>` the release downloads: CI names an archive by the code tree
    it was built from, and artifact.py checks that stamp again. The newest unexpired one from a main run, else from a
    green branch run whose tree main reused; None once all have expired (7 days)."""
    path = f"/repos/{repository}/actions/artifacts?name=worker-{unit}-{tree}&per_page={ARTIFACT_PAGE}"
    found = [
        item
        for item in state.read_list(api, path, "artifacts")
        if not item.get("expired")
        and isinstance(item.get("workflow_run"), dict)
        and type(item["workflow_run"].get("id")) is int
    ]
    if not found:
        return None
    main = [item for item in found if item["workflow_run"].get("head_branch") == "main"]
    newest = max(main or found, key=lambda item: item["workflow_run"]["id"])
    return newest["workflow_run"]["id"]


def tree_entry(api: Reader, repository: str, tree: str, path: str, kind: str) -> str:
    """The object a code tree holds at one top-level path."""
    answer = api.call(f"/repos/{repository}/git/trees/{tree}")
    entries = answer.get("tree") if isinstance(answer, dict) else None
    pins = [
        entry.get("sha")
        for entry in entries or []
        if isinstance(entry, dict) and entry.get("path") == path and entry.get("type") == kind
    ]
    if len(pins) != 1 or not isinstance(pins[0], str) or not SHA.fullmatch(pins[0]):
        raise DesiredError("DEPLOY_SOURCE_UNREADABLE")
    return pins[0]


def private_gitlink(api: Reader, repository: str, tree: str) -> str:
    """The private repository's commit a code tree pins (its `private` gitlink)."""
    return tree_entry(api, repository, tree, "private", "commit")


def release_plan(
    api: Reader, repository: str, desired: dict, units: set[str], vps_enabled: bool = False
) -> tuple[dict[str, str], list[str]]:
    """The Deploy jobs' inputs, per unit: `<unit>_deploy` (true when the controller is on, the unit is due or has no
    verified release yet, and what it releases is still there; `failed` while its failed release waits for a retry,
    which holds the units that wait for it; else false), `<unit>_source` and `<unit>_run`. `unreleased` names, as
    `|<unit>|<unit>|`, the Workers without a verified release so far: they hold no Worker that waits for them. The
    account has no such Worker or a placeholder for it, and the waiting Worker's release leaves a placeholder where one
    is missing (cloud-release/placeholders.py). The jobs of a VPS service and of the website still wait: their releases
    leave no placeholder.

    A Worker releases its archive (`_run`, the run holding it; one that expired stays due and is reported), and Home
    also gets `dashboard_gitlink`, the private commit its source pins (the workflow leaves Home to the private lane
    while that commit is not released). A VPS unit releases its recorded image (`<unit>_image`, attach_images) only
    while VPS_SWITCH is `true` (`vps_enabled`), and the platform unit also gets `platform_gitlink` (the private commit
    its cluster operations run from). The website has nothing to download, and the private application's `_deploy`
    starts the private lane, which releases from main's newest green commit. `infra/` is applied from that commit too,
    not from the older one that changed it last: the plan also compares every Worker's configuration of its checkout."""
    outputs: dict[str, str] = {f"{output_key(unit)}_image": "" for unit in VPS_UNITS}
    events: list[str] = []
    for unit in sorted(units):
        key, kind = output_key(unit), kind_of(unit)
        verdict = desired["convergence"].get(unit, {})
        source = verdict.get("desired")
        wanted = (
            desired["controller"] == "on"
            and verdict.get("state") in {"due", "unknown"}
            and isinstance(source, str)
            and SHA.fullmatch(source) is not None
        )
        run, go = None, False
        if wanted and kind == "vps":
            entry = desired["units"].get(unit, {})
            if entry.get("source") != source or not pinned(entry.get("image"), unit):
                events.append(f"DEPLOY_IMAGE_UNPINNED {unit} source={source[:12]}")
            elif not vps_enabled:
                events.append(f"DEPLOY_VPS_DISABLED {unit}")
            else:
                go = True
                outputs[key + "_image"] = entry["image"]
                if unit == "platform":
                    outputs["platform_gitlink"] = private_gitlink(api, repository, commit_tree(api, repository, source))
        elif wanted and kind in {"website", "private", "infra"}:
            go = True
            source = desired["green"]["source"] if kind == "infra" else source
        elif wanted:
            tree = commit_tree(api, repository, source)
            run = artifact_run(api, repository, unit, tree)
            if run is None:
                events.append(f"DEPLOY_ARTIFACT_MISSING {unit} source={source[:12]}")
            else:
                go = True
                if unit == HOME:
                    outputs[key + "_gitlink"] = private_gitlink(api, repository, tree)
        outputs[key + "_deploy"] = "true" if go else "failed" if verdict.get("state") == "failed" else "false"
        outputs[key + "_source"] = source if go else ""
        outputs[key + "_run"] = str(run) if go and run is not None else ""
        if go:
            events.append(f"DEPLOY_RELEASE {unit} source={source[:12]}" + (f" run={run}" if run is not None else ""))
    first = [
        unit
        for unit, verdict in sorted(desired["convergence"].items())
        if unit in units and kind_of(unit) == "worker" and verdict.get("observed") is None
    ]
    outputs["unreleased"] = f"|{'|'.join(first)}|" if first else ""
    outputs.setdefault(output_key(HOME) + "_gitlink", "")
    outputs.setdefault("platform_gitlink", "")
    return outputs, events


def releasing_run(outputs: Mapping[str, str], run: str) -> int | None:
    """This run's id when it releases a unit: the record names it, so the next record reads how its releases went
    (last_attempts). A run that releases nothing leaves it out and so commits nothing new."""
    if not re.fullmatch(r"[1-9][0-9]{0,19}", run):
        return None
    return int(run) if any(key.endswith("_deploy") and value == "true" for key, value in outputs.items()) else None


def summary(desired: dict, folded: int) -> str:
    states = [verdict["state"] for verdict in desired["convergence"].values()]
    counts = " ".join(f"{name}={states.count(name)}" for name in ("due", "held", "unknown", "failed"))
    return (
        f"DEPLOY_DESIRED controller={desired['controller']} green={desired['green']['source'][:12]} "
        f"folded={folded} units={len(desired['units'])} {counts}"
    )


def main(argv: list[str] | None = None, environ: dict[str, str] | None = None, download: Download | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--publish", action="store_true", help="commit desired.json to the deploy-state branch")
    parser.add_argument("--github-output", type=Path, help="write the Deploy jobs' inputs (release_plan) here")
    arguments = parser.parse_args(sys.argv[1:] if argv is None else argv)
    environ = dict(os.environ) if environ is None else environ
    repository = environ.get("GITHUB_REPOSITORY", "")
    try:
        if not re.fullmatch(r"[\w.-]+/[\w.-]+", repository):
            raise DesiredError("REPOSITORY_INVALID")
        now = datetime.now(UTC)
        known = set(state.units()) | {state.WEBSITE}
        config = load_config(CONFIG.read_text(encoding="utf-8"), known, now)
        api = Api("github", environ.get("GITHUB_TOKEN", ""))
        download = download or releases.bounded_reads(120)[1]
        desired, events, folded = record(api, repository, config, download, now)
        enabled = environ.get(VPS_SWITCH) == "true"
        outputs, planned = release_plan(api, repository, desired, known | {PRIVATE, infra_unit.UNIT}, enabled)
        releasing = releasing_run(outputs, environ.get("GITHUB_RUN_ID", ""))
        if releasing is not None:
            desired["run"] = releasing
        # The units whose last release failed and wait for their backoff: the run fails on them (deploy.yml).
        outputs["failed"] = " ".join(
            unit for unit, verdict in desired["convergence"].items() if verdict["state"] == "failed"
        )
        print(summary(desired, folded), flush=True)
        for line in [*events, *planned]:
            print(line, flush=True)
        if arguments.publish:
            source = environ.get("GITHUB_SHA", "")
            message = f"Record what production should run (main {source[:12]})\n\nDeploy-State-Source: {source}\n"
            commit = state.publish(api, repository, {FILE: state.render(desired)}, message, keep=OBSERVED_FILES)
            print("DEPLOY_DESIRED_PUBLISHED " + commit if commit else "DEPLOY_DESIRED_UNCHANGED", flush=True)
        if arguments.github_output:
            with arguments.github_output.open("a", encoding="utf-8") as handle:
                handle.writelines(f"{key}={value}\n" for key, value in sorted(outputs.items()))
    except (DesiredError, state.StateError, ReleaseError) as error:
        print("DEPLOY_DESIRED_ERROR " + str(error), flush=True)
        return 2
    except OSError:
        print("DEPLOY_DESIRED_ERROR DEPLOY_PLAN_DOWNLOAD_FAILED", flush=True)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
