"""Guard native workflow/composite boundaries independently of the flattened safety view."""

import copy
import functools
import posixpath
import re
import tempfile
import tomllib
import unittest
from pathlib import Path, PurePosixPath

import yaml
from build_text import build_text
from workflow_sources import ROOT, expand_actions, jobs, release_jobs, workflow_data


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
        calls = [step for step in sequence if step.get("uses", "").startswith("./.github/actions/release-")]
        apps = {
            path.parent.name.removeprefix("release-")
            for path in (ROOT / ".github/actions").glob("release-*/action.yml")
        }
        self.assertEqual(len(calls), len(apps))
        for app in apps:
            call = next(step for step in calls if step["uses"] == f"./.github/actions/release-{app}")
            self.assertEqual(
                call["if"],
                f"inputs.app == '{app}' && steps.preflight.outputs.required == 'true'",
            )
            self.assertEqual(call["with"]["required"], "${{ steps.preflight.outputs.required }}")
            self.assertLess(preflight, sequence.index(call))
            self.assertLess(sequence.index(call), record)
        self.assertNotIn(
            "secrets.",
            str({key: value for key, value in job.items() if key != "steps"}),
        )
        self.assertNotIn("continue-on-error", job)
        for step in sequence:
            self.assertNotIn("continue-on-error", step)
        self.assertNotIn("always()", sequence[record]["if"])

    def test_worker_calls_expand_one_release_job_not_all_apps(self):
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
                                    "./.github/actions/worker-prepare",
                                    "./.github/actions/worker-deploy",
                                    "./.github/actions/private-checkout",
                                },
                            )
                            installer = workflow_data(ROOT / step["uses"] / "action.yml")
                            self.assertEqual(set(step.get("with", {})), set(installer.get("inputs", {})))
                        else:
                            self.assertRegex(step["uses"], r"^[\w./-]+@[0-9a-f]{40}$")
                    self.assertNotEqual(step.get("with", {}).get("persist-credentials"), "true")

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
        switches = {
            "todofy": ("TODOFY_MAINTENANCE_MODE", "TODOFY_PROCESSING_PAUSED"),
            "dashboard": (
                "DASHBOARD_CANARY_ENABLED",
                "DASHBOARD_PASSKEY_REGISTRATION_UNTIL",
                "DASHBOARD_PASSKEY_RECOVERY",
            ),
            "mail-hero": (
                "MAIL_HERO_FORCE_SEND_PAUSED",
                "MAIL_HERO_MAINTENANCE_MODE",
                "MAIL_HERO_NATIVE_BACKUP_ENABLED",
            ),
            "model-router": ("MODEL_ROUTER_MAINTENANCE_MODE",),
            "mailsort": ("MAILSORT_MODE",),
        }
        recipes = release_jobs()
        for app, names in switches.items():
            call = next(step for step in job["steps"] if step.get("uses") == f"./.github/actions/release-{app}")
            # vars is a workflow context; a composite, and the shared actions it calls, inherit the job's resolved
            # environment, so every step of the flattened recipe sees the switch and none may replace it.
            recipe = yaml.load(
                "steps:\n" + recipes[app + "-deploy"].split("    steps:\n", 1)[1], Loader=yaml.BaseLoader
            )["steps"]
            for name in names:
                with self.subTest(app=app, switch=name):
                    self.assertIn(f"vars.{name}", job["env"][name])
                    self.assertNotIn(name, call.get("env", {}))
                    for step in recipe:
                        self.assertNotIn(name, step.get("env", {}))

    def test_standard_worker_releases_pass_literal_differences_that_match_their_configs(self):
        """The release actions that call worker-deploy pass each app's differences as literals: the shared steps
        substitute them into their scripts, so no secret or runtime value may reach one. Each matches the app's
        files."""
        literal = {
            "app",
            "worker",
            "worker-directory",
            "tools-directory",
            "bundle-size",
            "d1",
            "assets",
            "production",
            "access-paths",
        }
        shared = workflow_data(ROOT / ".github/actions/worker-deploy/action.yml")
        self.assertEqual(set(shared["inputs"]), literal | {"cf-api-token", "host", "access-issuer"})
        for step in shared["runs"]["steps"]:
            for name in ("cf-api-token", "host", "access-issuer"):
                self.assertNotIn("inputs." + name, step.get("run", "") + step.get("working-directory", ""))
        found = {}
        for path in sorted((ROOT / ".github/actions").glob("release-*/action.yml")):
            for step in workflow_data(path)["runs"]["steps"]:
                unit = path.parent.name.removeprefix("release-")
                if step.get("uses") == "./.github/actions/worker-prepare":
                    self.assertEqual(step["with"]["app"].split("/")[0], unit)
                if step.get("uses") != "./.github/actions/worker-deploy":
                    continue
                values = step["with"]
                app = values["app"]
                found[app] = values
                with self.subTest(app=app):
                    # `todofy/gateway` is the second Worker of the app `todofy`, in a directory of its own.
                    self.assertEqual(app.split("/")[0], unit)
                    for name in literal:
                        self.assertNotIn("${{", values[name])
                    for name in ("bundle-size", "d1", "assets", "production"):
                        self.assertIn(values[name], {"true", "false"})
                    config = tomllib.loads((ROOT / app / "wrangler.toml").read_text())
                    tools = ROOT / app / values["tools-directory"]
                    self.assertEqual(values["worker"], config["name"])
                    self.assertTrue((ROOT / app / values["worker-directory"]).is_dir())
                    self.assertTrue((tools / "deploy-vars.mjs").is_file())
                    self.assertEqual(values["bundle-size"] == "true", (tools / "bundle-size.mjs").is_file())
                    self.assertEqual(values["d1"] == "true", bool(config.get("d1_databases")))
                    self.assertEqual(values["assets"] == "true", "assets" in config)
                    self.assertTrue(values["cf-api-token"].startswith("${{ inputs."))
                    # A Worker other Workers call through a binding only has no host to probe.
                    public = "PUBLIC_HOST" in config["vars"]
                    self.assertEqual(values["host"], "${{ steps.config.outputs.host }}" if public else "")
                    issuer = "${{ steps.config.outputs.access_issuer }}" if public else ""
                    self.assertEqual(values["access-issuer"], issuer)
        manifests = [tomllib.loads(path.read_text()) for path in sorted(ROOT.glob("*/app.toml"))]
        units = {
            path.parent.name.removeprefix("release-")
            for path in (ROOT / ".github/actions").glob("release-*/action.yml")
        }
        # Every Worker of every unit, Todofy's two among them.
        self.assertEqual(
            {values["worker"] for values in found.values()},
            {
                tomllib.loads((ROOT / worker["config"]).read_text())["name"]
                for manifest in manifests
                if manifest["id"] in units
                for worker in manifest["workers"]
            },
        )
        # Home is the one without a production-version step, Personal MCP the one with its own Access check, and an app
        # whose Access application "Infra apply" has not created yet (none declared, or no ACCESS_AUDIENCE recorded)
        # has none to check (ci_jobs.standard_action).
        self.assertEqual({app for app, values in found.items() if values["production"] != "true"}, {"dashboard"})
        recorded = {
            values["worker"]
            for app, values in found.items()
            if "ACCESS_AUDIENCE" in tomllib.loads((ROOT / app / "wrangler.toml").read_text()).get("vars", {})
        }
        gated = {
            rule["worker"] for manifest in manifests for rule in manifest.get("access", []) if rule["kind"] == "owner"
        } & recorded
        self.assertEqual(
            {app for app, values in found.items() if not values["access-paths"]},
            {"personal-mcp"} | {app for app, values in found.items() if values["worker"] not in gated},
        )

    def test_home_checks_the_private_registration_it_deploys_before_the_deploy(self):
        """A registration Home's parser refuses fails the release, not Home's API: the step runs the bundle the archive
        carries on the secrets file every deploy command reads, after that file is written and before the first."""
        recipe = yaml.load(
            "steps:\n" + release_jobs()["dashboard-deploy"].split("    steps:\n", 1)[1], Loader=yaml.BaseLoader
        )["steps"]
        runs = [step.get("run", "") for step in recipe]
        written = runs.index('node ../deploy/deploy-vars.mjs secrets "$RUNNER_TEMP/home-secrets.json"')
        check = runs.index(
            'node ../.compiled/tools/private-catalog.mjs "$RUNNER_TEMP/home-secrets.json" "$PRIVATE_CATALOG_FILE"'
        )
        wrangler = [index for index, run in enumerate(runs) if "wrangler " in run]
        self.assertLess(written, check)
        self.assertLess(check, wrangler[0])
        # The last one names no file: it deletes the retired mail's secrets, which a deploy keeps, from what now runs.
        *deploys, retired = wrangler
        for index in deploys:
            self.assertIn('--secrets-file "$RUNNER_TEMP/home-secrets.json"', runs[index])
        self.assertIn("wrangler secret bulk", runs[retired])
        for index in (written, check):
            self.assertEqual(recipe[index]["working-directory"], ".release-source/dashboard/worker")
        self.assertEqual(recipe[check]["env"], {"PRIVATE_CATALOG_FILE": "${{ runner.temp }}/private-catalog.json"})
        self.assertEqual(recipe[check]["if"], "steps.preflight.outputs.required == 'true'")
        # The archive stages its tools beside the compiled Worker (.compiled/tools/, tools/bazel/cloudflare.bzl).
        build = build_text("dashboard")
        self.assertIn('":private_catalog_cli",', build.split("worker_artifact(", 1)[1].split("\n)\n", 1)[0])
        self.assertIn('outs = ["tools/" + program + ".mjs"]', build)
        self.assertIn('"private-catalog",', build)

    def test_home_checks_the_ops_policy_it_deploys_before_the_deploy(self):
        """A compiled ops policy Home's parser or registry refuses fails the release: the step runs the bundle the
        archive carries on the secrets file, after the private registration it checks against is attached and before
        wrangler."""
        recipe = yaml.load(
            "steps:\n" + release_jobs()["dashboard-deploy"].split("    steps:\n", 1)[1], Loader=yaml.BaseLoader
        )["steps"]
        runs = [step.get("run", "") for step in recipe]
        catalogue = runs.index(
            'node ../.compiled/tools/private-catalog.mjs "$RUNNER_TEMP/home-secrets.json" "$PRIVATE_CATALOG_FILE"'
        )
        policy = runs.index(
            'node ../.compiled/tools/ops-policy.mjs "$RUNNER_TEMP/home-secrets.json" "$OPS_POLICY_FILE"'
        )
        wrangler = [index for index, run in enumerate(runs) if "wrangler " in run]
        self.assertLess(catalogue, policy)
        self.assertLess(policy, wrangler[0])
        self.assertEqual(recipe[policy]["working-directory"], ".release-source/dashboard/worker")
        self.assertEqual(recipe[policy]["env"], {"OPS_POLICY_FILE": "${{ runner.temp }}/ops-policy.json"})
        self.assertEqual(recipe[policy]["if"], "steps.preflight.outputs.required == 'true'")
        build = build_text("dashboard")
        self.assertIn('":ops_policy_cli",', build.split("worker_artifact(", 1)[1].split("\n)\n", 1)[0])
        self.assertIn('outs = ["tools/" + program + ".mjs"]', build)
        self.assertIn('"ops-policy",', build)

    def test_each_worker_release_declares_every_action_it_runs(self):
        """A change to an action a release runs selects that release, or the shared recipe it names: each release-<app>
        action and the local actions it calls are in the closure of that app's tagged release target or of
        //tools/cloud-release:worker_recipe, which the target names with its recipe-user:worker tag."""
        for path in (ROOT / ".github/actions").glob("release-*/action.yml"):
            app = path.parent.name.removeprefix("release-")
            (own, _), (recipe, _) = release_closures(app)
            pending, used = [path.parent.name], set()
            while pending:
                name = pending.pop()
                used.add(name)
                for step in workflow_data(ROOT / ".github/actions" / name / "action.yml")["runs"]["steps"]:
                    if step.get("uses", "").startswith("./.github/actions/"):
                        pending.append(step["uses"].removeprefix("./.github/actions/"))
            for name in used:
                with self.subTest(app=app, action=name):
                    label = f"//.github/actions:{name}/action.yml"
                    self.assertTrue(label in own or label in recipe)
            # The app's own action is the app's input, never only the recipe's.
            self.assertIn(f"//.github/actions:{path.parent.name}/action.yml", own)

    def test_each_worker_release_declares_every_script_its_actions_run(self):
        """A change to a script a release runs selects that release: every checkout script that a release-<app> action
        or a local action it calls runs (node, python3 or bash) is in the closure of that app's tagged release target.
        Personal MCP's Access probe (deploy/check-access.mjs) was run but not declared, so a change to it selected no
        release. A script of the shared recipe (the probes, cf-guard, assets-session-retry.sh) is declared once, in
        //tools/cloud-release:worker_recipe, which each release names by its recipe-user:worker tag. Bundles under
        .compiled/ come from the artifact and are checked with it."""
        undeclared = set()  # Scripts a release runs but deliberately leaves out of its closure; none today.
        script = re.compile(r'\b(?:node|python3|bash) +"?([^\s"]+\.(?:mjs|js|py|sh))\b')
        for path in sorted((ROOT / ".github/actions").glob("release-*/action.yml")):
            app = path.parent.name.removeprefix("release-")
            closures = release_closures(app)
            pending, used = [path.parent.name], set()
            while pending:
                name = pending.pop()
                used.add(name)
                for step in workflow_data(ROOT / ".github/actions" / name / "action.yml")["runs"]["steps"]:
                    if step.get("uses", "").startswith("./.github/actions/"):
                        pending.append(step["uses"].removeprefix("./.github/actions/"))
                    for match in script.finditer(step.get("run", "")):
                        run = match.group(1)
                        if not run.startswith("$GITHUB_WORKSPACE/"):
                            run = f"{step.get('working-directory', '.')}/{run}"
                        run = posixpath.normpath(run.removeprefix("$GITHUB_WORKSPACE/"))
                        run = run.removeprefix(".release-source/")
                        if ".compiled" in run.split("/"):
                            continue
                        with self.subTest(app=app, action=name, script=run):
                            self.assertNotIn("$", run)
                            self.assertTrue((ROOT / run).is_file())
                            package = next(
                                str(parent)
                                for parent in PurePosixPath(run).parents
                                if (ROOT / parent / "BUILD.bazel").is_file()
                            )
                            package = "" if package == "." else package
                            relative = run.removeprefix(f"{package}/") if package else run
                            # In the app's own closure or in the shared recipe's that it names; never in neither.
                            declared = any(
                                f"//{package}:{relative}" in closure
                                or any(re.fullmatch(pattern, relative) for home, pattern in globs if home == package)
                                for closure, globs in closures
                            )
                            self.assertEqual(declared, (app, run) not in undeclared)

    def test_worker_releases_name_the_shared_recipe_by_tag_and_never_depend_on_it(self):
        """The shared recipe is a tagged facade of its own (recipe:worker). Every Worker release names it with exactly
        one recipe-user:worker tag, newsletter-console alone is its canary, and no release's own closure reaches the
        recipe facade or its files, so a recipe change selects no release by itself (docs/ci-cd.md)."""
        recipe = build_targets("tools/cloud-release")["worker_recipe"][0]
        self.assertIn("recipe:worker", recipe)
        self.assertNotIn("release_inputs", build_targets("tools/cloud-release"))
        # The release query matches "release:" anywhere in a tag list.
        for package in {"tools/cloud-release"} | {worker_release(app)[0] for app in self.worker_apps()}:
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
            "//tools/cf-guard:toml.mjs",
        }
        self.assertTrue(
            {
                "//.github/workflows:worker-release.yml",
                "//.github/actions:worker-deploy/action.yml",
                "//.github/actions:worker-prepare/action.yml",
                "//tools:release_probes",
            }
            <= recipe_files
        )
        canaries = []
        for app in self.worker_apps():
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

    def worker_apps(self):
        return sorted(
            path.parent.name.removeprefix("release-")
            for path in (ROOT / ".github/actions").glob("release-*/action.yml")
        )

    def test_home_declares_every_action_its_private_registration_runs(self):
        """Home's release runs the private catalogue action from worker-release.yml, outside release-dashboard, so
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

    def test_the_reader_selects_shared_steps_by_literal_inputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            action = root / ".github/actions/example/action.yml"
            action.parent.mkdir(parents=True)
            action.write_text(
                "runs:\n  using: composite\n  steps:\n"
                "    - name: On\n      if: inputs.flag == 'true'\n      run: echo on\n"
                "    - name: Off\n      if: inputs.flag != 'true' && inputs.paths != ''\n"
                "      run: echo off ${{ inputs.paths }}\n"
                "    - name: Always\n      if: always()\n      run: echo always\n"
            )
            call = (
                "    steps:\n      - name: Example\n        if: steps.gate.outputs.ok == 'true'\n"
                "        uses: ./.github/actions/example\n        with:\n          flag: 'true'\n          paths: ''\n"
            )
            expanded = expand_actions(call, root)
            self.assertIn("run: echo on", expanded)
            self.assertNotIn("echo off", expanded)
            self.assertIn("if: steps.gate.outputs.ok == 'true'\n        run: echo on", expanded)
            self.assertIn("if: always()\n        run: echo always", expanded)
            expanded = expand_actions(
                call.replace("'true'\n          paths: ''", "'false'\n          paths: /a /b"), root
            )
            self.assertNotIn("echo on", expanded)
            self.assertIn("run: echo off /a /b", expanded)
            with self.assertRaisesRegex(ValueError, "Unresolved action input"):
                expand_actions(call.replace("          paths: ''\n", ""), root)

    def test_image_publication_uses_the_checked_artifact_run(self):
        ci = workflow_data(ROOT / ".github/workflows/ci.yml")["jobs"]
        for job_name, service in (
            ("newsletter-image", "newsletter"),
            ("platform-image", "platform"),
            ("codex-gateway-image", "codex-gateway"),
            ("kv-store-image", "kv-store"),
        ):
            job = ci[job_name]
            self.assertEqual(job["outputs"]["image"], "${{ steps.publish.outputs.image }}")
            publish = next(step for step in job["steps"] if step.get("id") == "publish")
            self.assertEqual(publish["uses"], "./.github/actions/publish-image")
            self.assertEqual(publish["with"]["service"], service)
            # Images embed the commit: their own run ID names another run only when it built this very commit.
            self.assertEqual(
                publish["with"]["artifact-run-id"],
                "${{ needs.changes.outputs.image_artifact_run_id || github.run_id }}",
            )
            # The tested artifact of this service, published by the image tool's choice of the same name.
            block = expand_actions(jobs((ROOT / ".github/workflows/ci.yml").read_text())[job_name])
            self.assertIn(f"name: {service}-image-${{{{ github.sha }}}}", block)
            self.assertIn(f"IMAGE_SERVICE: {service}", block)
        image = (ROOT / "tools/container-release/image.py").read_text()
        self.assertIn('choices=("newsletter", "platform", "codex-gateway", "kv-store")', image)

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
