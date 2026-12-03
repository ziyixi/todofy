"""Select affected leaves of public check facades and group compatible tests for CI."""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import statistics
import subprocess
import tempfile
import xml.etree.ElementTree as ET
from collections.abc import Iterable, Mapping, Sequence
from pathlib import Path

ROOTS_QUERY = 'visible(//:package.json, filter(":check$", //...))'
RELEASES_QUERY = 'visible(//:package.json, attr("tags", "release:", //...))'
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
# The serial workerd leaves dominate a full run, so three runners split them and share one cache.
WORKERD_SHARDS = ("workerd-1", "workerd-2", "workerd-3")
# Median seconds per public workerd leaf on recent main runs (`metrics.py durations` rewrites it).
DURATIONS = Path(__file__).with_name("test_durations.json")
GROUPS = ("node", "python", "browser", *WORKERD_SHARDS, "cpu", "container", "check")
# Leaves whose result depends on the runner as well as the source: CPU bounds and container probes. A run on main
# repeats them even after a green branch run of the same code tree, so Bazel must never serve them from a cache.
MAIN_ALWAYS_TAGS = frozenset({"main_always", "cpu", "container"})
UNCACHED_TAGS = frozenset({"external", "no-cache"})
TD_VERSION = "target-determinator v0.34.0"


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
        isinstance(label, str)
        and label.startswith("//")
        and type(value) is int
        and value > 0
        for label, value in seconds.items()
    ):
        raise ValueError(
            f"{path.name}: seconds must map public labels to positive integers"
        )
    return seconds


def weights(labels: Iterable[str], seconds: Mapping[str, int]) -> dict[str, int]:
    """Recorded seconds; an unrecorded label weighs the (lower) median recorded time, or 1 without any."""
    default = statistics.median_low(seconds.values()) if seconds else 1
    return {label: seconds.get(label, default) for label in labels}


def pack(
    labels: Iterable[str], shards: Sequence[str], seconds: Mapping[str, int]
) -> dict[str, list[str]]:
    """Heaviest first onto the least loaded shard, the lower index on a tie; empty shards are omitted.

    Weights are integers and ties fall to the label and then the shard index, so the result depends only on
    the label set and the recorded times, and equal weights deal the sorted labels round-robin.
    """
    weight = weights(labels, seconds)
    loads = [0] * len(shards)
    members: list[list[str]] = [[] for _ in shards]
    for label in sorted(weight, key=lambda label: (-weight[label], label)):
        index = min(range(len(shards)), key=lambda index: (loads[index], index))
        loads[index] += weight[label]
        members[index].append(label)
    return {shard: sorted(group) for shard, group in zip(shards, members) if group}


def target_groups(
    xml: str, selected: set[str], durations: Mapping[str, int] | None = None
) -> dict[str, list[str]]:
    groups: dict[str, list[str]] = {}
    for rule in ET.fromstring(xml).findall("rule"):
        label = rule.attrib["name"]
        if label not in selected:
            continue
        tags = {
            item.attrib["value"] for item in rule.findall("./list[@name='tags']/string")
        }
        if "manual" in tags:
            continue
        group = next(
            (tag for tag in ("cpu", "browser", "workerd", "container") if tag in tags),
            None,
        )
        if group is None:
            group = {"py_test": "python", "js_test": "node"}.get(
                rule.attrib["class"], "check"
            )
        groups.setdefault(group, []).append(label)
    if workerd := groups.pop("workerd", []):
        seconds = recorded_durations() if durations is None else durations
        groups.update(pack(workerd, WORKERD_SHARDS, seconds))
    return {group: sorted(targets) for group, targets in sorted(groups.items())}


def main_always_targets(xml: str, selected: set[str]) -> list[str]:
    """The selected leaves main reruns; every such leaf in the scope must opt out of Bazel's caches."""
    labels = []
    for rule in ET.fromstring(xml).findall("rule"):
        tags = {
            item.attrib["value"] for item in rule.findall("./list[@name='tags']/string")
        }
        if "manual" in tags or not tags & MAIN_ALWAYS_TAGS:
            continue
        label = rule.attrib["name"]
        if not tags & UNCACHED_TAGS:
            raise ValueError(
                f"{label}: a main_always, cpu or container test needs the external or no-cache tag"
            )
        if label in selected:
            labels.append(label)
    return sorted(labels)


def source_tree() -> str:
    """The checked-out commit's code tree: equal trees build equal Worker archives whatever the commit SHA."""
    return run(["git", "rev-parse", "HEAD^{tree}"])


def cache_family(group: str) -> str:
    return "workerd" if group in WORKERD_SHARDS else group


def ci_matrix(groups: dict[str, list[str]]) -> dict[str, list[dict[str, str]]]:
    return {
        "include": [{"group": group, "cache": cache_family(group)} for group in groups]
    }


def leaf_query(roots: list[str], resume_vps_release: bool = False) -> str:
    return test_leaves("set(" + " ".join(sorted(set(roots))) + ")", resume_vps_release)


def test_leaves(roots: str, resume_vps_release: bool = False) -> str:
    leaves = f"tests({roots})"
    query = leaves + ' except attr("tags", "manual", ' + leaves + ")"
    if resume_vps_release:
        query += ' except attr("tags", "container", ' + leaves + ")"
    return query


def dispatch_releases(
    catalog: dict[str, dict[str, str]], app: str
) -> dict[str, dict[str, str]]:
    if not app:
        return catalog
    from releases import select

    chosen = {
        (item["kind"], item["app"]) for item in select(list(catalog.values()), [], app)
    }
    return {
        label: item
        for label, item in catalog.items()
        if (item["kind"], item["app"]) in chosen
    }


def dispatch_check_roots(
    roots: list[str],
    selected_releases: dict[str, dict[str, str]],
    app: str,
    resume_vps_release: bool = False,
) -> list[str]:
    if not app or app == "all":
        return roots
    packages = {item["target"].split(":")[0] for item in selected_releases.values()}
    if resume_vps_release and app == "codex-gateway":
        packages.add("//platform")
    missing = packages - {root.split(":")[0] for root in roots}
    if missing:
        raise ValueError(
            "Requested apps have no public :check facade: " + ", ".join(sorted(missing))
        )
    return [
        root
        for root in roots
        if root.split(":")[0] in packages
        or root.removeprefix("//").split("/", 1)[0].split(":", 1)[0]
        in {"proto", "contracts", "packages", "tools", ".github", "infra"}
    ]


def check_scope(
    bazel: str,
    startup: list[str],
    app: str = "",
    resume_vps_release: bool = False,
    selected_releases: dict[str, dict[str, str]] | None = None,
) -> tuple[list[str], str, str]:
    repository_cache = "--repository_cache=" + str(
        Path.home() / ".cache/personal-cloud-bazel/repository"
    )
    roots = sorted(
        set(
            run(
                [
                    bazel,
                    *startup,
                    "query",
                    ROOTS_QUERY,
                    "--output=label",
                    repository_cache,
                ]
            ).splitlines()
        )
    )
    if not roots:
        raise RuntimeError("No public :check facades were found")
    roots = dispatch_check_roots(
        roots, selected_releases or {}, app, resume_vps_release
    )
    # Discover the leaf closure without configured analysis. The TD call receives
    # its literal candidates so excluded containers never enter cquery's universe.
    query = leaf_query(roots, resume_vps_release)
    xml = run([bazel, *startup, "query", query, "--output=xml", repository_cache])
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
        artifacts = [
            tag.removeprefix("artifact:") for tag in tags if tag.startswith("artifact:")
        ]
        if (
            rule.attrib["class"] != "filegroup"
            or len(release_tags) != 1
            or len(artifacts) != 1
        ):
            raise ValueError(
                f"{label}: release facade needs one release tag and one artifact tag on a filegroup"
            )
        parts = release_tags[0].split(":")
        if (
            len(parts) != 3
            or parts[1] not in RELEASE_KINDS
            or not re.fullmatch(r"[a-z][a-z0-9-]*", parts[2])
        ):
            raise ValueError(f"{label}: invalid release kind or app identifier")
        owner = re.fullmatch(r"//([a-z][a-z0-9-]*):[^/:]+", label)
        artifact = re.fullmatch(r"//([a-z][a-z0-9-]*):[A-Za-z0-9_.+-]+", artifacts[0])
        if owner is None or artifact is None or owner[1] != artifact[1]:
            raise ValueError(
                f"{label}: artifact must be a target in the same app root package"
            )
        identity = (parts[1], parts[2])
        if identity in identities:
            raise ValueError(f"{label}: duplicate release kind/app identity")
        identities.add(identity)
        releases[label] = {"app": parts[2], "kind": parts[1], "target": artifacts[0]}
    return releases


def recipe_metadata(xml: str, releases_xml: str) -> dict[str, dict]:
    """Recipe facades by label: {kind, target, users (sorted apps), canary}, from the recipe query and the release query.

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
                f"{label}: a recipe facade is a filegroup with one recipe:<kind> tag of a recipe kind and no release tag"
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
            raise ValueError(f"{label}: a {kind} release names an existing recipe with exactly one recipe-user:{kind} tag")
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
            "--repository_cache="
            + str(Path.home() / ".cache/personal-cloud-bazel/repository"),
        ]
    )


def release_scope(
    bazel: str, startup: list[str], query: str
) -> dict[str, dict[str, str]]:
    return release_metadata(query_xml(bazel, startup, query))


def recipe_scope(bazel: str, startup: list[str], query: str) -> dict[str, dict]:
    return recipe_metadata(
        query_xml(bazel, startup, RECIPES_QUERY), query_xml(bazel, startup, query)
    )


def release_all(base: str) -> bool:
    """Whether a commit in base..HEAD carries the git trailer `Release-All: true`, exactly (key and lowercase value as
    git parses trailers: in the final trailer block, never a line in the body). Without a base everything is selected."""
    if not base:
        return False
    trailers = run(
        ["git", "log", "--format=%(trailers:only,unfold)", "--end-of-options", base + "..HEAD"]
    )
    return RELEASE_ALL_TRAILER in trailers.splitlines()


def selection_query(tests: str, releases: dict[str, dict[str, str]]) -> str:
    if not releases:
        return tests
    return "(" + tests + ") union set(" + " ".join(sorted(releases)) + ")"


def baseline_targets(
    base: str, bazel: str, startup: list[str], include_releases: bool
) -> set[str] | None:
    """Discover eligible baseline targets without configuring their dependencies."""
    if not base:
        return None
    revision = run(
        ["git", "rev-parse", "--verify", "--end-of-options", base + "^{commit}"]
    )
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
                    "--repository_cache="
                    + str(Path.home() / ".cache/personal-cloud-bazel/repository"),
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
    candidates: set[str],
    before: set[str] | None,
) -> tuple[set[str], str]:
    if not base:
        return candidates, "all"
    if before is None:
        return candidates, "base has no MODULE.bazel; all current targets"
    added = candidates - before
    shared = candidates & before
    repository_cache = "--repository_cache=" + str(
        Path.home() / ".cache/personal-cloud-bazel/repository"
    )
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
        added.intersection_update(
            label.removeprefix("@@") for label in compatible.splitlines()
        )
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
    selected = run(command + [base]).splitlines()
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
    parser.add_argument(
        "--resume-vps-release",
        action="store_true",
        help="Check source without building images for an explicit VPS continuation",
    )
    parser.add_argument(
        "--base", help="Use an explicit already-resolved baseline for local validation"
    )
    parser.add_argument(
        "--release-input-query",
        nargs="?",
        const=RELEASES_QUERY,
        help="Include tagged public release facades; requires an explicit cumulative --base",
    )
    args = parser.parse_args()
    if args.release_input_query is not None and args.base is None:
        parser.error("release comparison requires an explicit cumulative --base")
    if args.app and args.release_input_query is None:
        parser.error("--app requires the release catalog from --release-input-query")
    if args.resume_vps_release and args.app not in {
        "newsletter",
        "platform",
        "codex-gateway",
    }:
        parser.error("--resume-vps-release requires one VPS application")
    base, reason = (
        (args.base, "explicit baseline") if args.base is not None else baseline()
    )
    catalog = (
        release_scope(args.bazel, args.bazel_startup_option, args.release_input_query)
        if args.release_input_query is not None
        else {}
    )
    releases = dispatch_releases(catalog, args.app)
    # A dispatch names its releases; only a push compares the shared recipes and reads the Release-All trailer.
    pushed = args.release_input_query is not None and not args.app
    recipes = (
        recipe_scope(args.bazel, args.bazel_startup_option, args.release_input_query)
        if pushed
        else {}
    )
    roots, _, xml = check_scope(
        args.bazel,
        args.bazel_startup_option,
        args.app,
        args.resume_vps_release,
        releases,
    )
    candidates = {rule.attrib["name"] for rule in ET.fromstring(xml).findall("rule")}
    if args.resume_vps_release:
        releases = {
            label: item for label, item in releases.items() if item["kind"] != "image"
        }
    # Compare only labels from both graphs. New leaves and release facades are affected by definition.
    before = baseline_targets(
        base, args.bazel, args.bazel_startup_option, args.release_input_query is not None
    )
    selected, selector = affected_targets(
        base,
        args.bazel,
        args.determinator,
        args.bazel_startup_option,
        candidates | releases.keys() | recipes.keys(),
        before,
    )
    groups = target_groups(xml, selected)
    tree = source_tree()
    plan = {
        "tree": tree,
        "base": base,
        "reason": reason,
        "selector": selector,
        "check_roots": roots,
        "groups": groups,
        "release_catalog": [catalog[label] for label in sorted(catalog)],
        "releases": [
            releases[label] for label in sorted(releases) if label in selected
        ],
        # Affected shared recipes: releases.py really releases each one's canary and checks its other users.
        "recipes": [recipes[label] for label in sorted(recipes) if label in selected],
        "release_all": pushed and release_all(base),
        "main_always": main_always_targets(xml, selected),
    }
    args.output.write_text(json.dumps(plan, indent=2) + "\n", encoding="utf-8")
    matrix = ci_matrix(groups)
    if output := os.environ.get("GITHUB_OUTPUT"):
        with open(output, "a", encoding="utf-8") as handle:
            handle.write("matrix=" + json.dumps(matrix, separators=(",", ":")) + "\n")
            handle.write("has_work=" + str(bool(groups)).lower() + "\n")
            handle.write("base=" + base + "\n")
            handle.write("tree=" + tree + "\n")
    print(
        f"{reason}; {selector}: {sum(map(len, groups.values()))} targets in {len(groups)} groups"
    )


if __name__ == "__main__":
    main()
