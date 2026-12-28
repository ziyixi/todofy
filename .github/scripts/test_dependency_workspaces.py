"""Root workspaces own dependency versions, installation and release reachability.

This is rule DEPENDENCIES of tools/rules/rules.toml (what it means and how to fix a failure).
"""

import json
import subprocess
import tomllib
import unittest
from collections import defaultdict
from pathlib import Path

import yaml
from workflow_sources import workflow_data

ROOT = Path(__file__).absolute().parents[2]


def tracked_names():
    names = (
        subprocess.check_output(
            ["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z"],
            cwd=ROOT,
        )
        .decode()
        .split("\0")
    )
    return sorted({name for name in names if name and (ROOT / name).is_file()})


class DependencyWorkspaces(unittest.TestCase):
    def test_all_node_members_use_the_root_catalog_and_workspace_links(self):
        names = tracked_names()
        manifests = {name: json.loads((ROOT / name).read_text()) for name in names if Path(name).name == "package.json"}
        workspace = yaml.safe_load((ROOT / "pnpm-workspace.yaml").read_text())
        members = {str(Path(name).parent) for name in manifests} - {"."}
        self.assertEqual(set(workspace["packages"]), members)
        self.assertEqual(manifests["package.json"]["packageManager"], "pnpm@12.31.0")
        self.assertEqual(manifests["package.json"]["engines"]["node"], "26.x")
        package_names = {data["name"] for data in manifests.values()}
        for name, data in manifests.items():
            for group in (
                "dependencies",
                "devDependencies",
                "optionalDependencies",
                "peerDependencies",
            ):
                for dependency, spec in data.get(group, {}).items():
                    with self.subTest(manifest=name, dependency=dependency):
                        self.assertEqual(
                            spec,
                            "workspace:*" if dependency in package_names else "catalog:",
                        )
                        if spec == "catalog:":
                            # An exact version, or an npm alias to one (TypeScript 7 beside the 6.0 API).
                            self.assertRegex(
                                workspace["catalog"][dependency],
                                r"^(?:npm:(?:@[\w.-]+/)?[\w.-]+@)?\d+\.\d+\.\d+(?:-[\w.-]+)?$",
                            )
        lock = yaml.safe_load((ROOT / "pnpm-lock.yaml").read_text())
        self.assertEqual(set(lock["importers"]), members | {"."})
        self.assertEqual(
            [name for name in names if Path(name).name in {"package-lock.json", "pnpm-lock.yaml"}],
            ["pnpm-lock.yaml"],
        )

    def test_renovate_can_read_every_pnpm_override(self):
        # Renovate parses `overrides` with an older parser than pnpm's. A selector it does not know, such as
        # `plugin>eslint:peer`, ends its run for the whole repository: no upgrade and no security pull request, and the
        # Dependency Dashboard just stands still. Without `:peer` the override still changes a peer range in place.
        package = r"(?:@[\w.-]+/)?[\w.-]+(?:@[^:]+)?"
        workspace = yaml.safe_load((ROOT / "pnpm-workspace.yaml").read_text())
        for selector in workspace["overrides"]:
            with self.subTest(override=selector):
                self.assertRegex(selector, rf"^(?:{package}>)?{package}$")

    def test_python_members_share_the_root_lock_and_version_constraints(self):
        project = tomllib.loads((ROOT / "pyproject.toml").read_text())
        uv = project["tool"]["uv"]
        names = tracked_names()
        projects = {name for name in names if Path(name).name == "pyproject.toml"}
        self.assertEqual(
            projects - {"pyproject.toml"},
            {member + "/pyproject.toml" for member in uv["workspace"]["members"]},
        )
        self.assertEqual([name for name in names if Path(name).name == "uv.lock"], ["uv.lock"])
        self.assertEqual(
            [name for name in names if Path(name).name == ".python-version"],
            [".python-version"],
        )
        self.assertRegex((ROOT / ".python-version").read_text().strip(), r"^3\.14\.\d+$")
        pins = {pin.split("==", 1)[0].lower().replace("_", "-") for pin in uv["constraint-dependencies"]}
        sources = {name.lower().replace("_", "-") for name in uv["sources"]}
        for member in uv["workspace"]["members"]:
            data = tomllib.loads((ROOT / member / "pyproject.toml").read_text())
            notebook_sdk = member == "packages/research-datasets"
            if notebook_sdk:
                # This installable consumer library supports notebook Python; CI still uses the root toolchain.
                self.assertEqual(data["project"]["requires-python"], ">=3.11")
            else:
                self.assertTrue(data["project"]["requires-python"].startswith(">=3.14"), member)
            dependencies = [*data["project"]["dependencies"]]
            for extra in data["project"].get("optional-dependencies", {}).values():
                dependencies.extend(extra)
            for group in data.get("dependency-groups", {}).values():
                dependencies.extend(dependency for dependency in group if isinstance(dependency, str))
            for dependency in dependencies:
                with self.subTest(member=member, dependency=dependency):
                    if notebook_sdk:
                        # Compatibility floors belong in the wheel; root constraints select workspace versions.
                        self.assertRegex(dependency, r"^[\w-]+(?:\[[\w,-]+\])?>=[0-9]+(?:\.[0-9]+)*$")
                        dependency = dependency.split(">=", 1)[0]
                    else:
                        self.assertRegex(dependency, r"^[\w-]+(?:\[[\w,-]+\])?$")
                    name = dependency.split("[", 1)[0].lower().replace("_", "-")
                    self.assertTrue(name in sources or name in pins)
        versions = defaultdict(set)
        for package in tomllib.loads((ROOT / "uv.lock").read_text())["package"]:
            versions[package["name"]].add(package["version"])
        self.assertFalse({name: values for name, values in versions.items() if len(values) != 1})

    def test_uv_lock_was_resolved_from_the_current_constraint_pins(self):
        # Renovate bumps a pin in pyproject.toml without running uv lock (docs/dependency-upgrades.md). Bazel installs
        # from uv.lock, so a stale lock would pass every check while installing the old version: fail here instead.
        # Fix: `uv lock`, then commit uv.lock.
        uv = tomllib.loads((ROOT / "pyproject.toml").read_text())["tool"]["uv"]
        lock = tomllib.loads((ROOT / "uv.lock").read_text())

        def normal(name: str) -> str:
            return name.lower().replace("_", "-").replace(".", "-")

        def pinned(pins: list[str]) -> dict[str, str]:
            return {normal(pin.split("==", 1)[0]): pin.split("==", 1)[1] for pin in pins}

        def recorded(entries: list[dict[str, str]]) -> dict[str, str | None]:
            return {
                normal(entry["name"]): entry["specifier"].removeprefix("==") if "specifier" in entry else None
                for entry in entries
            }

        for key, manifest_key in (
            ("constraint-dependencies", "constraints"),
            ("build-constraint-dependencies", "build-constraints"),
        ):
            pins = pinned(uv.get(key, []))
            locked = recorded(lock["manifest"].get(manifest_key, []))
            with self.subTest(pins=key):
                self.assertEqual(set(locked), set(pins), "uv.lock was not resolved from these pins: run uv lock")
                for name, version in pins.items():
                    if locked[name] is not None:
                        self.assertEqual(locked[name], version, f"uv.lock pins another {name}: run uv lock")
        versions = {normal(package["name"]): package["version"] for package in lock["package"]}
        for name, version in pinned(uv["constraint-dependencies"]).items():
            if name in versions:
                with self.subTest(package=name):
                    self.assertEqual(versions[name], version, f"uv.lock installs another {name}: run uv lock")

    def test_the_node_installer_uses_one_frozen_lock_and_no_shared_cache(self):
        path = ROOT / ".github/actions/setup-workspace/action.yml"
        action = workflow_data(path)
        steps = action["runs"]["steps"]
        setup_node = next(step for step in steps if step.get("uses", "").startswith("actions/setup-node@"))
        self.assertEqual(setup_node["with"], {"node-version-file": ".node-version"})
        setup_pnpm = next(step for step in steps if step.get("uses", "").startswith("pnpm/action-setup@"))
        self.assertEqual(setup_pnpm["with"]["package_json_file"], "${{ inputs.root }}/package.json")
        # Its callers are release jobs that hold production secrets: no package store comes from a shared cache.
        self.assertFalse([step for step in steps if "actions/cache" in step.get("uses", "")])
        install = next(step for step in steps if step.get("name") == "Install the locked workspace selection")
        self.assertEqual(install["working-directory"], "${{ inputs.root }}")
        self.assertIn("--filter @ziyixi/personal-cloud", install["run"])
        self.assertIn('pnpm "${args[@]}" install --frozen-lockfile', install["run"])
        self.assertIn("--ignore-scripts", install["run"])
        self.assertNotIn("ensure.mjs", str(steps))
        self.assertNotIn("uv python install", str(steps))

    def test_actions_install_the_toolchain_versions_pinned_in_one_file_each(self):
        # tools/bazel/test/toolchain-versions.mjs compares both files with MODULE.bazel.
        pins = {
            "actions/setup-node@": {"node-version-file": ".node-version"},
            "opentofu/setup-opentofu@": {"tofu_version_file": ".opentofu-version"},
        }
        seen = set()
        for path in sorted(
            [
                *(ROOT / ".github/workflows").glob("*.yml"),
                *(ROOT / ".github/actions").glob("*/action.yml"),
            ]
        ):
            source = workflow_data(path)
            jobs = source.get("jobs", {"action": source.get("runs", {})})
            for job in jobs.values():
                for step in job.get("steps", []):
                    for action, expected in pins.items():
                        if step.get("uses", "").startswith(action):
                            seen.add(action)
                            with self.subTest(path=path.name, action=action):
                                self.assertLessEqual(expected.items(), step["with"].items())
                                self.assertNotIn("node-version", step["with"])
                                self.assertNotIn("tofu_version", step["with"])
                                self.assertTrue((ROOT / next(iter(expected.values()))).is_file())
        self.assertEqual(seen, set(pins))

    def test_all_check_installers_use_the_workspace_and_root_uv_lock(self):
        for path in (ROOT / ".github/actions").glob("*/action.yml"):
            with self.subTest(action=path.parent.name):
                self.assertNotIn("npm ci", path.read_text())
        for path in (ROOT / ".github/actions").glob("check-*/action.yml"):
            action = workflow_data(path)
            steps = action["runs"]["steps"]
            with self.subTest(action=path.parent.name):
                if any(
                    "npm " in step.get("run", "") or "npx " in step.get("run", "") or "pnpm " in step.get("run", "")
                    for step in steps
                ):
                    install = next(step for step in steps if step.get("uses") == "./.github/actions/setup-workspace")
                    self.assertEqual(install["with"]["root"], ".")
                for step in steps:
                    if step.get("uses", "").startswith("astral-sh/setup-uv@"):
                        self.assertEqual(step["with"]["working-directory"], ".")
                        self.assertIn(
                            "uv.lock",
                            step["with"]["cache-dependency-glob"].splitlines(),
                        )

    def test_the_daily_dependency_audit_reads_only_and_scans_every_root_lock(self):
        """The Dependency audit runs on its schedule or by hand, never on a push, with read-only contents, and scans the
        root locks with the scanner audit.py pins by digest; the lockfiles it names are the root ones."""
        workflow = workflow_data(ROOT / ".github/workflows/dependency-audit.yml")
        self.assertEqual(set(workflow["on"]), {"schedule", "workflow_dispatch"})
        self.assertEqual(workflow["permissions"], {"contents": "read"})
        job = workflow["jobs"]["audit"]
        self.assertEqual(job["permissions"], {"contents": "read"})
        checkout, install, scan = job["steps"]
        self.assertTrue(checkout["uses"].startswith("actions/checkout@"))
        self.assertEqual(checkout["with"]["persist-credentials"], "false")
        self.assertEqual(
            install["run"], 'python3 tools/dependency-audit/audit.py install --into "$RUNNER_TEMP/osv-scanner"'
        )
        self.assertEqual(
            scan["run"], 'python3 tools/dependency-audit/audit.py scan --scanner "$RUNNER_TEMP/osv-scanner"'
        )
        source = (ROOT / "tools/dependency-audit/audit.py").read_text()
        self.assertIn('LOCKFILES = ("pnpm-lock.yaml", "uv.lock", "go.mod")', source)
        for lockfile in ("pnpm-lock.yaml", "uv.lock", "go.mod", "go.sum"):
            self.assertIn(lockfile, tracked_names())
