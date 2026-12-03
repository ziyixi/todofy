"""Turn affected Bazel release targets into the existing Actions publication decisions."""

from __future__ import annotations

import argparse
import io
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from collections.abc import Callable, Mapping
from pathlib import Path

Release = dict[str, str]

# Sleeps between the three attempts of one read.
GET_RETRY_DELAYS = (2, 5)
REQUEST_TIMEOUT = 20
# Heavy runs' job listings have returned 502 at 100 per page.
JOB_PAGE_SIZE = 50
MAX_JOB_PAGES = 10
OBJECT_ID = re.compile(r"[0-9a-f]{40}")
GATE = "CI gate"
PRIVATE_CHECK = "Private Bazel / Build and test pinned private sources"

# Reuse rule on main pushes. `sha` is the released rule: only an exact-SHA green branch run. `tree` is the candidate
# rule: a green branch run of the same code tree. The repository variable CI_REUSE_MODE overrides the default.
REUSE_MODES = ("sha", "tree")
DEFAULT_REUSE_MODE = "sha"
# The tree lookup reads at most this many candidate runs, newest first, within this many seconds overall.
REUSE_CANDIDATES = 5
REUSE_BUDGET_SECONDS = 25
PLAN_ZIP_MAX_BYTES = 4 * 1024 * 1024
# Decision reasons. Every lookup error, and a spent time budget, is REUSE_LOOKUP_FAILED: scope none, never a failure.
SAME_BASE = "SAME_TREE_SAME_BASE"
OTHER_BASE = "SAME_TREE_OTHER_BASE"
NOT_MAIN_PUSH = "NOT_MAIN_PUSH"
# sha mode outside the Changes step (no --shadow): nothing would read the decision, so the lookup is not repeated.
NOT_COMPUTED = "NOT_COMPUTED"
NO_GREEN_TREE_RUN = "NO_GREEN_TREE_RUN"
NO_USABLE_PLAN = "NO_USABLE_PLAN"
REUSE_LOOKUP_FAILED = "REUSE_LOOKUP_FAILED"
# The one machine-readable log line per baseline step (`metrics.py reuse` aggregates it from public logs): public
# commit and tree IDs, a run ID, the scope and a reason code; never a branch name, URL or token.
SHADOW_PREFIX = "REUSE_SHADOW "
SHADOW_KEYS = ("mode", "tree", "base", "scope", "reason", "run_id", "branch_head_sha")


def github_request(
    path: str,
    *,
    opener: Callable = urllib.request.urlopen,
    sleep: Callable[[float], None] = time.sleep,
    deadline: float | None = None,
    clock: Callable[[], float] = time.monotonic,
    limit: int | None = None,
) -> bytes:
    """Read only. Server errors and lost connections get three attempts; 4xx and exhaustion raise as before.

    With a deadline (a `clock` reading), no attempt starts or waits past it and each attempt's timeout ends at it.
    """
    request = urllib.request.Request(
        os.environ.get("GITHUB_API_URL", "https://api.github.com") + path,
        headers={
            "Authorization": "Bearer " + os.environ["GH_TOKEN"],
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
        },
        method="GET",
    )
    for delay in (*GET_RETRY_DELAYS, None):
        timeout = REQUEST_TIMEOUT
        if deadline is not None:
            timeout = min(timeout, deadline - clock())
            if timeout <= 0:
                raise TimeoutError("The GitHub read deadline passed")
        try:
            with opener(request, timeout=timeout) as response:
                body = response.read() if limit is None else response.read(limit + 1)
                if limit is not None and len(body) > limit:
                    raise ValueError("The GitHub response exceeds its size bound")
                return body
        except urllib.error.HTTPError as error:
            if error.code < 500 or delay is None:
                raise
            error.close()
        except (urllib.error.URLError, TimeoutError, ConnectionError):
            if delay is None:
                raise
        if deadline is not None and clock() + delay >= deadline:
            raise TimeoutError("The GitHub read deadline passed")
        sleep(delay)
    raise AssertionError("unreachable")


def github_get(
    path: str,
    *,
    opener: Callable = urllib.request.urlopen,
    sleep: Callable[[float], None] = time.sleep,
    deadline: float | None = None,
    clock: Callable[[], float] = time.monotonic,
) -> dict:
    return json.loads(
        github_request(path, opener=opener, sleep=sleep, deadline=deadline, clock=clock)
    )


class AnonymousRedirect(urllib.request.HTTPRedirectHandler):
    """An artifact download redirects to a signed storage URL, which must never receive the GitHub token."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected is not None:
            redirected.remove_header("Authorization")
        return redirected


def bounded_reads(
    seconds: float = REUSE_BUDGET_SECONDS,
    *,
    opener: Callable = urllib.request.urlopen,
    download_opener: Callable | None = None,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> tuple[Callable[[str], dict], Callable[[str], bytes]]:
    """A JSON reader and an artifact downloader that share one wall-clock budget, for the reuse lookup only."""
    deadline = clock() + seconds
    download_opener = download_opener or urllib.request.build_opener(AnonymousRedirect).open

    def get(path: str) -> dict:
        return github_get(path, opener=opener, sleep=sleep, deadline=deadline, clock=clock)

    def download(path: str) -> bytes:
        return github_request(
            path,
            opener=download_opener,
            sleep=sleep,
            deadline=deadline,
            clock=clock,
            limit=PLAN_ZIP_MAX_BYTES,
        )

    return get, download


def run_jobs(repository: str, run_id: str, get: Callable[[str], dict]) -> list[dict]:
    """The latest attempt's jobs, paged until total_count. A bounded, incomplete listing only refuses reuse."""
    jobs: list[dict] = []
    for page in range(1, MAX_JOB_PAGES + 1):
        data = get(
            f"/repos/{repository}/actions/runs/{run_id}/jobs?filter=latest"
            f"&per_page={JOB_PAGE_SIZE}&page={page}"
        )
        batch = data["jobs"]
        jobs += batch
        if len(batch) < JOB_PAGE_SIZE or len(jobs) >= data.get("total_count", len(jobs)):
            break
    return jobs


def select(
    catalog: list[Release],
    affected: list[Release],
    requested: str = "",
    *,
    recipes: list[dict] = (),
    release_all: bool = False,
) -> list[Release]:
    """Keep independent releases; Newsletter and Platform still roll out together.

    On a push, a changed shared recipe really releases only its canary (recipe_checks() checks its other users), and
    the Release-All trailer releases every Worker. A dispatch names its releases and ignores both."""
    if requested:
        names = {item["app"] for item in catalog}
        if requested == "both":
            names = {"todofy", "mail-hero"}
        elif requested != "all":
            if requested not in names:
                raise ValueError("The requested application has no release target")
            names = {requested}
            if requested == "website":
                names.add("website-relay")
        affected = [item for item in catalog if item["app"] in names]
    else:
        canaries = {(recipe["kind"], recipe["canary"]) for recipe in recipes}
        affected = [
            *affected,
            *(
                item
                for item in catalog
                if (release_all and item["kind"] == "worker")
                or (item["kind"], item["app"]) in canaries
            ),
        ]
    selected = {(item["kind"], item["app"]): item for item in affected}
    if any(key in selected for key in (("image", "newsletter"), ("image", "platform"))):
        for app in ("newsletter", "platform"):
            selected[("image", app)] = next(
                item
                for item in catalog
                if item["kind"] == "image" and item["app"] == app
            )
    return [selected[key] for key in sorted(selected)]


def recipe_checks(
    catalog: list[Release],
    selected: list[Release],
    recipes: list[dict],
    *,
    release_all: bool = False,
) -> list[Release]:
    """The changed recipes' users that are not really releasing: each runs the recipe's check_only preflight.
    Release-All releases every Worker instead, so nothing is left to check."""
    if release_all:
        return []
    releasing = {(item["kind"], item["app"]) for item in selected}
    users = {(recipe["kind"], app) for recipe in recipes for app in recipe["users"]}
    return [
        item
        for item in sorted(catalog, key=lambda item: (item["kind"], item["app"]))
        if (item["kind"], item["app"]) in users - releasing
    ]


def job_name(release: Release) -> str:
    return f"Build artifact ({release['kind']}, {release['app']})"


def artifact_name(release: Release, sha: str, tree: str) -> str:
    """Images and the Recall extension embed the commit; a Worker archive depends only on its code tree."""
    if release["kind"] == "image":
        return f"{release['app']}-image-{sha}"
    if release["kind"] == "extension":
        return f"recall-extensions-{sha}"
    return f"worker-{release['app']}-{tree}"


def reusable_artifacts(
    repository: str,
    run_id: str,
    sha: str,
    tree: str,
    artifacts: list[Release],
    get: Callable[[str], dict],
) -> dict:
    """Reuse only a green branch run of this workflow and this exact source revision (and so its tree)."""
    if not artifacts:
        return {}
    workflow = get(f"/repos/{repository}/actions/runs/{run_id}")["workflow_id"]
    query = urllib.parse.urlencode({"head_sha": sha, "event": "push", "per_page": 50})
    runs = get(f"/repos/{repository}/actions/workflows/{workflow}/runs?{query}")[
        "workflow_runs"
    ]
    required = {"CI gate", *(job_name(item) for item in artifacts)}
    candidates = [
        run
        for run in runs
        if str(run["id"]) != run_id
        and run["head_sha"] == sha
        and run["head_branch"] != "main"
        and run["event"] == "push"
        and run["workflow_id"] == workflow
        and run["conclusion"] == "success"
    ]
    for run in candidates[:5]:
        jobs = run_jobs(repository, run["id"], get)
        passed = {
            job["name"]
            for job in jobs
            if job["status"] == "completed" and job["conclusion"] == "success"
        }
        if required <= passed:
            listing = get(
                f"/repos/{repository}/actions/runs/{run['id']}/artifacts?per_page=100"
            )["artifacts"]
            available = {item["name"] for item in listing if not item["expired"]}
            if {artifact_name(item, sha, tree) for item in artifacts} <= available:
                return {"id": str(run["id"]), "url": run["html_url"]}
    return {}


def reusable_private_check(
    repository: str,
    run_id: str,
    sha: str,
    get: Callable[[str], dict] = github_get,
) -> bool:
    """Reuse an exact-SHA green branch workflow run's pinned private build and tests."""
    workflow = get(f"/repos/{repository}/actions/runs/{run_id}")["workflow_id"]
    query = urllib.parse.urlencode({"head_sha": sha, "event": "push", "per_page": 50})
    runs = get(f"/repos/{repository}/actions/workflows/{workflow}/runs?{query}")[
        "workflow_runs"
    ]
    required = {
        "CI gate",
        "Private Bazel / Build and test pinned private sources",
    }
    candidates = [
        run
        for run in runs
        if str(run["id"]) != run_id
        and run["head_sha"] == sha
        and run["head_branch"] != "main"
        and run["event"] == "push"
        and run["workflow_id"] == workflow
        and run["conclusion"] == "success"
    ]
    for run in candidates[:5]:
        jobs = run_jobs(repository, run["id"], get)
        passed = {
            job["name"]
            for job in jobs
            if job["status"] == "completed" and job["conclusion"] == "success"
        }
        if required <= passed:
            return True
    return False


def reuse_mode(env: Mapping[str, str]) -> str:
    """CI_REUSE_MODE, unset or empty meaning the default. Any other value stops the run instead of guessing."""
    mode = env.get("CI_REUSE_MODE") or DEFAULT_REUSE_MODE
    if mode not in REUSE_MODES:
        raise ValueError(
            f"CI_REUSE_MODE must be 'sha' or 'tree' (unset means '{DEFAULT_REUSE_MODE}')"
        )
    return mode


def tree_of(repository: str, sha: str, get: Callable[[str], dict]) -> str:
    """The code tree GitHub records for a commit; artifact names never stand in for it."""
    if not OBJECT_ID.fullmatch(sha):
        return ""
    return get(f"/repos/{repository}/git/commits/{sha}")["tree"]["sha"]


def passed_jobs(jobs: list[dict]) -> set[str]:
    return {
        job["name"]
        for job in jobs
        if job["status"] == "completed" and job["conclusion"] == "success"
    }


def green_branch_runs(
    repository: str,
    run_id: str,
    tree: str,
    get: Callable[[str], dict],
    *,
    limit: int = REUSE_CANDIDATES,
) -> list[dict]:
    """Green branch push runs of this workflow whose head commit has this code tree, newest first.

    A `bazel-plan-<tree>` artifact only nominates a run: a branch runs its own ci.yml, so its artifact and job names
    prove nothing. GitHub's run record must show this workflow, a push, success and a branch other than main, its
    head commit must really have this tree (so it ran this same ci.yml), and its latest `CI gate` must have passed.
    Only the newest `limit` nominated runs are read.
    """
    workflow = get(f"/repos/{repository}/actions/runs/{run_id}")["workflow_id"]
    name = f"bazel-plan-{tree}"
    query = urllib.parse.urlencode({"name": name, "per_page": 100})
    listing = get(f"/repos/{repository}/actions/artifacts?{query}")["artifacts"]
    nominated: dict[str, str] = {}
    for artifact in sorted(
        listing, key=lambda item: item.get("created_at") or "", reverse=True
    ):
        origin = artifact.get("workflow_run") or {}
        candidate = str(origin.get("id") or "")
        if (
            artifact.get("name") != name
            or artifact.get("expired") is not False
            or origin.get("head_branch") in (None, "main")
            or not candidate.isdigit()
            or candidate == str(run_id)
            or candidate in nominated
        ):
            continue
        nominated[candidate] = str(artifact["id"])
        if len(nominated) == limit:
            break
    runs = []
    for candidate, plan_artifact in nominated.items():
        run = get(f"/repos/{repository}/actions/runs/{candidate}")
        if not (
            str(run["id"]) == candidate
            and run["workflow_id"] == workflow
            and run["event"] == "push"
            and run["conclusion"] == "success"
            and run["head_branch"] not in (None, "main")
        ):
            continue
        if tree_of(repository, run["head_sha"], get) != tree:
            continue
        passed = passed_jobs(run_jobs(repository, candidate, get))
        if GATE not in passed:
            continue
        runs.append(
            {
                "id": candidate,
                "url": run["html_url"],
                "head_sha": run["head_sha"],
                "plan_artifact": plan_artifact,
                "private_check": PRIVATE_CHECK in passed,
            }
        )
    return runs


def branch_plan(
    repository: str, artifact_id: str, download: Callable[[str], bytes]
) -> dict:
    archive = download(f"/repos/{repository}/actions/artifacts/{artifact_id}/zip")
    with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
        return json.loads(bundle.read("bazel-plan.json"))


def not_reused(reason: str) -> dict:
    return {
        "scope": "none",
        "reason": reason,
        "run_id": "",
        "run_url": "",
        "branch_head_sha": "",
        "private_check": False,
    }


def reuse_decision(
    repository: str,
    run_id: str,
    tree: str,
    base: str,
    get: Callable[[str], dict],
    download: Callable[[str], bytes],
) -> dict:
    """Which green branch run of this code tree a main push could reuse, read-only.

    full: the branch plan has this tree, a `main_always` list and the same base as this main run, so it covered the
    same cumulative diff. partial: same tree and plan, another base. none: no such run. The newest full run wins even
    when a newer partial one exists (stacked branches after a failed main run), so the plans of all proven runs are
    read until one is full. Any error reading GitHub or a plan is none with REUSE_LOOKUP_FAILED, so an optimization
    never fails or blocks a run.
    """

    def reused(run: dict, full: bool) -> dict:
        return {
            "scope": "full" if full else "partial",
            "reason": SAME_BASE if full else OTHER_BASE,
            "run_id": run["id"],
            "run_url": run["url"],
            "branch_head_sha": run["head_sha"],
            "private_check": run["private_check"],
        }

    try:
        if not OBJECT_ID.fullmatch(tree):
            return not_reused(REUSE_LOOKUP_FAILED)
        runs = green_branch_runs(repository, run_id, tree, get)
        other_base = None
        for run in runs:
            plan = branch_plan(repository, run["plan_artifact"], download)
            if (
                not isinstance(plan, dict)
                or plan.get("tree") != tree
                or not isinstance(plan.get("main_always"), list)
            ):
                continue
            if plan.get("base") == base:
                return reused(run, True)
            other_base = other_base or run
        if other_base:
            return reused(other_base, False)
        return not_reused(NO_USABLE_PLAN if runs else NO_GREEN_TREE_RUN)
    except Exception:  # noqa: BLE001 - a failed lookup only means "rebuild everything", never a failed run.
        return not_reused(REUSE_LOOKUP_FAILED)


def successful_main_base(
    commits: list[str], repository: str, run_id: str, get: Callable[[str], dict]
) -> str:
    """A failed publication stays in the cumulative release diff on the next push."""
    workflow = get(f"/repos/{repository}/actions/runs/{run_id}")["workflow_id"]
    successful = set()
    for page in range(1, 4):
        query = urllib.parse.urlencode(
            {
                "branch": "main",
                "event": "push",
                "status": "success",
                "per_page": 100,
                "page": page,
            }
        )
        runs = get(f"/repos/{repository}/actions/workflows/{workflow}/runs?{query}")[
            "workflow_runs"
        ]
        successful.update(
            run["head_sha"]
            for run in runs
            if run["workflow_id"] == workflow
            and run["head_branch"] == "main"
            and run["event"] == "push"
            and run["conclusion"] == "success"
            and str(run["id"]) != run_id
        )
        if len(runs) < 100:
            break
    return next((commit for commit in commits if commit in successful), "")


def baseline(env: dict[str, str], get: Callable[[str], dict] = github_get) -> str:
    if env.get("GITHUB_EVENT_NAME") == "workflow_dispatch":
        return ""
    head = env["GITHUB_SHA"]
    if env.get("GITHUB_REF") != "refs/heads/main":
        result = subprocess.run(
            ["git", "merge-base", "origin/main", head],
            capture_output=True,
            text=True,
            check=False,
        )
        return result.stdout.strip() if result.returncode == 0 else ""
    commits = subprocess.check_output(
        ["git", "rev-list", "--date-order", "--max-count=150", head + "^@"], text=True
    ).splitlines()
    return successful_main_base(
        commits, env["GITHUB_REPOSITORY"], env["GITHUB_RUN_ID"], get
    )


def main_push(env: Mapping[str, str]) -> bool:
    return env.get("GITHUB_EVENT_NAME") == "push" and env.get("GITHUB_REF") == "refs/heads/main"


def source_tree(head: str) -> str:
    """The checked-out commit's code tree, or empty: a missing tree only leaves the reuse lookup unanswered."""
    try:
        result = subprocess.run(
            ["git", "rev-parse", "--verify", "--quiet", head + "^{tree}"],
            capture_output=True,
            text=True,
            check=False,
        )
    except OSError:
        return ""
    tree = result.stdout.strip()
    return tree if result.returncode == 0 and OBJECT_ID.fullmatch(tree) else ""


def baseline_outputs(
    env: dict[str, str], *, shadow: bool = False
) -> tuple[dict[str, str], dict]:
    """The baseline step's outputs, and the tree reuse decision (reported in both modes) behind its reuse_* values.

    `base`, `proto_breaking` and `private_verified` come first and exactly as before. The tree decision is computed
    on main pushes in addition and read-only: in tree mode, which acts on it, and in sha mode only with `shadow`
    (the Changes step, whose log `metrics.py reuse` reads), so the private preparation does not repeat a lookup
    nobody reads. In sha mode the reuse_* outputs stay none and empty; in tree mode they carry the decision, and a
    full-scope branch run whose private check passed also verifies the private sources. reuse_scope is never empty,
    so a later consumer can fail closed on any other value.
    """
    mode = reuse_mode(env)
    base = baseline(env)
    changed = (
        not base
        or subprocess.run(
            ["git", "diff", "--quiet", base, env["GITHUB_SHA"], "--", "proto"],
            check=False,
        ).returncode
        != 0
    )
    private_verified = main_push(env) and reusable_private_check(
        env["GITHUB_REPOSITORY"], env["GITHUB_RUN_ID"], env["GITHUB_SHA"]
    )
    tree = source_tree(env["GITHUB_SHA"])
    if not main_push(env):
        decision = not_reused(NOT_MAIN_PUSH)
    elif mode == "tree" or shadow:
        decision = reuse_decision(
            env["GITHUB_REPOSITORY"], env["GITHUB_RUN_ID"], tree, base, *bounded_reads()
        )
    else:
        decision = not_reused(NOT_COMPUTED)
    applied = decision if mode == "tree" else not_reused(decision["reason"])
    if mode == "tree" and decision["scope"] == "full" and decision["private_check"]:
        private_verified = True
    values = {
        "base": base,
        "proto_breaking": str(changed).lower(),
        "private_verified": str(private_verified).lower(),
        "reuse_scope": applied["scope"],
        "reuse_run_id": applied["run_id"],
        "reuse_run_url": applied["run_url"],
    }
    return values, {"mode": mode, "tree": tree, "base": base, **decision}


def shadow_line(shadow: Mapping[str, str]) -> str:
    return SHADOW_PREFIX + json.dumps(
        {key: shadow[key] for key in SHADOW_KEYS}, sort_keys=True, separators=(",", ":")
    )


def shadow_summary(shadow: Mapping[str, str]) -> str:
    run = (
        f"[{shadow['run_id']}]({shadow['run_url']}) at `{shadow['branch_head_sha'][:12]}`"
        if shadow["run_id"]
        else "none"
    )
    if shadow["mode"] == "sha":
        effect = (
            "Shadow only: `CI_REUSE_MODE` is `sha`, so reuse still needs an exact-SHA branch run and nothing"
            " acts on this decision."
        )
    else:
        effect = "`CI_REUSE_MODE` is `tree`: the baseline's `reuse_*` outputs carry this decision."
    return (
        "### Tree reuse decision\n\n"
        f"{effect}\n\n"
        "| Scope | Reason | Branch run | Tree | Base |\n"
        "| --- | --- | --- | --- | --- |\n"
        f"| {shadow['scope']} | `{shadow['reason']}` | {run} | `{shadow['tree'][:12] or 'unknown'}` "
        f"| `{shadow['base'][:12] or 'none'}` |\n"
    )


def report_shadow(shadow: dict, summary_path: str = "", stream=None) -> None:
    """One `REUSE_SHADOW {json}` log line always; a step summary when a main push made the lookup. Neither can fail
    the step."""
    print(shadow_line(shadow), file=stream or sys.stdout, flush=True)
    if not summary_path or shadow["reason"] in (NOT_MAIN_PUSH, NOT_COMPUTED):
        return
    try:
        with open(summary_path, "a", encoding="utf-8") as handle:
            handle.write(shadow_summary(shadow))
    except OSError:
        pass


def outputs(
    catalog: list[Release],
    selected: list[Release],
    reused: dict,
    *,
    resume: str = "",
    checks: list[Release] = (),
    release_all: bool = False,
) -> dict[str, str]:
    values = {
        item["app"].replace("-", "_") + "_deploy": "false"
        for item in catalog
        if item["kind"] != "extension"
    }
    values["recall_extension_publish"] = "false"
    for item in selected:
        key = (
            "recall_extension_publish"
            if item["kind"] == "extension"
            else item["app"].replace("-", "_") + "_deploy"
        )
        values[key] = "true"
    values["platform_publish"] = values.get("platform_deploy", "false")
    artifacts = [item for item in selected if item["kind"] != "website"]
    if resume:
        if resume not in {"newsletter", "platform", "codex-gateway"}:
            raise ValueError("Only an existing VPS release can be resumed")
        values = {key: "false" for key in values}
        values[
            "codex_gateway_deploy" if resume == "codex-gateway" else "platform_deploy"
        ] = "true"
        artifacts = []
        checks, release_all = [], False
    values.update(
        {
            "artifact_run_id": reused.get("id", ""),
            "artifact_run_url": reused.get("url", ""),
            "artifacts_reused": str(bool(reused)).lower(),
            "has_artifacts": str(bool(artifacts) and not reused).lower(),
            "artifact_matrix": json.dumps(
                {"include": artifacts}, separators=(",", ":")
            ),
            # Check-only jobs need no archive; ci.yml runs them only when the matrix is not empty.
            "recipe_check": str(bool(checks)).lower(),
            "recipe_check_matrix": json.dumps(
                {"include": [{"app": item["app"]} for item in checks]},
                separators=(",", ":"),
            ),
            "release_all": str(release_all).lower(),
        }
    )
    return values


def write_outputs(values: dict[str, str]) -> None:
    lines = "\n".join(key + "=" + value for key, value in values.items()) + "\n"
    if output := os.environ.get("GITHUB_OUTPUT"):
        with open(output, "a", encoding="utf-8") as handle:
            handle.write(lines)
    print(lines, end="")


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("baseline", "select"))
    parser.add_argument("--plan", type=Path)
    parser.add_argument("--app", default="")
    parser.add_argument("--resume", action="store_true")
    parser.add_argument("--resume-sha", default="")
    parser.add_argument(
        "--shadow",
        action="store_true",
        help="baseline: decide tree reuse on main pushes even when CI_REUSE_MODE does not act on it, to record it",
    )
    args = parser.parse_args(argv)
    if args.command == "baseline":
        values, shadow = baseline_outputs(dict(os.environ), shadow=args.shadow)
        report_shadow(shadow, os.environ.get("GITHUB_STEP_SUMMARY", ""))
        write_outputs(values)
    else:
        if args.plan is None:
            parser.error("--plan is required for release selection")
        if args.resume and (
            os.environ.get("GITHUB_EVENT_NAME") != "workflow_dispatch"
            or os.environ.get("GITHUB_REF") != "refs/heads/main"
            or not re.fullmatch(r"[0-9a-f]{40}", args.resume_sha)
        ):
            parser.error(
                "Resume requires a main dispatch and the held release's full source SHA"
            )
        if args.resume_sha and not args.resume:
            parser.error("--resume-sha only applies to an explicit resume")
        plan = json.loads(args.plan.read_text())
        # A dispatch keeps its named releases: no canary, no recipe check, no Release-All.
        recipes = [] if args.app else plan["recipes"]
        release_all = not args.app and plan["release_all"]
        selected = select(
            plan["release_catalog"],
            plan["releases"],
            args.app,
            recipes=recipes,
            release_all=release_all,
        )
        checks = recipe_checks(
            plan["release_catalog"], selected, recipes, release_all=release_all
        )
        reused = {}
        if (
            os.environ.get("GITHUB_EVENT_NAME") == "push"
            and os.environ.get("GITHUB_REF") == "refs/heads/main"
        ):
            reused = reusable_artifacts(
                os.environ["GITHUB_REPOSITORY"],
                os.environ["GITHUB_RUN_ID"],
                os.environ["GITHUB_SHA"],
                plan["tree"],
                [item for item in selected if item["kind"] != "website"],
                github_get,
            )
        write_outputs(
            outputs(
                plan["release_catalog"],
                selected,
                reused,
                resume=args.app if args.resume else "",
                checks=checks,
                release_all=release_all,
            )
        )


if __name__ == "__main__":
    main()
