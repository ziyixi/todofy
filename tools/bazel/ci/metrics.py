"""Read-only CI and deploy metrics from GitHub Actions REST data and local Git history.

Fetch main first (`git fetch origin main`), then run for example:

    python3 tools/bazel/ci/metrics.py --since 2026-11-25 --until 2026-12-03 --json

`python3 tools/bazel/ci/metrics.py durations --output tools/bazel/ci/test_durations.json` rewrites the recorded
workerd and browser test times the planner packs shards by; that file is the only thing the script writes into the
repository.
`python3 tools/bazel/ci/metrics.py reuse --runs 20` aggregates the tree reuse decisions recent main pushes logged
(REUSE_SHADOW), the minutes a full-scope reuse would have saved, and whether main and the named branch run built the
same Worker archive digests for one tree; it writes nothing.
`python3 tools/bazel/ci/metrics.py lane` reports the private lane's adoption over the last 15 days: whether new-mode
main pushes still ran a private release or private Home artifact job in CI (by pin class), the lane's releases and
Home redeploys with their reasons, its deferrals and the runs that replayed them, and the acceptance criteria for
removing CI's own private release; it writes nothing unless asked to save its snapshot.

Runs, jobs, the Changes job log, compare and tree reads come from `gh api`; file lists and gitlinks come from
read-only Git commands. Reports carry category labels, counts and public commit prefixes only (the reuse report
also names public Worker apps and run IDs, the lane report run IDs and fixed reason words): never job names, commit
titles, branch names or private revisions. A
private gitlink is kept only as a truncated hash (unsalted, so it hides nothing the public tree does not already
show) so runs can be compared. The script refuses private repositories and any cache or snapshot path inside the
repository.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import datetime as dt
import hashlib
import io
import json
import os
import re
import statistics
import subprocess
import sys
import tempfile
import time
import urllib.parse
import zipfile
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable
from pathlib import Path
from typing import TextIO

SCHEMA = 1
DEFAULT_REPO = "ziyixi/todofy"
JOB_PAGE_SIZE = 50
MAX_JOB_PAGES = 20
RUN_PAGE_SIZE = 100
RETRY_DELAYS = (2, 5)
REQUEST_TIMEOUT = 120
COMPARE_FILE_LIMIT = 300
FULL_FLEET = 13

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "tools/cloud-config"))
from cloud_profile import vps_services  # noqa: E402

# The VPS services' image and deploy jobs, under their names since 2026-12-22 and the ones older runs have.
VPS_NAMES = "|".join(["Newsletter", "Platform", "Codex gateway", "KV store", "kv-store", *vps_services(ROOT)])
IMAGE_JOB = re.compile(rf"^(Newsletter image publish|({VPS_NAMES}) image)$")

# Ordered: the first matching rule names a job's category. Skipped matrices keep their template names.
JOB_RULES = [
    (re.compile(pattern), category)
    for pattern, category in (
        (r"^Changes$", "plan"),
        (r"^Bazel \(", "public-check"),
        (r"^Build artifact \(", "artifact"),
        (r"^Build Home artifact for private publication$", "artifact"),
        (r"^Prepare private verification$", "private-check"),
        (r"^Private Bazel( / .*)?$", "private-check"),
        # The order run: a pin's private check with the merge base's public files, on branch pushes only.
        (r"^Private order( / .*)?$", "private-check"),
        # The clean VPS drill of a branch that changes a VPS service, and its second try on fresh machines.
        (r"^Clean VPS drill(, second try)?( / .*)?$", "vps-drill"),
        # The new account drill's quick form, for a branch that changes what a rebuild on another account reads.
        (r"^New account drill( / .*)?$", "account-drill"),
        (r"^Private deploy( / .*)?$", "private-release"),
        # The private lane's echo-only markers: the run left its private release (until the lane became the only
        # path), or Home's deploy, to the Private lane, or Deploy started the lane. They release nothing themselves.
        (
            r"^(Private release in the private lane|Defer Home to the private lane|Start the private lane)$",
            "private-lane",
        ),
        (
            (
                r"^(Observer workload access( / .*)?|Data-plane tunnel secret sync( / .*)?"
                rf"|Newsletter image publish|({VPS_NAMES}) (image|deploy)|VPS bootstrap bundle)$"
            ),
            "vps",
        ),
        (r"^Recall extension release$", "extension"),
        (r"^Website deploy$", "website"),
        # A changed shared recipe's check_only preflight of one Worker: it reads, and deploys nothing.
        (r"^Recipe check \(.+\)( / .+ (production release|receipt only))?$", "recipe-check"),
        # Deploy's apply of infra/ and the comparison it starts after one that changed something.
        (r"^(infra deploy|Compare the infrastructure again)$", "infra"),
        (r"^.+ deploy( / .+ (production release|receipt only))?$", "worker-release"),
        (r"^CI gate$", "gate"),
        # A branch push's first job: it force-cancels the branch's older runs and checks nothing.
        (r"^Cancel superseded runs$", "supersede"),
    )
]
PRIVATE_CATEGORIES = frozenset({"private-check", "private-release", "private-lane"})
# Failed step names are reported only for these public categories.
PUBLIC_STEP_CATEGORIES = frozenset(
    {
        "plan",
        "public-check",
        "artifact",
        "vps-drill",
        "account-drill",
        "recipe-check",
        "worker-release",
        "infra",
        "extension",
        "website",
        "gate",
    }
)
GATE = "CI gate"
CHANGES = "Changes"
HOME_RELEASE = "Dashboard deploy / dashboard production release"
HOME_ARTIFACT = "Build Home artifact for private publication"
PRIVATE_PLAN = "Private Bazel / Plan and check private targets"
PRIVATE_AGGREGATE = "Private Bazel / Build and test pinned private sources"
PRIVATE_SHARD = "Private Bazel / Test private targets shard "
PRIVATE_TEST_STEP = "Build and test private targets"
VERIFIED_SKIP_STEP = "Check the compiled ops policy with Home's parser and registry"
VERIFIED_SKIP_STEPS = frozenset({VERIFIED_SKIP_STEP, "Check the private Workers' bindings of Home"})
AGGREGATORS = frozenset({GATE, PRIVATE_AGGREGATE})
EXTENSION_JOB = "Recall extension release"
# A deploy job's release only: a recipe check calls the same recipe ("Recipe check (app) / app production release").
WORKER_RELEASE_JOB = re.compile(r"^.+ deploy / [a-z][a-z-]* production release$")
RELEASE_STEP = "Deploy each Worker and read it back"
# Until 2026-12-22 each application's release was a step of its own ("Release <app>"); the report still reads those.
OWN_RELEASE_STEP = re.compile(r"^Release [a-z][a-z-]*$")
FAILED = frozenset({"failure", "timed_out"})
NOT_RUN = frozenset({None, "", "skipped"})
PIN_CLASSES = ("pin-only", "pin+md", "pin+code", "no-pin")
PIN_RUNS = frozenset({"pin-only", "pin+md", "pin+code"})
PURE_PIN = frozenset({"pin-only", "pin+md"})
REUSE_VALUES = r"sha|tree|none|partial|full"
RUN_URL = r"https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/actions/runs/[0-9]+"
# Only these Changes outputs are read; any other log line (artifact_matrix JSON, commands, errors) is ignored.
# `releases.py baseline` emits reuse_scope, reuse_run_id and reuse_run_url (none and empty in sha mode, the rollback);
# reuse_basis and reused_run_id stay reserved.
# recipe_check_matrix is the one JSON value read, and only as a list of Worker app names.
RECIPE_CHECK_MATRIX = (
    r'(?<=recipe_check_matrix=)\{"include":\[(?:\{"app":"[a-z][a-z0-9-]*"\}(?:,\{"app":"[a-z][a-z0-9-]*"\})*)?\]\}'
)
LOG_OUTPUT = re.compile(
    r"^\S+ (base|tree|proto_breaking|private_verified|artifacts_reused|has_artifacts|artifact_run_id"
    r"|reused_run_id|reuse_run_id|reuse_run_url|[a-z_]+_deploy|recall_extension_publish"
    r"|reuse_basis|reuse_scope|recipe_check|recipe_check_matrix|release_all)"
    r"=([0-9a-f]{40}|[0-9]+|true|false|" + REUSE_VALUES + "|" + RUN_URL + r"|" + RECIPE_CHECK_MATRIX + r"|)$"
)
REUSE_KEYS = ("reuse_basis", "reuse_scope")
HEX40 = re.compile(r"^[0-9a-f]{40}$")
# Workerd and browser test durations: Bazel's summary line per passed test in the public shard logs (and in the
# single browser group's logs from before it was sharded). Most main runs reuse their branch's tests and have no such
# log: 40 runs held 66 of the 94 tests that 200 held (2026-12-24).
DURATION_RUNS = 200
DURATION_JOB = re.compile(r"^Bazel \((?:workerd-\d+|browser(?:-\d+)?)\)$")
PASSED_LINE = re.compile(r"^\s*(//\S+)\s+(?:\(cached\) )?PASSED in ([0-9.]+)s$")
LOG_TIME = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ")
# The private sources are ignored by the public graph (.bazelignore), so no public label lives under //private.
PUBLIC_LABEL = re.compile(r"^//(?!private(?:[/:]|$))[A-Za-z0-9_.+/-]*:[A-Za-z0-9_.+=,~/-]+$")
READ_ONLY_GIT = frozenset({"cat-file", "diff", "ls-tree", "merge-base", "rev-list", "rev-parse"})


class Refused(Exception):
    """Usage the script declines: private repository, in-repository output, bad window."""


class DataError(RuntimeError):
    """A data source returned something the metrics cannot use."""


class GitHubError(DataError):
    def __init__(self, status: int | None):
        super().__init__(f"GitHub API request failed (HTTP {status or 'unavailable'})")
        self.status = status


# Pure helpers -------------------------------------------------------------------------------------------


def classify_job(name: str) -> str:
    for pattern, category in JOB_RULES:
        if pattern.match(name):
            return category
    return "other"


def parse_outputs(text: str) -> dict[str, str]:
    values = {}
    for line in text.splitlines():
        match = LOG_OUTPUT.match(line.strip().lstrip("﻿"))
        if match:
            values[match.group(1)] = match.group(2)
    return values


def pin_class(files: Iterable[str] | None) -> str | None:
    """Pin runs move the private gitlink; pin+md also edits Markdown only; pin+code edits anything else."""
    if files is None:
        return None
    names = set(files)
    if "private" not in names:
        return "no-pin"
    rest = names - {"private"}
    if not rest:
        return "pin-only"
    if all(name.endswith(".md") for name in rest):
        return "pin+md"
    return "pin+code"


def selected_apps(outputs: dict[str, str]) -> list[str]:
    apps = sorted(
        key.removesuffix("_deploy").replace("_", "-")
        for key, value in outputs.items()
        if key.endswith("_deploy") and value == "true"
    )
    if outputs.get("recall_extension_publish") == "true":
        apps.append("recall")
    return apps


def percentile(values: Iterable[float], fraction: float) -> float | None:
    """Linear interpolation between closest ranks."""
    ordered = sorted(values)
    if not ordered:
        return None
    position = (len(ordered) - 1) * fraction
    lower = int(position)
    upper = min(lower + 1, len(ordered) - 1)
    return ordered[lower] + (ordered[upper] - ordered[lower]) * (position - lower)


def timestamp(value: str) -> dt.datetime:
    return dt.datetime.fromisoformat(value)


def minutes(start: str | None, end: str | None) -> float:
    if not start or not end:
        return 0.0
    return max(0.0, (timestamp(end) - timestamp(start)).total_seconds() / 60)


def wall(run: dict) -> float:
    return minutes(run.get("run_started_at"), run.get("updated_at"))


def job_minutes(job: dict) -> float:
    if job.get("conclusion") in NOT_RUN:
        return 0.0
    return minutes(job.get("started_at"), job.get("completed_at"))


def executed(jobs: Iterable[dict]) -> list[dict]:
    """Jobs that ran, once each: a re-run of failed jobs repeats the passed ones with their original times."""
    seen = set()
    result = []
    for job in sorted(jobs, key=lambda item: item.get("run_attempt", 1)):
        if job.get("conclusion") in NOT_RUN or not job.get("started_at"):
            continue
        key = (job["name"], job.get("started_at"), job.get("completed_at"))
        if key not in seen:
            seen.add(key)
            result.append(job)
    return result


def is_release_step(name: str) -> bool:
    return name == RELEASE_STEP or OWN_RELEASE_STEP.match(name) is not None


def uploaded(job: dict) -> bool:
    """Whether a release job deployed: one whose source production already ran skips the step."""
    return any(is_release_step(step["name"]) and step.get("conclusion") == "success" for step in job.get("steps", []))


def final_attempt(run: dict) -> list[dict]:
    return [job for job in run.get("jobs") or [] if job.get("run_attempt", 1) == run["run_attempt"]]


def gitlink_token(sha: str | None) -> str | None:
    if not sha:
        return None
    return hashlib.sha256(("gitlink:" + sha).encode()).hexdigest()[:16]


def sanitize_run(raw: dict) -> dict:
    """Keep only what the metrics use: no title, commit message, actor or branch name."""
    return {
        "id": int(raw["id"]),
        "head_sha": raw["head_sha"],
        "lane": "main" if raw.get("head_branch") == "main" else "branch",
        "event": raw.get("event"),
        "status": raw.get("status"),
        "conclusion": raw.get("conclusion"),
        "run_attempt": int(raw.get("run_attempt") or 1),
        "created_at": raw.get("created_at"),
        "run_started_at": raw.get("run_started_at"),
        "updated_at": raw.get("updated_at"),
        "tree_id": (raw.get("head_commit") or {}).get("tree_id"),
    }


def kept_steps(name: str, category: str, steps: list[dict] | None) -> list[dict]:
    kept = []
    for step in steps or []:
        label = step.get("name", "")
        conclusion = step.get("conclusion")
        if (
            (category == "worker-release" and is_release_step(label))
            or (name == PRIVATE_PLAN and (label in VERIFIED_SKIP_STEPS or label == PRIVATE_TEST_STEP))
            or (category in PUBLIC_STEP_CATEGORIES and conclusion in FAILED)
        ):
            kept.append({"name": label, "conclusion": conclusion})
    return kept


def sanitize_job(raw: dict) -> dict:
    name = raw.get("name", "")
    return {
        "name": name,
        "run_attempt": int(raw.get("run_attempt") or 1),
        "status": raw.get("status"),
        "conclusion": raw.get("conclusion"),
        "started_at": raw.get("started_at"),
        "completed_at": raw.get("completed_at"),
        "steps": kept_steps(name, classify_job(name), raw.get("steps")),
    }


def plan_selection(plan: dict) -> dict[str, str]:
    """Changes-style outputs from a plan artifact, after the additions releases.py select makes to a push's releases:
    each affected recipe's canary and every Worker under Release-All. A plan from before recipes has neither key."""
    base = plan.get("base") or ""
    values = {"base": base if HEX40.match(base) else ""}
    selected = {(item["kind"], item["app"]) for item in plan.get("releases", [])}
    selected |= {(recipe["kind"], recipe["canary"]) for recipe in plan.get("recipes", [])}
    if plan.get("release_all") is True:
        catalog = plan.get("release_catalog", [])
        selected |= {(item["kind"], item["app"]) for item in catalog if item["kind"] == "worker"}
    for kind, app in sorted(selected):
        if kind == "extension":
            values["recall_extension_publish"] = "true"
        else:
            values[app.replace("-", "_") + "_deploy"] = "true"
    return values


def plan_artifact_names(run: dict) -> list[str]:
    """Plans are uploaded per commit today; tree-keyed reuse may name them per tree."""
    names = [f"bazel-plan-{run['head_sha']}"]
    if run.get("tree_id"):
        names.append(f"bazel-plan-{run['tree_id']}")
    return names


# Metrics over a snapshot -------------------------------------------------------------------------------


def share(part: float, whole: float) -> float | None:
    return round(part / whole, 4) if whole else None


def summary(values: list[float]) -> dict:
    return {
        "n": len(values),
        "p50": rounded(percentile(values, 0.5)),
        "p90": rounded(percentile(values, 0.9)),
    }


def rounded(value: float | None, digits: int = 2) -> float | None:
    return None if value is None else round(value, digits)


def outputs_of(run: dict) -> dict[str, str]:
    return run.get("outputs") or {}


def private_verified(run: dict) -> bool | None:
    outputs = outputs_of(run)
    if "private_verified" in outputs:
        return outputs["private_verified"] == "true"
    for job in final_attempt(run):
        if job["name"] == PRIVATE_PLAN and job.get("conclusion") == "success":
            return any(
                step["name"] == VERIFIED_SKIP_STEP and step.get("conclusion") == "skipped"
                for step in job.get("steps", [])
            )
    return None


def reuse_rows(main: list[dict], green: list[dict]) -> list[dict]:
    rows = []
    for run in main:
        earlier = [item for item in green if item["created_at"] < run["created_at"]]
        trees = [item for item in earlier if run.get("tree_id") and item.get("tree_id") == run["tree_id"]]
        outputs = outputs_of(run)
        base = outputs.get("base")
        rows.append(
            {
                "run": run,
                "sha": any(item["head_sha"] == run["head_sha"] for item in earlier),
                "tree": bool(trees),
                "tree_base": bool(base) and any(outputs_of(item).get("base") == base for item in trees),
                "artifacts": outputs["artifacts_reused"] == "true" if "artifacts_reused" in outputs else None,
                "private": private_verified(run),
                "tree_reused": any(outputs.get(key) in {"tree", "partial", "full"} for key in REUSE_KEYS),
            }
        )
    return rows


def compute_reuse(rows: list[dict]) -> dict:
    sha = [wall(row["run"]) for row in rows if row["sha"]]
    other = [wall(row["run"]) for row in rows if not row["sha"]]
    return {
        "main_runs": len(rows),
        "sha_eligible": sum(row["sha"] for row in rows),
        "tree_eligible": sum(row["tree"] for row in rows),
        "tree_base_eligible": sum(row["tree_base"] for row in rows),
        "actual": {
            "artifacts_reused": sum(row["artifacts"] is True for row in rows),
            "private_verified": sum(row["private"] is True for row in rows),
            "tree_reused": sum(row["tree_reused"] for row in rows),
            "known_artifacts": sum(row["artifacts"] is not None for row in rows),
            "known_private": sum(row["private"] is not None for row in rows),
        },
        "wall_p50_sha_eligible": rounded(percentile(sha, 0.5)),
        "wall_p50_other": rounded(percentile(other, 0.5)),
    }


def compute_runner_minutes(runs: list[dict]) -> dict:
    total = 0.0
    by_category: defaultdict[str, float] = defaultdict(float)
    by_class: defaultdict[str, float] = defaultdict(float)
    runs_by_class: Counter[str] = Counter()
    wall_by_class: defaultdict[str, float] = defaultdict(float)
    for run in runs:
        spent = 0.0
        for job in executed(run.get("jobs") or []):
            used = job_minutes(job)
            by_category[classify_job(job["name"])] += used
            spent += used
        total += spent
        label = pin_class(run.get("files")) or "unknown"
        by_class[label] += spent
        runs_by_class[label] += 1
        wall_by_class[label] += wall(run)
    walls = sum(wall_by_class.values())
    return {
        "total": round(total, 1),
        "by_pin_class": {
            label: round(by_class[label], 1) for label in (*PIN_CLASSES, "unknown") if runs_by_class[label]
        },
        "runs_by_pin_class": {
            label: runs_by_class[label] for label in (*PIN_CLASSES, "unknown") if runs_by_class[label]
        },
        "pin_share": share(sum(by_class[label] for label in PIN_RUNS), total),
        "pure_pin": {
            "runs": sum(runs_by_class[label] for label in PURE_PIN),
            "runner_share": share(sum(by_class[label] for label in PURE_PIN), total),
            "wall_share": share(sum(wall_by_class[label] for label in PURE_PIN), walls),
        },
        "by_category": {label: round(value, 1) for label, value in sorted(by_category.items())},
        "private_share": share(sum(by_category[label] for label in PRIVATE_CATEGORIES), total),
    }


def compute_releases(main: list[dict]) -> dict:
    total = foreign = 0
    by_app: dict[str, list[int]] = defaultdict(lambda: [0, 0])
    release_jobs = uploads = images = extensions = 0
    for run in main:
        outputs = outputs_of(run)
        tops = run.get("release_tops")
        if outputs and tops is not None:
            for app in selected_apps(outputs):
                total += 1
                by_app[app][0] += 1
                if app not in tops:
                    foreign += 1
                    by_app[app][1] += 1
        for job in executed(run.get("jobs") or []):
            if WORKER_RELEASE_JOB.match(job["name"]):
                release_jobs += 1
                uploads += uploaded(job)
            images += IMAGE_JOB.match(job["name"]) is not None
            extensions += job["name"] == EXTENSION_JOB
    return {
        "app_releases": total,
        "without_app_change": foreign,
        "share": share(foreign, total),
        "by_app": {
            app: {"releases": value[0], "without_app_change": value[1]} for app, value in sorted(by_app.items())
        },
        "worker_release_jobs": release_jobs,
        "worker_uploads": uploads,
        "image_jobs": images,
        "extension_jobs": extensions,
    }


def compute_home(main: list[dict], dashboard_commits: int | None) -> dict:
    jobs = succeeded = uploads = own = private = 0
    for run in main:
        ran = executed(run.get("jobs") or [])
        home = [job for job in ran if job["name"] == HOME_RELEASE]
        if not home:
            continue
        succeeded += any(job["conclusion"] == "success" for job in home)
        outputs = outputs_of(run)
        if outputs:
            triggered_privately = outputs.get("dashboard_deploy") != "true"
        else:
            triggered_privately = any(job["name"] == HOME_ARTIFACT for job in ran)
        for job in home:
            jobs += 1
            uploads += uploaded(job)
            private += triggered_privately
            own += not triggered_privately
    return {
        "release_jobs": jobs,
        "runs_succeeded": succeeded,
        "uploads": uploads,
        "own": own,
        "private_triggered": private,
        "dashboard_commits": dashboard_commits,
    }


def compute_failures(main: list[dict]) -> dict:
    failed = [run for run in main if run["conclusion"] == "failure"]
    categories: Counter = Counter()
    steps: Counter = Counter()
    for run in failed:
        jobs = [job for job in final_attempt(run) if job.get("conclusion") in FAILED]
        primary = [job for job in jobs if job["name"] not in AGGREGATORS] or jobs
        labels = {classify_job(job["name"]) for job in primary} or {"unknown"}
        categories.update(labels)
        for job in primary:
            if classify_job(job["name"]) in PUBLIC_STEP_CATEGORIES:
                steps.update({step["name"] for step in job.get("steps", []) if step.get("conclusion") in FAILED})
    return {
        "runs": len(failed),
        "by_category": dict(sorted(categories.items())),
        "public_failed_steps": dict(sorted(steps.items())),
    }


def compute_reruns(runs: list[dict]) -> dict:
    rerun = [run for run in runs if run["run_attempt"] > 1]
    main = [run for run in rerun if run["lane"] == "main"]
    return {
        "runs": len(rerun),
        "recovered": sum(run["conclusion"] == "success" for run in rerun),
        "main_runs": len(main),
        "main_recovered": sum(run["conclusion"] == "success" for run in main),
    }


def private_tests(run: dict) -> list[dict]:
    tests = []
    for job in executed(run.get("jobs") or []):
        single = job["name"] == PRIVATE_PLAN and any(
            step["name"] == PRIVATE_TEST_STEP and step.get("conclusion") not in NOT_RUN for step in job.get("steps", [])
        )
        if single or job["name"].startswith(PRIVATE_SHARD):
            tests.append(job)
    return tests


def compute_private_retests(main: list[dict], branches: list[dict]) -> dict:
    passed = [
        run
        for run in branches
        if run.get("gitlink")
        and any(job["name"] == PRIVATE_AGGREGATE and job["conclusion"] == "success" for job in run.get("jobs") or [])
    ]
    moved = tested = sharded = retested = 0
    spent = 0.0
    for run in main:
        # A first parent the clone did not have is a coverage gap (`main_gitlinks`), not a move.
        if not run.get("gitlinks_read") or not run.get("gitlink") or run["gitlink"] == run.get("parent_gitlink"):
            continue
        moved += 1
        tests = private_tests(run)
        if not tests:
            continue
        tested += 1
        sharded += any(job["name"].startswith(PRIVATE_SHARD) for job in tests)
        if any(item["gitlink"] == run["gitlink"] and item["created_at"] < run["created_at"] for item in passed):
            retested += 1
            spent += sum(job_minutes(job) for job in tests)
    return {
        "main_moved": moved,
        "tested": tested,
        "sharded": sharded,
        "already_passed_on_branch": retested,
        "runner_minutes": round(spent, 1),
    }


def compute_post_gate(main: list[dict]) -> dict:
    full: list[float] = []
    narrow: list[float] = []
    for run in main:
        jobs = [job for job in final_attempt(run) if job.get("conclusion") not in NOT_RUN and job.get("completed_at")]
        gates = [job for job in jobs if job["name"] == GATE]
        if not gates:
            continue
        end = max(timestamp(job["completed_at"]) for job in jobs)
        after = max(0.0, (end - timestamp(gates[-1]["completed_at"])).total_seconds() / 60)
        workers = {
            job["name"].split(" / ")[0]
            for job in jobs
            if WORKER_RELEASE_JOB.match(job["name"]) and job["name"] != HOME_RELEASE
        }
        (full if len(workers) >= FULL_FLEET else narrow).append(after)
    return {
        "full_fleet": {"n": len(full), "p50": rounded(percentile(full, 0.5))},
        "narrow": {"n": len(narrow), "p50": rounded(percentile(narrow, 0.5))},
    }


def lanes(snapshot: dict) -> tuple[list[dict], list[dict], list[dict], list[dict]]:
    runs = [run for run in snapshot["runs"] if run.get("status") == "completed"]
    main = [run for run in runs if run["lane"] == "main" and run["event"] == "push"]
    branches = [run for run in runs if run["lane"] == "branch" and run["event"] == "push"]
    green = [run for run in branches if run["conclusion"] == "success"]
    return runs, main, branches, green


def compute(snapshot: dict) -> dict:
    if snapshot.get("schema") != SCHEMA:
        raise DataError("Unsupported snapshot schema")
    runs, main, branches, green = lanes(snapshot)
    successful = [wall(run) for run in main if run["conclusion"] == "success"]
    return {
        "schema": SCHEMA,
        "repo": snapshot["repo"],
        "workflow": snapshot["workflow"],
        "window": snapshot["window"],
        "coverage": {
            "runs": len(snapshot["runs"]),
            "completed": len(runs),
            "main": len(main),
            "branch": len(branches),
            "other_events": len(runs) - len(main) - len(branches),
            "jobs": sum(bool(run.get("jobs")) for run in runs),
            "logs": sum(run.get("outputs_source") == "log" for run in runs),
            "main_logs": sum(run.get("outputs_source") == "log" for run in main),
            "main_plans": sum(run.get("outputs_source") == "plan" for run in main),
            "files": sum(run.get("files") is not None for run in runs),
            "truncated": sum(bool(run.get("files_truncated")) for run in runs),
            "release_bases": sum(run.get("release_tops") is not None for run in main),
            "main_gitlinks": sum(bool(run.get("gitlinks_read")) for run in main),
        },
        "main_wall": {**summary([wall(run) for run in main]), "success": summary(successful)},
        "reuse": compute_reuse(reuse_rows(main, green)),
        "runner_minutes": compute_runner_minutes(runs),
        "releases_without_app_change": compute_releases(main),
        "home": compute_home(main, snapshot.get("dashboard_commits")),
        "main_failures": compute_failures(main),
        "reruns": compute_reruns(runs),
        "private_retests": compute_private_retests(main, branches),
        "post_gate": compute_post_gate(main),
    }


def details(snapshot: dict) -> list[dict]:
    """Per-run rows with public identifiers only."""
    runs, main, _, green = lanes(snapshot)
    reuse = {row["run"]["id"]: row for row in reuse_rows(main, green)}
    rows = []
    for run in runs:
        row = reuse.get(run["id"], {})
        rows.append(
            {
                "id": run["id"],
                "sha": run["head_sha"][:8],
                "lane": run["lane"],
                "event": run["event"],
                "conclusion": run["conclusion"],
                "attempt": run["run_attempt"],
                "pin": pin_class(run.get("files")) or "unknown",
                "wall": round(wall(run), 1),
                "runner_min": round(sum(job_minutes(job) for job in executed(run.get("jobs") or [])), 1),
                "sha_eligible": row.get("sha"),
                "tree_eligible": row.get("tree"),
                "tree_base_eligible": row.get("tree_base"),
                "artifacts_reused": row.get("artifacts"),
                "private_verified": row.get("private"),
            }
        )
    return rows


HEADLINES = (
    ("main p50 min", ("main_wall", "p50")),
    ("main p90 min", ("main_wall", "p90")),
    ("sha-eligible", ("reuse", "sha_eligible")),
    ("tree-eligible", ("reuse", "tree_eligible")),
    ("tree+base-eligible", ("reuse", "tree_base_eligible")),
    ("runner min", ("runner_minutes", "total")),
    ("pin-run share", ("runner_minutes", "pin_share")),
    ("private-job share", ("runner_minutes", "private_share")),
    ("releases without app change", ("releases_without_app_change", "share")),
    ("Home release jobs", ("home", "release_jobs")),
    ("main failures", ("main_failures", "runs")),
)


def headline(report: dict, keys: tuple[str, str]) -> object:
    value: object = report
    for key in keys:
        value = value.get(key) if isinstance(value, dict) else None
    return value


def compare_reports(previous: dict, current: dict) -> dict:
    result = {}
    for label, keys in HEADLINES:
        before, after = headline(previous, keys), headline(current, keys)
        delta = (
            round(after - before, 4) if isinstance(before, (int, float)) and isinstance(after, (int, float)) else None
        )
        result[label] = {"before": before, "after": after, "delta": delta}
    return result


def percent(part: float | None, whole: float | None = None) -> str:
    if whole is not None:
        part = part / whole if whole and part is not None else None
    return "n/a" if part is None else f"{part * 100:.1f}%"


def number(value: float | None) -> str:
    return "n/a" if value is None else f"{value:g}"


def render_text(report: dict, compared: dict | None = None) -> str:
    coverage = report["coverage"]
    wall_ = report["main_wall"]
    reuse = report["reuse"]
    minutes_ = report["runner_minutes"]
    releases = report["releases_without_app_change"]
    home = report["home"]
    failures = report["main_failures"]
    reruns = report["reruns"]
    retests = report["private_retests"]
    post = report["post_gate"]
    actual = reuse["actual"]
    window = report["window"]
    classes = ", ".join(f"{label} {count} runs" for label, count in minutes_["runs_by_pin_class"].items())
    categories = ", ".join(f"{label} {count}" for label, count in failures["by_category"].items())
    steps = ", ".join(f"{label} {count}" for label, count in failures["public_failed_steps"].items())
    lines = [
        (
            f"{report['repo']} {report['workflow']} {window['since']}..{window['until']}: runs {coverage['completed']}"
            f" completed of {coverage['runs']} (main push {coverage['main']}, branch push {coverage['branch']},"
            f" other {coverage['other_events']}); coverage: jobs {coverage['jobs']}, plan logs {coverage['logs']}"
            f" (main {coverage['main_logs']}, plan artifacts {coverage['main_plans']}), files {coverage['files']},"
            f" truncated {coverage['truncated']}, release bases {coverage['release_bases']},"
            f" main gitlinks {coverage['main_gitlinks']}"
        ),
        (
            f"main wall: n {wall_['n']}, p50 {number(wall_['p50'])} min, p90 {number(wall_['p90'])} min"
            f" (successful n {wall_['success']['n']}, p50 {number(wall_['success']['p50'])},"
            f" p90 {number(wall_['success']['p90'])})"
        ),
        (
            f"reuse eligibility of main runs: same SHA {reuse['sha_eligible']}/{reuse['main_runs']}"
            f" ({percent(reuse['sha_eligible'], reuse['main_runs'])}),"
            f" same tree {reuse['tree_eligible']}/{reuse['main_runs']}"
            f" ({percent(reuse['tree_eligible'], reuse['main_runs'])}), same tree and base"
            f" {reuse['tree_base_eligible']}/{reuse['main_runs']}; actual: artifacts {actual['artifacts_reused']}"
            f"/{actual['known_artifacts']}, private check {actual['private_verified']}/{actual['known_private']},"
            f" tree {actual['tree_reused']}; wall p50 same-SHA {number(reuse['wall_p50_sha_eligible'])} vs other"
            f" {number(reuse['wall_p50_other'])} min"
        ),
        (
            f"runner minutes: {number(minutes_['total'])}; pin runs {percent(minutes_['pin_share'])}"
            f" ({classes});"
            f" pure pin {minutes_['pure_pin']['runs']} runs, {percent(minutes_['pure_pin']['runner_share'])} of runner"
            f" minutes, {percent(minutes_['pure_pin']['wall_share'])} of wall;"
            f" private jobs {percent(minutes_['private_share'])}"
        ),
        (
            f"app releases without an app change: {releases['without_app_change']}/{releases['app_releases']}"
            f" ({percent(releases['share'])}); Worker release jobs {releases['worker_release_jobs']},"
            f" uploads {releases['worker_uploads']}; image jobs {releases['image_jobs']}, extension jobs"
            f" {releases['extension_jobs']}"
        ),
        (
            f"Home: release jobs {home['release_jobs']} (runs succeeded {home['runs_succeeded']},"
            f" uploads {home['uploads']});"
            f" own {home['own']}, private-triggered {home['private_triggered']}; first-parent dashboard/ commits"
            f" {number(home['dashboard_commits'])}"
        ),
        (
            f"main failures: {failures['runs']}"
            + (f" ({categories})" if categories else "")
            + (f"; public failed steps: {steps}" if steps else "")
        ),
        (
            f"reruns: {reruns['recovered']}/{reruns['runs']} recovered"
            f" (main {reruns['main_recovered']}/{reruns['main_runs']})"
        ),
        (
            f"private re-tests: {retests['tested']} of {retests['main_moved']} main gitlink moves ran private tests"
            f" ({retests['sharded']} sharded); {retests['already_passed_on_branch']} re-tested a revision"
            " already passed"
            f" on a branch ({number(retests['runner_minutes'])} runner min)"
        ),
        (
            f"after the gate: p50 {number(post['full_fleet']['p50'])} min with {FULL_FLEET}+ Worker releases"
            f" (n {post['full_fleet']['n']}), {number(post['narrow']['p50'])} min otherwise (n {post['narrow']['n']})"
        ),
    ]
    if compared:
        lines.append(
            "compared: "
            + "; ".join(
                f"{label} {number(value['before'])} -> {number(value['after'])}" for label, value in compared.items()
            )
        )
    return "\n".join(lines) + "\n"


def render_details(rows: list[dict]) -> str:
    columns = list(rows[0]) if rows else []
    lines = ["\t".join(columns)]
    lines += ["\t".join("" if row[column] is None else str(row[column]) for column in columns) for row in rows]
    return "\n".join(lines) + "\n"


# Collection (network and Git, read-only) --------------------------------------------------------------


def http_status(stderr: bytes | str) -> int | None:
    text = stderr.decode("utf-8", "replace") if isinstance(stderr, bytes) else stderr
    match = re.search(r"\(HTTP (\d{3})\)", text)
    return int(match.group(1)) if match else None


class GitHub:
    """`gh api` reads with a bounded retry on server errors and lost connections; 4xx is never retried."""

    def __init__(self, runner: Callable = subprocess.run, sleep: Callable[[float], None] = time.sleep):
        self.runner = runner
        self.sleep = sleep

    def request(self, path: str) -> bytes:
        for delay in (*RETRY_DELAYS, None):
            try:
                result = self.runner(
                    ["gh", "api", "-H", "Accept: application/vnd.github+json", path],
                    capture_output=True,
                    check=False,
                    timeout=REQUEST_TIMEOUT,
                )
            except subprocess.TimeoutExpired:
                status = None
            else:
                if result.returncode == 0:
                    return result.stdout
                status = http_status(result.stderr)
            if delay is None or (status is not None and status < 500):
                raise GitHubError(status)
            self.sleep(delay)
        raise AssertionError("unreachable")

    def json(self, path: str) -> dict:
        try:
            return json.loads(self.request(path))
        except json.JSONDecodeError as error:
            raise DataError("GitHub API returned invalid JSON") from error

    def text(self, path: str) -> str | None:
        """Expired or deleted logs are a coverage gap, not an error."""
        try:
            return self.request(path).decode("utf-8", "replace")
        except GitHubError as error:
            if error.status in (404, 410):
                return None
            raise

    def binary(self, path: str) -> bytes:
        return self.request(path)


class Git:
    """Read-only Git queries against a local clone; never fetches."""

    def __init__(self, directory: Path, runner: Callable = subprocess.run):
        self.directory = Path(directory)
        self.runner = runner

    def run(self, *args: str) -> subprocess.CompletedProcess:
        if args[0] not in READ_ONLY_GIT:
            raise ValueError("metrics.py only runs read-only Git commands")
        return self.runner(
            ["git", "-C", str(self.directory), *args],
            capture_output=True,
            text=True,
            check=False,
            env={**os.environ, "GIT_OPTIONAL_LOCKS": "0"},
        )

    def has(self, revision: str) -> bool:
        return self.run("cat-file", "-e", revision + "^{commit}").returncode == 0

    def changed(self, base: str, head: str) -> list[str] | None:
        result = self.run("diff", "--name-only", "--no-renames", base, head, "--")
        return sorted(set(result.stdout.split("\n")) - {""}) if result.returncode == 0 else None

    def first_parent_changed(self, sha: str) -> list[str] | None:
        if not self.has(sha) or not self.has(sha + "^1"):
            return None
        return self.changed(sha + "^1", sha)

    def gitlink(self, revision: str) -> str | None:
        result = self.run("ls-tree", revision, "private")
        match = re.match(r"^160000 commit ([0-9a-f]{40})\tprivate$", result.stdout.strip())
        return match.group(1) if result.returncode == 0 and match else None

    def merging_parent(self, sha: str, ref: str) -> str | None:
        """First parent of the main commit that merged an already-merged branch head."""
        result = self.run("rev-list", "--first-parent", "--ancestry-path", "--reverse", f"{sha}..{ref}")
        merge = result.stdout.split("\n", 1)[0].strip() if result.returncode == 0 else ""
        if not merge:
            return None
        parent = self.run("rev-parse", "--verify", "--quiet", merge + "^1")
        return parent.stdout.strip() or None

    def first_parent_count(self, path: str, since: str, until: str, ref: str) -> int | None:
        result = self.run(
            "rev-list", "--count", "--first-parent", f"--since={since}", f"--until={until}", ref, "--", path
        )
        return int(result.stdout.strip()) if result.returncode == 0 and result.stdout.strip().isdigit() else None


def assert_public(github: GitHub, repo: str) -> None:
    if github.json(f"repos/{repo}").get("private") is not False:
        raise Refused("metrics.py reads public repositories only")


def list_runs(github: GitHub, repo: str, workflow: str, since: str, until: str) -> list[dict]:
    """All runs created in the window; the API caps one search at 1,000 results, so split by day."""
    runs: list[dict] = []
    page = 1
    while True:
        query = urllib.parse.urlencode(
            {"created": f"{since}..{until}", "per_page": RUN_PAGE_SIZE, "page": page}, safe=":."
        )
        data = github.json(f"repos/{repo}/actions/workflows/{workflow}/runs?{query}")
        total = int(data.get("total_count", 0))
        if total > 1000 and page == 1:
            start, end = timestamp(since), timestamp(until)
            if end - start <= dt.timedelta(days=1):
                raise DataError("More than 1,000 runs in one day")
            split = []
            while start <= end:
                stop = min(start + dt.timedelta(days=1) - dt.timedelta(seconds=1), end)
                split += list_runs(github, repo, workflow, iso(start), iso(stop))
                start += dt.timedelta(days=1)
            return list({run["id"]: run for run in split}.values())
        batch = data.get("workflow_runs", [])
        runs += batch
        if not batch or len(runs) >= total:
            return list({run["id"]: run for run in runs}.values())
        page += 1


def run_jobs(github: GitHub, repo: str, run_id: int, scope: str = "all") -> list[dict]:
    """Every attempt's jobs (`latest`: the last run of each), paged at 50 until total_count: heavy runs time out at
    larger pages."""
    jobs: list[dict] = []
    for page in range(1, MAX_JOB_PAGES + 1):
        data = github.json(
            f"repos/{repo}/actions/runs/{run_id}/jobs?filter={scope}&per_page={JOB_PAGE_SIZE}&page={page}"
        )
        batch = data.get("jobs", [])
        jobs += batch
        if not batch or len(jobs) >= int(data.get("total_count", len(jobs))):
            return jobs
    raise DataError("A run has more jobs than the page bound")


def changes_outputs(github: GitHub, repo: str, jobs: list[dict]) -> dict[str, str] | None:
    candidates = sorted(
        (job for job in jobs if job.get("name") == CHANGES and job.get("conclusion") not in NOT_RUN),
        key=lambda job: -int(job.get("run_attempt") or 1),
    )
    for job in candidates:
        text = github.text(f"repos/{repo}/actions/jobs/{job['id']}/logs")
        values = parse_outputs(text) if text is not None else {}
        if values:
            return values
    return None


def plan_outputs(github: GitHub, repo: str, run: dict) -> dict[str, str] | None:
    """Fallback while the plan artifact is unexpired: release selection and base, no reuse flags."""
    for name in plan_artifact_names(run):
        query = urllib.parse.urlencode({"name": name, "per_page": 10})
        listing = github.json(f"repos/{repo}/actions/runs/{run['id']}/artifacts?{query}")
        for artifact in listing.get("artifacts", []):
            if artifact.get("name") != name or artifact.get("expired"):
                continue
            archive = github.binary(f"repos/{repo}/actions/artifacts/{artifact['id']}/zip")
            try:
                with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
                    return plan_selection(json.loads(bundle.read("bazel-plan.json")))
            except (zipfile.BadZipFile, KeyError, ValueError) as error:
                raise DataError("A plan artifact is unreadable") from error
    return None


def compare_listing(data: dict) -> tuple[list[str], bool]:
    files = data.get("files") or []
    names = {item["filename"] for item in files} | {
        item["previous_filename"] for item in files if item.get("previous_filename")
    }
    return sorted(names), len(files) >= COMPARE_FILE_LIMIT


def run_files(github: GitHub, git: Git, repo: str, run: dict, ref: str) -> tuple[list[str] | None, bool]:
    """Main: the diff to the first parent. Branch: the diff from its merge base."""
    sha = run["head_sha"]
    if run["lane"] == "main":
        return git.first_parent_changed(sha), False
    base = outputs_of(run).get("base", "")
    if base:
        if git.has(base) and git.has(sha):
            return git.changed(base, sha), False
        return compare_listing(github.json(f"repos/{repo}/compare/{base}...{sha}"))
    data = github.json(f"repos/{repo}/compare/{ref.removeprefix('origin/')}...{sha}")
    if (data.get("merge_base_commit") or {}).get("sha") == sha:
        parent = git.merging_parent(sha, ref)
        if parent and git.has(sha):
            return git.changed(parent, sha), False
        return None, False
    return compare_listing(data)


def release_tops(git: Git, run: dict) -> list[str] | None:
    base = outputs_of(run).get("base", "")
    if run["lane"] != "main" or not HEX40.match(base) or not git.has(base) or not git.has(run["head_sha"]):
        return None
    files = git.changed(base, run["head_sha"])
    return None if files is None else sorted({name.split("/", 1)[0] for name in files})


def run_gitlinks(github: GitHub, git: Git, repo: str, run: dict) -> tuple[str | None, str | None, bool]:
    """Gitlink tokens of the run's commit and, for main, of its first parent, and whether both were read.

    Only the local clone has a main commit's first parent, so a main run read from the REST tree is a gap.
    """
    sha = run["head_sha"]
    main = run["lane"] == "main"
    if git.has(sha):
        if not main:
            return gitlink_token(git.gitlink(sha)), None, True
        if git.has(sha + "^1"):
            return gitlink_token(git.gitlink(sha)), gitlink_token(git.gitlink(sha + "^1")), True
        return gitlink_token(git.gitlink(sha)), None, False
    if run.get("tree_id"):
        tree = github.json(f"repos/{repo}/git/trees/{run['tree_id']}")
        entry = next(
            (item for item in tree.get("tree", []) if item.get("path") == "private" and item.get("type") == "commit"),
            None,
        )
        return gitlink_token(entry["sha"]) if entry else None, None, not main
    return None, None, False


def local_history(git: Git, run: dict) -> bool:
    """Whether the clone had every commit the run's Git-derived fields read; a run without them is not cached.

    A branch run's files can need the local main commit that merged it, so a branch run without files is re-read too.
    """
    if run["lane"] != "main":
        return run.get("files") is not None
    sha = run["head_sha"]
    base = outputs_of(run).get("base", "")
    return git.has(sha) and git.has(sha + "^1") and (not HEX40.match(base) or git.has(base))


def collect_run(github: GitHub, git: Git, repo: str, raw: dict, *, logs: bool, ref: str) -> dict:
    run = sanitize_run(raw)
    jobs = run_jobs(github, repo, run["id"])
    run["jobs"] = [sanitize_job(job) for job in jobs]
    outputs = changes_outputs(github, repo, jobs) if logs else None
    run["outputs_source"] = "log" if outputs else None
    if not outputs and run["lane"] == "main" and run["event"] == "push":
        outputs = plan_outputs(github, repo, run)
        run["outputs_source"] = "plan" if outputs else None
    run["outputs"] = outputs
    run["files"], run["files_truncated"] = gap_or(lambda: run_files(github, git, repo, run, ref), (None, False))
    run["release_tops"] = release_tops(git, run)
    run["gitlink"], run["parent_gitlink"], run["gitlinks_read"] = gap_or(
        lambda: run_gitlinks(github, git, repo, run), (None, None, False)
    )
    return run


def gap_or[T, M](read: Callable[[], T], missing: M) -> T | M:
    """A commit GitHub no longer serves is a coverage gap; other failures stop the collection."""
    try:
        return read()
    except GitHubError as error:
        if error.status in (404, 409, 422):
            return missing
        raise


class Cache:
    """Completed runs by id and attempt, outside the repository.

    `collect` skips a main run whose commits the clone lacked, so a later run after a fetch reads its Git fields.
    """

    def __init__(self, directory: Path, repo: str):
        self.directory = Path(directory)
        self.prefix = repo.replace("/", "_")

    def path(self, raw: dict) -> Path:
        return self.directory / f"{self.prefix}-{int(raw['id'])}-{int(raw.get('run_attempt') or 1)}.json"

    def load(self, raw: dict, logs: bool) -> dict | None:
        if raw.get("status") != "completed":
            return None
        try:
            entry = json.loads(self.path(raw).read_text())
        except (OSError, ValueError):
            return None
        if entry.get("schema") != SCHEMA or (logs and not entry.get("logs")):
            return None
        return entry["run"]

    def store(self, raw: dict, run: dict, logs: bool) -> None:
        if run.get("status") != "completed":
            return
        self.directory.mkdir(parents=True, exist_ok=True)
        target = self.path(raw)
        temporary = target.with_suffix(".tmp")
        temporary.write_text(json.dumps({"schema": SCHEMA, "logs": logs, "run": run}))
        temporary.replace(target)


def collect(
    github: GitHub,
    git: Git,
    repo: str,
    workflow: str,
    *,
    since: str,
    until: str,
    logs: bool = True,
    cache: Cache | None = None,
    ref: str = "origin/main",
    workers: int = 4,
) -> dict:
    raws = list_runs(github, repo, workflow, since, until)

    def one(raw: dict) -> dict:
        cached = cache.load(raw, logs) if cache else None
        if cached is not None:
            return cached
        run = collect_run(github, git, repo, raw, logs=logs, ref=ref)
        if cache and local_history(git, run):
            cache.store(raw, run, logs)
        return run

    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        runs = list(pool.map(one, raws))
    runs.sort(key=lambda run: (run["created_at"], run["id"]))
    return {
        "schema": SCHEMA,
        "repo": repo,
        "workflow": workflow,
        "window": {"since": since, "until": until},
        "runs": runs,
        "dashboard_commits": git.first_parent_count("dashboard", since, until, ref),
    }


# Workerd test durations (writes only the --output file) ------------------------------------------------


def passed_seconds(text: str) -> dict[str, float]:
    """Seconds of each passed test in one job log; failed, flaky and external (`@repo//`) labels never match."""
    found = {}
    for line in text.splitlines():
        match = PASSED_LINE.match(LOG_TIME.sub("", line.lstrip("\ufeff"), count=1))
        if match:
            found[match.group(1)] = float(match.group(2))
    return found


def median_seconds(samples: dict[str, list[float]]) -> dict[str, int]:
    """The median of each label's samples in whole seconds (at least 1), sorted by label."""
    if any(not PUBLIC_LABEL.match(label) for label in samples):
        # Never name it: a label that is not public must not reach a log either.
        raise DataError("A shard log named a test outside the public graph")
    return {label: max(1, round(statistics.median(values))) for label, values in sorted(samples.items())}


def main_push_runs(github: GitHub, repo: str, workflow: str, count: int, status: str = "success") -> list[dict]:
    """The newest push runs on main with this status (`success`, or `completed` for every outcome), newest first."""
    runs: list[dict] = []
    size = min(count, RUN_PAGE_SIZE)
    page = 1
    while len(runs) < count:
        query = urllib.parse.urlencode(
            {"branch": "main", "event": "push", "status": status, "per_page": size, "page": page}
        )
        batch = github.json(f"repos/{repo}/actions/workflows/{workflow}/runs?{query}").get("workflow_runs", [])
        if not batch:
            break
        runs += batch
        page += 1
    return runs[:count]


def collect_durations(github: GitHub, repo: str, workflow: str, count: int) -> tuple[dict, dict[str, int]]:
    """The committed durations document from the workerd and browser logs of the last `count` green main pushes."""
    samples: dict[str, list[float]] = defaultdict(list)
    runs = main_push_runs(github, repo, workflow, count)
    logs = 0
    for run in runs:
        for job in run_jobs(github, repo, run["id"], scope="latest"):
            if not DURATION_JOB.match(job.get("name") or "") or job.get("conclusion") != "success":
                continue
            text = github.text(f"repos/{repo}/actions/jobs/{job['id']}/logs")
            if text is None:
                continue
            logs += 1
            for label, passed in passed_seconds(text).items():
                samples[label].append(passed)
    if not samples:
        raise DataError("No workerd or browser test times in the selected main runs")
    seconds = median_seconds(samples)
    document = {
        "source": (
            "median of Bazel's 'PASSED in Ns' lines in the Bazel (workerd-N) and (browser-N) job logs of the last "
            f"{count} successful main push runs (python3 tools/bazel/ci/metrics.py durations)"
        ),
        "seconds": seconds,
    }
    return document, {"runs": len(runs), "logs": logs, "labels": len(seconds)}


def write_atomically(path: Path, text: str) -> None:
    """Replace `path` whole, so an interrupted refresh never leaves a truncated file behind."""
    with tempfile.NamedTemporaryFile("w", dir=path.parent, prefix=path.name, suffix=".tmp", delete=False) as handle:
        handle.write(text)
    try:
        os.chmod(handle.name, 0o644)
        os.replace(handle.name, path)
    except OSError:
        os.unlink(handle.name)
        raise


def positive(value: str) -> int:
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("must be at least 1")
    return number


def durations_parser() -> argparse.ArgumentParser:
    result = argparse.ArgumentParser(
        prog="metrics.py durations",
        description="Rebuild the recorded workerd and browser test times that the planner packs its shards by.",
    )
    result.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY") or DEFAULT_REPO)
    result.add_argument("--workflow", default="ci.yml")
    result.add_argument("--runs", type=positive, default=DURATION_RUNS, help="successful main push runs to read")
    result.add_argument("--output", metavar="FILE", help="write here (default: stdout)")
    return result


def durations_main(argv: list[str], *, github: GitHub | None = None, stdout: TextIO | None = None) -> int:
    stdout = stdout or sys.stdout
    try:
        args = durations_parser().parse_args(argv)
    except SystemExit as exit_:
        return 0 if exit_.code == 0 else 2
    try:
        github = github or GitHub()
        assert_public(github, args.repo)
        document, counts = collect_durations(github, args.repo, args.workflow, args.runs)
        text = json.dumps(document, indent=2) + "\n"
        if args.output:
            write_atomically(Path(args.output), text)
        else:
            stdout.write(text)
    except Refused as error:
        print(f"metrics.py: {error}", file=sys.stderr)
        return 2
    except (DataError, OSError, ValueError, KeyError) as error:
        print(f"metrics.py: {error}", file=sys.stderr)
        return 1
    print(
        f"metrics.py: {counts['labels']} tests from {counts['logs']} shard logs in {counts['runs']} main runs",
        file=sys.stderr,
    )
    return 0


# Tree reuse shadow (reads only) -----------------------------------------------------------------------

REUSE_RUNS = 20
# `releases.py baseline` logs one `REUSE_SHADOW {json}` line per run; only well-formed public fields are kept.
SHADOW_LINE = re.compile(r"REUSE_SHADOW (\{.*\})")
OPTIONAL_HEX40 = re.compile(r"(?:[0-9a-f]{40})?")
SHADOW_FIELDS = {
    "mode": re.compile(r"sha|tree"),
    "tree": OPTIONAL_HEX40,
    "base": OPTIONAL_HEX40,
    "scope": re.compile(r"full|partial|merged|none"),
    "reason": re.compile(r"[A-Z][A-Z_]{0,63}"),
    "run_id": re.compile(r"[0-9]{0,20}"),
    "branch_head_sha": OPTIONAL_HEX40,
}
SCOPES = ("full", "partial", "merged", "none")
# The step logs an empty tree only when it could not read its own, and then the lookup failed.
LOOKUP_FAILED = "REUSE_LOOKUP_FAILED"
# With full scope main would still run these check groups (their leaves are main_always), its images, the extension
# and Home's archive; the estimate counts the other public check groups, the Worker archives and the private test
# shards of that main run. A main_always leaf in another group would keep that group too, so this is an upper bound.
# The same jobs are counted for both modes but reported apart: in sha mode (the shadow) they are what main would have
# skipped; in tree mode main acted on the decision, so they are what it still ran (near zero, Worker archive minutes
# only when it rebuilt them, and the whole plan after a cache miss turned full into partial).
MAIN_ALWAYS_GROUPS = frozenset({"cpu", "container"})
PUBLIC_CHECK_JOB = re.compile(r"Bazel \((.+)\)")
WORKER_ARTIFACT_JOB = re.compile(r"Build artifact \(worker, [a-z][a-z-]*\)")
SAVED_PARTS = ("public_checks", "worker_artifacts", "private_tests")
WORKER_ARTIFACT = re.compile(r"worker-([a-z][a-z-]*)-([0-9a-f]{40})")
ARCHIVE_STATUSES = ("match", "mismatch", "invalid", "unreadable", "expired", "unpaired")
# Only these statuses compared two digests; a decision without one is no evidence either way.
DIGEST_COMPARED = frozenset({"match", "mismatch"})


def shadow_decision(text: str) -> dict[str, str] | None:
    """The last well-formed REUSE_SHADOW line of a Changes job log, or None."""
    found = None
    for line in text.splitlines():
        match = SHADOW_LINE.fullmatch(LOG_TIME.sub("", line.lstrip("\ufeff"), count=1).strip())
        if not match:
            continue
        try:
            data = json.loads(match.group(1))
        except ValueError:
            continue
        if not isinstance(data, dict) or not all(
            isinstance(data.get(key), str) and pattern.fullmatch(data[key]) for key, pattern in SHADOW_FIELDS.items()
        ):
            continue
        if data["scope"] != "none" and not (data["run_id"] and data["branch_head_sha"]):
            continue
        if not data["tree"] and (data["scope"], data["reason"]) != ("none", LOOKUP_FAILED):
            continue
        found = {key: data[key] for key in SHADOW_FIELDS}
    return found


def skipped_minutes(jobs: list[dict]) -> dict[str, float]:
    """Runner minutes of the jobs a full-scope reuse would have skipped in this main run."""
    parts = dict.fromkeys(SAVED_PARTS, 0.0)
    for job in jobs:
        name = job.get("name") or ""
        group = PUBLIC_CHECK_JOB.fullmatch(name)
        if group:
            if group.group(1) not in MAIN_ALWAYS_GROUPS:
                parts["public_checks"] += job_minutes(job)
        elif WORKER_ARTIFACT_JOB.fullmatch(name):
            parts["worker_artifacts"] += job_minutes(job)
        elif name.startswith(PRIVATE_SHARD):
            parts["private_tests"] += job_minutes(job)
    return parts


def worker_artifacts(github: GitHub, repo: str, run_id: int | str, tree: str) -> dict[str, int | None]:
    """The run's `worker-<app>-<tree>` artifacts by app: the ID, or None when GitHub lists it only as expired."""
    listing = github.json(f"repos/{repo}/actions/runs/{run_id}/artifacts?per_page=100")
    found: dict[str, int | None] = {}
    for artifact in listing.get("artifacts", []):
        match = WORKER_ARTIFACT.fullmatch(artifact.get("name") or "")
        if not match or match.group(2) != tree:
            continue
        if artifact.get("expired") is False:
            found[match.group(1)] = int(artifact["id"])
        else:
            found.setdefault(match.group(1), None)
    return found


def archive_manifest(github: GitHub, repo: str, artifact_id: int) -> dict | None:
    """A Worker artifact's manifest and whether its archive matches the recorded digest; None when unreadable."""
    try:
        archive = github.binary(f"repos/{repo}/actions/artifacts/{artifact_id}/zip")
        with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
            manifest = json.loads(bundle.read("manifest.json"))
            digest = hashlib.sha256(bundle.read("worker.tar.gz")).hexdigest()
    except GitHubError as error:
        if error.status in (404, 410):
            return None
        raise
    except (zipfile.BadZipFile, KeyError, ValueError):
        return None
    if not isinstance(manifest, dict):
        return None
    return {
        "app": manifest.get("app"),
        "tree": manifest.get("tree"),
        "archive_sha256": manifest.get("archive_sha256"),
        "intact": manifest.get("archive_sha256") == digest,
    }


def compare_archives(github: GitHub, repo: str, main_run: int, branch_run: str, tree: str) -> list[dict]:
    """Per app built by both runs: whether main's and the branch's archives of this tree have one digest.

    An app whose artifact either run lists as expired (kept 7 days) is `expired`. A run GitHub no longer serves lists
    no archives, so its apps count as unpaired.
    """
    built = gap_or(lambda: worker_artifacts(github, repo, main_run, tree), {})
    reusable = gap_or(lambda: worker_artifacts(github, repo, branch_run, tree), {})
    rows = []
    for app in sorted(built.keys() | reusable.keys()):
        if app not in built or app not in reusable:
            rows.append({"app": app, "status": "unpaired"})
            continue
        main_artifact, branch_artifact = built[app], reusable[app]
        if main_artifact is None or branch_artifact is None:
            rows.append({"app": app, "status": "expired"})
            continue
        main_manifest = archive_manifest(github, repo, main_artifact)
        branch_manifest = archive_manifest(github, repo, branch_artifact)
        if main_manifest is None or branch_manifest is None:
            status = "unreadable"
        elif not all(
            item["intact"] and item["app"] == app and item["tree"] == tree for item in (main_manifest, branch_manifest)
        ):
            status = "invalid"
        elif main_manifest["archive_sha256"] == branch_manifest["archive_sha256"]:
            status = "match"
        else:
            status = "mismatch"
        rows.append({"app": app, "status": status})
    return rows


def collect_reuse(github: GitHub, repo: str, workflow: str, count: int, *, archives: bool = True) -> list[dict]:
    """The shadow decision, would-be savings and archive comparison of each of the last `count` main pushes."""
    rows = []
    for run in main_push_runs(github, repo, workflow, count, status="completed"):
        jobs = run_jobs(github, repo, run["id"], scope="latest")
        decision = None
        for job in jobs:
            if job.get("name") == CHANGES and job.get("conclusion") not in NOT_RUN:
                text = github.text(f"repos/{repo}/actions/jobs/{job['id']}/logs")
                decision = shadow_decision(text) if text else None
                break
        scope = decision["scope"] if decision else None
        rows.append(
            {
                "run_id": int(run["id"]),
                "decision": decision,
                "saved": skipped_minutes(jobs) if scope == "full" else None,
                "archives": (
                    compare_archives(github, repo, run["id"], decision["run_id"], decision["tree"])
                    if archives and decision is not None and scope in ("full", "partial")
                    else []
                ),
            }
        )
    return rows


def full_scope_minutes(rows: list[dict]) -> dict:
    """The counted jobs' runner minutes over full-scope rows (skipped_minutes), by part, in total and per run."""
    parts = {part: round(sum(row["saved"][part] for row in rows), 2) for part in SAVED_PARTS}
    return {
        "full_runs": len(rows),
        **parts,
        "total": round(sum(parts.values()), 2),
        "per_full_run": summary([sum(row["saved"].values()) for row in rows]),
    }


def compute_reuse_shadow(rows: list[dict], *, archives: bool = True) -> dict:
    decided = [row for row in rows if row["decision"]]
    scopes = Counter(row["decision"]["scope"] for row in decided)
    full = [row for row in decided if row["decision"]["scope"] == "full"]
    compared = [(row, item) for row in rows for item in row["archives"]]
    statuses = Counter(item["status"] for _, item in compared)
    reusable = [row for row in decided if row["decision"]["scope"] in ("full", "partial")]
    evidence = sum(1 for row in reusable if any(item["status"] in DIGEST_COMPARED for item in row["archives"]))
    return {
        "main_runs": len(rows),
        "decisions": len(decided),
        "without_decision": len(rows) - len(decided),
        "modes": dict(sorted(Counter(row["decision"]["mode"] for row in decided).items())),
        "scopes": {scope: scopes.get(scope, 0) for scope in SCOPES},
        "reasons": dict(sorted(Counter(row["decision"]["reason"] for row in decided).items())),
        "full_share": share(scopes.get("full", 0), len(decided)),
        # sha mode: what main would have skipped. tree mode: main skipped them already, so what it still ran.
        "would_save_minutes": full_scope_minutes([row for row in full if row["decision"]["mode"] == "sha"]),
        "still_ran_minutes": full_scope_minutes([row for row in full if row["decision"]["mode"] == "tree"]),
        "archives": {
            "checked": archives,
            "decisions_to_compare": len(reusable),
            "decisions_compared": evidence,
            # Expired or never-built archives, unreadable downloads or unchecked (--no-archives): no evidence.
            "decisions_unchecked": len(reusable) - evidence,
            **{status: statuses.get(status, 0) for status in ARCHIVE_STATUSES},
            "differences": [
                {
                    "main_run": row["run_id"],
                    "branch_run": int(row["decision"]["run_id"]),
                    "app": item["app"],
                    "status": item["status"],
                }
                for row, item in compared
                if item["status"] in ("mismatch", "invalid", "unreadable")
            ],
        },
    }


def render_reuse(report: dict) -> str:
    scopes = report["scopes"]
    saved = report["would_save_minutes"]
    ran = report["still_ran_minutes"]
    archives = report["archives"]
    lines = [
        (
            f"Tree reuse shadow: {report['main_runs']} main push runs, {report['decisions']} with a decision "
            f"({report['without_decision']} without: older than the shadow or expired logs)"
        ),
        "  modes: " + (", ".join(f"{mode} {count}" for mode, count in report["modes"].items()) or "none"),
        (
            f"  scope: full {scopes['full']} ({percent(report['full_share'])}), partial {scopes['partial']}, "
            f"merged {scopes['merged']}, none {scopes['none']}"
        ),
        "  reasons: " + (", ".join(f"{reason} {count}" for reason, count in report["reasons"].items()) or "none"),
        (
            f"  sha mode (shadow), would-be saved on {saved['full_runs']} full-scope runs: {number(saved['total'])} "
            f"runner min (public checks {number(saved['public_checks'])}, Worker archives "
            f"{number(saved['worker_artifacts'])}, private tests {number(saved['private_tests'])}); per run p50 "
            f"{number(saved['per_full_run']['p50'])}, p90 {number(saved['per_full_run']['p90'])}"
        ),
        (
            f"  tree mode (acted on), still ran on {ran['full_runs']} full-scope runs: {number(ran['total'])} "
            f"runner min (public checks {number(ran['public_checks'])}, Worker archives "
            f"{number(ran['worker_artifacts'])}, private tests {number(ran['private_tests'])}); per run p50 "
            f"{number(ran['per_full_run']['p50'])}, p90 {number(ran['per_full_run']['p90'])}"
        ),
    ]
    if archives["checked"]:
        lines.append(
            f"  Worker archives, main vs branch build of one tree: {archives['decisions_compared']} of "
            f"{archives['decisions_to_compare']} full or partial decisions compared digests "
            f"({archives['decisions_unchecked']} without: archives expired, never built or unreadable): "
            + ", ".join(f"{archives[status]} {status}" for status in ARCHIVE_STATUSES)
        )
        lines += [
            f"    {item['status']}: {item['app']} (main run {item['main_run']}, branch run {item['branch_run']})"
            for item in archives["differences"]
        ]
    else:
        lines.append("  Worker archives: not compared (--no-archives)")
    return "\n".join(lines) + "\n"


def reuse_parser() -> argparse.ArgumentParser:
    result = argparse.ArgumentParser(
        prog="metrics.py reuse",
        description="Aggregate the tree reuse decisions (REUSE_SHADOW) that recent main pushes logged.",
    )
    result.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY") or DEFAULT_REPO)
    result.add_argument("--workflow", default="ci.yml")
    result.add_argument("--runs", type=positive, default=REUSE_RUNS, help="completed main push runs to read")
    result.add_argument("--json", action="store_true", help="print the report as JSON")
    result.add_argument("--no-archives", action="store_true", help="skip downloading and comparing the Worker archives")
    return result


def reuse_main(argv: list[str], *, github: GitHub | None = None, stdout: TextIO | None = None) -> int:
    stdout = stdout or sys.stdout
    try:
        args = reuse_parser().parse_args(argv)
    except SystemExit as exit_:
        return 0 if exit_.code == 0 else 2
    try:
        github = github or GitHub()
        assert_public(github, args.repo)
        rows = collect_reuse(github, args.repo, args.workflow, args.runs, archives=not args.no_archives)
        report = compute_reuse_shadow(rows, archives=not args.no_archives)
    except Refused as error:
        print(f"metrics.py: {error}", file=sys.stderr)
        return 2
    except (DataError, OSError, ValueError, KeyError) as error:
        print(f"metrics.py: {error}", file=sys.stderr)
        return 1
    stdout.write(json.dumps(report, indent=2) + "\n" if args.json else render_reuse(report))
    return 0


# Private lane adoption (reads only) --------------------------------------------------------------------

LANE_WORKFLOW = "private-deploy.yml"
LANE_DAYS = 15
# CI's marker jobs (the first only in runs from before the lane became the only path), and the lane's jobs whose
# conclusions and fixed log lines the report reads.
LANE_MARKER = "Private release in the private lane"
LANE_HOME_MARKER = "Defer Home to the private lane"
LANE_ADMIT = "Admit the private release"
LANE_REPORT = "Report the shadow comparison"
LANE_HOME_COMPARE = "Compare Home's private inputs"
LANE_DEFERRED = "Private lane deferred"
LANE_SETTLED = "Private lane settled"
# The words private_lane.py prints; anything else on a line (a command echo, a variable) never matches.
LANE_HOME_LINE = re.compile(
    r"(?<![A-Za-z0-9_])PRIVATE_LANE_HOME redeploy=(true|false) reason=(force_home|owed|digest|current)$"
)
LANE_DEFERRED_LINE = re.compile(r"(?<![A-Za-z0-9_])PRIVATE_LANE_DEFERRED reason=(freeze|busy)$")
LANE_HOME_REASONS = ("digest", "owed", "force_home")
LANE_REQUIRED_PUSHES = 10
LANE_REQUIRED_RELEASES = 2


def ran(job: dict) -> bool:
    return job.get("conclusion") not in NOT_RUN


def log_match(text: str | None, pattern: re.Pattern) -> tuple[str, ...] | None:
    """The groups of the last log line matching `pattern` after its timestamp; None when the log is gone or silent."""
    found = None
    for line in (text or "").splitlines():
        match = pattern.search(LOG_TIME.sub("", line.lstrip("\ufeff"), count=1).rstrip())
        if match:
            found = match.groups()
    return found


def lane_ci_row(github: GitHub, git: Git, repo: str, raw: dict) -> dict:
    """A completed CI push run on main: its mode and whether CI's own private release or private Home artifact job
    ran. A run is new mode when its LANE_MARKER job succeeded, or when it lists neither that marker nor any of CI's own
    private release jobs: CI has had none of them since the Private lane became the only path."""
    jobs = run_jobs(github, repo, raw["id"], scope="latest")

    def succeeded(name: str) -> bool:
        return any(job.get("name") == name and job.get("conclusion") == "success" for job in jobs)

    names = [job.get("name") or "" for job in jobs]
    old_path = any(name in (LANE_MARKER, HOME_ARTIFACT) or classify_job(name) == "private-release" for name in names)

    return {
        "id": int(raw["id"]),
        "head_sha": raw["head_sha"],
        "created_at": raw.get("created_at"),
        "conclusion": raw.get("conclusion"),
        "mode": "new" if succeeded(LANE_MARKER) or not old_path else "old",
        "private_release": any(classify_job(job.get("name") or "") == "private-release" and ran(job) for job in jobs),
        "home_artifact": any(job.get("name") == HOME_ARTIFACT and ran(job) for job in jobs),
        "home_deferred": succeeded(LANE_HOME_MARKER),
        "pin_class": pin_class(git.first_parent_changed(raw["head_sha"])),
    }


def lane_run_row(github: GitHub, repo: str, raw: dict) -> dict:
    """A Private lane run on main: its mode, whether it settled, deferred, released or redeployed Home, and the fixed
    reasons its Home comparison and deferral printed. A run that concluded skipped did nothing and is not read."""
    row = {
        "id": int(raw["id"]),
        "head_sha": raw["head_sha"],
        "event": raw.get("event"),
        "status": raw.get("status"),
        "conclusion": raw.get("conclusion"),
        "created_at": raw.get("created_at"),
        "mode": None,
        "settled": False,
        "deferred": False,
        "released": False,
        "home_deployed": False,
        "home_reason": None,
        "deferral_reason": None,
    }
    if raw.get("conclusion") == "skipped":
        return row
    jobs = run_jobs(github, repo, raw["id"], scope="latest")

    def named(name: str) -> list[dict]:
        return [job for job in jobs if job.get("name") == name]

    def succeeded(name: str) -> bool:
        return any(job.get("conclusion") == "success" for job in named(name))

    if any(ran(job) for name in (LANE_ADMIT, LANE_DEFERRED, LANE_SETTLED) for job in named(name)):
        row["mode"] = "new"
    elif any(ran(job) for job in named(LANE_REPORT)):
        row["mode"] = "old"
    row["settled"] = succeeded(LANE_SETTLED)
    row["deferred"] = succeeded(LANE_DEFERRED)
    row["released"] = any(
        classify_job(job.get("name") or "") == "private-release" and job.get("conclusion") == "success" for job in jobs
    )
    row["home_deployed"] = succeeded(HOME_RELEASE)
    if row["home_deployed"]:
        for job in named(LANE_HOME_COMPARE):
            found = log_match(github.text(f"repos/{repo}/actions/jobs/{job['id']}/logs"), LANE_HOME_LINE)
            if found and found[0] == "true":
                row["home_reason"] = found[1]
    if row["deferred"]:
        for job in named(LANE_DEFERRED):
            found = log_match(github.text(f"repos/{repo}/actions/jobs/{job['id']}/logs"), LANE_DEFERRED_LINE)
            if found:
                row["deferral_reason"] = found[0]
    return row


def collect_lane(github: GitHub, git: Git, repo: str, since: str, until: str) -> dict:
    """Completed CI push runs and Private lane runs on main created in the window, oldest first."""
    ci = [
        lane_ci_row(github, git, repo, raw)
        for raw in list_runs(github, repo, "ci.yml", since, until)
        if raw.get("head_branch") == "main" and raw.get("event") == "push" and raw.get("status") == "completed"
    ]
    lane = [
        lane_run_row(github, repo, raw)
        for raw in list_runs(github, repo, LANE_WORKFLOW, since, until)
        if raw.get("head_branch") == "main"
    ]
    for rows in (ci, lane):
        rows.sort(key=lambda row: (row["created_at"], row["id"]))
    return {"schema": SCHEMA, "repo": repo, "window": {"since": since, "until": until}, "ci": ci, "lane": lane}


def lane_mode_counts(rows: list[dict]) -> dict:
    by_class = {}
    for label in (*PIN_CLASSES, "unknown"):
        members = [row for row in rows if (row["pin_class"] or "unknown") == label]
        if members:
            by_class[label] = {
                "runs": len(members),
                "private_release": sum(row["private_release"] for row in members),
                "home_artifact": sum(row["home_artifact"] for row in members),
            }
    return {
        "runs": len(rows),
        "private_release": sum(row["private_release"] for row in rows),
        "home_artifact": sum(row["home_artifact"] for row in rows),
        "home_deferred": sum(row["home_deferred"] for row in rows),
        "by_pin_class": by_class,
    }


def compute_lane(snapshot: dict) -> dict:
    ci = sorted(snapshot["ci"], key=lambda row: (row["created_at"], row["id"]))
    lane = sorted(snapshot["lane"], key=lambda row: (row["created_at"], row["id"]))
    new = [row for row in ci if row["mode"] == "new"]
    old = [row for row in ci if row["mode"] == "old"]
    first_new = new[0]["created_at"] if new else None
    pins = []
    for row in ci:
        if row["pin_class"] not in PIN_RUNS:
            continue
        # The lane run CI's completion started at the same commit.
        follow = next(
            (
                run
                for run in lane
                if run["head_sha"] == row["head_sha"]
                and run["event"] == "workflow_run"
                and (run["created_at"], run["id"]) > (row["created_at"], row["id"])
            ),
            None,
        )
        pins.append(
            {
                "run_id": row["id"],
                "commit": row["head_sha"][:12],
                "mode": row["mode"],
                "pin_class": row["pin_class"],
                "private_release": row["private_release"],
                "home_artifact": row["home_artifact"],
                "lane_run_id": follow["id"] if follow else None,
                "lane_settled": follow["settled"] if follow else None,
                "lane_released": follow["released"] if follow else None,
                "lane_home": (follow["home_reason"] or "unknown") if follow and follow["home_deployed"] else None,
            }
        )
    deployed = [run for run in lane if run["home_deployed"]]
    reasons = Counter(run["home_reason"] or "unknown" for run in deployed)
    deferrals = []
    for run in lane:
        if not run["deferred"]:
            continue
        replay = next(
            (
                later
                for later in lane
                if later["settled"] and (later["created_at"], later["id"]) > (run["created_at"], run["id"])
            ),
            None,
        )
        deferrals.append(
            {
                "run_id": run["id"],
                "reason": run["deferral_reason"] or "unknown",
                "replayed_by": replay["id"] if replay else None,
                "replay_event": replay["event"] if replay else None,
                "hours": rounded(minutes(run["created_at"], replay["created_at"]) / 60, 1) if replay else None,
            }
        )
    quiet = [row for row in new if not row["private_release"] and not row["home_artifact"]]
    released = sum(run["released"] for run in lane)
    other = sum(count for reason, count in reasons.items() if reason not in LANE_HOME_REASONS)
    return {
        "schema": SCHEMA,
        "window": snapshot["window"],
        "ci": {"new": lane_mode_counts(new), "old": lane_mode_counts(old)},
        "mode": {
            "new_pushes": len(new),
            "old_pushes": len(old),
            "first_new": first_new,
            "old_after_new": sum(row["created_at"] > first_new for row in old) if first_new else 0,
        },
        "pins": pins,
        "lane": {
            "runs": len(lane),
            "new_mode": sum(run["mode"] == "new" for run in lane),
            "old_mode": sum(run["mode"] == "old" for run in lane),
            "settled": sum(run["settled"] for run in lane),
            "deferred": len(deferrals),
            "released": released,
            "failed": sum(run["conclusion"] in (*FAILED, "startup_failure", "cancelled") for run in lane),
            "by_event": dict(sorted(Counter(run["event"] for run in lane if run["mode"] == "new").items())),
        },
        "home_redeploys": {
            "total": len(deployed),
            "by_reason": {reason: reasons[reason] for reason in (*LANE_HOME_REASONS, "unknown") if reasons[reason]},
        },
        "deferrals": deferrals,
        "criteria": {
            "new_mode_pushes_without_private_jobs": {
                "value": len(quiet),
                "required": LANE_REQUIRED_PUSHES,
                "with_private_jobs": len(new) - len(quiet),
                "met": len(quiet) >= LANE_REQUIRED_PUSHES and len(quiet) == len(new),
            },
            "lane_releases": {
                "value": released,
                "required": LANE_REQUIRED_RELEASES,
                "met": released >= LANE_REQUIRED_RELEASES,
            },
            "home_redeploys_on_digest_owed_or_force_home": {
                "value": len(deployed) - other,
                "other": other,
                "met": other == 0,
            },
        },
    }


def render_lane(report: dict) -> str:
    window = report["window"]
    lines = [f"Private lane adoption, {window['since']} .. {window['until']}"]
    for mode in ("new", "old"):
        counts = report["ci"][mode]
        lines.append(
            f"  CI main pushes, {mode} mode: {counts['runs']} (private release job {counts['private_release']}, "
            f"private Home artifact {counts['home_artifact']}, Home deferred {counts['home_deferred']})"
        )
        for label, values in counts["by_pin_class"].items():
            lines.append(
                f"    {label}: {values['runs']} (private release job {values['private_release']}, "
                f"private Home artifact {values['home_artifact']})"
            )
    mode = report["mode"]
    lines.append(f"  old-mode pushes after the first new-mode push: {mode['old_after_new']}")
    for pin in report["pins"]:
        lane = (
            f"lane run {pin['lane_run_id']} settled {str(pin['lane_settled']).lower()}, released "
            f"{str(pin['lane_released']).lower()}, Home {pin['lane_home'] or 'not redeployed'}"
            if pin["lane_run_id"]
            else "no lane run"
        )
        lines.append(
            f"  pin {pin['commit']} ({pin['pin_class']}, {pin['mode']} mode, CI run {pin['run_id']}): private release "
            f"job {str(pin['private_release']).lower()}, private Home artifact {str(pin['home_artifact']).lower()}; "
            + lane
        )
    lane = report["lane"]
    lines.append(
        f"  lane runs on main: {lane['runs']} (new mode {lane['new_mode']}, old mode {lane['old_mode']}; settled "
        f"{lane['settled']}, deferred {lane['deferred']}, released {lane['released']}, failed {lane['failed']})"
    )
    homes = report["home_redeploys"]
    reasons = ", ".join(f"{reason} {count}" for reason, count in homes["by_reason"].items())
    lines.append(f"  Home redeploys from the lane: {homes['total']}" + (f" ({reasons})" if reasons else ""))
    for item in report["deferrals"]:
        replay = (
            f"replayed by run {item['replayed_by']} ({item['replay_event']}) after {number(item['hours'])} h"
            if item["replayed_by"]
            else "not replayed yet"
        )
        lines.append(f"  deferral run {item['run_id']} ({item['reason']}): {replay}")
    for name, item in report["criteria"].items():
        lines.append(f"  criterion {name}: {item['value']} ({'met' if item['met'] else 'not met'})")
    return "\n".join(lines) + "\n"


def lane_parser() -> argparse.ArgumentParser:
    result = argparse.ArgumentParser(
        prog="metrics.py lane",
        description="Report the private lane's adoption and the criteria for removing CI's own private release.",
    )
    result.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY") or DEFAULT_REPO)
    result.add_argument("--since", type=parse_time, help=f"window start (default: {LANE_DAYS} days before --until)")
    result.add_argument("--until", type=parse_time, help="window end (default: now)")
    result.add_argument("--json", action="store_true", help="print the report as JSON")
    result.add_argument("--git-dir", help="local clone with origin/main fetched (default: the repository top level)")
    result.add_argument("--save-snapshot", metavar="FILE", help="write the collected snapshot (outside the repository)")
    result.add_argument("--snapshot", metavar="FILE", help="compute from a saved snapshot, without gh or Git")
    return result


def lane_main(
    argv: list[str],
    *,
    github: GitHub | None = None,
    git: Git | None = None,
    roots: Callable[[str | None], list[Path]],
    now: Callable[[], dt.datetime],
    stdout: TextIO | None = None,
) -> int:
    stdout = stdout or sys.stdout
    try:
        args = lane_parser().parse_args(argv)
    except SystemExit as exit_:
        return 0 if exit_.code == 0 else 2
    try:
        until = args.until or now()
        since = args.since or until - dt.timedelta(days=LANE_DAYS)
        if since >= until:
            raise Refused("--since must be before --until")
        if args.save_snapshot and inside(args.save_snapshot, roots(args.git_dir)):
            raise Refused("metrics.py never writes inside the repository; choose a path outside it")
        if args.snapshot:
            snapshot = json.loads(Path(args.snapshot).read_text())
        else:
            github = github or GitHub()
            assert_public(github, args.repo)
            git = git or Git(Path(args.git_dir or os.getcwd()))
            snapshot = collect_lane(github, git, args.repo, iso(since), iso(until))
            if args.save_snapshot:
                Path(args.save_snapshot).expanduser().write_text(json.dumps(snapshot, indent=1) + "\n")
        report = compute_lane(snapshot)
    except Refused as error:
        print(f"metrics.py: {error}", file=sys.stderr)
        return 2
    except (DataError, OSError, ValueError, KeyError) as error:
        print(f"metrics.py: {error}", file=sys.stderr)
        return 1
    stdout.write(json.dumps(report, indent=2) + "\n" if args.json else render_lane(report))
    return 0


# Command line -----------------------------------------------------------------------------------------


def iso(value: dt.datetime) -> str:
    return value.astimezone(dt.UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_time(value: str) -> dt.datetime:
    try:
        if re.fullmatch(r"\d{4}-\d{2}-\d{2}", value):
            return dt.datetime.fromisoformat(value).replace(tzinfo=dt.UTC)
        parsed = timestamp(value)
    except ValueError as error:
        raise argparse.ArgumentTypeError("use ISO 8601 or YYYY-MM-DD (UTC)") from error
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.UTC)
    return parsed


def default_cache() -> Path:
    base = os.environ.get("XDG_CACHE_HOME") or str(Path.home() / ".cache")
    return Path(base) / "todofy-ci-metrics"


def repository_roots(git_dir: str | None) -> list[Path]:
    """Top levels the script must never write into: the clone it reads and the one it lives in."""
    roots = set()
    for directory in {git_dir or os.getcwd(), str(Path(__file__).resolve().parent)}:
        result = subprocess.run(
            ["git", "-C", directory, "rev-parse", "--show-toplevel"],
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode == 0 and result.stdout.strip():
            roots.add(Path(result.stdout.strip()).resolve())
    return sorted(roots)


def inside(path: str | Path, roots: Iterable[Path]) -> bool:
    resolved = Path(path).expanduser().resolve()
    return any(resolved == root or root in resolved.parents for root in roots)


def parser() -> argparse.ArgumentParser:
    result = argparse.ArgumentParser(description=__doc__.split("\n\n", 1)[0])
    result.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY") or DEFAULT_REPO)
    result.add_argument("--workflow", default="ci.yml")
    result.add_argument("--since", type=parse_time, help="window start (default: 8 days before --until)")
    result.add_argument("--until", type=parse_time, help="window end (default: now)")
    result.add_argument("--json", action="store_true", help="print the report as JSON")
    result.add_argument("--details", action="store_true", help="add per-run rows (public identifiers only)")
    result.add_argument("--git-dir", help="local clone with origin/main fetched (default: the repository top level)")
    result.add_argument("--ref", default="origin/main", help="main ref in the local clone")
    result.add_argument("--no-logs", action="store_true", help="skip Changes job logs")
    result.add_argument(
        "--cache-dir",
        nargs="?",
        const=str(default_cache()),
        help=f"keep completed runs here (default when given without a value: {default_cache()})",
    )
    result.add_argument("--save-snapshot", metavar="FILE", help="write the collected snapshot (outside the repository)")
    result.add_argument("--snapshot", metavar="FILE", help="compute from a saved snapshot, without gh or Git")
    result.add_argument("--compare", metavar="PREV.json", help="add deltas against an earlier --json report")
    return result


def main(
    argv: list[str] | None = None,
    *,
    github: GitHub | None = None,
    git: Git | None = None,
    roots: Callable[[str | None], list[Path]] = repository_roots,
    now: Callable[[], dt.datetime] = lambda: dt.datetime.now(dt.UTC),
    stdout: TextIO | None = None,
) -> int:
    stdout = stdout or sys.stdout
    argv = sys.argv[1:] if argv is None else argv
    if argv[:1] == ["durations"]:
        return durations_main(argv[1:], github=github, stdout=stdout)
    if argv[:1] == ["reuse"]:
        return reuse_main(argv[1:], github=github, stdout=stdout)
    if argv[:1] == ["lane"]:
        return lane_main(argv[1:], github=github, git=git, roots=roots, now=now, stdout=stdout)
    try:
        args = parser().parse_args(argv)
    except SystemExit as exit_:
        return 0 if exit_.code == 0 else 2
    try:
        until = args.until or now()
        since = args.since or until - dt.timedelta(days=8)
        if since >= until:
            raise Refused("--since must be before --until")
        protected = roots(args.git_dir)
        for path in (args.cache_dir, args.save_snapshot):
            if path and inside(path, protected):
                raise Refused("metrics.py never writes inside the repository; choose a path outside it")
        if args.snapshot:
            snapshot = json.loads(Path(args.snapshot).read_text())
        else:
            github = github or GitHub()
            assert_public(github, args.repo)
            git = git or Git(Path(args.git_dir or os.getcwd()))
            snapshot = collect(
                github,
                git,
                args.repo,
                args.workflow,
                since=iso(since),
                until=iso(until),
                logs=not args.no_logs,
                cache=Cache(Path(args.cache_dir), args.repo) if args.cache_dir else None,
                ref=args.ref,
            )
            if args.save_snapshot:
                Path(args.save_snapshot).expanduser().write_text(json.dumps(snapshot, indent=1) + "\n")
        report = compute(snapshot)
        compared = compare_reports(json.loads(Path(args.compare).read_text()), report) if args.compare else None
    except Refused as error:
        print(f"metrics.py: {error}", file=sys.stderr)
        return 2
    except (DataError, OSError, ValueError, KeyError) as error:
        print(f"metrics.py: {error}", file=sys.stderr)
        return 1
    if args.json:
        if compared:
            report["compare"] = compared
        if args.details:
            report["details"] = details(snapshot)
        stdout.write(json.dumps(report, indent=2, sort_keys=False) + "\n")
    else:
        stdout.write(render_text(report, compared))
        if args.details:
            stdout.write(render_details(details(snapshot)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
