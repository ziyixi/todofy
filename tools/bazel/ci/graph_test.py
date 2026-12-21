"""Exercise public-root closure and affected leaves with real Bazel, Git and Target Determinator."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path

import plan

EXPECTED_ROOTS = {
    "//app:check",
    "//packages/new-lib:check",
    "//proto:check",
    "//tools:check",
    "//infra:check",
    "//newsletter:check",
    "//platform:check",
}
EXPECTED_LEAVES = {
    "//app:covered_test",
    "//packages/new-lib:leaf_test",
    "//proto:leaf_test",
    "//tools:leaf_test",
    "//infra:leaf_test",
    "//newsletter:source_test",
    "//newsletter:container_test",
    "//platform:source_test",
    "//platform:container_test",
}
IMAGE_LEAVES = {
    "//newsletter:source_test",
    "//newsletter:container_test",
    "//platform:source_test",
    "//platform:container_test",
}
EXPECTED_RELEASES = {
    "//app:release": {
        "app": "app",
        "kind": "worker",
        "target": "//app:artifact",
    },
    "//app2:release": {
        "app": "app2",
        "kind": "worker",
        "target": "//app2:artifact",
    },
    **{
        "//" + app + ":release": {
            "app": app,
            "kind": "image",
            "target": "//" + app + ":artifact",
        }
        for app in ["newsletter", "platform"]
    },
}
EXPECTED_RECIPE = {
    "kind": "worker",
    "target": "//tools:worker_recipe",
    "users": ["app", "app2"],
    "canary": "app",
}


def capture(command: list[str], cwd: Path) -> str:
    return subprocess.check_output(command, cwd=cwd, text=True).strip()


def fixture_files() -> dict[str, str]:
    """The synthetic repository: public roots, a private root, an orphan leaf, Worker and image releases and a
    shared recipe."""
    files = {
        "MODULE.bazel": 'module(name = "root_scope_fixture")\n',
        "BUILD.bazel": 'exports_files(["package.json"])\n',
        "package.json": '{"name":"synthetic-root-scope","private":true}\n',
        ".gitignore": "bazel-*\nMODULE.bazel.lock\n",
        ".bazelrc": "common --lockfile_mode=off\n",
        "test_rule.bzl": """def _test_impl(ctx):
    executable = ctx.actions.declare_file(ctx.label.name + ".sh")
    ctx.actions.write(executable, "#!/bin/sh\\nexit 0\\n", is_executable = True)
    return [DefaultInfo(executable = executable, runfiles = ctx.runfiles(files = ctx.files.data))]

fixture_test = rule(implementation = _test_impl, test = True, attrs = {"data": attr.label_list(allow_files = True)})
""",
        "app/BUILD.bazel": """load("//:test_rule.bzl", "fixture_test")
fixture_test(name = "covered_test", data = ["source.txt"])
fixture_test(name = "orphan_test", data = ["orphan.txt"])
test_suite(name = "check", tests = [":covered_test"], visibility = ["//visibility:public"])
filegroup(name = "artifact", srcs = ["source.txt"], visibility = ["//visibility:public"])
filegroup(
    name = "release",
    srcs = [":artifact", "deploy.txt"],
    visibility = ["//visibility:public"],
    tags = ["release:worker:app", "artifact://app:artifact", "recipe-user:worker", "recipe-canary:worker"],
)
""",
        # A second Worker that runs the shared recipe, which neither release depends on.
        "app2/BUILD.bazel": """filegroup(
    name = "artifact",
    srcs = ["source.txt"],
    visibility = ["//visibility:public"],
)
filegroup(
    name = "release",
    srcs = [":artifact", "manifest.txt"],
    visibility = ["//visibility:public"],
    tags = ["release:worker:app2", "artifact://app2:artifact", "recipe-user:worker"],
)
""",
        "app2/source.txt": "second worker\n",
        "app2/manifest.txt": "second worker manifest\n",
        "app/source.txt": "before\n",
        "app/deploy.txt": "before deploy input\n",
        "app/orphan.txt": "not in the public facade\n",
        "app/internal/BUILD.bazel": """load("//:test_rule.bzl", "fixture_test")
fixture_test(name = "private_test", data = ["source.txt"])
test_suite(name = "check", tests = [":private_test"], visibility = ["//app:__subpackages__"])
""",
        "app/internal/source.txt": "private check\n",
    }
    for package in ["packages/new-lib", "proto", "tools", "infra"]:
        files[package + "/BUILD.bazel"] = """load("//:test_rule.bzl", "fixture_test")
fixture_test(name = "leaf_test", data = ["source.txt"])
test_suite(name = "check", tests = [":leaf_test"], visibility = ["//visibility:public"])
"""
        files[package + "/source.txt"] = "unchanged\n"
    files["tools/BUILD.bazel"] += (
        'filegroup(name = "worker_recipe", srcs = ["recipe.txt"], '
        'visibility = ["//visibility:public"], tags = ["recipe:worker"])\n'
    )
    files["tools/recipe.txt"] = "shared release recipe\n"
    for app in ["newsletter", "platform"]:
        files[app + "/BUILD.bazel"] = f"""load("//:test_rule.bzl", "fixture_test")
fixture_test(name = "source_test", data = ["source.txt"])
genrule(name = "image", srcs = ["source.txt"], outs = ["image.txt"], cmd = "exit 99")
fixture_test(name = "container_test", data = [":image"], tags = ["container", "no-cache"])
test_suite(name = "check", tests = [":source_test", ":container_test"], visibility = ["//visibility:public"])
filegroup(name = "artifact", srcs = [":image"], visibility = ["//visibility:public"])
filegroup(name = "release", srcs = [":artifact"], visibility = ["//visibility:public"], tags = ["release:image:{app}", "artifact://{app}:artifact"])
"""
        files[app + "/source.txt"] = "unchanged image source\n"
    return files


class Fixture:
    """The synthetic repository under `root`/repo, read with the fixed Bazel and Target Determinator."""

    def __init__(self, root: Path, bazel: str, determinator: str) -> None:
        self.root = root
        self.repo = root / "repo"
        self.bazel = bazel
        self.determinator = determinator
        self.startup = [
            "--nosystem_rc",
            "--nohome_rc",
            "--output_user_root=" + str(root / "bazel"),
            "--max_idle_secs=5",
        ]

    def write(self, files: dict[str, str]) -> None:
        for name, contents in files.items():
            path = self.repo / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(contents, encoding="utf-8")

    def git(self, *args: str) -> str:
        return capture(
            [
                "git",
                "-c",
                "user.name=Bazel graph fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "-c",
                "commit.gpgsign=false",
                *args,
            ],
            self.repo,
        )

    def change(self, name: str, text: str, message: str) -> None:
        """Commit `name` with `text` as its whole content."""
        (self.repo / name).write_text(text, encoding="utf-8")
        self.git("add", name)
        self.git("commit", "-qm", message)

    def query(self, expression: str) -> set[str]:
        return set(
            capture(
                [
                    self.bazel,
                    *self.startup,
                    "query",
                    expression,
                    "--output=label",
                    "--lockfile_mode=off",
                ],
                self.repo,
            ).splitlines()
        )

    def xml(self, expression: str) -> str:
        return capture(
            [
                self.bazel,
                *self.startup,
                "query",
                expression,
                "--output=xml",
                "--lockfile_mode=off",
            ],
            self.repo,
        )

    def changed(self, base: str, expression: str) -> set[str]:
        command = [
            self.determinator,
            "--bazel=" + self.bazel,
            "--working-directory=" + str(self.repo),
            "--targets=" + expression,
            "--nocache_results",
            "--before-query-error-behavior=ignore-and-build-all",
            "--analysis-cache-clear-strategy=shutdown",
            "--delete-cached-worktree",
            "--cache-dir=" + str(self.root / "determinator"),
            "--bazel-opts=--lockfile_mode=off",
        ]
        command += ["--bazel-startup-opts=" + option for option in self.startup]
        return set(capture([*command, base], self.repo).splitlines())

    def planned(self, base: str) -> dict:
        output = self.root / "plan.json"
        command = [
            sys.executable,
            str(Path(plan.__file__).absolute()),
            "--base",
            base,
            "--bazel",
            self.bazel,
            "--determinator",
            self.determinator,
            "--output",
            str(output),
            "--release-input-query",
            *("--bazel-startup-option=" + option for option in self.startup),
        ]
        environment = dict(os.environ)
        environment.pop("GITHUB_OUTPUT", None)
        subprocess.run(command, cwd=self.repo, env=environment, check=True)
        return json.loads(output.read_text(encoding="utf-8"))


@dataclass(frozen=True)
class Graph:
    """The baseline's public check roots, their leaves, the release catalog and the leaf and release scope."""

    roots: set[str]
    leaves: set[str]
    releases: dict[str, dict]
    scope: str


@dataclass(frozen=True)
class Affected:
    """Target Determinator's selections after a source, a documentation, a release-input and an image change, and
    the commit before the image change."""

    source: set[str]
    doc: set[str]
    release: set[str]
    image: set[str]
    image_base: str


def check_graph(fixture: Fixture) -> Graph:
    """The baseline's public roots and leaves, release facades and shared recipe are the expected ones."""
    roots = fixture.query(plan.ROOTS_QUERY)
    if roots != EXPECTED_ROOTS:
        raise AssertionError(f"Unexpected public roots: {sorted(roots)}")
    leaves = fixture.query(plan.leaf_query(sorted(roots)))
    if leaves != EXPECTED_LEAVES:
        raise AssertionError(f"Unexpected check leaves: {sorted(leaves)}")
    release_xml = fixture.xml(plan.RELEASES_QUERY)
    releases = plan.release_metadata(release_xml)
    if releases != EXPECTED_RELEASES:
        raise AssertionError(f"Wrong native release metadata: {releases}")
    recipe_xml = fixture.xml(plan.RECIPES_QUERY)
    recipes = plan.recipe_metadata(recipe_xml, release_xml)
    if recipes != {"//tools:worker_recipe": EXPECTED_RECIPE}:
        raise AssertionError(f"Wrong recipe metadata: {recipes}")
    scope = plan.selection_query("set(" + " ".join(sorted(leaves)) + ")", releases)
    return Graph(roots, leaves, releases, scope)


def check_affected(fixture: Fixture, baseline: str, scope: str) -> Affected:
    """A source change selects its leaf and release, documentation nothing, a release input its release alone and an
    image source its checks and image."""
    fixture.change("app/source.txt", "after\n", "Synthetic source change")
    source_head = fixture.git("rev-parse", "HEAD")
    selected_source = fixture.changed(baseline, scope)
    if selected_source != {"//app:covered_test", "//app:release"}:
        raise AssertionError(f"Wrong affected source leaves: {sorted(selected_source)}")

    fixture.change("notes.md", "Unconsumed documentation only.\n", "Synthetic documentation change")
    selected_doc = fixture.changed(source_head, scope)
    if selected_doc:
        raise AssertionError(f"Documentation selected work: {sorted(selected_doc)}")
    doc_head = fixture.git("rev-parse", "HEAD")
    fixture.change("app/deploy.txt", "after deploy input\n", "Synthetic release-input-only change")
    selected_release = fixture.changed(doc_head, scope)
    if selected_release != {"//app:release"}:
        raise AssertionError(f"Wrong release-only selection: {sorted(selected_release)}")
    image_base = fixture.git("rev-parse", "HEAD")
    fixture.change("newsletter/source.txt", "changed image source\n", "Synthetic image source change")
    image_selected = fixture.changed(image_base, scope)
    if image_selected != {
        "//newsletter:source_test",
        "//newsletter:container_test",
        "//newsletter:release",
    }:
        raise AssertionError(f"Normal image change lost checks/artifact: {sorted(image_selected)}")
    return Affected(selected_source, selected_doc, selected_release, image_selected, image_base)


def check_dispatch(fixture: Fixture, graph: Graph, image_base: str) -> tuple[set[str], set[str]]:
    """A Worker dispatch leaves the image checks out; a VPS resume keeps its source check and builds no image."""
    worker_releases = plan.dispatch_releases(graph.releases, "app")
    worker_roots = plan.dispatch_check_roots(sorted(graph.roots), worker_releases, "app")
    worker_leaves = fixture.query(plan.leaf_query(worker_roots))
    if worker_leaves != EXPECTED_LEAVES - IMAGE_LEAVES:
        raise AssertionError(f"Worker dispatch selected unrelated image checks: {sorted(worker_leaves)}")

    resumed = plan.dispatch_releases(graph.releases, "newsletter")
    resume_roots = plan.dispatch_check_roots(sorted(graph.roots), resumed, "newsletter", True)
    resume_leaves = fixture.query(plan.leaf_query(resume_roots, True))
    resume_scope = "set(" + " ".join(sorted(resume_leaves)) + ")"
    if any("container" in label for label in resume_leaves):
        raise AssertionError(f"Resume selected container checks: {sorted(resume_leaves)}")
    resume_selected = fixture.changed(image_base, resume_scope)
    if resume_selected != {"//newsletter:source_test"}:
        raise AssertionError(f"Resume did not retain its changed source check: {sorted(resume_selected)}")
    # Each image action exits 99. These real tests can pass only when no image is built.
    capture(
        [
            fixture.bazel,
            *fixture.startup,
            "test",
            *sorted(resume_leaves),
            "--lockfile_mode=off",
            "--local_test_jobs=2",
        ],
        fixture.repo,
    )
    return worker_leaves, resume_selected


def check_added(fixture: Fixture) -> tuple[set[str], list[dict]]:
    """plan.py selects newly registered checks alone, then a new release facade alone."""
    checks_base = fixture.git("rev-parse", "HEAD")
    app_build = fixture.repo / "app/BUILD.bazel"
    app_build.write_text(
        app_build.read_text(encoding="utf-8").replace(
            'tests = [":covered_test"]',
            'tests = [":covered_test", ":new_test", ":orphan_test", "//app/internal:check"]',
        )
        + 'fixture_test(name = "new_test", data = ["orphan.txt"])\n',
        encoding="utf-8",
    )
    fixture.git("add", "app/BUILD.bazel")
    fixture.git("commit", "-qm", "Synthetic new and newly registered checks")
    check_plan = fixture.planned(checks_base)
    added_checks = {label for labels in check_plan["groups"].values() for label in labels}
    expected = {"//app:new_test", "//app:orphan_test", "//app/internal:private_test"}
    if added_checks != expected or check_plan["releases"] or check_plan["main_always"]:
        raise AssertionError(
            f"Added checks selected unrelated work: {check_plan['groups']}, {check_plan['releases']}, "
            f"{check_plan['main_always']}"
        )
    if check_plan["tree"] != fixture.git("rev-parse", "HEAD^{tree}"):
        raise AssertionError(f"Plan recorded the wrong tree: {check_plan['tree']}")

    release_base = fixture.git("rev-parse", "HEAD")
    with app_build.open("a", encoding="utf-8") as handle:
        handle.write(
            'filegroup(name = "extension_release", srcs = [":artifact"], '
            'visibility = ["//visibility:public"], '
            'tags = ["release:extension:app", "artifact://app:artifact"])\n'
        )
    fixture.git("add", "app/BUILD.bazel")
    fixture.git("commit", "-qm", "Synthetic new release facade")
    new_release_plan = fixture.planned(release_base)
    new_releases = new_release_plan["releases"]
    if new_release_plan["groups"] or new_releases != [{"app": "app", "kind": "extension", "target": "//app:artifact"}]:
        raise AssertionError(f"Added release selected unrelated work: {new_release_plan['groups']}, {new_releases}")
    return added_checks, new_releases


def check_release_inputs(fixture: Fixture) -> tuple[dict, dict, dict, dict]:
    """plan.py's main_always image check, shared recipe, single Worker manifest and Release-All trailer."""
    container_base = fixture.git("rev-parse", "HEAD")
    fixture.change(
        "newsletter/source.txt", "changed image source again\n", "Synthetic image source change for main_always"
    )
    container_plan = fixture.planned(container_base)
    if container_plan["main_always"] != ["//newsletter:container_test"]:
        raise AssertionError(f"Selected container check is not main_always: {container_plan['main_always']}")
    # A shared recipe change selects no release and no check, only the recipe (its canary and checks follow
    # in releases.py); one Worker's own release input selects that Worker alone.
    recipe_base = fixture.git("rev-parse", "HEAD")
    fixture.change("tools/recipe.txt", "changed shared release recipe\n", "Synthetic shared recipe change")
    recipe_plan = fixture.planned(recipe_base)
    if (
        recipe_plan["releases"]
        or recipe_plan["groups"]
        or recipe_plan["recipes"] != [EXPECTED_RECIPE]
        or recipe_plan["release_all"]
    ):
        raise AssertionError(
            f"Recipe change selected the wrong work: {recipe_plan['releases']}, {recipe_plan['groups']}, "
            f"{recipe_plan['recipes']}, {recipe_plan['release_all']}"
        )
    manifest_base = fixture.git("rev-parse", "HEAD")
    fixture.change("app2/manifest.txt", "changed second worker manifest\n", "Synthetic second worker manifest change")
    manifest_plan = fixture.planned(manifest_base)
    if manifest_plan["releases"] != [EXPECTED_RELEASES["//app2:release"]] or manifest_plan["recipes"]:
        raise AssertionError(
            f"Manifest change selected the wrong work: {manifest_plan['releases']}, {manifest_plan['recipes']}"
        )
    trailer_base = fixture.git("rev-parse", "HEAD")
    (fixture.repo / "notes.md").write_text("Release every Worker.\n", encoding="utf-8")
    fixture.git("add", "notes.md")
    fixture.git(
        "commit",
        "-qm",
        "Synthetic documentation change",
        "-m",
        "Release-All: true",
    )
    trailer_plan = fixture.planned(trailer_base)
    if not trailer_plan["release_all"] or trailer_plan["releases"] or trailer_plan["recipes"]:
        raise AssertionError(
            f"Release-All trailer was not read: {trailer_plan['release_all']}, {trailer_plan['releases']}"
        )
    return container_plan, recipe_plan, manifest_plan, trailer_plan


def verify(bazel: str, determinator: str) -> dict:
    if capture([bazel, "--version"], Path.cwd()) != "bazel 9.4.0":
        raise RuntimeError("The integration fixture requires Bazel 9.4.0")
    if capture([determinator, "--version"], Path.cwd()) != plan.TD_VERSION:
        raise RuntimeError("The integration fixture requires Target Determinator v0.34.0")
    with tempfile.TemporaryDirectory(prefix="bazel-root-scope-") as temporary:
        fixture = Fixture(Path(temporary), bazel, determinator)
        fixture.repo.mkdir()
        fixture.write(fixture_files())
        try:
            fixture.git("init", "-q")
            fixture.git("add", ".")
            fixture.git("commit", "-qm", "Synthetic baseline")
            baseline = fixture.git("rev-parse", "HEAD")
            graph = check_graph(fixture)
            affected = check_affected(fixture, baseline, graph.scope)
            worker_leaves, resume_selected = check_dispatch(fixture, graph, affected.image_base)
            added_checks, new_releases = check_added(fixture)
            container_plan, recipe_plan, manifest_plan, trailer_plan = check_release_inputs(fixture)
            return {
                "recipe_change": {
                    "releases": recipe_plan["releases"],
                    "recipes": recipe_plan["recipes"],
                },
                "manifest_change_releases": manifest_plan["releases"],
                "release_all_trailer": trailer_plan["release_all"],
                "public_check_roots": sorted(graph.roots),
                "private_root_and_orphan_leaf_excluded": True,
                "source_change_leaves": sorted(affected.source),
                "doc_only_leaves": sorted(affected.doc),
                "release_only_candidates": sorted(affected.release),
                "release_catalog": list(graph.releases.values()),
                "normal_image_change_candidates": sorted(affected.image),
                "worker_dispatch_leaves": sorted(worker_leaves),
                "resume_source_change_leaves": sorted(resume_selected),
                "resume_images_built": False,
                "added_check_leaves": sorted(added_checks),
                "added_release_candidates": new_releases,
                "container_change_main_always": container_plan["main_always"],
            }
        finally:
            subprocess.run(
                [bazel, *fixture.startup, "shutdown"],
                cwd=fixture.repo,
                check=False,
                capture_output=True,
            )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bazel", required=True)
    parser.add_argument("--determinator", required=True)
    args = parser.parse_args()
    print(
        json.dumps(
            verify(
                str(Path(args.bazel).absolute()),
                str(Path(args.determinator).absolute()),
            ),
            indent=2,
        )
    )
