"""Select affected leaves of public check facades and group compatible tests for CI."""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import shutil
import statistics
import subprocess
import tempfile
import xml.etree.ElementTree as ET
from collections.abc import Callable, Iterable, Mapping, Sequence
from pathlib import Path

ROOTS_QUERY = 'visible(//:package.json, filter(":check$", //...))'
TAGGED_RELEASES = 'attr("tags", "release:", //...)'
RELEASES_QUERY = f"visible(//:package.json, {TAGGED_RELEASES})"
UNCOVERED_TESTS = rf'tests(//...) except attr("tags", "\bmanual\b", //...) except tests({ROOTS_QUERY})'
HIDDEN_RELEASES = f"{TAGGED_RELEASES} except {RELEASES_QUERY}"
RELEASE_KINDS = {"worker", "image", "extension", "website"}
# A shared release recipe is a filegroup of its own tagged recipe:<kind>, which no release facade depends on. Each
# release of that kind names it with exactly one recipe-user:<kind> tag, and exactly one user per recipe also carries
# recipe-canary:<kind>. The query anchors the tag, so the users' tags never match it; none of these tags may contain
# "release:", which RELEASES_QUERY matches anywhere in a tag list.
RECIPES_QUERY = 'visible(//:package.json, attr("tags", "[\\[ ]recipe:[a-z]+[,\\]]", //...))'
# Release kinds whose releases must each name a recipe; the other kinds keep their own publication recipes.
RECIPE_KINDS = frozenset({"worker"})
# The exact git trailer that really releases every Worker instead of a changed recipe's canary.
RELEASE_ALL_TRAILER = "Release-All: true"
# The serial workerd leaves dominate a full run (9 to 12 minutes on each of three runners), so four runners split them
# and share one cache.
WORKERD_SHARDS = ("workerd-1", "workerd-2", "workerd-3", "workerd-4")
# The serial browser checks (every web UI at three widths) took 7 to 9 minutes on one runner; two runners split them
# and share one cache.
BROWSER_SHARDS = ("browser-1", "browser-2")
# The Node tests, every ESLint run among them, took 15 to 20 minutes on one runner in full runs (2026-12-22).
NODE_SHARDS = ("node-1", "node-2", "node-3")
SHARDED = {"workerd": WORKERD_SHARDS, "browser": BROWSER_SHARDS, "node": NODE_SHARDS}
# Median seconds per public workerd leaf on recent main runs (`metrics.py durations` rewrites it). A leaf
# without a record, such as every Node one, weighs the median, so those deal round-robin.
DURATIONS = Path(__file__).with_name("test_durations.json")
# A shard beyond the first starts only for this many recorded seconds of its family's leaves: setting up one more
# runner takes 40 to 90 seconds, and a small change dealt to every shard mostly paid for that (2026-12-22).
SHARD_SECONDS = 180
# Longest first by their job times in full runs. The matrix keeps this order, so when `max-parallel` holds some back it
# is the short ones that wait.
GROUPS = (*WORKERD_SHARDS, *NODE_SHARDS, *BROWSER_SHARDS, "python", "cpu", "container", "check")
# Leaves whose result depends on the runner as well as the source: CPU bounds and container probes. A run on main
# repeats them even after a green branch run of the same code tree, so Bazel must never serve them from a cache.
MAIN_ALWAYS_TAGS = frozenset({"main_always", "cpu", "container"})
UNCACHED_TAGS = frozenset({"external", "no-cache"})
TD_VERSION = "target-determinator v0.34.0"
# Tree reuse on a main push: `releases.py baseline` verified a green branch run of this code tree and wrote its plan.
# `full` (the same cumulative base) reruns only that plan's main_always leaves; `partial` (another base) plans as usual
# and drops the leaves the branch run already checked green, main_always ones excepted.
VERIFIED_SCOPES = ("full", "partial")
FULL_SCOPE_SELECTOR = "verified branch plan of this tree and base (full scope)"
PARTIAL_SCOPE_NOTE = "leaves the verified branch run checked are not rerun (partial scope)"
# A branch push with an earlier run (`releases.py baseline`): a leaf that run checked whose inputs are the same at its
# commit as here needs no new run. The run may be red or cancelled: only the groups that passed count. The clean VPS
# drill needs a green one.
INCREMENTAL_NOTE = "leaves the branch's run at {ancestor} checked at the same inputs are not rerun (incremental)"
INCREMENTAL_PREFIX = "INCREMENTAL_REUSE "
# Merged scope on a main push (`releases.py baseline`): no green branch run has this tree, but pull requests merged
# since the base have one at their heads, newest first. A leaf such a run checked whose inputs are the same at that
# head as here (Target Determinator from the head, over those leaves only) needs no new run; main_always leaves and
# releases always stay. A failed comparison keeps that head's leaves.
MERGED_LIMIT = 4
MERGED_NOTE = "leaves the merged pull requests' green runs checked at the same inputs are not rerun (merged scope)"
MERGED_PREFIX = "MERGED_REUSE "
MERGED_KEYS = {"head", "run_id", "plan"}
# The fast lane: full scope whose plan reruns and releases nothing on main, planned without Bazel (`releases.py
# baseline` decides it before any Bazel step). Each code names the first thing that keeps a verified plan out of it.
FAST_LANE_REFUSALS = (
    "PLAN_HAS_CHECKS",
    "PLAN_HAS_MAIN_ALWAYS",
    "PLAN_HAS_RECIPES",
    "PLAN_RELEASE_ALL",
    "PLAN_HAS_ARTIFACTS",
    "PLAN_HAS_RELEASES",
)
OBJECT_ID = re.compile(r"[0-9a-f]{40}")
LABEL = re.compile(r"//[A-Za-z0-9_./+=,@~:-]*")
RELEASE_KEYS = {"app", "kind", "target"}


def run(command: list[str], *, cwd: Path | None = None) -> str:
    return subprocess.check_output(command, cwd=cwd, text=True).strip()


def baseline() -> tuple[str, str]:
    if os.environ.get("GITHUB_EVENT_NAME") == "workflow_dispatch":
        return "", "manual dispatch checks the complete check graph"
    if os.environ.get("GITHUB_REF") == "refs/heads/main":
        return (
            "",
            "main without an explicit cumulative base checks the complete check graph",
        )
    head = os.environ.get("GITHUB_SHA") or run(["git", "rev-parse", "HEAD"])
    result = subprocess.run(
        ["git", "merge-base", "origin/main", head],
        capture_output=True,
        text=True,
        check=False,
    )
    return (
        result.stdout.strip(),
        "branch merge base with origin/main"
        if result.returncode == 0
        else "no usable branch base; checking the complete check graph",
    )


def recorded_durations(path: Path = DURATIONS) -> dict[str, int]:
    """The committed seconds per label. A missing file or a stale entry costs only balance, never a test."""
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    seconds = document.get("seconds") if isinstance(document, dict) else None
    if not isinstance(seconds, dict) or not all(
        isinstance(label, str) and label.startswith("//") and type(value) is int and value > 0
        for label, value in seconds.items()
    ):
        raise ValueError(f"{path.name}: seconds must map public labels to positive integers")
    return seconds


def weights(labels: Iterable[str], seconds: Mapping[str, int]) -> dict[str, int]:
    """Recorded seconds; an unrecorded label weighs the (lower) median recorded time, or 1 without any."""
    default = statistics.median_low(seconds.values()) if seconds else 1
    return {label: seconds.get(label, default) for label in labels}


def pack(labels: Iterable[str], shards: Sequence[str], seconds: Mapping[str, int]) -> dict[str, list[str]]:
    """Heaviest first onto the least loaded shard, the lower index on a tie; empty shards are omitted.

    Weights are integers and ties fall to the label and then the shard index, so the result depends only on
    the label set and the recorded times, and equal weights deal the sorted labels round-robin. Leaves for less than
    SHARD_SECONDS a shard take fewer shards.
    """
    weight = weights(labels, seconds)
    shards = shards[: max(1, math.ceil(sum(weight.values()) / SHARD_SECONDS))]
    loads = [0] * len(shards)
    members: list[list[str]] = [[] for _ in shards]
    for label in sorted(weight, key=lambda label: (-weight[label], label)):
        index = min(range(len(shards)), key=lambda index: (loads[index], index))
        loads[index] += weight[label]
        members[index].append(label)
    return {shard: sorted(group) for shard, group in zip(shards, members, strict=True) if group}


def target_groups(xml: str, selected: set[str], durations: Mapping[str, int] | None = None) -> dict[str, list[str]]:
    groups: dict[str, list[str]] = {}
    for rule in ET.fromstring(xml).findall("rule"):
        label = rule.attrib["name"]
        if label not in selected:
            continue
        tags = {item.attrib["value"] for item in rule.findall("./list[@name='tags']/string")}
        if "manual" in tags:
            continue
        group: str | None = next(
            (tag for tag in ("cpu", "browser", "workerd", "container") if tag in tags),
            None,
        )
        if group is None:
            group = {"py_test": "python", "js_test": "node"}.get(rule.attrib["class"], "check")
        groups.setdefault(group, []).append(label)
    for family, shards in SHARDED.items():
        if labels := groups.pop(family, []):
            seconds = recorded_durations() if durations is None else durations
            groups.update(pack(labels, shards, seconds))
    return {group: sorted(targets) for group, targets in sorted(groups.items())}


def main_always_targets(xml: str, selected: set[str]) -> list[str]:
    """The selected leaves main reruns; every such leaf in the scope must opt out of Bazel's caches."""
    labels = []
    for rule in ET.fromstring(xml).findall("rule"):
        tags = {item.attrib["value"] for item in rule.findall("./list[@name='tags']/string")}
        if "manual" in tags or not tags & MAIN_ALWAYS_TAGS:
            continue
        label = rule.attrib["name"]
        if not tags & UNCACHED_TAGS:
            raise ValueError(f"{label}: a main_always, cpu or container test needs the external or no-cache tag")
        if label in selected:
            labels.append(label)
    return sorted(labels)


def verified_plan(path: Path) -> dict:
    """The branch plan `releases.py baseline` verified, refused unless it has the shape of a push plan."""
    return verified_document(json.loads(path.read_text(encoding="utf-8")))


def verified_document(document: object) -> dict:
    """A verified branch plan's document, refused unless it has the shape of a push plan."""

    def labels(value: object) -> bool:
        return isinstance(value, list) and all(isinstance(item, str) and LABEL.fullmatch(item) for item in value)

    def grouped(value: object) -> bool:
        return isinstance(value, dict) and set(value) <= set(GROUPS) and all(labels(group) for group in value.values())

    def records(value: object, keys: set[str] | None = None) -> bool:
        return isinstance(value, list) and all(
            isinstance(item, dict) and (keys is None or set(item) == keys) for item in value
        )

    if not (
        isinstance(document, dict)
        and isinstance(document.get("tree"), str)
        and OBJECT_ID.fullmatch(document["tree"])
        and isinstance(document.get("base"), str)
        and grouped(document.get("groups"))
        and labels(document.get("main_always"))
        and grouped(document.get("main_always_groups", {}))
        and labels(document.get("proven", []))
        and labels(document.get("check_roots"))
        and records(document.get("release_catalog"), RELEASE_KEYS)
        and records(document.get("releases"), RELEASE_KEYS)
        and records(document.get("recipes"))
    ):
        raise ValueError("The verified branch plan is not a push plan")
    return document


def checked_leaves(document: dict) -> set[str]:
    """Every leaf a run's plan proves at its tree: those its groups ran, and those it left out because an earlier run
    of the branch had checked them at the same inputs."""
    return {label for group in document["groups"].values() for label in group} | set(document.get("proven", []))


def full_scope_plan(
    verified: dict,
    *,
    tree: str,
    base: str,
    catalog: dict[str, dict[str, str]],
    recipes: dict[str, dict],
    release_all: bool,
) -> dict:
    """The verified branch plan restricted to its main_always leaves, without Target Determinator.

    That run checked this code tree against this cumulative base, so its selection is the one main would compute: its
    base, check roots, release catalog, releases and recipes are copied after checking that they match this commit
    (tree, base, the catalog and recipes Bazel reads here; every release in that catalog). Only the leaves whose
    result depends on the runner run again. `release_all` is never copied: main reads the trailer over its own range.
    """
    own_catalog = [catalog[label] for label in sorted(catalog)]
    same_tree_and_base(verified, tree, base)
    if verified["release_catalog"] != own_catalog:
        raise ValueError("The verified branch plan's release catalog differs from this commit's")
    if any(item not in own_catalog for item in verified["releases"]):
        raise ValueError("The verified branch plan selects a release outside this commit's catalog")
    if any(recipe not in recipes.values() for recipe in verified["recipes"]):
        raise ValueError("The verified branch plan's recipes differ from this commit's")
    return main_always_plan(verified, tree=tree, base=base, release_all=release_all)


def same_tree_and_base(verified: dict, tree: str, base: str) -> None:
    if verified["tree"] != tree:
        raise ValueError("The verified branch plan has another code tree")
    if verified["base"] != base:
        raise ValueError("The verified branch plan has another cumulative base")


def main_always_plan(verified: dict, *, tree: str, base: str, release_all: bool) -> dict:
    """The full-scope document: the verified plan with only its main_always leaves left to run.

    Their groups come from `main_always_groups`, not from `groups`: an incremental branch plan leaves out of `groups`
    the main_always leaves an earlier run of that branch checked. Only this tree's own plan.py wrote the plan, so the
    field is always there.
    """
    groups = verified.get("main_always_groups", {})
    if sorted(label for members in groups.values() for label in members) != sorted(verified["main_always"]):
        raise ValueError("The verified branch plan does not place each of its main_always leaves in one group")
    return {
        "tree": tree,
        "base": base,
        "reason": "explicit baseline",
        "selector": FULL_SCOPE_SELECTOR,
        "check_roots": verified["check_roots"],
        "groups": groups,
        "release_catalog": verified["release_catalog"],
        "releases": verified["releases"],
        "recipes": verified["recipes"],
        "release_all": release_all,
        "main_always": verified["main_always"],
        "main_always_groups": groups,
    }


def fast_lane_refusal(verified: dict, release_all: bool) -> str:
    """Why main would still run or release something in full scope, as a fixed code (FAST_LANE_REFUSALS), or "".

    It reads what full_scope_plan and `releases.py select` act on, in this order: the groups restricted to the
    main_always leaves (the checks main reruns), the main_always list itself, the changed recipes (a canary release
    and recipe checks), main's own Release-All trailer (every Worker), and the releases, with an artifact or (the
    Website) without one. The branch plan's other leaves passed at this tree and base and full scope never reruns
    them, so they do not count.
    """
    rerun = set(verified["main_always"])
    if any(label in rerun for members in verified["groups"].values() for label in members):
        return "PLAN_HAS_CHECKS"
    if rerun:
        return "PLAN_HAS_MAIN_ALWAYS"
    if verified["recipes"]:
        return "PLAN_HAS_RECIPES"
    if release_all:
        return "PLAN_RELEASE_ALL"
    if any(item["kind"] != "website" for item in verified["releases"]):
        return "PLAN_HAS_ARTIFACTS"
    if verified["releases"]:
        return "PLAN_HAS_RELEASES"
    return ""


def fast_lane_plan(verified: dict, *, tree: str, base: str, release_all: bool) -> dict:
    """The fast lane's full-scope plan, written without Bazel: the document full_scope_plan writes for a verified plan
    that reruns and releases nothing on main.

    The tree and base are checked as there, and a plan with anything to run or release on main is refused, so the fast
    lane only ever writes an empty plan. The release catalog and recipes are not queried again: this tree has the
    BUILD files the branch run's planner queried, and an empty plan releases nothing from the catalog.
    """
    same_tree_and_base(verified, tree, base)
    if refusal := fast_lane_refusal(verified, release_all):
        raise ValueError(f"The fast lane's verified branch plan is not empty ({refusal})")
    return main_always_plan(verified, tree=tree, base=base, release_all=release_all)


def unproven_leaves(selected: set[str], verified: dict, tree: str, main_always: list[str]) -> set[str]:
    """Partial scope: drop the leaves the verified branch run proved at this tree, except main_always ones.

    Releases stay selected, and so does every leaf that run did not prove (its base differed from main's)."""
    if verified["tree"] != tree:
        raise ValueError("The verified branch plan has another code tree")
    return selected - (checked_leaves(verified) - set(main_always))


def verified_head(head: object) -> bool:
    """Whether this is one commit with its run, as `releases.py baseline` writes it (the plan is checked apart)."""
    return (
        isinstance(head, dict)
        and set(head) == MERGED_KEYS
        and isinstance(head["head"], str)
        and OBJECT_ID.fullmatch(head["head"]) is not None
        and isinstance(head["run_id"], str)
        and head["run_id"].isdigit()
    )


def merged_plans(path: Path) -> list[dict]:
    """Merged scope's heads as `releases.py baseline` wrote them, refused unless each has a push plan."""
    heads = json.loads(path.read_text(encoding="utf-8"))
    if not (isinstance(heads, list) and 0 < len(heads) <= MERGED_LIMIT and all(map(verified_head, heads))):
        raise ValueError("The merged heads are not a list of verified heads")
    for head in heads:
        verified_document(head["plan"])
    return heads


def earlier_runs(path: Path) -> dict:
    """A branch push's earlier runs as `releases.py baseline` wrote them, refused unless each has a push plan."""
    runs = json.loads(path.read_text(encoding="utf-8"))
    if not (
        isinstance(runs, dict)
        and set(runs) == {"nearest", "green"}
        and verified_head(runs["nearest"])
        and (runs["green"] is None or verified_head(runs["green"]))
    ):
        raise ValueError("The branch's earlier runs are not a nearest and a green one")
    for run in runs.values():
        if run is not None:
            verified_document(run["plan"])
    return runs


def unchanged_since_runs(
    leaves: set[str],
    releases: Mapping[str, dict[str, str]],
    earlier: dict,
    changed_since: Callable[[str, set[str]], set[str]],
) -> set[str]:
    """A branch push: the leaves its nearest run proved, and the affected releases its nearest green run knew (whose
    drill stands for them), with the inputs they had there.

    One comparison when both are one run, and one INCREMENTAL_REUSE line for each; what a failed one covers counts as
    changed. Labels exist at that commit, since its plan lists them, so no baseline query runs."""
    nearest, green = earlier["nearest"], earlier["green"]
    compared = {nearest["head"]: leaves & checked_leaves(nearest["plan"])}
    if green is not None:
        known = {label for label, item in releases.items() if item in green["plan"]["release_catalog"]}
        compared[green["head"]] = compared.get(green["head"], set()) | known
    unchanged: set[str] = set()
    for head, labels in compared.items():
        outcome = "compared"
        same: set[str] = set()
        if labels:
            try:
                same = labels - changed_since(head, labels)
            except Exception:  # noqa: BLE001 - only the saving is lost: those leaves and releases count as changed.
                outcome = "failed"
        unchanged |= same
        print(f"{INCREMENTAL_PREFIX}head={head} known={len(labels)} unchanged={len(same)} comparison={outcome}")
    return unchanged


def merged_leaves(
    leaves: set[str],
    heads: list[dict],
    main_always: Iterable[str],
    changed_since: Callable[[str, set[str]], set[str]],
) -> set[str]:
    """Merged scope: drop each leaf a merged head's green run proved whose inputs are unchanged since that head.

    Heads go newest first, each over the leaves still left that its plan proves, main_always ones excepted;
    `changed_since(head, labels)` names those whose inputs differ here (Target Determinator). One MERGED_REUSE line per
    head; a failed comparison keeps that head's leaves.
    """
    rerun = set(main_always)
    for head in heads:
        proven = (leaves & checked_leaves(head["plan"])) - rerun
        outcome = "compared"
        dropped: set[str] = set()
        if proven:
            try:
                dropped = proven - changed_since(head["head"], proven)
            except Exception:  # noqa: BLE001 - only the saving is lost: that head's leaves run.
                outcome = "failed"
        leaves = leaves - dropped
        print(
            f"{MERGED_PREFIX}head={head['head']} run={head['run_id']} proven={len(proven)} dropped={len(dropped)}"
            f" comparison={outcome}"
        )
    return leaves


def write_plan(path: Path, plan: dict) -> None:
    path.write_text(json.dumps(plan, indent=2) + "\n", encoding="utf-8")
    groups = plan["groups"]
    matrix = ci_matrix(groups)
    if output := os.environ.get("GITHUB_OUTPUT"):
        with open(output, "a", encoding="utf-8") as handle:
            handle.write("matrix=" + json.dumps(matrix, separators=(",", ":")) + "\n")
            handle.write("has_work=" + str(bool(groups)).lower() + "\n")
            handle.write("base=" + plan["base"] + "\n")
            handle.write("tree=" + plan["tree"] + "\n")
    print(f"{plan['reason']}; {plan['selector']}: {sum(map(len, groups.values()))} targets in {len(groups)} groups")


def source_tree() -> str:
    """The checked-out commit's code tree: equal trees build equal Worker archives whatever the commit SHA."""
    return run(["git", "rev-parse", "HEAD^{tree}"])


def cache_family(group: str) -> str:
    return next((family for family, shards in SHARDED.items() if group in shards), group)


def ci_matrix(groups: dict[str, list[str]]) -> dict[str, list[dict[str, str]]]:
    return {
        "include": [{"group": group, "cache": cache_family(group)} for group in sorted(groups, key=GROUPS.index)],
    }


def leaf_query(roots: list[str]) -> str:
    return test_leaves("set(" + " ".join(sorted(set(roots))) + ")")


def test_leaves(roots: str) -> str:
    leaves = f"tests({roots})"
    return rf'{leaves} except attr("tags", "\bmanual\b", {leaves})'


def dispatch_releases(catalog: dict[str, dict[str, str]], app: str) -> dict[str, dict[str, str]]:
    if not app:
        return catalog
    from releases import select

    chosen = {(item["kind"], item["app"]) for item in select(list(catalog.values()), [], app)}
    return {label: item for label, item in catalog.items() if (item["kind"], item["app"]) in chosen}


def dispatch_check_roots(
    roots: list[str],
    selected_releases: dict[str, dict[str, str]],
    app: str,
) -> list[str]:
    if not app or app == "all":
        return roots
    packages = {item["target"].split(":")[0] for item in selected_releases.values()}
    missing = packages - {root.split(":")[0] for root in roots}
    if missing:
        raise ValueError("Requested apps have no public :check facade: " + ", ".join(sorted(missing)))
    return [
        root
        for root in roots
        if root.split(":")[0] in packages
        or root.removeprefix("//").split("/", 1)[0].split(":", 1)[0]
        in {"proto", "contracts", "packages", "tools", ".github", "infra"}
    ]


def query_labels(bazel: str, startup: list[str], query: str) -> list[str]:
    repository_cache = "--repository_cache=" + str(Path.home() / ".cache/personal-cloud-bazel/repository")
    labels = run([bazel, *startup, "query", query, "--output=label", repository_cache])
    return sorted(set(labels.splitlines()))


def check_coverage(bazel: str, startup: list[str]) -> None:
    """Check the entire current graph before dispatch or affected-target selection narrows the plan."""
    if missing := query_labels(bazel, startup, UNCOVERED_TESTS):
        raise RuntimeError("Tests outside all public :check facades: " + ", ".join(missing))
    if hidden := query_labels(bazel, startup, HIDDEN_RELEASES):
        raise RuntimeError("Release targets invisible to //:package.json: " + ", ".join(hidden))


def check_scope(
    bazel: str,
    startup: list[str],
    app: str = "",
    selected_releases: dict[str, dict[str, str]] | None = None,
) -> tuple[list[str], str, str]:
    roots = query_labels(bazel, startup, ROOTS_QUERY)
    if not roots:
        raise RuntimeError("No public :check facades were found")
    roots = dispatch_check_roots(roots, selected_releases or {}, app)
    # Discover the leaf closure without configured analysis. The TD call receives
    # its literal candidates so excluded containers never enter cquery's universe.
    query = leaf_query(roots)
    xml = query_xml(bazel, startup, query)
    return roots, query, xml


def rule_tags(rule: ET.Element) -> list[str]:
    return [item.attrib["value"] for item in rule.findall("./list[@name='tags']/string")]


def release_metadata(xml: str) -> dict[str, dict[str, str]]:
    releases = {}
    identities = set()
    for rule in ET.fromstring(xml).findall("rule"):
        label = rule.attrib["name"]
        tags = rule_tags(rule)
        release_tags = [tag for tag in tags if tag.startswith("release:")]
        artifacts = [tag.removeprefix("artifact:") for tag in tags if tag.startswith("artifact:")]
        if rule.attrib["class"] != "filegroup" or len(release_tags) != 1 or len(artifacts) != 1:
            raise ValueError(f"{label}: release facade needs one release tag and one artifact tag on a filegroup")
        parts = release_tags[0].split(":")
        if len(parts) != 3 or parts[1] not in RELEASE_KINDS or not re.fullmatch(r"[a-z][a-z0-9-]*", parts[2]):
            raise ValueError(f"{label}: invalid release kind or app identifier")
        owner = re.fullmatch(r"//([a-z][a-z0-9-]*):[^/:]+", label)
        artifact = re.fullmatch(r"//([a-z][a-z0-9-]*):[A-Za-z0-9_.+-]+", artifacts[0])
        if owner is None or artifact is None or owner[1] != artifact[1]:
            raise ValueError(f"{label}: artifact must be a target in the same app root package")
        identity = (parts[1], parts[2])
        if identity in identities:
            raise ValueError(f"{label}: duplicate release kind/app identity")
        identities.add(identity)
        releases[label] = {"app": parts[2], "kind": parts[1], "target": artifacts[0]}
    return releases


def recipe_metadata(xml: str, releases_xml: str) -> dict[str, dict]:
    """Recipe facades by label: {kind, target, users (sorted apps), canary}, from the recipe query and the release
    query.

    Every release of a kind in RECIPE_KINDS names one existing recipe of its own kind, each recipe has exactly one
    canary among its users, and a release of another kind carries no recipe tag."""
    recipes: dict[str, dict] = {}
    for rule in ET.fromstring(xml).findall("rule"):
        label = rule.attrib["name"]
        tags = rule_tags(rule)
        kinds = [tag.removeprefix("recipe:") for tag in tags if re.fullmatch(r"recipe:[a-z]+", tag)]
        if (
            rule.attrib["class"] != "filegroup"
            or len(kinds) != 1
            or kinds[0] not in RECIPE_KINDS
            or any("release:" in tag or tag.startswith(("artifact:", "recipe-")) for tag in tags)
        ):
            raise ValueError(
                f"{label}: a recipe facade is a filegroup with one recipe:<kind> tag of a recipe kind"
                " and no release tag"
            )
        if any(recipe["kind"] == kinds[0] for recipe in recipes.values()):
            raise ValueError(f"{label}: duplicate {kinds[0]} recipe")
        recipes[label] = {"kind": kinds[0], "target": label, "users": [], "canary": ""}
    by_kind = {recipe["kind"]: recipe for recipe in recipes.values()}
    for rule in ET.fromstring(releases_xml).findall("rule"):
        label = rule.attrib["name"]
        tags = rule_tags(rule)
        release = [tag.split(":") for tag in tags if tag.startswith("release:")]
        if len(release) != 1 or len(release[0]) != 3:
            raise ValueError(f"{label}: release facade needs one release tag")
        _, kind, app = release[0]
        users = [tag.removeprefix("recipe-user:") for tag in tags if tag.startswith("recipe-user:")]
        canaries = [tag.removeprefix("recipe-canary:") for tag in tags if tag.startswith("recipe-canary:")]
        if kind not in RECIPE_KINDS:
            if users or canaries:
                raise ValueError(f"{label}: a {kind} release uses no shared recipe")
            continue
        if users != [kind] or kind not in by_kind:
            raise ValueError(
                f"{label}: a {kind} release names an existing recipe with exactly one recipe-user:{kind} tag"
            )
        if canaries not in ([], [kind]):
            raise ValueError(f"{label}: a release can be the canary of its own recipe only")
        recipe = by_kind[kind]
        recipe["users"].append(app)
        if canaries:
            if recipe["canary"]:
                raise ValueError(f"{label}: the {kind} recipe has two canaries")
            recipe["canary"] = app
    for label, recipe in recipes.items():
        if not recipe["canary"]:
            raise ValueError(f"{label}: the recipe needs one recipe-canary:{recipe['kind']} user")
        recipe["users"].sort()
    return recipes


def query_xml(bazel: str, startup: list[str], query: str) -> str:
    return run(
        [
            bazel,
            *startup,
            "query",
            query,
            "--output=xml",
            "--repository_cache=" + str(Path.home() / ".cache/personal-cloud-bazel/repository"),
        ]
    )


def release_scope(bazel: str, startup: list[str], query: str) -> dict[str, dict[str, str]]:
    return release_metadata(query_xml(bazel, startup, query))


def recipe_scope(bazel: str, startup: list[str], query: str) -> dict[str, dict]:
    return recipe_metadata(query_xml(bazel, startup, RECIPES_QUERY), query_xml(bazel, startup, query))


def release_all(base: str) -> bool:
    """Whether a commit in base..HEAD carries the git trailer `Release-All: true`, exactly (key and lowercase value as
    git parses trailers: in the final trailer block, never a line in the body). Without a base everything is
    selected."""
    if not base:
        return False
    trailers = run(["git", "log", "--format=%(trailers:only,unfold)", "--end-of-options", base + "..HEAD"])
    return RELEASE_ALL_TRAILER in trailers.splitlines()


def selection_query(tests: str, releases: dict[str, dict[str, str]]) -> str:
    if not releases:
        return tests
    return "(" + tests + ") union set(" + " ".join(sorted(releases)) + ")"


def baseline_targets(base: str, bazel: str, startup: list[str], include_releases: bool) -> set[str] | None:
    """Discover eligible baseline targets without configuring their dependencies."""
    if not base:
        return None
    revision = run(["git", "rev-parse", "--verify", "--end-of-options", base + "^{commit}"])
    module = subprocess.run(
        ["git", "cat-file", "-e", revision + ":MODULE.bazel"],
        capture_output=True,
        check=False,
    )
    if module.returncode:
        return None

    query = test_leaves(ROOTS_QUERY)
    if include_releases:
        query = f"({query}) union ({RELEASES_QUERY}) union ({RECIPES_QUERY})"
    with tempfile.TemporaryDirectory(prefix="bazel-ci-base-") as temporary:
        source = Path(temporary) / "source"
        run(
            [
                "git",
                "-c",
                "submodule.recurse=false",
                "worktree",
                "add",
                "--detach",
                "--quiet",
                str(source),
                revision,
            ]
        )
        try:
            labels = run(
                [
                    bazel,
                    *startup,
                    "--batch",
                    f"--output_base={Path(temporary) / 'bazel'}",
                    "query",
                    query,
                    "--output=label",
                    "--repository_cache=" + str(Path.home() / ".cache/personal-cloud-bazel/repository"),
                ],
                cwd=source,
            )
            return set(labels.splitlines())
        finally:
            run(["git", "worktree", "remove", "--force", str(source)])


def affected_targets(
    base: str,
    bazel: str,
    determinator: str,
    startup: list[str],
    *,
    candidates: set[str],
    before: set[str] | None,
) -> tuple[set[str], str]:
    if not base:
        return candidates, "all"
    if before is None:
        return candidates, "base has no MODULE.bazel; all current targets"
    added = candidates - before
    shared = candidates & before
    repository_cache = "--repository_cache=" + str(Path.home() / ".cache/personal-cloud-bazel/repository")
    if added:
        # Target Determinator filters incompatible shared targets. Do the same for additions.
        compatible = run(
            [
                bazel,
                *startup,
                "cquery",
                "set(" + " ".join(sorted(added)) + ")",
                "--output=starlark",
                '--starlark:expr=str(target.label) if "IncompatiblePlatformProvider" not in providers(target) else ""',
                repository_cache,
            ]
        )
        added.intersection_update(label.removeprefix("@@") for label in compatible.splitlines())
    if not shared:
        return added, "no shared targets with the baseline"
    if run([determinator, "--version"]) != TD_VERSION:
        raise RuntimeError("Target Determinator must be v0.34.0")
    executable = shutil.which(bazel)
    if executable is None:
        raise RuntimeError("The Bazel executable is unavailable")
    command = [
        determinator,
        "--bazel=" + executable,
        "--targets=set(" + " ".join(sorted(shared)) + ")",
        "--nocache_results",
        "--before-query-error-behavior=fatal",
        "--bazel-opts=" + repository_cache,
    ]
    command += ["--bazel-startup-opts=" + option for option in startup]
    selected = run([*command, base]).splitlines()
    return added | shared.intersection(selected), "Target Determinator v0.34.0"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bazel", default="bazel")
    parser.add_argument("--determinator", default="target-determinator")
    parser.add_argument("--bazel-startup-option", action="append", default=[])
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument(
        "--app",
        default="",
        help="Dispatch all, both (Todofy/Mail Hero), or one release app",
    )
    parser.add_argument("--base", help="Use an explicit already-resolved baseline for local validation")
    parser.add_argument(
        "--release-input-query",
        nargs="?",
        const=RELEASES_QUERY,
        help="Include tagged public release facades; requires an explicit cumulative --base",
    )
    parser.add_argument(
        "--verified-plan",
        type=Path,
        help="The branch plan `releases.py baseline` verified for this main push (tree reuse)",
    )
    parser.add_argument(
        "--verified-scope",
        choices=VERIFIED_SCOPES,
        help="full: rerun only the verified plan's main_always leaves; partial: drop the leaves it checked",
    )
    parser.add_argument(
        "--earlier-runs",
        type=Path,
        help="A branch push: the branch's nearest run that proved a leaf and its nearest green one, each with its"
        " commit and what it proved (releases.py baseline); leaves with the same inputs there are not rerun",
    )
    parser.add_argument(
        "--merged-plans",
        type=Path,
        help="Merged scope on a main push: the merged pull requests' heads, runs and plans releases.py verified",
    )
    parser.add_argument(
        "--fast-lane",
        action="store_true",
        help="full scope that reruns and releases nothing (releases.py baseline decided it): planned without Bazel",
    )
    args = parser.parse_args()
    if args.fast_lane and args.verified_scope != "full":
        parser.error("--fast-lane applies only to --verified-scope full")
    if args.release_input_query is not None and args.base is None:
        parser.error("release comparison requires an explicit cumulative --base")
    if (args.verified_plan is None) != (args.verified_scope is None):
        parser.error("--verified-plan and --verified-scope go together")
    if (args.verified_plan is not None or args.merged_plans is not None) and (
        args.app or args.release_input_query is None
    ):
        parser.error("a verified branch plan applies only to a push plan with the release catalog")
    if args.merged_plans is not None and (args.verified_plan is not None or args.earlier_runs is not None):
        parser.error("--merged-plans is its own scope, without --verified-plan or --earlier-runs")
    if args.app and args.release_input_query is None:
        parser.error("--app requires the release catalog from --release-input-query")
    if args.earlier_runs is not None and (
        args.verified_plan is not None or args.app or args.release_input_query is None
    ):
        parser.error("--earlier-runs applies only to a branch push plan with the release catalog")
    # Read and shape-check the verified plan before any Bazel work.
    verified = verified_plan(args.verified_plan) if args.verified_plan else None
    merged = merged_plans(args.merged_plans) if args.merged_plans else None
    earlier = earlier_runs(args.earlier_runs) if args.earlier_runs else None
    base, reason = (args.base, "explicit baseline") if args.base is not None else baseline()
    if args.fast_lane and verified is not None:
        # The Changes job skipped the Bazel set-up and the repository cache for it, so no Bazel command runs here.
        print("Fast lane: the verified branch plan reruns and releases nothing; planned without Bazel")
        write_plan(
            args.output,
            fast_lane_plan(verified, tree=source_tree(), base=base, release_all=release_all(base)),
        )
        return
    check_coverage(args.bazel, args.bazel_startup_option)
    catalog = (
        release_scope(args.bazel, args.bazel_startup_option, args.release_input_query)
        if args.release_input_query is not None
        else {}
    )
    releases = dispatch_releases(catalog, args.app)
    # A dispatch names its releases; only a push compares the shared recipes and reads the Release-All trailer.
    pushed = args.release_input_query is not None and not args.app
    recipes = recipe_scope(args.bazel, args.bazel_startup_option, args.release_input_query) if pushed else {}
    if args.verified_scope == "full" and verified is not None:
        write_plan(
            args.output,
            full_scope_plan(
                verified,
                tree=source_tree(),
                base=base,
                catalog=catalog,
                recipes=recipes,
                release_all=release_all(base),
            ),
        )
        return
    roots, _, xml = check_scope(
        args.bazel,
        args.bazel_startup_option,
        args.app,
        releases,
    )
    candidates = {rule.attrib["name"] for rule in ET.fromstring(xml).findall("rule")}
    # Compare only labels from both graphs. New leaves and release facades are affected by definition.
    before = baseline_targets(base, args.bazel, args.bazel_startup_option, args.release_input_query is not None)
    selected, selector = affected_targets(
        base,
        args.bazel,
        args.determinator,
        args.bazel_startup_option,
        candidates=candidates | releases.keys() | recipes.keys(),
        before=before,
    )
    main_always = main_always_targets(xml, selected)
    tree = source_tree()

    def changed_since(head: str, labels: set[str]) -> set[str]:
        return affected_targets(
            head, args.bazel, args.determinator, args.bazel_startup_option, candidates=labels, before=labels
        )[0]

    leaves = set(selected)
    proven: set[str] = set()
    if verified is not None:
        leaves = unproven_leaves(selected, verified, tree, main_always)
        selector += "; " + PARTIAL_SCOPE_NOTE
    if merged is not None:
        leaves = merged_leaves(leaves, merged, main_always, changed_since)
        selector += "; " + MERGED_NOTE
    # The releases a branch's own jobs still have to prove: without an earlier green run, every affected one.
    unproven = releases.keys() & selected
    if earlier is not None:
        # Releases, recipes and main_always keep the full selection: main may reuse this plan as its own.
        unchanged = unchanged_since_runs(leaves, {label: releases[label] for label in unproven}, earlier, changed_since)
        proven = (leaves & unchanged) - releases.keys()
        leaves, unproven = leaves - unchanged, unproven - unchanged
        selector += "; " + INCREMENTAL_NOTE.format(ancestor=earlier["nearest"]["head"])
    groups = target_groups(xml, leaves)
    write_plan(
        args.output,
        {
            "tree": tree,
            "base": base,
            "reason": reason,
            "selector": selector,
            "check_roots": roots,
            "groups": groups,
            "proven": sorted(proven),
            "release_catalog": [catalog[label] for label in sorted(catalog)],
            "releases": [releases[label] for label in sorted(releases) if label in selected],
            # Those also affected since the branch's nearest green run, which passed the drill for the others
            # (.github/scripts/vps_drill_needed.py).
            "unproven_releases": [releases[label] for label in sorted(unproven)],
            # Affected shared recipes: releases.py really releases each one's canary and checks its other users.
            "recipes": [recipes[label] for label in sorted(recipes) if label in selected],
            "release_all": pushed and release_all(base),
            "main_always": main_always,
            "main_always_groups": target_groups(xml, set(main_always)),
        },
    )


if __name__ == "__main__":
    main()
