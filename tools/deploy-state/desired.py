"""Desired production state: the commit each release unit should run, written to `desired.json` on `deploy-state`.

The hand-written half lives on main in config/deploy.toml: who releases (`controller`) and the holds. The other half
follows from main's green CI runs. Each green `CI and deploy` push run on main uploads its plan (`bazel-plan-<tree>`),
whose base is the previous green run's commit, so the plans chain without gaps. Replaying a plan's release selection
(tools/bazel/ci/releases.py, the same functions CI calls) names the units whose release inputs changed in that range;
each of them should now run that run's commit. Folding every green run in order gives, per unit, the newest commit
that changed it. A unit runs what it should when its receipt's commit (state.py) is that commit or a newer one.

The fold starts from what production runs (the first record, or after a gap in the chain the units the gap could have
changed: all of them), never from a guess. Output is fixed codes, counts, unit names and public commit IDs only:
`DEPLOY_DESIRED controller=… green=… folded=… due=… held=… unknown=…`, one `DEPLOY_DESIRED_DUE <unit> desired=…
observed=…` per unit that does not run what it should, `DEPLOY_DESIRED_PUBLISHED <commit>` or `DEPLOY_DESIRED_UNCHANGED`
with `--publish`, or `DEPLOY_DESIRED_ERROR <code>` (exit 2, nothing published).
"""

from __future__ import annotations

import argparse
import base64
import io
import json
import os
import re
import sys
import tomllib
import zipfile
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path

import releases
import state
from api import Api, Reader, ReleaseError

ROOT = Path(__file__).resolve().parents[2]
CONFIG = ROOT / "config" / "deploy.toml"
FILE = "desired.json"
FORMAT = "deploy-desired-v1"
CONTROLLERS = ("shadow",)
CI_WORKFLOW = "ci.yml"
GREEN_PAGE = 50  # main's newest green CI push runs read per record
FOLD_MAX = 20  # green runs folded per record; the rest wait for the next one
HOLD_HORIZON = timedelta(days=30)
WHY_MAX = 200
# The VPS images release as these receipts' units (platform's covers the Newsletter image too).
IMAGE_UNITS = {
    "newsletter": "platform",
    "platform": "platform",
    "codex-gateway": "codex-gateway",
    "kv-store": "kv-store",
}
EXTENSION_SUFFIX = "-extension"
SHA = re.compile(r"[0-9a-f]{40}")
UNIT = re.compile(r"[a-z][a-z0-9-]{0,40}")
INSTANT = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z")
# The deploy-state files the Deploy state workflow writes; a record of desired.json carries them over unchanged.
OBSERVED_FILES = frozenset({"README.md", "releases.json", "checks.json", "variables.json"})
Download = Callable[[str], bytes]
Ancestry = Callable[[str, str], bool]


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


def _hold(entry: object, known: set[str]) -> Hold:
    if not isinstance(entry, dict) or set(entry) - {"unit", "until", "why", "source"}:
        raise DesiredError("DEPLOY_HOLD_INVALID")
    unit, until, why, source = (entry.get(key) for key in ("unit", "until", "why", "source"))
    if not isinstance(unit, str) or unit not in known:
        raise DesiredError("DEPLOY_HOLD_UNIT_UNKNOWN")
    if not isinstance(until, str) or not INSTANT.fullmatch(until):
        raise DesiredError("DEPLOY_HOLD_UNTIL_INVALID")
    if not isinstance(why, str) or not why.strip() or len(why) > WHY_MAX:
        raise DesiredError("DEPLOY_HOLD_WHY_INVALID")
    if source is not None and (not isinstance(source, str) or not SHA.fullmatch(source)):
        raise DesiredError("DEPLOY_HOLD_SOURCE_INVALID")
    return Hold(unit, datetime.strptime(until, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC), why.strip(), source)


def load_config(text: str, known: set[str], now: datetime) -> Config:
    """config/deploy.toml, strictly: a hold of an unknown unit, or more than HOLD_HORIZON ahead, is an error."""
    try:
        data = tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        raise DesiredError("DEPLOY_CONFIG_INVALID") from None
    if set(data) - {"controller", "hold"} or data.get("controller") not in CONTROLLERS:
        raise DesiredError("DEPLOY_CONFIG_INVALID")
    entries = data.get("hold", [])
    if not isinstance(entries, list):
        raise DesiredError("DEPLOY_HOLD_INVALID")
    holds = tuple(_hold(entry, known) for entry in entries)
    if len({hold.unit for hold in holds}) != len(holds):
        raise DesiredError("DEPLOY_HOLD_DUPLICATE")
    if any(hold.until > now + HOLD_HORIZON for hold in holds):
        raise DesiredError("DEPLOY_HOLD_TOO_LONG")
    return Config(data["controller"], holds)


def unit_of(item: Mapping[str, str]) -> tuple[str, str]:
    """A plan release's (unit, kind): a Worker's own release unit, a VPS image's receipt unit, the website, or the
    browser extension (published, never receipted)."""
    kind, app = item["kind"], item["app"]
    if kind == "image":
        if app not in IMAGE_UNITS:
            raise DesiredError("DEPLOY_PLAN_IMAGE_UNKNOWN")
        return IMAGE_UNITS[app], "vps"
    if kind == "extension":
        return app + EXTENSION_SUFFIX, "extension"
    if kind not in {"worker", "website"}:
        raise DesiredError("DEPLOY_PLAN_KIND_UNKNOWN")
    return app, kind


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
    released = dict(unit_of(item) for item in selected)
    return released, {unit_of(item)[0] for item in checks} - set(released)


def green_runs(api: Reader, repository: str) -> list[dict]:
    """main's green CI push runs, oldest first: {id, source, tree, run}."""
    path = (
        f"/repos/{repository}/actions/workflows/{CI_WORKFLOW}/runs"
        f"?branch=main&event=push&status=success&per_page={GREEN_PAGE}"
    )
    found = []
    for run in state.read_list(api, path, "workflow_runs"):
        head = run.get("head_commit")
        source, tree = run.get("head_sha"), head.get("tree_id") if isinstance(head, dict) else None
        if (
            run.get("head_branch") == "main"
            and run.get("event") == "push"
            and run.get("conclusion") == "success"
            and type(run.get("id")) is int
            and isinstance(source, str)
            and SHA.fullmatch(source)
            and isinstance(tree, str)
            and SHA.fullmatch(tree)
        ):
            found.append({"id": run["id"], "source": source, "tree": tree, "run": run.get("html_url")})
    return sorted(found, key=lambda run: run["id"])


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
        if isinstance(found.get("source"), str) and unit != "private"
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


def judge(
    desired: dict, observed: Mapping[str, dict], holds: tuple[Hold, ...], ancestor: Ancestry, now: datetime
) -> dict:
    """Per unit: `converged` (runs its desired commit or a newer one), `due`, `held`, `unknown` (no verified receipt)
    or `untracked` (published without a receipt: the browser extension)."""
    active = {hold.unit: hold for hold in holds if hold.until > now}
    verdicts: dict[str, dict] = {}
    for unit in sorted(set(desired["units"]) | {name for name in observed if name != "private"}):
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
        elif target is None or target == running or ancestor(target, running):
            verdict = "held" if hold is not None else "converged"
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


def record(
    api: Reader, repository: str, config: Config, download: Download, now: datetime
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
    verdicts = judge(desired, observed, config.holds, ancestor, now)
    desired = {
        "format": FORMAT,
        "controller": config.controller,
        "green": desired["green"],
        "units": dict(sorted(desired["units"].items())),
        "holds": [hold.record() for hold in config.holds],
        "convergence": verdicts,
    }
    for unit, verdict in verdicts.items():
        if verdict["state"] == "due":
            events.append(
                f"DEPLOY_DESIRED_DUE {unit} desired={verdict['desired'][:12]} observed={verdict['observed'][:12]}"
            )
    events.extend("DEPLOY_HOLD_EXPIRED " + hold.unit for hold in config.holds if hold.until <= now)
    return desired, events, folded


def summary(desired: dict, folded: int) -> str:
    states = [verdict["state"] for verdict in desired["convergence"].values()]
    counts = " ".join(f"{name}={states.count(name)}" for name in ("due", "held", "unknown"))
    return (
        f"DEPLOY_DESIRED controller={desired['controller']} green={desired['green']['source'][:12]} "
        f"folded={folded} units={len(desired['units'])} {counts}"
    )


def main(argv: list[str] | None = None, environ: dict[str, str] | None = None, download: Download | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--publish", action="store_true", help="commit desired.json to the deploy-state branch")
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
        print(summary(desired, folded), flush=True)
        for line in events:
            print(line, flush=True)
        if arguments.publish:
            source = environ.get("GITHUB_SHA", "")
            message = f"Record what production should run (main {source[:12]})\n\nDeploy-State-Source: {source}\n"
            commit = state.publish(api, repository, {FILE: state.render(desired)}, message, keep=OBSERVED_FILES)
            print("DEPLOY_DESIRED_PUBLISHED " + commit if commit else "DEPLOY_DESIRED_UNCHANGED", flush=True)
    except (DesiredError, state.StateError, ReleaseError) as error:
        print("DEPLOY_DESIRED_ERROR " + str(error), flush=True)
        return 2
    except OSError:
        print("DEPLOY_DESIRED_ERROR DEPLOY_PLAN_DOWNLOAD_FAILED", flush=True)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
