"""Guard native workflow/composite boundaries independently of the flattened safety view."""

import copy
import functools
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path, PurePosixPath

import yaml
from build_text import build_text
from workflow_sources import ROOT, expand_actions, jobs, release_apps, workflow_data

sys.path.insert(0, str(ROOT / "tools" / "cloud-release"))
import release_unit


@functools.cache
def build_targets(package):
    """The named top-level rules of a package's BUILD.bazel: {name: (quoted strings, glob patterns as regexes)}."""
    targets = {}
    for rule in re.split(r"(?m)^(?=[A-Za-z_\[])", build_text(package)):
        if name := re.search(r'\bname = "([^"]+)"', rule):
            patterns = [
                re.escape(pattern).replace(r"\*\*/", "(?:.*/)?").replace(r"\*\*", ".*").replace(r"\*", "[^/]*")
                for files in re.findall(r"glob\(\s*\[(.*?)\]", rule, re.DOTALL)
                for pattern in re.findall(r'"([^"]+)"', files)
            ]
            targets[name.group(1)] = (set(re.findall(r'"([^"]+)"', rule)), patterns)
    return targets


def label_closure(label):
    """The labels a target reaches through the named rules of the BUILD files on the way, and those rules' globs as
    (package, regex): enough of Bazel's closure for release targets written as plain label lists."""
    seen, globs, pending = set(), set(), [label]
    while pending:
        label = pending.pop()
        if label in seen:
            continue
        seen.add(label)
        package, _, name = label.removeprefix("//").partition(":")
        strings, patterns = build_targets(package).get(name, ((), ()))
        globs.update((package, pattern) for pattern in patterns)
        for string in strings:
            if string.startswith("//"):
                pending.append(string if ":" in string else f"{string}:{string.rsplit('/', 1)[-1]}")
            elif not string.startswith("@"):
                pending.append(f"//{package}:{string.removeprefix(':')}")
    return seen, globs


# The shared recipe facade that a release's recipe-user:<kind> tag names; tools/bazel/ci/plan.py finds it by its own
# recipe:<kind> tag and checks that every Worker release names exactly one recipe.
RECIPES = {"worker": "//tools/cloud-release:worker_recipe"}


def worker_release(app):
    """The package, target name and tags of an app's tagged Worker release target."""
    owner = next(
        build.parent.name
        for build in ROOT.glob("*/BUILD.bazel")
        if f'"release:worker:{app}"' in build_text(build.parent.name)
    )
    name, strings = next(
        (name, strings) for name, (strings, _) in build_targets(owner).items() if f"release:worker:{app}" in strings
    )
    return owner, name, strings


def release_closures(app):
    """(the app's own release closure, the closure of the recipe it names): each as label_closure returns it. A
    release runs both, but a change selects the app only through the first; the recipe is a target of its own."""
    owner, name, strings = worker_release(app)
    kinds = [string.removeprefix("recipe-user:") for string in strings if string.startswith("recipe-user:")]
    recipe = label_closure(RECIPES[kinds[0]]) if len(kinds) == 1 and kinds[0] in RECIPES else (set(), set())
    return label_closure(f"//{owner}:{name}"), recipe


class CompositeActions(unittest.TestCase):
    def assert_release_boundaries(self, release):
        self.assertEqual(set(release["jobs"]), {"release", "record"})
        job = release["jobs"]["release"]
        self.assertEqual(job["if"], "github.ref == 'refs/heads/main' && !inputs.record_only")
        self.assertEqual(
            job["concurrency"],
            {
                "group": "${{ inputs.app }}-production",
                "cancel-in-progress": "false",
            },
        )
        self.assertEqual(job["timeout-minutes"], "15")
        self.assertEqual(job["environment"]["name"], "production")
        sequence = job["steps"]
        preflight = next(i for i, step in enumerate(sequence) if step.get("id") == "preflight")
        record = next(i for i, step in enumerate(sequence) if "control.py record " in step.get("run", ""))
        deploy = next(i for i, step in enumerate(sequence) if "release.py deploy " in step.get("run", ""))
        self.assertEqual(sequence[deploy]["if"], "steps.preflight.outputs.required == 'true'")
        self.assertLess(preflight, deploy)
        self.assertLess(deploy, record)
        self.assertNotIn(
            "secrets.",
            str({key: value for key, value in job.items() if key != "steps"}),
        )
        self.assertNotIn("continue-on-error", job)
        for step in sequence:
            self.assertNotIn("continue-on-error", step)
        self.assertNotIn("always()", sequence[record]["if"])

    def test_one_release_job_serves_every_application(self):
        self.assert_release_boundaries(workflow_data(ROOT / ".github/workflows/worker-release.yml"))

    def test_release_guards_accept_layout_changes_and_reject_changed_locks_or_gates(
        self,
    ):
        release = workflow_data(ROOT / ".github/workflows/worker-release.yml")
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "release.yml"
            for style in ("'", '"'):
                path.write_text(yaml.safe_dump(release, indent=4, sort_keys=True, default_style=style))
                self.assert_release_boundaries(workflow_data(path))
        for field, value in (
            ("if", "always()"),
            ("concurrency", {"group": "unrelated", "cancel-in-progress": "false"}),
            (
                "concurrency",
                {"group": "${{ inputs.app }}-production", "cancel-in-progress": "true"},
            ),
        ):
            changed = copy.deepcopy(release)
            changed["jobs"]["release"][field] = value
            with (
                self.subTest(field=field, value=value),
                self.assertRaises(AssertionError),
            ):
                self.assert_release_boundaries(changed)

    def test_local_actions_have_explicit_context_shell_and_directory(self):
        for path in (ROOT / ".github/actions").glob("*/action.yml"):
            with self.subTest(action=path.parent.name):
                action = workflow_data(path)
                self.assertEqual(action["runs"]["using"], "composite")
                expressions = " ".join(re.findall(r"\$\{\{(.*?)\}\}", path.read_text(), re.DOTALL))
                self.assertNotRegex(expressions, r"\b(secrets|needs|matrix|strategy|vars)[.\[]")
                referenced = set(re.findall(r"\binputs\.([a-z0-9-]+)", str(action)))
                self.assertLessEqual(referenced, set(action.get("inputs", {})))
                for step in action["runs"]["steps"]:
                    self.assertNotIn("timeout-minutes", step)
                    if "run" in step:
                        self.assertEqual(step["shell"], "bash -e {0}")
                        self.assertTrue(step["working-directory"])
                    if "uses" in step:
                        if step["uses"].startswith("./"):
                            self.assertIn(
                                step["uses"],
                                {
                                    "./.github/actions/setup-workspace",
                                    "./.github/actions/setup-bazel",
                                    "./.github/actions/private-checkout",
                                },
                            )
                            installer = workflow_data(ROOT / step["uses"] / "action.yml")
                            self.assertEqual(set(step.get("with", {})), set(installer.get("inputs", {})))
                        else:
                            self.assertRegex(step["uses"], r"^[\w./-]+@[0-9a-f]{40}$")
                    self.assertNotEqual(step.get("with", {}).get("persist-credentials"), "true")

    def test_browser_packages_come_from_the_kept_set_or_else_from_the_mirror(self):
        action = workflow_data(ROOT / ".github/actions/browser-packages/action.yml")
        [script] = [step["run"] for step in action["runs"]["steps"] if "bazel run" in step.get("run", "")]
        operators = "//tools/bazel/browser:"
        for browsers, kept, operator, status in (
            ("chromium", 0, None, 0),
            ("chromium", 1, "install_chromium_dependencies", 0),
            ("chromium-webkit", 1, "install_dependencies", 0),
            ("firefox", 1, None, 1),
        ):
            with self.subTest(browsers=browsers, kept=kept), tempfile.TemporaryDirectory() as temporary:
                home = Path(temporary)
                programs = {"python3": f"exit {kept}", "bazel": 'echo "kept=$BROWSER_PACKAGES" >> "$HOME/log"'}
                for name, body in programs.items():
                    (home / name).write_text(f'#!/bin/sh\necho "{name} $*" >> "$HOME/log"\n{body}\n')
                    (home / name).chmod(0o755)
                done = subprocess.run(
                    ["bash", "-e", "-c", script],
                    env={
                        "PATH": f"{home}:{os.environ['PATH']}",
                        "HOME": temporary,
                        "BROWSERS": browsers,
                        "DISK_CACHE": "~/disk",
                    },
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(done.returncode, status, done.stderr)
                packages = f"{home}/.cache/browser-packages"
                expected = [f"python3 tools/bazel/browser/install_dependencies.py --kept {packages}"]
                if operator:
                    cache = f"--repository_cache={home}/.cache/personal-cloud-bazel/repository --disk_cache={home}/disk"
                    expected += [f"bazel run {operators}{operator} {cache}", f"kept={packages}"]
                self.assertEqual((home / "log").read_text().splitlines(), expected)

    def test_browser_packages_are_saved_only_where_they_are_kept(self):
        action = workflow_data(ROOT / ".github/actions/browser-packages/action.yml")
        restore, install, save = action["runs"]["steps"][1:]
        self.assertTrue(restore["uses"].startswith("actions/cache/restore@"))
        self.assertTrue(save["uses"].startswith("actions/cache/save@"))
        self.assertEqual(save["with"]["path"], restore["with"]["path"])
        self.assertEqual(save["with"]["key"], "${{ steps.kept.outputs.cache-primary-key }}")
        self.assertEqual(save["if"], "inputs.keep == 'true' && steps.kept.outputs.cache-hit != 'true'")
        # The keeping job reads no older set, so what it saves is what this image needed today.
        self.assertEqual(restore["with"]["lookup-only"], "${{ inputs.keep == 'true' }}")
        self.assertEqual(install["if"], "inputs.keep != 'true' || steps.kept.outputs.cache-hit != 'true'")

    def test_private_checks_prepare_a_browser_only_for_a_private_browser_test(self):
        for job, listing in (("plan", "private-targets.txt"), ("shards", "private-shard-targets.txt")):
            steps = workflow_data(ROOT / ".github/workflows/private-check.yml")["jobs"][job]["steps"]
            [asked] = [index for index, step in enumerate(steps) if step.get("id") == "private-browser"]
            prepare = steps[asked + 1]
            self.assertEqual(prepare["uses"], "./.github/actions/browser-packages")
            self.assertEqual(prepare["if"], "steps.private-browser.outputs.starts == 'true'")
            # Private outputs stay in the job's own directory, never in the one main saves.
            self.assertEqual(
                prepare["with"],
                {"browsers": "chromium", "disk-cache": "${{ runner.temp }}/private-bazel-actions", "keep": "false"},
            )
            for targets, output in (("//a:t0_test\n//a:x_browser_test\n", "starts=true\n"), ("//a:t0_test\n", "")):
                with self.subTest(job=job, targets=targets), tempfile.TemporaryDirectory() as temporary:
                    (Path(temporary) / listing).write_text(targets)
                    written = Path(temporary) / "output"
                    written.touch()
                    subprocess.run(
                        ["bash", "-e", "-c", steps[asked]["run"]],
                        env={"PATH": os.environ["PATH"], "RUNNER_TEMP": temporary, "GITHUB_OUTPUT": str(written)},
                        check=True,
                    )
                    self.assertEqual(written.read_text(), output)

    def test_every_call_supplies_exact_declared_inputs(self):
        for filename in ("ci.yml", "worker-release.yml"):
            for job in workflow_data(ROOT / ".github/workflows" / filename)["jobs"].values():
                for step in job.get("steps", []):
                    action_path = step.get("uses", "")
                    if not action_path.startswith("./.github/actions/"):
                        continue
                    action = workflow_data(ROOT / action_path / "action.yml")
                    self.assertEqual(
                        set(step.get("with", {})),
                        set(action.get("inputs", {})),
                        action_path,
                    )

    def test_release_switches_inherit_the_resolved_workflow_environment(self):
        job = workflow_data(ROOT / ".github/workflows/worker-release.yml")["jobs"]["release"]
        # Only Mailsort's job gets its production mode.
        self.assertEqual(
            job["env"]["MAILSORT_MODE"],
            "${{ inputs.app == 'mailsort' && vars.MAILSORT_MODE || '' }}",
        )
        # vars is a workflow context, so the job's environment is where each wrapper finds its switches (release.py
        # hands that environment on): every switch is there from its variable, and no step may replace one.
        switches = {
            name
            for app in release_apps()
            for worker in release_unit.workers(ROOT, app)
            for name in release_unit.wrapper_inputs((ROOT / worker.directory / release_unit.WRAPPER).read_text())[
                "exec"
            ]
            if not name.startswith(("GITHUB_", "BUILD_SOURCE_"))
        }
        self.assertGreaterEqual(switches, {"TODOFY_PROCESSING_PAUSED", "MAILSORT_MODE", "DASHBOARD_PASSKEY_RECOVERY"})
        for name in switches:
            with self.subTest(switch=name):
                self.assertIn(f"vars.{name}", job["env"][name])
                for step in job["steps"]:
                    self.assertNotIn(name, step.get("env", {}))

    def test_homes_archive_carries_the_check_of_its_private_registration(self):
        """The release runs Home's own parser on the registration before the deploy (test_worker_release_workflow.py),
        from the archive, which stages its tools beside the compiled Worker (.compiled/tools/)."""
        build = build_text("dashboard")
        self.assertIn('":private_catalog_cli"', build.split("worker_app(", 1)[1].split("\n)\n", 1)[0])
        self.assertIn('outs = ["tools/" + program + ".mjs"]', build)
        self.assertIn('"private-catalog",', build)

    def recipe_steps(self):
        return workflow_data(ROOT / ".github/workflows/worker-release.yml")["jobs"]["release"]["steps"]

    def test_the_shared_recipe_declares_every_action_it_runs(self):
        """A change to an action the recipe runs selects the recipe. Home alone runs the private catalogue's, which its
        own release declares (test_home_declares_every_action_its_private_registration_runs)."""
        recipe, _ = label_closure(RECIPES["worker"])
        pending = [
            step["uses"] for step in self.recipe_steps() if step.get("uses", "").startswith("./.github/actions/")
        ]
        pending.remove("./.github/actions/private-catalog")
        self.assertTrue(pending)
        for action in pending:
            with self.subTest(action=action):
                self.assertIn(f"//.github/actions:{action.removeprefix('./.github/actions/')}/action.yml", recipe)
                inner = workflow_data(ROOT / action / "action.yml")["runs"]["steps"]
                self.assertFalse([step for step in inner if step.get("uses", "").startswith("./")])

    def test_a_release_declares_every_script_it_runs(self):
        """A change to a script a release runs selects that release: the application's wrapper and its own check are in
        the closure of its tagged release target, and what a step runs for one application alone too. Personal MCP's
        Access probe was once run but not declared, so a change to it selected no release. What the recipe runs for
        everyone (its programs, cf-guard, assets-session-retry.sh) or shares (the probes) is declared once, in
        //tools/cloud-release:worker_recipe, which each release names by its recipe-user:worker tag."""
        script = re.compile(r'\bpython3 +"?([^\s"]+\.py)\b|\bnode +(tools/[^\s"]+\.mjs)\b')
        runs = [
            (re.search(r"inputs\.app == '([a-z-]+)'", step.get("if", "")), found[1] or found[2])
            for step in self.recipe_steps()
            for found in script.finditer(step.get("run", ""))
        ]
        alone = {(only[1], path) for only, path in runs if only}
        self.assertEqual({app for app, _ in alone}, {"model-router", "traces"})
        everyone = {path for only, path in runs if not only} | {
            "tools/cloud-release/release_unit.py",
            "tools/cloud-release/assets-session-retry.sh",
            "tools/cf-guard/cf-guard.mjs",
            "tools/deploy-probes/access.sh",
            "tools/deploy-probes/lookup.sh",
            "tools/deploy-probes/refuses.sh",
        }
        self.assertIn("tools/cloud-release/release.py", everyone)
        shared = [label_closure(RECIPES["worker"])]
        for path in everyone:
            with self.subTest(script=path):
                self.assertTrue(self.declares(shared, path))
        for app in release_apps():
            own, _ = release_closures(app)
            units = release_unit.workers(ROOT, app)
            paths = {f"{worker.directory}/{release_unit.WRAPPER}" for worker in units}
            paths |= {f"{worker.directory}/{worker.check}" for worker in units if worker.check}
            paths |= {path for only, path in alone if only == app}
            for path in paths:
                with self.subTest(app=app, script=path):
                    self.assertTrue(self.declares([own], path))

    def declares(self, closures, path):
        """Whether a closure holds a file of the repository, by its label or through a glob."""
        self.assertTrue((ROOT / path).is_file())
        package = next(
            str(parent) for parent in PurePosixPath(path).parents if (ROOT / parent / "BUILD.bazel").is_file()
        )
        relative = path.removeprefix(f"{package}/")
        return any(
            f"//{package}:{relative}" in closure
            or any(re.fullmatch(pattern, relative) for home, pattern in globs if home == package)
            for closure, globs in closures
        )

    def test_worker_releases_name_the_shared_recipe_by_tag_and_never_depend_on_it(self):
        """The shared recipe is a tagged facade of its own (recipe:worker). Every Worker release names it with exactly
        one recipe-user:worker tag, newsletter-console alone is its canary, and no release's own closure reaches the
        recipe facade or its files, so a recipe change selects no release by itself (docs/ci-cd.md)."""
        recipe = build_targets("tools/cloud-release")["worker_recipe"][0]
        self.assertIn("recipe:worker", recipe)
        self.assertNotIn("release_inputs", build_targets("tools/cloud-release"))
        # The release query matches "release:" anywhere in a tag list.
        for package in {"tools/cloud-release"} | {worker_release(app)[0] for app in release_apps()}:
            for name, (strings, _) in build_targets(package).items():
                for tag in strings:
                    if tag.startswith(("recipe:", "recipe-user:", "recipe-canary:")):
                        with self.subTest(target=f"//{package}:{name}", tag=tag):
                            self.assertNotIn("release:", tag)
        recipe_files = {label for label in recipe if label.startswith("//")} | {
            RECIPES["worker"],
            "//tools/cloud-release:release_inputs",
            "//tools/cloud-release:assets-session-retry.sh",
            "//tools/cloud-release:artifact",
            "//tools/cloud-release:release",
            "//tools/cf-guard:toml.mjs",
        }
        self.assertTrue(
            {
                "//.github/workflows:worker-release.yml",
                "//.github/actions:setup-workspace/action.yml",
                "//tools:release_probes",
            }
            <= recipe_files
        )
        canaries = []
        for app in release_apps():
            _, _, strings = worker_release(app)
            with self.subTest(app=app):
                self.assertEqual([tag for tag in strings if tag.startswith("recipe-user:")], ["recipe-user:worker"])
                canaries += [app for tag in strings if tag == "recipe-canary:worker"]
                (own, _), _ = release_closures(app)
                # web_package generates :bundle, so the literal label walk misses its navigation input.
                if f"//{app}/web:bundle" in own and "public-navigation" in build_targets(f"{app}/deploy"):
                    own.update(label_closure(f"//{app}/deploy:public-navigation")[0])
                self.assertEqual(own & recipe_files, set())
        self.assertEqual(canaries, ["newsletter-console"])

    def test_home_declares_every_action_its_private_registration_runs(self):
        """Home's release runs the private catalogue action from worker-release.yml, and no other release does, so
        that action and the local actions it calls are declared in Home's release target directly."""
        build = build_text("dashboard").split('name = "release"', 1)[1].split("\n)\n", 1)[0]
        pending, used = ["private-catalog"], set()
        while pending:
            name = pending.pop()
            used.add(name)
            for step in workflow_data(ROOT / ".github/actions" / name / "action.yml")["runs"]["steps"]:
                if step.get("uses", "").startswith("./.github/actions/"):
                    pending.append(step["uses"].removeprefix("./.github/actions/"))
        self.assertEqual(used, {"private-catalog", "private-checkout"})
        for name in used:
            with self.subTest(action=name):
                self.assertIn(f'"//.github/actions:{name}/action.yml"', build)

    def test_home_declares_every_script_its_private_registration_runs(self):
        """The private catalogue action runs .github/scripts/private_catalog.py, which imports private_source.py to read
        the released private source; a change to either selects Home's release."""
        build = build_text("dashboard").split('name = "release"', 1)[1].split("\n)\n", 1)[0]
        action = workflow_data(ROOT / ".github/actions/private-catalog/action.yml")
        scripts = set()
        for step in action["runs"]["steps"]:
            scripts.update(
                re.findall(r"python3 \"?(?:\$[A-Z_]+/)?\.github/scripts/([a-z_]+\.py)\b", step.get("run", ""))
            )
        self.assertEqual(scripts, {"private_catalog.py"})
        pending = list(scripts)
        while pending:
            script = pending.pop()
            for module in re.findall(r"(?m)^import ([a-z_]+)$", (ROOT / ".github/scripts" / script).read_text()):
                if (ROOT / ".github/scripts" / (module + ".py")).is_file() and module + ".py" not in scripts:
                    scripts.add(module + ".py")
                    pending.append(module + ".py")
        self.assertEqual(scripts, {"private_catalog.py", "private_source.py"})
        exported = (ROOT / ".github/scripts/BUILD.bazel").read_text().split("exports_files([", 1)[1].split("])", 1)[0]
        for script in scripts:
            with self.subTest(script=script):
                self.assertIn(f'"//.github/scripts:{script}"', build)
                self.assertIn(f'"{script}"', exported)

    def test_image_publication_uses_the_checked_artifact_run(self):
        ci = workflow_data(ROOT / ".github/workflows/ci.yml")["jobs"]
        services = sorted(path.parent.name for path in ROOT.glob("platform/k3s/*/release.properties"))
        self.assertIn("newsletter", services)
        for service in services:
            job_name = f"{service}-image"
            job = ci[job_name]
            # Only where a later job reads it (tools/service-catalog/tests/test_vps_jobs.py).
            self.assertIn(job.get("outputs"), (None, {"image": "${{ steps.publish.outputs.image }}"}))
            publish = next(step for step in job["steps"] if step.get("id") == "publish")
            self.assertEqual(publish["uses"], "./.github/actions/publish-image")
            self.assertEqual(publish["with"]["service"], service)
            # Images embed the commit: their own run ID names another run only when it built this very commit.
            self.assertEqual(
                publish["with"]["artifact-run-id"],
                "${{ needs.changes.outputs.image_artifact_run_id || github.run_id }}",
            )
            # The tested artifact of this service, published under the same name.
            block = expand_actions(jobs((ROOT / ".github/workflows/ci.yml").read_text())[job_name])
            self.assertIn(f"name: {service}-image-${{{{ github.sha }}}}", block)
            self.assertIn(f"IMAGE_SERVICE: {service}", block)

    def test_worker_smokes_declare_the_built_ui_and_run_in_workerd_group(self):
        # The Worker's root package declares its smoke test through worker_package (tools/bazel/worker.bzl), itself or
        # through the service kit's worker_code, which hands its arguments on.
        macro = (ROOT / "tools/bazel/worker.bzl").read_text()
        smoke = macro[macro.index('name = "smoke_test"') :]
        smoke = smoke[: smoke.index("\n        )\n")]
        self.assertIn('"//" + app + "/web:bundle"', smoke)
        self.assertIn('"workerd"', smoke)
        build = (ROOT / "recall/worker/BUILD.bazel").read_text()
        self.assertRegex(build, r"\bworker_(package|code)\(")
        self.assertIn("smoke_test = tsx.tsx_test", build)

    def test_reader_follows_real_action_commands_and_refuses_missing_inputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            action = root / ".github/actions/example/action.yml"
            action.parent.mkdir(parents=True)
            action.write_text("runs:\n  using: composite\n  steps:\n    - run: echo ${{ inputs.value }}\n")
            call = (
                "    steps:\n      - name: Example\n        uses: ./.github/actions/example\n"
                "        with:\n          value: hello\n"
            )
            self.assertIn("run: echo hello", expand_actions(call, root))
            action.write_text(action.read_text().replace("echo", "printf"))
            self.assertIn("run: printf hello", expand_actions(call, root))
            with self.assertRaisesRegex(ValueError, "Unresolved action input"):
                expand_actions(call.replace("          value: hello\n", ""), root)


if __name__ == "__main__":
    unittest.main()
