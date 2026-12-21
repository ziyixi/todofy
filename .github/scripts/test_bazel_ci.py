"""The native graph selects work; the original production locks and ordering still gate writes."""

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from graphlib import TopologicalSorter
from pathlib import Path

import private_lane
from workflow_sources import evaluate, job_condition, workflow_data

RELEASE = "./.github/workflows/private-release.yml"
ROOT = Path(__file__).absolute().parents[2]


class BazelCI(unittest.TestCase):
    def setUp(self):
        self.workflow = workflow_data(ROOT / ".github/workflows/ci.yml")
        self.jobs = self.workflow["jobs"]

    def test_all_job_dependencies_are_declared_and_acyclic(self):
        graph = {}
        for name, job in self.jobs.items():
            needs = job.get("needs", [])
            graph[name] = [needs] if isinstance(needs, str) else needs
            self.assertTrue(set(graph[name]) <= set(self.jobs), name)
        self.assertEqual(set(TopologicalSorter(graph).static_order()), set(self.jobs))

    def test_checks_are_one_affected_leaf_matrix(self):
        self.assertEqual(self.jobs["checks"]["needs"], "changes")
        self.assertEqual(
            self.jobs["checks"]["strategy"]["matrix"],
            "${{ fromJSON(needs.changes.outputs.matrix) }}",
        )
        # A branch run's checks hold at most 8 of the account's 20 runners, so main's jobs find one sooner; main runs
        # every group at once.
        self.assertEqual(
            self.jobs["checks"]["strategy"]["max-parallel"], "${{ github.ref == 'refs/heads/main' && 20 || 8 }}"
        )
        scripts = "\n".join(step.get("run", "") for step in self.jobs["changes"]["steps"])
        self.assertIn("tools/bazel/ci/plan.py", scripts)
        self.assertIn('--base "$BASE"', scripts)
        self.assertIn("--release-input-query", scripts)
        self.assertNotIn("ci_changes.py", scripts)
        self.assertFalse(any(name.endswith("-checks") for name in self.jobs))

    def test_a_crowded_accounts_branch_jobs_share_runner_slots(self):
        """Each heavy job of a branch run takes the slot its deciding step names, or a group of its own: one main job
        never waits for another, and a missing slot list never fails a run. The group keeps every waiting job in
        order, so none is cancelled by a newer one."""
        private = workflow_data(ROOT / ".github/workflows/private-check.yml")
        drill = workflow_data(ROOT / ".github/workflows/vps-drill.yml")
        own = "github.run_id, inputs.order"
        for job, slots, fallback in (
            (self.jobs["checks"], "needs.changes.outputs.checks_slots", "'ci-{0}-checks-{1}', github.run_id"),
            (self.jobs["artifacts"], "needs.changes.outputs.artifacts_slots", "'ci-{0}-artifacts-{1}', github.run_id"),
            (private["jobs"]["plan"], "inputs.slots", f"'private-check-{{0}}-{{1}}-plan', {own}"),
            (private["jobs"]["shards"], "inputs.slots", f"'private-check-{{0}}-{{1}}-shard-{{2}}', {own}"),
            (drill["jobs"]["drill"], "needs.inputs.outputs.slots", "'vps-drill-{0}', github.run_id"),
        ):
            with self.subTest(slots=slots, fallback=fallback):
                matrix = "strategy" in job
                index, suffix = ("strategy.job-index", ", strategy.job-index") if matrix else ("0", "")
                group = f"${{{{ fromJSON({slots} || '[]')[{index}] || format({fallback}{suffix}) }}}}"
                self.assertEqual(job["concurrency"], {"group": group, "cancel-in-progress": "false", "queue": "max"})
        for steps, uses, outputs, prefix in (
            (self.jobs["changes"], "checks artifacts", self.jobs["changes"]["outputs"], ""),
            (self.jobs["private-prep"], "private private_order", self.jobs["private-prep"]["outputs"], ""),
            (drill["jobs"]["inputs"], "drill", drill["jobs"]["inputs"]["outputs"], "drill_"),
        ):
            with self.subTest(uses=uses):
                step = next(step for step in steps["steps"] if step.get("id") == "slots")
                self.assertNotIn("if", step)
                self.assertEqual(
                    step["run"], f'python3 tools/bazel/ci/branch_slots.py {uses} --github-output "$GITHUB_OUTPUT"'
                )
                self.assertEqual(step["env"], {"GH_TOKEN": "${{ github.token }}"})
                self.assertEqual(steps["permissions"]["actions"], "read")
                for use in uses.split():
                    name = "slots" if prefix else f"{use}_slots"
                    self.assertEqual(outputs[name], f"${{{{ steps.slots.outputs.{use}_slots }}}}")

    def test_plan_artifact_is_named_by_the_checked_out_code_tree(self):
        changes = self.jobs["changes"]
        self.assertEqual(changes["name"], "Changes")
        self.assertEqual(changes["outputs"]["tree"], "${{ steps.tree.outputs.tree }}")
        steps = changes["steps"]
        self.assertIn("actions/checkout@", steps[0]["uses"])
        # Read straight after the checkout, before any step could touch the workspace.
        self.assertEqual(steps[1]["id"], "tree")
        self.assertEqual(
            steps[1]["run"],
            "printf 'tree=%s\\n' \"$(git rev-parse 'HEAD^{tree}')\" >> \"$GITHUB_OUTPUT\"",
        )
        upload = [step for step in steps if "upload-artifact" in step.get("uses", "")]
        self.assertEqual(
            [step["with"]["name"] for step in upload],
            ["bazel-plan-${{ steps.tree.outputs.tree }}"],
        )
        checks = self.jobs["checks"]
        self.assertEqual(checks["name"], "Bazel (${{ matrix.group }})")
        download = [step for step in checks["steps"] if "download-artifact" in step.get("uses", "")]
        self.assertEqual(
            [step["with"] for step in download],
            [{"name": "bazel-plan-${{ needs.changes.outputs.tree }}"}],
        )

    def test_gate_requires_selected_checks_and_artifacts(self):
        gate = self.jobs["gate"]
        self.assertEqual(
            set(gate["needs"]),
            {
                "changes",
                "private-prep",
                "checks",
                "artifacts",
                "private",
                "private-order",
            },
        )
        script = gate["steps"][0]["run"]
        for checks, artifacts, private, expected in (
            ("success", "success", "success", 0),
            ("failure", "success", "success", 1),
            ("cancelled", "success", "success", 1),
            ("skipped", "success", "success", 1),
            ("success", "failure", "success", 1),
            ("success", "success", "failure", 1),
            ("success", "success", "cancelled", 1),
            ("success", "success", "skipped", 1),
        ):
            with self.subTest(checks=checks, artifacts=artifacts, private=private):
                result = subprocess.run(
                    ["bash", "-e", "-c", script],
                    env={
                        **os.environ,
                        "CHANGES": "success",
                        "PRIVATE_PREP": "success",
                        "CHECKS": checks,
                        "ARTIFACTS": artifacts,
                        "HAS_CHECKS": "true",
                        "HAS_ARTIFACTS": "true",
                        "PRIVATE": private,
                        "HAS_PRIVATE": "true",
                        "REUSE_SCOPE": "none",
                        "REUSE_RUN": "",
                    },
                    check=False,
                )
                self.assertEqual(result.returncode, expected)
        self.assertEqual(
            subprocess.run(
                ["bash", "-e", "-c", script],
                env={
                    **os.environ,
                    "CHANGES": "success",
                    "PRIVATE_PREP": "success",
                    "CHECKS": "skipped",
                    "ARTIFACTS": "skipped",
                    "HAS_CHECKS": "false",
                    "HAS_ARTIFACTS": "false",
                    "PRIVATE": "skipped",
                    "HAS_PRIVATE": "false",
                    "REUSE_SCOPE": "none",
                    "REUSE_RUN": "",
                },
                check=False,
            ).returncode,
            0,
        )
        # The Private order run counts only when the preparation required it; then only its success passes.
        for required, result, expected in (
            ("true", "success", 0),
            ("true", "failure", 1),
            ("true", "cancelled", 1),
            ("true", "skipped", 1),
            ("false", "skipped", 0),
            ("", "skipped", 0),
        ):
            with self.subTest(order=required, result=result):
                environment = {
                    **os.environ,
                    "CHANGES": "success",
                    "PRIVATE_PREP": "success",
                    "CHECKS": "success",
                    "ARTIFACTS": "success",
                    "HAS_CHECKS": "true",
                    "HAS_ARTIFACTS": "true",
                    "PRIVATE": "success",
                    "HAS_PRIVATE": "true",
                    "PRIVATE_ORDER": result,
                    "HAS_PRIVATE_ORDER": required,
                    "REUSE_SCOPE": "none",
                    "REUSE_RUN": "",
                }
                completed = subprocess.run(["bash", "-e", "-c", script], env=environment, check=False)
                self.assertEqual(completed.returncode, expected)
        self.assertNotEqual(
            subprocess.run(
                ["bash", "-e", "-c", script],
                env={
                    **os.environ,
                    "CHANGES": "success",
                    "PRIVATE_PREP": "failure",
                    "CHECKS": "skipped",
                    "ARTIFACTS": "skipped",
                    "HAS_CHECKS": "false",
                    "HAS_ARTIFACTS": "false",
                    "PRIVATE": "skipped",
                    "HAS_PRIVATE": "false",
                    "REUSE_SCOPE": "none",
                    "REUSE_RUN": "",
                },
                check=False,
            ).returncode,
            0,
        )

    def test_reuse_mode_reaches_only_the_two_baseline_steps(self):
        """CI_REUSE_MODE (unset means tree, sha is the rollback) reaches `releases.py baseline` in Changes and
        private-prep and nothing else. Only Changes records the decision in sha mode (--shadow) and hands the plan
        step the branch plan a tree decision verified; private-prep looks it up only in tree mode. The decision's
        reuse_scope and reuse_run_id are read only where main acts on them (the plan, release and proto steps of
        Changes) and by the gate; the gate keeps its name, its needs and its always() condition."""
        commands = {
            # The fast lane hands the Changes baseline the lookup-only probe's cache-hit as an argument.
            "changes": "python3 tools/bazel/ci/releases.py baseline --shadow --verified-plan "
            '"$RUNNER_TEMP/verified-plan.json" \\\n  --repository-cache-hit "$REPOSITORY_CACHE_PROBE"',
            "private-prep": "python3 tools/bazel/ci/releases.py baseline --private-ancestor",
        }
        probe = {"REPOSITORY_CACHE_PROBE": "${{ steps.repository-probe.outputs.cache-hit }}"}
        baselines = {}
        for job_name, job in self.jobs.items():
            for step in job.get("steps", []):
                environment = step.get("env", {})
                if "CI_REUSE_MODE" in environment:
                    baselines[job_name] = step
                    self.assertEqual(environment["CI_REUSE_MODE"], "${{ vars.CI_REUSE_MODE }}")
                    self.assertEqual(step["id"], "baseline")
                    self.assertEqual(step["run"].strip(), commands.get(job_name))
                    self.assertEqual(
                        environment,
                        {
                            "GH_TOKEN": "${{ github.token }}",
                            "CI_REUSE_MODE": "${{ vars.CI_REUSE_MODE }}",
                            **(probe if job_name == "changes" else {}),
                        },
                    )
                    self.assertNotIn("if", step)
                    self.assertNotIn("continue-on-error", step)
            self.assertNotIn("CI_REUSE_MODE", job.get("env", {}), job_name)
        self.assertEqual(set(baselines), {"changes", "private-prep"})
        self.assertNotIn("CI_REUSE_MODE", self.workflow.get("env", {}))
        # Changes also reads the private release records (the private lane's pending comparison), never more.
        self.assertEqual(
            self.jobs["changes"]["permissions"], {"contents": "read", "actions": "read", "deployments": "read"}
        )
        self.assertEqual(self.jobs["private-prep"]["permissions"], {"contents": "read", "actions": "read"})
        text = (ROOT / ".github/workflows/ci.yml").read_text()
        self.assertEqual(text.count("vars.CI_REUSE_MODE"), 2)
        self.assertEqual(text.count("releases.py baseline --shadow"), 1)
        # Before the switch nothing read the decision. Now exactly these places do, and reuse_run_url none.
        self.assertNotIn("reuse_run_url", text)
        readers = set()

        def collect(where, value):
            if isinstance(value, dict):
                for key, item in value.items():
                    collect((*where, key), item)
            elif isinstance(value, list):
                for item in value:
                    collect(
                        (*where, item.get("name") or item.get("id") or "?") if isinstance(item, dict) else where, item
                    )
            elif isinstance(value, str) and re.search(r"\breuse_(scope|run_id)\b", value):
                readers.add((*where, value))

        collect((), self.jobs)
        self.assertEqual(
            readers,
            {
                ("changes", "outputs", "reuse_scope", "${{ steps.baseline.outputs.reuse_scope }}"),
                ("changes", "outputs", "reuse_run_id", "${{ steps.baseline.outputs.reuse_run_id }}"),
                (
                    "changes",
                    "steps",
                    "Select affected checks and release targets",
                    "env",
                    "REUSE_SCOPE",
                    "${{ steps.baseline.outputs.reuse_scope }}",
                ),
                (
                    "changes",
                    "steps",
                    "Select independent publications and checked artifact reuse",
                    "env",
                    "REUSE_RUN",
                    "${{ steps.baseline.outputs.reuse_run_id }}",
                ),
                (
                    "changes",
                    "steps",
                    "Compare proto compatibility against the actual Git base",
                    "if",
                    "steps.baseline.outputs.proto_breaking == 'true' && steps.baseline.outputs.reuse_scope != 'full'"
                    " && " + self.SETTINGS_SKIP,
                ),
                (
                    "changes",
                    "steps",
                    "Check the admission policy against the base's platform workloads",
                    "if",
                    "steps.baseline.outputs.reuse_scope != 'full' && " + self.SETTINGS_SKIP,
                ),
                (
                    "gate",
                    "steps",
                    "Require all selected checks and compiled artifacts",
                    "env",
                    "REUSE_SCOPE",
                    "${{ needs.changes.outputs.reuse_scope }}",
                ),
                (
                    "gate",
                    "steps",
                    "Require all selected checks and compiled artifacts",
                    "env",
                    "REUSE_RUN",
                    "${{ needs.changes.outputs.reuse_run_id }}",
                ),
            },
        )
        self.assertEqual(
            set(self.jobs["gate"]["needs"]),
            {"changes", "private-prep", "checks", "artifacts", "private", "private-order"},
        )
        self.assertEqual(self.jobs["gate"]["name"], "CI gate")
        self.assertEqual(self.jobs["gate"]["if"], "always()")

    def test_a_newer_branch_push_never_waits_for_an_older_run_and_cancels_it(self):
        """Main keeps one group; a branch run's group is its commit, so a run cancelled by its group, whose always()
        gate waits for a runner, never holds up the next push. The next push's supersede job force-cancels the
        branch's older unfinished push runs (their gates end cancelled, not skipped) without running repository code,
        and nothing ever waits for it or fails because of it."""
        group = self.workflow["concurrency"]["group"]
        cancel = self.workflow["concurrency"]["cancel-in-progress"]
        main = {"github.ref": "refs/heads/main", "github.sha": "a" * 40}
        branch = {"github.ref": "refs/heads/claude/x", "github.sha": "b" * 40}
        self.assertEqual(evaluate(group, main, strict=True), "ci-refs/heads/main")
        self.assertEqual(evaluate(group, branch, strict=True), "ci-refs/heads/claude/x-" + "b" * 40)
        self.assertIs(evaluate(cancel, main, strict=True), False)
        self.assertIs(evaluate(cancel, branch, strict=True), True)

        job = self.jobs["supersede"]
        self.assertEqual(job["permissions"], {"actions": "write"})
        self.assertNotIn("uses", json.dumps(job["steps"]))
        for event, ref, runs in (
            ("push", "refs/heads/claude/x", True),
            ("push", "refs/heads/main", False),
            ("workflow_dispatch", "refs/heads/claude/x", False),
        ):
            context = {"github.event_name": event, "github.ref": ref}
            self.assertIs(evaluate(job["if"], context, strict=True), runs, (event, ref))
        self.assertFalse([name for name, other in self.jobs.items() if "supersede" in other.get("needs", [])])

        (step,) = job["steps"]
        with tempfile.TemporaryDirectory() as directory:
            fake = Path(directory) / "gh"
            calls = Path(directory) / "calls"
            fake.write_text(
                "#!/bin/bash\n"
                f'echo "$*" >> {calls}\n'
                'case "$*" in\n'
                '  *"/workflows/ci.yml/runs"*) [ -n "$FAIL_LIST" ] && exit 1; printf "11\\n12\\n" ;;\n'
                '  *"/runs/12/force-cancel"*) exit 1 ;;\n'
                "esac\n"
            )
            fake.chmod(0o755)

            def supersede(**extra):
                calls.write_text("")
                environment = {
                    **os.environ,
                    "PATH": f"{directory}:{os.environ['PATH']}",
                    "GITHUB_REPOSITORY": "owner/repo",
                    "RUNNER_TEMP": directory,
                    "BRANCH": "claude/x",
                    "RUN_NUMBER": "40",
                    **extra,
                }
                result = subprocess.run(
                    ["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", step["run"]],
                    env=environment,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                return result, calls.read_text().splitlines()

            result, made = supersede()
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("-f branch=claude/x -f event=push -F per_page=100", made[0])
            self.assertIn('select(.status != "completed" and .run_number < 40)', made[0])
            self.assertEqual(
                made[1:],
                [
                    "api -X POST repos/owner/repo/actions/runs/11/force-cancel --silent",
                    "api -X POST repos/owner/repo/actions/runs/12/force-cancel --silent",
                ],
            )
            self.assertIn("Cancelled the superseded run 11", result.stdout)
            self.assertIn("The run 12 was not cancelled", result.stdout)
            result, made = supersede(FAIL_LIST="1")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(len(made), 1)
            self.assertIn("::warning::", result.stdout)

    def run_gate(self, **overrides):
        environment = {
            **os.environ,
            "CHANGES": "success",
            "PRIVATE_PREP": "success",
            "CHECKS": "success",
            "ARTIFACTS": "success",
            "HAS_CHECKS": "true",
            "HAS_ARTIFACTS": "true",
            "PRIVATE": "success",
            "HAS_PRIVATE": "true",
            "REUSE_SCOPE": "none",
            "REUSE_RUN": "",
            **overrides,
        }
        script = self.jobs["gate"]["steps"][0]["run"]
        # Actions runs `run:` with `bash -e`.
        return subprocess.run(["bash", "-e", "-c", script], env=environment, check=False).returncode

    def test_the_gate_requires_the_reused_run_and_still_every_selected_producer(self):
        """Full, partial or merged reuse leaves the checks and archives that run proved unselected here, so the gate
        also requires its run ID; every producer main still selects (main_always or remaining checks, rebuilt
        artifacts, the private check) must still succeed, and any other scope, empty included, fails closed."""
        gate = self.jobs["gate"]["steps"][0]
        self.assertEqual(gate["env"]["REUSE_SCOPE"], "${{ needs.changes.outputs.reuse_scope }}")
        self.assertEqual(gate["env"]["REUSE_RUN"], "${{ needs.changes.outputs.reuse_run_id }}")
        for scope in ("none", "full", "partial", "merged"):
            with self.subTest(scope=scope):
                run = "" if scope == "none" else "41234"
                self.assertEqual(self.run_gate(REUSE_SCOPE=scope, REUSE_RUN=run), 0)
                # Nothing left to check or build after full reuse is still a pass.
                self.assertEqual(
                    self.run_gate(
                        REUSE_SCOPE=scope,
                        REUSE_RUN=run,
                        HAS_CHECKS="false",
                        CHECKS="skipped",
                        HAS_ARTIFACTS="false",
                        ARTIFACTS="skipped",
                    ),
                    0,
                )
                for producer, selected in (
                    ("CHECKS", "HAS_CHECKS"),
                    ("ARTIFACTS", "HAS_ARTIFACTS"),
                    ("PRIVATE", "HAS_PRIVATE"),
                ):
                    for status in ("failure", "cancelled", "skipped"):
                        self.assertNotEqual(
                            self.run_gate(REUSE_SCOPE=scope, REUSE_RUN=run, **{selected: "true", producer: status}),
                            0,
                            (producer, status),
                        )
                for upstream in ("CHANGES", "PRIVATE_PREP"):
                    self.assertNotEqual(self.run_gate(REUSE_SCOPE=scope, REUSE_RUN=run, **{upstream: "failure"}), 0)
        for scope in ("full", "partial", "merged"):
            with self.subTest(scope=scope, run="missing"):
                self.assertNotEqual(self.run_gate(REUSE_SCOPE=scope, REUSE_RUN=""), 0)
                self.assertNotEqual(
                    self.run_gate(
                        REUSE_SCOPE=scope,
                        REUSE_RUN="",
                        HAS_CHECKS="false",
                        CHECKS="skipped",
                        HAS_ARTIFACTS="false",
                        ARTIFACTS="skipped",
                    ),
                    0,
                )
        for scope in ("", "FULL", "tree", "sha", "full ", "bogus"):
            with self.subTest(scope=scope):
                self.assertNotEqual(self.run_gate(REUSE_SCOPE=scope, REUSE_RUN="41234"), 0)
        environment = {key: value for key, value in os.environ.items() if not key.startswith("REUSE_")}
        with self.subTest(scope="unset"):
            result = subprocess.run(
                ["bash", "-e", "-c", self.jobs["gate"]["steps"][0]["run"]],
                env={
                    **environment,
                    "CHANGES": "success",
                    "PRIVATE_PREP": "success",
                    "HAS_CHECKS": "false",
                    "HAS_ARTIFACTS": "false",
                    "HAS_PRIVATE": "false",
                },
                check=False,
            )
            self.assertNotEqual(result.returncode, 0)

    def step_script(self, name):
        step = next(step for step in self.jobs["changes"]["steps"] if step.get("name") == name)
        return step, step["run"]

    def run_with_stub_python(self, script, environment):
        """Run a Changes step's script with `python3` stubbed to record its arguments (never the system Python)."""
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            stub = directory / "bin" / "python3"
            stub.parent.mkdir()
            record = directory / "arguments"
            stub.write_text('#!/bin/sh\nfor argument in "$@"; do printf \'%s\\n\' "$argument"; done > "$RECORD"\n')
            stub.chmod(0o755)
            runner_temp = directory / "runner"
            runner_temp.mkdir()
            result = subprocess.run(
                ["bash", "-e", "-c", script],
                cwd=directory,
                env={
                    "PATH": f"{stub.parent}{os.pathsep}{os.environ['PATH']}",
                    "RECORD": str(record),
                    "RUNNER_TEMP": str(runner_temp),
                    **environment,
                },
                capture_output=True,
                text=True,
                check=False,
            )
            arguments = record.read_text().splitlines() if record.exists() else None
            return result, arguments, str(runner_temp)

    def test_the_plan_step_hands_plan_py_the_verified_plan_for_full_or_partial_scope(self):
        step, script = self.step_script("Select affected checks and release targets")
        self.assertEqual(step["env"]["REUSE_SCOPE"], "${{ steps.baseline.outputs.reuse_scope }}")
        base = "b" * 40
        plain = [
            "tools/bazel/ci/plan.py",
            "--base",
            base,
            "--output",
            "bazel-plan.json",
            "--release-input-query",
            'attr(tags, "release:", //...)',
        ]
        # The repository cache was restored exactly (see the cache-miss test below).
        for scope in ("none", "full", "partial", "merged"):
            with self.subTest(scope=scope):
                result, arguments, runner_temp = self.run_with_stub_python(
                    script,
                    {
                        "BASE": base,
                        "REUSE_SCOPE": scope,
                        "REPOSITORY_CACHE_HIT": "true",
                        "RELEASE_APP": "",
                        "RESUME": "false",
                    },
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                verified = {
                    "none": [],
                    # Merged scope's heads, each with its run and plan, are in the same file.
                    "merged": ["--merged-plans", runner_temp + "/verified-plan.json"],
                }.get(scope, ["--verified-plan", runner_temp + "/verified-plan.json", "--verified-scope", scope])
                self.assertEqual(arguments, plain + verified)
        # A dispatch is never a main push: its scope is none and its arguments are unchanged.
        result, arguments, _ = self.run_with_stub_python(
            script, {"BASE": base, "REUSE_SCOPE": "none", "RELEASE_APP": "tasks", "RESUME": "false"}
        )
        self.assertEqual(arguments, [*plain, "--app", "tasks"])
        for scope in ("", "FULL", "sha", "full; true", "MERGED", "merged "):
            with self.subTest(scope=scope):
                result, arguments, _ = self.run_with_stub_python(
                    script, {"BASE": base, "REUSE_SCOPE": scope, "RELEASE_APP": "", "RESUME": "false"}
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertIsNone(arguments)
                self.assertIn("::error::REUSE_SCOPE_INVALID", result.stdout)

    def test_a_branch_push_with_a_verified_ancestor_plans_incrementally(self):
        """The baseline step names a branch push's nearest green branch commit; plan.py then runs only the leaves
        also affected since it. A dispatch (--app) or a main scope never pass it."""
        step, script = self.step_script("Select affected checks and release targets")
        self.assertEqual(step["env"]["VERIFIED_ANCESTOR"], "${{ steps.baseline.outputs.verified_ancestor }}")
        base, ancestor = "b" * 40, "a" * 40
        plain = [
            "tools/bazel/ci/plan.py",
            "--base",
            base,
            "--output",
            "bazel-plan.json",
            "--release-input-query",
            'attr(tags, "release:", //...)',
        ]
        common = {"BASE": base, "REPOSITORY_CACHE_HIT": "true", "VERIFIED_ANCESTOR": ancestor}
        cases = {
            "branch push": (
                {"REUSE_SCOPE": "none", "RELEASE_APP": ""},
                ["--verified-ancestor", ancestor],
            ),
            "no ancestor": (
                {"REUSE_SCOPE": "none", "RELEASE_APP": "", "VERIFIED_ANCESTOR": ""},
                [],
            ),
            "dispatch": ({"REUSE_SCOPE": "none", "RELEASE_APP": "tasks"}, ["--app", "tasks"]),
        }
        for name, (environment, extra) in cases.items():
            with self.subTest(case=name):
                result, arguments, _ = self.run_with_stub_python(script, {**common, **environment})
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(arguments, plain + extra)
        result, arguments, runner_temp = self.run_with_stub_python(
            script, {**common, "REUSE_SCOPE": "partial", "RELEASE_APP": ""}
        )
        self.assertEqual(
            arguments, [*plain, "--verified-plan", runner_temp + "/verified-plan.json", "--verified-scope", "partial"]
        )

    def test_a_repository_cache_miss_plans_a_full_decision_as_partial_so_the_saved_cache_is_complete(self):
        """Main saves the shared repository cache only when its exact (lockfile) key missed, and full scope analyzes
        nothing, so on that push the plan step hands plan.py partial scope: Target Determinator fetches every
        repository before the save, and the leaves the branch run proved still drop out."""
        steps = self.jobs["changes"]["steps"]
        restore = next(step for step in steps if step.get("id") == "repository-cache")
        self.assertTrue(restore["uses"].startswith("actions/cache/restore@"))
        save = next(
            step
            for step in steps
            if step.get("uses", "").startswith("actions/cache/save@")
            and step["with"]["path"] == restore["with"]["path"]
        )
        self.assertEqual(
            save["if"],
            "github.event_name == 'push' && github.ref == 'refs/heads/main' "
            "&& steps.repository-cache.outputs.cache-hit != 'true' && steps.baseline.outputs.fast_lane != 'true'",
        )
        self.assertEqual(save["with"]["key"], "${{ steps.repository-cache.outputs.cache-primary-key }}")
        step, script = self.step_script("Select affected checks and release targets")
        self.assertLess(steps.index(restore), steps.index(step))
        self.assertLess(steps.index(step), steps.index(save))
        # The saving push drops the extracted copies before any Bazel command and keeps only the archives it read.
        start = next(item for item in steps if item.get("name") == "Start the repository cache from its archives")
        prune = next(item for item in steps if item.get("name") == "Keep only the archives this run read")
        # The restored Go repository tools go too, so this run compiles them again and reads the archives they need.
        tools = next(step for step in steps if step.get("id") == "go-tools")
        self.assertEqual(steps.index(tools), steps.index(restore) + 1)
        self.assertEqual(steps.index(start), steps.index(tools) + 1)
        self.assertEqual(steps.index(prune), steps.index(save) - 1)
        stamp = '--cache ~/.cache/personal-cloud-bazel/repository --stamp "$RUNNER_TEMP/repository-cache-start"'
        for item, command in ((start, "start"), (prune, "prune")):
            with self.subTest(step=item["name"]):
                self.assertEqual(item["if"], save["if"])
                self.assertEqual(item["run"], f"python3 tools/bazel/ci/repository_cache.py {command} {stamp}")
        self.assertFalse(
            [item for item in steps[: steps.index(start)] if "bazel " in item.get("run", "")],
            "a Bazel command before the start would read extracted copies and leave archives unrefreshed",
        )
        self.assertEqual(step["env"]["REPOSITORY_CACHE_HIT"], "${{ steps.repository-cache.outputs.cache-hit }}")
        base = "b" * 40
        plain = [
            "tools/bazel/ci/plan.py",
            "--base",
            base,
            "--output",
            "bazel-plan.json",
            "--release-input-query",
            'attr(tags, "release:", //...)',
        ]
        # A restore-key match is "false"; a complete miss leaves the output empty or unset.
        for hit in ("false", "", None):
            for scope, planned in (("full", "partial"), ("partial", "partial"), ("merged", "merged"), ("none", None)):
                with self.subTest(hit=hit, scope=scope):
                    environment = {"BASE": base, "REUSE_SCOPE": scope, "RELEASE_APP": "", "RESUME": "false"}
                    if hit is not None:
                        environment["REPOSITORY_CACHE_HIT"] = hit
                    result, arguments, runner_temp = self.run_with_stub_python(script, environment)
                    self.assertEqual(result.returncode, 0, result.stderr)
                    verified = {
                        None: [],
                        # Merged scope plans with Target Determinator anyway, so a cache miss changes nothing.
                        "merged": ["--merged-plans", runner_temp + "/verified-plan.json"],
                    }.get(
                        planned, ["--verified-plan", runner_temp + "/verified-plan.json", "--verified-scope", planned]
                    )
                    self.assertEqual(arguments, plain + verified)
                    self.assertEqual("REUSE_FULL_PLANS_PARTIAL" in result.stdout, scope == "full")
        # An exact hit is never saved again, so full scope keeps skipping Target Determinator.
        result, arguments, runner_temp = self.run_with_stub_python(
            script,
            {"BASE": base, "REUSE_SCOPE": "full", "REPOSITORY_CACHE_HIT": "true", "RELEASE_APP": "", "RESUME": "false"},
        )
        self.assertEqual(arguments[-2:], ["--verified-scope", "full"])
        self.assertNotIn("REUSE_FULL_PLANS_PARTIAL", result.stdout)
        # The proto comparison still follows the baseline's decision: the branch compared this tree with this base.
        proto = next(
            step for step in steps if step.get("name") == "Compare proto compatibility against the actual Git base"
        )
        self.assertNotIn("cache-hit", proto["if"])
        for scope in ("", "FULL", "full; true"):
            with self.subTest(hit="false", scope=scope):
                result, arguments, _ = self.run_with_stub_python(
                    script,
                    {
                        "BASE": base,
                        "REUSE_SCOPE": scope,
                        "REPOSITORY_CACHE_HIT": "false",
                        "RELEASE_APP": "",
                        "RESUME": "false",
                    },
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertIsNone(arguments)

    def test_the_release_step_passes_the_reuse_run_and_the_baseline_writes_the_verified_plan(self):
        step, script = self.step_script("Select independent publications and checked artifact reuse")
        self.assertEqual(step["env"]["REUSE_RUN"], "${{ steps.baseline.outputs.reuse_run_id }}")
        for run in ("", "41234"):
            with self.subTest(run=run):
                result, arguments, _ = self.run_with_stub_python(
                    script, {"REUSE_RUN": run, "RELEASE_APP": "", "RESUME": "false", "RESUME_SHA": ""}
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(
                    arguments,
                    [
                        "tools/bazel/ci/releases.py",
                        "select",
                        "--plan",
                        "bazel-plan.json",
                        "--app",
                        "",
                        "--reuse-run",
                        run,
                    ],
                )
        names = [step.get("name") for step in self.jobs["changes"]["steps"]]
        # The baseline (which writes the verified plan) runs before planning, and planning before release selection.
        self.assertLess(
            names.index("Select the cumulative comparison base"),
            names.index("Select affected checks and release targets"),
        )
        self.assertLess(
            names.index("Select affected checks and release targets"),
            names.index("Select independent publications and checked artifact reuse"),
        )
        _baseline, script = self.step_script("Select the cumulative comparison base")
        for probe in ("", "true", "false"):
            with self.subTest(probe=probe):
                result, arguments, runner_temp = self.run_with_stub_python(script, {"REPOSITORY_CACHE_PROBE": probe})
                self.assertEqual(
                    arguments,
                    [
                        "tools/bazel/ci/releases.py",
                        "baseline",
                        "--shadow",
                        "--verified-plan",
                        runner_temp + "/verified-plan.json",
                        "--repository-cache-hit",
                        probe,
                    ],
                )

    FAST_LANE_SKIP = "steps.baseline.outputs.fast_lane != 'true'"
    # The settings lane runs only its own checks; the step that decides it leaves `targets` empty for any other run.
    SETTINGS_SKIP = "steps.settings.outputs.targets == ''"
    # The plan step's script as #246 (f26e4160) released it, before the fast lane: with fast_lane anything but true
    # the current script must hand plan.py exactly these arguments.
    PLAN_SCRIPT_BEFORE_FAST_LANE = """args=()
if [ -n "$RELEASE_APP" ]; then args+=(--app "$RELEASE_APP"); fi
if [ "$RESUME" = true ]; then args+=(--resume-vps-release); fi
scope=$REUSE_SCOPE
if [ "$scope" = full ] && [ "$REPOSITORY_CACHE_HIT" != true ]; then
  echo "REUSE_FULL_PLANS_PARTIAL: the repository cache missed, so Target Determinator fills it"
  scope=partial
fi
case "$scope" in
  none) ;;
  full|partial) args+=(--verified-plan "$RUNNER_TEMP/verified-plan.json" --verified-scope "$scope") ;;
  *) echo "::error::REUSE_SCOPE_INVALID"; exit 1 ;;
esac
python3 tools/bazel/ci/plan.py --base "$BASE" --output bazel-plan.json \\
  --release-input-query 'attr(tags, "release:", //...)' "${args[@]}"
"""

    @staticmethod
    def condition(expression, context):
        """An Actions `if:` that is a conjunction of string comparisons, compared as Actions does (ignoring case);
        an unset context value is the empty string."""
        for term in expression.split(" && "):
            match = re.fullmatch(r"([a-z_]+(?:\.[a-z_-]+)+) (==|!=) '([^']*)'", term)
            if match is None:
                raise AssertionError("not a plain comparison: " + term)
            equal = context.get(match[1], "").lower() == match[3].lower()
            if equal != (match[2] == "=="):
                return False
        return True

    def test_the_fast_lane_skips_only_the_bazel_set_up_and_the_repository_cache_download(self):
        """The baseline, which needs no Bazel, decides the fast lane after a lookup-only probe of the exact repository
        cache key. Exactly the Bazel set-up, the Target Determinator install and the repository cache restore carry
        the fast-lane condition and nothing else, the save also skips it, and nothing outside Changes reads it, so the
        gate and the private path cannot depend on it."""
        changes = self.jobs["changes"]
        steps = changes["steps"]

        def by(key, value):
            return next(step for step in steps if step.get(key) == value)

        probe, restore, baseline = by("id", "repository-probe"), by("id", "repository-cache"), by("id", "baseline")
        setup = by("uses", "./.github/actions/setup-bazel")
        install = by("name", "Install fixed Target Determinator")
        plan_step, release_step = by("id", "plan"), by("id", "releases")
        upload = next(step for step in steps if "upload-artifact" in step.get("uses", ""))
        tools, keep_tools = by("id", "go-tools"), by("id", "go-tools-copy")
        save = next(
            step
            for step in steps
            if step.get("uses", "").startswith("actions/cache/save@")
            and step["with"]["path"] == restore["with"]["path"]
        )
        # The probe: the restore action at the same pin, path and exact key, lookup-only, on main pushes only.
        self.assertEqual(probe["uses"], restore["uses"])
        self.assertEqual(
            probe["with"], {"path": restore["with"]["path"], "key": restore["with"]["key"], "lookup-only": "true"}
        )
        self.assertEqual(probe["if"], "github.event_name == 'push' && github.ref == 'refs/heads/main'")
        # The probe runs on the fast lane too, so its name must tell it apart from the real (unnamed) restore.
        self.assertEqual(probe["name"], "Probe the repository cache key (lookup only)")
        self.assertNotEqual(probe["name"], restore.get("name"))
        self.assertEqual(baseline["env"]["REPOSITORY_CACHE_PROBE"], "${{ steps.repository-probe.outputs.cache-hit }}")
        order = [probe, baseline, setup, install, restore, tools, plan_step, release_step, upload, keep_tools, save]
        self.assertEqual([steps.index(step) for step in order], sorted(steps.index(step) for step in order))
        # Nothing up to the decision needs Bazel.
        for step in steps[: steps.index(baseline) + 1]:
            self.assertNotIn("setup-bazel", step.get("uses", ""))
            self.assertNotRegex(step.get("run", ""), r"(^|[\s;&|(])bazel\s")
        # Exactly these steps carry the condition, and only it; the save (with its start and prune steps) and the
        # step that prepares the Go tools' save add it to their own.
        start = by("name", "Start the repository cache from its archives")
        prune = by("name", "Keep only the archives this run read")
        conditioned = {steps.index(step) for step in steps if "fast_lane" in step.get("if", "")}
        self.assertEqual(
            conditioned,
            {steps.index(step) for step in (setup, install, restore, tools, start, keep_tools, prune, save)},
        )
        self.assertEqual(start["if"], save["if"])
        self.assertEqual(prune["if"], save["if"])
        self.assertEqual(setup["if"], self.FAST_LANE_SKIP)
        for step in (install, restore, tools):
            self.assertEqual(step["if"], f"{self.FAST_LANE_SKIP} && {self.SETTINGS_SKIP}")
        self.assertEqual(
            save["if"],
            "github.event_name == 'push' && github.ref == 'refs/heads/main' "
            "&& steps.repository-cache.outputs.cache-hit != 'true' && " + self.FAST_LANE_SKIP,
        )
        main = {"github.event_name": "push", "github.ref": "refs/heads/main"}
        branch = {"github.event_name": "push", "github.ref": "refs/heads/feature/x"}
        for context, skipped, saved in (
            # The fast lane: the exact entry exists, nothing is downloaded, installed or saved.
            ({**main, "steps.baseline.outputs.fast_lane": "true"}, True, False),
            # Any other value is the normal path, exactly as before: a main push that missed the exact key saves it.
            ({**main, "steps.baseline.outputs.fast_lane": "false"}, False, True),
            ({**main, "steps.baseline.outputs.fast_lane": ""}, False, True),
            ({**main}, False, True),
            (
                {
                    **main,
                    "steps.baseline.outputs.fast_lane": "false",
                    "steps.repository-cache.outputs.cache-hit": "true",
                },
                False,
                False,
            ),
            ({**branch, "steps.baseline.outputs.fast_lane": "false"}, False, False),
        ):
            with self.subTest(context=context):
                for step in (setup, install, restore, tools):
                    self.assertEqual(self.condition(step["if"], context), not skipped)
                for step in (start, prune, save):
                    self.assertEqual(self.condition(step["if"], context), saved)
                self.assertTrue(self.condition(probe["if"], context) == (context["github.ref"] == "refs/heads/main"))
        # The output keeps the other names; it is read only inside Changes (the plan step and the conditions above).
        self.assertEqual(changes["outputs"]["fast_lane"], "${{ steps.baseline.outputs.fast_lane }}")
        self.assertEqual(plan_step["env"]["FAST_LANE"], "${{ steps.baseline.outputs.fast_lane }}")
        readers = [
            (steps.index(step), key)
            for step in steps
            for key, value in step.items()
            if "fast_lane" in json.dumps(value)
        ]
        self.assertEqual(
            sorted(readers),
            sorted(
                [
                    *(
                        (steps.index(step), "if")
                        for step in (setup, install, restore, tools, start, keep_tools, prune, save)
                    ),
                    (steps.index(plan_step), "env"),
                ]
            ),
        )
        for name, job in self.jobs.items():
            if name != "changes":
                self.assertNotIn("fast_lane", json.dumps(job), name)
        for workflow in ("private-check.yml", "private-release.yml", "worker-release.yml"):
            self.assertNotIn("fast_lane", (ROOT / ".github/workflows" / workflow).read_text(), workflow)
        # The gate keeps its name, needs and always() condition.
        self.assertEqual(self.jobs["gate"]["name"], "CI gate")
        self.assertEqual(self.jobs["gate"]["if"], "always()")
        self.assertEqual(
            set(self.jobs["gate"]["needs"]),
            {"changes", "private-prep", "checks", "artifacts", "private", "private-order"},
        )

    def test_the_fast_lane_plans_full_scope_without_bazel_and_every_other_value_keeps_the_released_plan_step(self):
        _step, script = self.step_script("Select affected checks and release targets")
        base = "b" * 40
        plain = [
            "tools/bazel/ci/plan.py",
            "--base",
            base,
            "--output",
            "bazel-plan.json",
            "--release-input-query",
            'attr(tags, "release:", //...)',
        ]
        # The fast lane: the restore was skipped (no cache-hit), and full scope is not planned as partial.
        for hit in (None, "", "true"):
            with self.subTest(hit=hit):
                environment = {
                    "BASE": base,
                    "REUSE_SCOPE": "full",
                    "FAST_LANE": "true",
                    "RELEASE_APP": "",
                    "RESUME": "false",
                }
                if hit is not None:
                    environment["REPOSITORY_CACHE_HIT"] = hit
                result, arguments, runner_temp = self.run_with_stub_python(script, environment)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(
                    arguments,
                    [
                        *plain,
                        "--fast-lane",
                        "--verified-plan",
                        runner_temp + "/verified-plan.json",
                        "--verified-scope",
                        "full",
                    ],
                )
                self.assertNotIn("REUSE_FULL_PLANS_PARTIAL", result.stdout)
        # The fast lane is full scope only; anything else stops before plan.py.
        for scope in ("none", "partial", "merged", "", "FULL"):
            with self.subTest(scope=scope):
                result, arguments, _ = self.run_with_stub_python(
                    script,
                    {
                        "BASE": base,
                        "REUSE_SCOPE": scope,
                        "FAST_LANE": "true",
                        "REPOSITORY_CACHE_HIT": "true",
                        "RELEASE_APP": "",
                        "RESUME": "false",
                    },
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertIsNone(arguments)
                self.assertIn("::error::FAST_LANE_SCOPE_INVALID", result.stdout)
        # Every other fast_lane value hands plan.py what the released step did, with the same log and exit status.
        for fast in (None, "", "false", "TRUE", "true "):
            for scope in ("none", "full", "partial", "bogus"):
                for hit in (None, "", "false", "true"):
                    for app in ("", "tasks"):
                        environment = {"BASE": base, "REUSE_SCOPE": scope, "RELEASE_APP": app, "RESUME": "false"}
                        if hit is not None:
                            environment["REPOSITORY_CACHE_HIT"] = hit
                        before = self.run_with_stub_python(self.PLAN_SCRIPT_BEFORE_FAST_LANE, environment)
                        if fast is not None:
                            environment["FAST_LANE"] = fast
                        after = self.run_with_stub_python(script, environment)
                        with self.subTest(fast=fast, scope=scope, hit=hit, app=app):
                            self.assertEqual(after[0].returncode, before[0].returncode)
                            self.assertEqual(after[0].stdout, before[0].stdout)
                            self.assertEqual(
                                [argument.replace(after[2], "<runner>") for argument in after[1] or []],
                                [argument.replace(before[2], "<runner>") for argument in before[1] or []],
                            )
                            self.assertNotIn("--fast-lane", after[1] or [])

    def test_the_settings_lane_runs_only_the_changed_settings_checks(self):
        """A branch that changes only settings runs their Bazel targets in Changes and nothing else: no plan, whose
        artifact would let main reuse the run, no other check, no archive and no private job. Any other run skips the
        lane's step and keeps every other one. A failing check fails Changes, which the gate requires."""
        decision = 'python3 tools/bazel/ci/settings_lane.py --github-output "$GITHUB_OUTPUT"'
        steps = self.jobs["changes"]["steps"]
        for name in ("changes", "private-prep"):
            job = self.jobs[name]
            self.assertEqual(job["steps"][0]["with"]["fetch-depth"], "0", "the merge base needs main's history")
            step = next(item for item in job["steps"] if item.get("id") == "settings")
            self.assertEqual({key: step[key] for key in step if key not in ("name", "id")}, {"run": decision})
        decided = next(index for index, item in enumerate(steps) if item.get("id") == "settings")
        branch = {
            "github.event_name": "push",
            "github.ref": "refs/heads/claude/x",
            "steps.baseline.outputs.fast_lane": "false",
            "steps.baseline.outputs.reuse_scope": "none",
            "steps.baseline.outputs.proto_breaking": "true",
        }
        lane = {**branch, "steps.settings.outputs.targets": "//app:settings_check"}

        def running(context):
            return [
                step.get("name") or step["uses"].split("@")[0]
                for step in steps[decided + 1 :]
                if "if" not in step or self.condition(step["if"], context)
            ]

        check = "Run the changed settings' own checks"
        slots = "Decide whether this branch's jobs share runners"  # one read, and every run decides it
        self.assertEqual(running(lane), ["./.github/actions/setup-bazel", slots, check])
        self.assertEqual(steps[-1]["name"], check)
        self.assertNotIn(check, running(branch))
        self.assertIn("Select affected checks and release targets", running(branch))
        self.assertIn("actions/upload-artifact", running(branch))
        self.assertEqual(steps[-1]["env"], {"TARGETS": "${{ steps.settings.outputs.targets }}"})
        with tempfile.TemporaryDirectory() as temporary:
            stub = Path(temporary, "bazel")
            stub.write_text('#!/bin/sh\nprintf \'%s\\n\' "$@"\nexit "$STATUS"\n')
            stub.chmod(0o755)
            for status in (0, 3):
                done = subprocess.run(
                    ["bash", "-e", "-o", "pipefail", "-c", steps[-1]["run"]],
                    env={
                        "PATH": f"{temporary}{os.pathsep}{os.environ['PATH']}",
                        "TARGETS": "//a:settings_check //b:settings_check",
                        "STATUS": str(status),
                    },
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(done.returncode, status, done.stderr)
                self.assertEqual(
                    done.stdout.split(),
                    ["test", "--build_tests_only", "--", "//a:settings_check", "//b:settings_check"],
                )
        # Without the plan's outputs no check, archive or private job runs, and the gate asks for none.
        prepared = self.jobs["private-prep"]["outputs"]["private_sha"]
        pinned = {"steps.private.outputs.sha": "a" * 40}
        self.assertEqual(evaluate(prepared, {**pinned, "steps.settings.outputs.targets": "//app:settings_check"}), "")
        self.assertEqual(evaluate(prepared, {**pinned, "steps.settings.outputs.targets": ""}), "a" * 40)
        run = {
            "github.event_name": "push",
            "github.ref": "refs/heads/claude/x",
            "github.repository": "ziyixi/todofy",
            "needs.changes.result": "success",
            "needs.changes.outputs.reuse_scope": "none",
            "needs.private-prep.result": "success",
            "needs.private-prep.outputs.order": "false",
        }
        started = {name for name, job in self.jobs.items() if "if" not in job or evaluate(job["if"], run)}
        self.assertEqual(started, {"changes", "private-prep", "supersede", "gate"})
        skipped = {"CHECKS": "skipped", "ARTIFACTS": "skipped", "PRIVATE": "skipped", "PRIVATE_ORDER": "skipped"}
        lane_gate = {**skipped, "HAS_CHECKS": "", "HAS_ARTIFACTS": "", "HAS_PRIVATE": "false"}
        self.assertEqual(self.run_gate(**lane_gate), 0)
        self.assertNotEqual(self.run_gate(**lane_gate, CHANGES="failure"), 0)

    def test_proto_compatibility_is_skipped_only_in_full_scope(self):
        step = next(
            step
            for step in self.jobs["changes"]["steps"]
            if step.get("name") == "Compare proto compatibility against the actual Git base"
        )
        self.assertEqual(
            step["if"],
            "steps.baseline.outputs.proto_breaking == 'true' && steps.baseline.outputs.reuse_scope != 'full' && "
            + self.SETTINGS_SKIP,
        )
        self.assertEqual(step["env"], {"BASE": "${{ steps.baseline.outputs.base }}"})

    def test_admission_history_runs_on_main_and_on_branches_that_change_the_platform(self):
        name = "Check the admission policy against the base's platform workloads"
        step, script = self.step_script(name)
        self.assertEqual(step["if"], "steps.baseline.outputs.reuse_scope != 'full' && " + self.SETTINGS_SKIP)
        self.assertEqual(
            step["env"],
            {"BASE": "${{ steps.baseline.outputs.base }}", "MAIN": "${{ github.ref == 'refs/heads/main' }}"},
        )
        names = [item.get("name") for item in self.jobs["changes"]["steps"]]
        self.assertEqual(names.index(name), names.index("Compare proto compatibility against the actual Git base") + 1)
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            stub = directory / "bin" / "bazel"
            stub.parent.mkdir()
            record = directory / "arguments"
            stub.write_text('#!/bin/sh\nprintf \'%s\\n\' "$@" > "$RECORD"\n')
            stub.chmod(0o755)
            repository = directory / "repository"
            git = ["git", "-C", str(repository), "-c", "user.name=CI", "-c", "user.email=ci@example.invalid"]
            subprocess.run(["git", "init", "-q", str(repository)], check=True)
            (repository / "README.md").write_text("one\n")
            subprocess.run([*git, "add", "."], check=True)
            subprocess.run([*git, "commit", "-qm", "one"], check=True)
            base = subprocess.run([*git, "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout
            base = base.strip()
            (repository / "README.md").write_text("two\n")
            subprocess.run([*git, "commit", "-qam", "two"], check=True)
            for main, change, ran in (
                ("false", False, False),
                ("true", False, True),
                ("false", True, True),
                ("false", None, True),
            ):
                with self.subTest(main=main, change=change):
                    record.unlink(missing_ok=True)
                    if change:
                        (repository / "platform/k3s").mkdir(parents=True, exist_ok=True)
                        (repository / "platform/k3s/x.yaml").write_text("kind: List\n")
                        subprocess.run([*git, "add", "."], check=True)
                        subprocess.run([*git, "commit", "-qm", "platform"], check=True)
                    result = subprocess.run(
                        ["bash", "-e", "-o", "pipefail", "-c", script],
                        cwd=repository,
                        env={
                            **os.environ,
                            "PATH": f"{stub.parent}{os.pathsep}{os.environ['PATH']}",
                            "RECORD": str(record),
                            "BASE": "" if change is None else base,
                            "MAIN": main,
                            "HOME": str(directory),
                        },
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertEqual(record.exists(), ran)
                    if ran:
                        arguments = record.read_text().splitlines()
                        self.assertEqual(arguments[:2], ["run", "//platform/checks:admission_history"])
                        self.assertEqual(arguments[-2:], ["--", "" if change is None else base])
                    else:
                        self.assertIn("skipped:", result.stdout)

    def test_image_and_extension_consumers_never_read_the_worker_archive_run(self):
        """A reused Worker archive run may have built another commit; images and the extension embed the commit, so
        their consumers read only their own run IDs, which name another run only when it built this very commit."""
        outputs = self.jobs["changes"]["outputs"]
        for key in (
            "image_artifact_run_id",
            "extension_artifact_run_id",
            "extension_artifact_run_url",
            "artifact_run_id",
            "artifact_run_url",
        ):
            self.assertEqual(outputs[key], f"${{{{ steps.releases.outputs.{key} }}}}")
        for name in ("newsletter-deploy", "platform-image", "codex-gateway-image"):
            with self.subTest(job=name):
                job = str(self.jobs[name])
                self.assertIn("needs.changes.outputs.image_artifact_run_id || github.run_id", job)
                self.assertNotIn("outputs.artifact_run_", job)
        extension = self.jobs["recall-extension-release"]
        download = extension["steps"][0]
        self.assertEqual(
            download["with"]["run-id"], "${{ needs.changes.outputs.extension_artifact_run_id || github.run_id }}"
        )
        self.assertEqual(download["with"]["name"], "recall-extensions-${{ github.sha }}")
        self.assertEqual(
            extension["steps"][-1]["env"]["REUSED_RUN_URL"], "${{ needs.changes.outputs.extension_artifact_run_url }}"
        )
        self.assertNotIn("outputs.artifact_run_", str(extension))
        # The Worker archive run reaches only the Worker release workflow calls (deploys and recipe checks).
        readers = {name for name, job in self.jobs.items() if "needs.changes.outputs.artifact_run_" in str(job)}
        self.assertEqual(
            readers,
            {name for name, job in self.jobs.items() if job.get("uses") == "./.github/workflows/worker-release.yml"},
        )

    def test_private_sources_are_pinned_and_share_main_bazel_caches(self):
        caller = self.jobs["private"]
        self.assertIn("github.repository == 'ziyixi/todofy'", caller["if"])
        self.assertEqual(caller["with"]["revision"], "${{ needs.private-prep.outputs.private_sha }}")
        self.assertEqual(caller["with"]["base"], "${{ needs.private-prep.outputs.base }}")
        # The pin moves only forward from the base's gitlink when the base pins one; its needs stay exactly the prep.
        self.assertEqual(caller["with"]["forward"], "when-base")
        self.assertNotIn("require_on_main", caller["with"])
        self.assertEqual(caller["needs"], "private-prep")
        self.assertEqual(
            caller["secrets"],
            {"private_ssh_key": "${{ secrets.TODOFY_PRIVATE_SSH_KEY }}"},
        )
        workflow = workflow_data(ROOT / ".github/workflows/private-check.yml")
        self.assertEqual(set(workflow["on"]), {"workflow_call"})
        self.assertEqual(workflow["permissions"], {"contents": "read"})
        for job_name in ("plan", "shards", "pin", "check"):
            self.assertNotIn("environment", workflow["jobs"][job_name])
        plan_steps = workflow["jobs"]["plan"]["steps"]
        plan_checkout = next(step for step in plan_steps if step.get("with", {}).get("path") == "private")
        self.assertEqual(plan_checkout["uses"], "./.github/actions/private-checkout")
        self.assertEqual(
            plan_checkout["with"],
            {
                "revision": "${{ inputs.revision }}",
                "path": "private",
                "ssh-key": "${{ secrets.private_ssh_key }}",
                "history": "ancestry",
                "branch": "${{ (inputs.require_on_main || github.ref == 'refs/heads/main') && 'main' || 'any' }}",
            },
        )
        plan_checkout = next(step for step in plan_steps if step.get("uses", "").startswith("actions/checkout@"))
        self.assertEqual(plan_checkout["with"]["fetch-depth"], "0")
        shard_steps = workflow["jobs"]["shards"]["steps"]
        shard_checkout = next(step for step in shard_steps if step.get("with", {}).get("path") == "private")
        self.assertEqual(shard_checkout["uses"], "./.github/actions/private-checkout")
        self.assertEqual(
            shard_checkout["with"],
            {
                "revision": "${{ inputs.revision }}",
                "path": "private",
                "ssh-key": "${{ secrets.private_ssh_key }}",
                "history": "commit",
                "branch": "${{ github.ref == 'refs/heads/main' && 'main' || 'any' }}",
            },
        )
        for job_name in ("plan", "shards"):
            steps = workflow["jobs"][job_name]["steps"]
            cache_actions = [step["uses"].split("@")[0] for step in steps if "cache" in step.get("uses", "")]
            self.assertEqual(cache_actions, ["actions/cache/restore"] * 3)

    def test_branch_pushes_require_the_pinned_private_commit_on_the_private_main(self):
        """A main run checks out the pinned private commit only once it is on the private main, so code off that main
        never runs where main-scoped caches are saved. A branch push checks the same thing in its own job, and the
        private check, and so the gate, fails until the private change has landed; a main run or a dispatch never
        waits for that job."""
        workflow = workflow_data(ROOT / ".github/workflows/private-check.yml")
        branch_push = "github.event_name == 'push' && github.ref != 'refs/heads/main' && !inputs.order"
        pin = workflow["jobs"]["pin"]
        self.assertEqual(pin["if"], branch_push)
        self.assertNotIn("needs", pin)
        self.assertNotIn("permissions", pin)
        self.assertEqual(int(pin["timeout-minutes"]), 10)
        self.assertEqual(
            [step["uses"].split("@")[0] for step in pin["steps"]],
            ["actions/checkout", "./.github/actions/private-checkout"],
        )
        self.assertEqual(pin["steps"][0]["with"], {"persist-credentials": "false"})
        self.assertEqual(
            pin["steps"][1]["with"],
            {
                "revision": "${{ inputs.revision }}",
                "path": ".private-main",
                "ssh-key": "${{ secrets.private_ssh_key }}",
                "history": "commit",
                "branch": "main",
            },
        )
        check = workflow["jobs"]["check"]
        self.assertEqual(check["needs"], ["plan", "shards", "pin"])
        self.assertEqual(check["if"], "always()")
        step = check["steps"][0]
        self.assertEqual(step["env"]["PIN_RESULT"], "${{ needs.pin.result }}")
        self.assertEqual(step["env"]["PIN_REQUIRED"], "${{ " + branch_push + " }}")
        cases = [
            ("true", "success", 0),
            ("true", "failure", 1),
            ("true", "cancelled", 1),
            ("true", "skipped", 1),
            ("false", "skipped", 0),
        ]
        for required, result, status in cases:
            with self.subTest(required=required, result=result):
                environment = {
                    **os.environ,
                    "PLAN_RESULT": "success",
                    "SHARDS_RESULT": "skipped",
                    "RUN_MODE": "single",
                    "VERIFIED": "false",
                    "PIN_RESULT": result,
                    "PIN_REQUIRED": required,
                }
                completed = subprocess.run(
                    ["bash", "-e", "-c", step["run"]], env=environment, capture_output=True, check=False
                )
                self.assertEqual(completed.returncode, status)

    # A stand-in for Bazel. It records its arguments and answers `info output_path` with a directory (bazel-out) in
    # whose configuration's testlogs (SYNTHETIC_CONFIG, k8-fastbuild by default), like a real run, `test` keeps each
    # test's test.log and moves a failed earlier attempt's log to test_attempts/attempt_<N>.log. Asked to, `info`
    # fails or prints an extra line instead (SYNTHETIC_INFO). Like a real run it prints label-bearing progress, INFO,
    # WARNING and PASSED lines even when everything passes; asked to fail a command, it adds a FAIL block with the
    # test's log. Given --build_event_json_file, it writes a test summary per selected label. Asked to hang (or to
    # be killed), it names a first failed attempt without printing its log, as Bazel does until all attempts end,
    # writes that attempt's log (SYNTHETIC_ATTEMPT_LINES numbered lines, if given) and an undeclared output log
    # beside it and records the attempt, then waits until it is interrupted (or, when it is stubborn, until it is
    # killed), or kills itself at once. `query` lists SYNTHETIC_UNIVERSE's labels in the canonical spelling, in
    # reverse order, after label-bearing WARNING lines on stderr; asked to, it fails or hangs instead.
    STUB_BAZEL = """
import json, os, signal, sys, time
args = sys.argv[1:]
temporary = os.environ["RUNNER_TEMP"]
with open(os.path.join(temporary, "bazel-args"), "a") as log:
    log.write(json.dumps(args) + "\\n")
output_path = os.path.join(temporary, "bazel-out")
testlogs = os.path.join(output_path, os.environ.get("SYNTHETIC_CONFIG") or "k8-fastbuild", "testlogs")
if args[:1] == ["query"]:
    universe = json.loads(os.environ.get("SYNTHETIC_UNIVERSE") or "[]")
    universe = [label.replace("@private//", "@@+local_repository+private//", 1) for label in universe]
    print("Loading: 0 packages loaded", file=sys.stderr)
    for label in universe:
        print(f"WARNING: {label}: synthetic query warning", file=sys.stderr)
    if os.environ.get("SYNTHETIC_FAIL") == "query":
        print("ERROR: synthetic query failure", file=sys.stderr)
        sys.exit(7)
    if os.environ.get("SYNTHETIC_HANG") == "query":
        sys.stderr.flush()
        def stopped(*_):
            print("Bazel caught interrupt signal; cancelling pending invocation.", file=sys.stderr, flush=True)
            sys.exit(8)
        signal.signal(signal.SIGINT, stopped)
        time.sleep(120)
        sys.exit(99)
    for label in sorted(universe, reverse=True):
        print(label)
    sys.exit(0)
if args[:2] == ["info", "output_path"]:
    print("INFO: synthetic info output", file=sys.stderr)
    if os.environ.get("SYNTHETIC_INFO") == "fail":
        print("ERROR: synthetic info failure", file=sys.stderr)
        sys.exit(2)
    os.makedirs(output_path, exist_ok=True)
    print(output_path)
    if os.environ.get("SYNTHETIC_INFO") == "extra":
        print("synthetic extra info line")
    sys.exit(0)
def test_log(label, name, text):
    repository, target = label[2:].split("//", 1)
    path = os.path.join(testlogs, "external", repository, target.replace(":", "/"), name)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as output:
        output.write(text)
    return path
labels, events = [], None
for argument in args:
    if argument.startswith("--target_pattern_file="):
        with open(argument.split("=", 1)[1]) as targets:
            labels = [line.strip() for line in targets if line.strip()]
    if argument.startswith("--build_event_json_file="):
        events = argument.split("=", 1)[1]
canonical = [label.replace("@private//", "@@+local_repository+private//", 1) for label in labels]
canonical = canonical or ["@@+local_repository+private//synthetic:build_only"]
failing = os.environ.get("SYNTHETIC_FAIL") == args[0]
killed = os.environ.get("SYNTHETIC_KILLED") == args[0]
statuses = json.loads(os.environ.get("SYNTHETIC_STATUSES", "{}"))
results = []
for label in canonical:
    print(f"[1 / 4] Testing {label}; 0s linux-sandbox")
    print(f"INFO: From Testing {label}:", file=sys.stderr)
    print(f"WARNING: {label}: synthetic warning", file=sys.stderr)
    print(f"{label}  PASSED in 0.1s")
    if args[0] == "test":
        status, attempts = statuses.get(label.rsplit(":", 1)[1], ["FAILED", 3] if failing else ["PASSED", 1])
        for attempt in range(1, attempts):
            test_log(label, f"test_attempts/attempt_{attempt}.log", "synthetic earlier attempt log\\n")
        test_log(label, "test.log", "synthetic final test log\\n")
        results.append((label, status, attempts))
if failing:
    print(f"FAIL: {canonical[0]} (see /synthetic/testlogs/test.log)", file=sys.stderr)
    print("synthetic private test log", file=sys.stderr)
if os.environ.get("SYNTHETIC_HANG") == args[0] or killed:
    if args[0] == "test":
        lines = int(os.environ.get("SYNTHETIC_ATTEMPT_LINES") or 0)
        text = "".join(f"synthetic attempt line {line:04}\\n" for line in range(1, lines + 1))
        path = test_log(canonical[0], "test_attempts/attempt_1.log", text or "synthetic earlier attempt log\\n")
        test_log(canonical[0], "test_attempts/attempt_1.outputs/server.log", "synthetic undeclared output log\\n")
        print(f"FAIL: {canonical[0]} (Exit 1) (see {path})", file=sys.stderr, flush=True)
        if events:
            with open(events, "w") as output:
                attempt = {"label": canonical[0], "run": 1, "shard": 1, "attempt": 1}
                output.write(json.dumps({"id": {"testResult": attempt}, "testResult": {"status": "FAILED"}}) + "\\n")
    sys.stdout.flush()
    sys.stderr.flush()
    if killed:
        os.kill(os.getpid(), signal.SIGKILL)
    def interrupted(*_):
        print("Bazel caught interrupt signal; cancelling pending invocation.", file=sys.stderr, flush=True)
        sys.exit(8)
    signal.signal(signal.SIGINT, signal.SIG_IGN if os.environ.get("SYNTHETIC_STUBBORN") else interrupted)
    time.sleep(120)
    sys.exit(99)
if events:
    with open(events, "w") as output:
        for label, status, attempts in results:
            summary = {"overallStatus": status, "attemptCount": attempts}
            output.write(json.dumps({"id": {"testSummary": {"label": label}}, "testSummary": summary}) + "\\n")
sys.exit((1 if args[0] == "build" else 3) if failing else 0)
"""

    def private_step(self, job, name):
        workflow = workflow_data(ROOT / ".github/workflows/private-check.yml")
        return next(step["run"] for step in workflow["jobs"][job]["steps"] if step.get("name") == name)

    # A stand-in for Git that answers the private checkout's tree id (SYNTHETIC_PRIVATE_TREE; empty fails, printing
    # nothing, as `rev-parse --verify --quiet` does) and hands every other command to the real Git.
    STUB_GIT = """#!/bin/sh
if [ "$#" = 6 ] && [ "$1 $2 $3 $4 $5" = "-C private rev-parse --verify --quiet" ] && [ "$6" = 'HEAD^{tree}' ]; then
  [ -n "$SYNTHETIC_PRIVATE_TREE" ] || exit 128
  printf '%s\\n' "$SYNTHETIC_PRIVATE_TREE"
  exit 0
fi
exec "$SYNTHETIC_GIT" "$@"
"""
    # The synthetic private checkout's tree id, the index's key.
    PRIVATE_TREE = hashlib.sha1(b"synthetic private tree").hexdigest()

    def run_private_step(self, script, temporary, **environment):
        """Run a private check step from the repository root with the stub Bazel and Git and the test's own Python."""
        (temporary / "bazel-stub.py").write_text(self.STUB_BAZEL)
        for name, command in (
            ("bazel", '"$SYNTHETIC_PYTHON" "$SYNTHETIC_BAZEL" "$@"'),
            ("python3", '"$SYNTHETIC_PYTHON" "$@"'),
        ):
            tool = temporary / "bin" / name
            tool.parent.mkdir(exist_ok=True)
            tool.write_text(f"#!/bin/sh\nexec {command}\n")
            tool.chmod(0o755)
        (temporary / "bin" / "git").write_text(self.STUB_GIT)
        (temporary / "bin" / "git").chmod(0o755)
        result = subprocess.run(
            ["bash", "-e", "-c", script],
            cwd=ROOT,
            env={
                # A runner's python3 keeps a script's own directory on its import path (the seal tool imports its
                # neighbour); rules_python's safe path would drop it.
                **{
                    key: value
                    for key, value in os.environ.items()
                    if not key.startswith("PRIVATE_") and key != "PYTHONSAFEPATH"
                },
                "PATH": f"{temporary / 'bin'}{os.pathsep}{os.environ['PATH']}",
                "RUNNER_TEMP": str(temporary),
                "HOME": str(temporary),
                "GITHUB_STEP_SUMMARY": str(temporary / "step-summary.md"),
                "GITHUB_ENV": str(temporary / "github-env"),
                "SYNTHETIC_PYTHON": sys.executable,
                "SYNTHETIC_BAZEL": str(temporary / "bazel-stub.py"),
                "SYNTHETIC_GIT": shutil.which("git") or "git-not-installed",
                "SYNTHETIC_PRIVATE_TREE": self.PRIVATE_TREE,
                **environment,
            },
            capture_output=True,
            text=True,
            check=False,
        )
        arguments = temporary / "bazel-args"
        calls = [json.loads(line) for line in arguments.read_text().splitlines()] if arguments.exists() else []
        return result, result.stdout + result.stderr, calls

    INDEX_STEP = "Index the selected private tests for the shards"
    SELECT_STEP = "Select this shard's private targets"
    # Private tests the planner did not select; the private test query lists them too.
    UNSELECTED = tuple(f"@private//synthetic/unselected:u{index}_test" for index in range(5))

    def select_shard(
        self, labels, shard_index, shard_count, *, shard_universe=None, shard_environment=None, **environment
    ):
        """Run the plan job's index step on the planner's list (`labels`) and then, on another runner that has only
        the uploaded index, one shard's selection step, as the workflow does. The private test query lists `labels`
        and UNSELECTED, or `shard_universe` in the shard; `environment` reaches both steps and `shard_environment`
        the shard's alone. The result holds both steps' results and Bazel calls, the index and the shard's list (None
        when missing), each runner's home, the files each runner kept and the output each kept for the sealed
        failure output."""
        universe = json.dumps(sorted(set(labels) | set(self.UNSELECTED)))
        with tempfile.TemporaryDirectory() as plan_directory, tempfile.TemporaryDirectory() as shard_directory:
            plan, shard = Path(plan_directory), Path(shard_directory)
            (plan / "private-targets.txt").write_text("".join(label + "\n" for label in labels))
            indexed = self.run_private_step(
                self.private_step("plan", self.INDEX_STEP), plan, SYNTHETIC_UNIVERSE=universe, **environment
            )
            index = plan / "private-target-index.json"
            document = index.read_bytes() if index.exists() else None
            if document is not None:
                # The artifact: upload-artifact's one file, downloaded to the shard's runner.temp.
                (shard / index.name).write_bytes(document)
            selected = self.run_private_step(
                self.private_step("shards", self.SELECT_STEP),
                shard,
                SHARD_INDEX=str(shard_index),
                SHARD_COUNT=str(shard_count),
                SYNTHETIC_UNIVERSE=json.dumps(shard_universe) if shard_universe is not None else universe,
                **{**environment, **(shard_environment or {})},
            )
            listing = shard / "private-shard-targets.txt"
            kept = {
                "plan": sorted(path.name for path in plan.iterdir()),
                "shard": sorted(path.name for path in shard.iterdir()),
            }
            failure_logs = {"plan": self.kept_output(plan), "shard": self.kept_output(shard)}
            return {
                "index": indexed,
                "select": selected,
                "document": document,
                "listing": listing.read_bytes() if listing.exists() else None,
                "homes": {"plan": str(plan), "shard": str(shard)},
                "kept": kept,
                "failure_logs": failure_logs,
            }

    def write_shard_targets(self, temporary, labels, shard_index, shard_count):
        """Leave in `temporary` the shard's list the workflow's index and selection steps write for the planner's
        list `labels`."""
        listing = self.select_shard(labels, shard_index, shard_count)["listing"]
        if listing is None:
            raise AssertionError("the selection step wrote no shard list")
        (temporary / "private-shard-targets.txt").write_bytes(listing)

    @staticmethod
    def label_hash(label):
        return hashlib.sha256(label.encode()).hexdigest()[:10]

    @staticmethod
    def kept_output(temporary):
        """The private output failing steps kept for the job's sealed failure output, by file name."""
        kept = temporary / "private-failure-logs"
        return {path.name: path.read_text() for path in kept.iterdir()} if kept.is_dir() else {}

    def test_private_bazel_keeps_private_output_only_for_failures(self):
        """A private build and test print counts and timings but no line of Bazel's output, which names private
        targets; a failing one keeps all of it for the sealed failure output, with the exit status preserved, and a
        passing one keeps none. Bazel prints a failing test's logs itself, so outside the deadline the step keeps no
        test log or earlier attempt's log."""
        script = self.private_step("plan", "Build and test private targets")
        for failing, expected in (("", 0), ("build", 1), ("test", 3)):
            with self.subTest(failing=failing), tempfile.TemporaryDirectory() as directory:
                temporary = Path(directory)
                (temporary / "private-targets.txt").write_text("@private//synthetic:test\n")
                result, combined, calls = self.run_private_step(
                    script, temporary, BUILD_REQUIRED="true", SYNTHETIC_FAIL=failing
                )
                self.assertEqual(result.returncode, expected, "exit status")
                self.assertNotIn("@private//synthetic:test", combined, "the target list reached the log")
                commands = [call[0] for call in calls]
                self.assertEqual(commands, ["build"] if failing == "build" else ["build", "info", "test"])
                self.assertNotIn("synthetic earlier attempt log", combined, "an attempt log was printed")
                self.assertNotIn("synthetic final test log", combined, "a test log was printed")
                self.assertNotIn("synthetic info output", combined, "bazel info's output was printed")
                self.assertNotIn("PRIVATE_DEADLINE_REACHED", combined)
                self.assertNotIn("PRIVATE_COMMAND_KILLED", combined)
                build = calls[0]
                self.assertEqual(build[:2], ["build", "@private//:private"])
                self.assertLessEqual({"--noshow_progress", "--show_result=0"}, set(build))
                self.assertNotIn("synthetic private test log", combined, "Bazel's output reached the log")
                self.assertNotIn("private//", combined, "a private label reached the log")
                kept = self.kept_output(temporary)
                if failing:
                    self.assertEqual(sorted(kept), ["bazel.log"])
                    self.assertIn("synthetic private test log", kept["bazel.log"], "failing output is missing")
                    self.assertIn("FAIL: ", kept["bazel.log"], "failing output is missing")
                    self.assertNotIn("synthetic earlier attempt log", kept["bazel.log"], "an attempt log was kept")
                else:
                    self.assertEqual(kept, {}, "a passing step kept output")
                    self.assertNotIn("synthetic:test", combined, "a private label reached a passing log")
                    self.assertNotIn("private//", combined, "a private label reached a passing log")
                    self.assertIn("PRIVATE_BUILD_SECONDS=", combined)
                    self.assertIn("PRIVATE_TEST_SECONDS=", combined)
                    self.assertIn(
                        "PRIVATE_TEST_COUNTS targets=1 passed=1 flaky=0 failed=0 timeout=0 other=0 retried=0\n",
                        result.stdout,
                    )
                if failing != "build":
                    self.assertEqual(calls[1][:2], ["info", "output_path"])
                    test = calls[2]
                    self.assertEqual(calls[1][2:], test[-2:], "bazel info and bazel test use different options")
                    if failing == "test":
                        attempts = sorted((temporary / "bazel-out").rglob("attempt_*.log"))
                        self.assertEqual([path.name for path in attempts], ["attempt_1.log", "attempt_2.log"])
                    self.assertLessEqual(
                        {"--flaky_test_attempts=3", "--test_summary=none", "--noshow_progress", "--show_result=0"},
                        set(test),
                    )
                    self.assertTrue(any(argument.startswith("--build_event_json_file=") for argument in test))
                    written = (temporary / "step-summary.md").read_text()
                    self.assertIn("### Private tests", written)
                    self.assertNotIn("synthetic", written, "a private label reached the job summary")
                if failing == "test":
                    digest = self.label_hash("private//synthetic:test")
                    self.assertIn(f"PRIVATE_TEST_FAILED {digest} attempts=3\n", result.stdout)
                # Neither Bazel's output, the build event file nor the attempt logs' anchor outlives the step.
                self.assertFalse((temporary / "private-bazel.log").exists())
                self.assertFalse((temporary / "private-bep.json").exists())
                self.assertFalse((temporary / "private-test-anchor").exists())

    def test_private_shard_prints_counts_not_target_labels(self):
        script = self.private_step("shards", "Build and test private targets shard")
        labels = [f"@private//synthetic/shard:t{index}_test" for index in range(7)]
        for shard, failing, expected in ((1, "", 0), (1, "test", 3), (0, "build", 1)):
            with self.subTest(shard=shard, failing=failing), tempfile.TemporaryDirectory() as directory:
                temporary = Path(directory)
                self.write_shard_targets(temporary, labels, shard, 3)
                result, combined, calls = self.run_private_step(
                    script,
                    temporary,
                    SHARD_INDEX=str(shard),
                    SHARD_COUNT="3",
                    BUILD_REQUIRED="true",
                    SYNTHETIC_FAIL=failing,
                    SYNTHETIC_STATUSES=json.dumps({"t1_test": ["FLAKY", 2]}),
                )
                self.assertEqual(result.returncode, expected, "exit status")
                listed = (temporary / "private-shard-targets.txt").read_bytes()
                digest = hashlib.sha256(listed).hexdigest()[:12]
                count = len(labels[shard::3])
                self.assertIn(f"PRIVATE_SHARD {shard}/3 targets={count} list_sha256={digest}\n", result.stdout)
                for label in labels:
                    self.assertNotIn(label, combined, "the target list reached the log")
                self.assertNotIn("synthetic earlier attempt log", combined, "an attempt log was printed")
                self.assertNotIn("synthetic final test log", combined, "a test log was printed")
                self.assertFalse((temporary / "private-test-anchor").exists())
                self.assertNotIn("synthetic private test log", combined, "Bazel's output reached the log")
                kept = self.kept_output(temporary)
                if failing:
                    self.assertEqual(sorted(kept), ["bazel.log"])
                    self.assertIn("synthetic private test log", kept["bazel.log"], "failing output is missing")
                    continue
                # The flaky test's failed attempt left its log, which a passing step never prints but keeps, alone,
                # for the sealed output, so the flake can be found.
                self.assertEqual(len(list((temporary / "bazel-out").rglob("test_attempts/attempt_1.log"))), 1)
                self.assertEqual(sorted(kept), ["attempts.log"], "a passing step kept more than retried attempts")
                self.assertIn("test_attempts/attempt_1.log <==", kept["attempts.log"])
                self.assertIn("synthetic earlier attempt log", kept["attempts.log"])
                self.assertNotIn("synthetic final test log", kept["attempts.log"], "a passing test's log was kept")
                self.assertIn("::notice::PRIVATE_RETRIED_ATTEMPT_LOGS_KEPT\n", result.stdout)
                self.assertNotIn("synthetic/shard", combined, "a private label reached a passing log")
                self.assertNotIn("private//", combined, "a private label reached a passing log")
                self.assertEqual([call[0] for call in calls], ["info", "test"])
                self.assertIn(
                    "PRIVATE_TEST_COUNTS targets=2 passed=1 flaky=1 failed=0 timeout=0 other=0 retried=1\n",
                    result.stdout,
                )
                flaky = self.label_hash("private//synthetic/shard:t1_test")
                self.assertIn(f"PRIVATE_TEST_FLAKY {flaky} attempts=2\n", result.stdout)
                self.assertIn("PRIVATE_SHARD_1_TEST_SECONDS=", result.stdout)
                self.assertFalse((temporary / "private-bazel.log").exists())
                self.assertFalse((temporary / "private-bep.json").exists())

    def test_private_bazel_steps_share_the_redaction_flags(self):
        scripts = [
            self.private_step("plan", "Build and test private targets"),
            self.private_step("shards", "Build and test private targets shard"),
        ]
        for prefix in (
            "quiet=",
            "retry=",
            "log=",
            "anchor=",
            "trap ",
            "deadline=",
            'echo "PRIVATE_DEADLINE=',
            "bazel_out=",
            ': > "$anchor"',
        ):
            definitions = [
                [line.strip() for line in script.splitlines() if line.strip().startswith(prefix)] for script in scripts
            ]
            self.assertEqual(len(definitions[0]), 1, prefix)
            self.assertEqual(definitions[0], definitions[1], prefix)
        for function in ("left", "attempt_logs", "failed", "retried"):
            self.assertEqual(self.shell_function(scripts[0], function), self.shell_function(scripts[1], function))
        text = (ROOT / ".github/workflows/private-check.yml").read_text()
        self.assertNotIn('cat "$RUNNER_TEMP/private', text)
        self.assertIsNone(re.search(r"\b(cat|head|tail|tee)\b[^\n]*private-(shard-)?targets\.txt", text))
        private_bazel = [line for line in text.splitlines() if "bazel test" in line or "bazel build @private" in line]
        self.assertEqual(len(private_bazel), 4)
        deadline = 'timeout --signal=INT --kill-after=60 "$(left)" '
        for line in private_bazel:
            self.assertIn('"${quiet[@]}"', line)
            self.assertTrue(line.strip().startswith(deadline + "bazel "), line)
            self.assertTrue(line.rstrip().endswith('> "$log" 2>&1 || status=$?'), line)
            if "bazel test" in line:
                self.assertIn('"${retry[@]}"', line)
        drills = [line.strip() for line in text.splitlines() if "private/ci/rollback_drill.py >" in line]
        self.assertEqual(drills, [deadline + 'python3 private/ci/rollback_drill.py > "$log" 2>&1 || status=$?'] * 2)
        # Bazel's output directory (every configuration's test logs) is resolved before Bazel runs the tests,
        # bounded, and its output never printed.
        infos = [line.strip() for line in text.splitlines() if "bazel info" in line]
        self.assertEqual(
            infos, ['bazel_out=$(timeout 60 bazel info output_path "${options[@]}" 2>/dev/null || true)'] * 2
        )
        for script in scripts:
            self.assertLess(script.index("bazel_out=$("), script.index(': > "$anchor"'))
            self.assertLess(script.index(': > "$anchor"'), script.index("bazel test "))

    # The private check's steps that may run coreutils' SHA-256 command: the pinned download whose fixed digest it
    # checks (test_target_determinator_setup.py runs that step with a macOS stand-in), by job and step name.
    PINNED_CHECKSUM_STEPS = frozenset({("plan", "Install fixed Target Determinator")})
    PINNED_CHECKSUM = re.compile(r"printf '[0-9a-f]{64}  %s\\n' \"\$partial\" \| sha256sum --check --status")

    def test_private_steps_use_only_shell_tools_a_mac_has_too(self):
        """rule WORKFLOW: these tests run the private check's steps as real shell. CI runs them on Linux only, but they
        also run on a Mac, where Bazel's test PATH (/bin:/usr/bin:/usr/local/bin) has no sha256sum and find is BSD
        find: its -regex reads a basic regular expression, and it has no -regextype, while GNU find has no -E. So a
        find -regex pattern stays a basic regular expression without + ? | or { (write [0-9][0-9]*, not [0-9]+),
        and a digest comes from python3's hashlib; only the pinned download's checksum check runs sha256sum."""
        workflow = workflow_data(ROOT / ".github/workflows/private-check.yml")
        patterns = []
        for job_name, job in workflow["jobs"].items():
            for step in job.get("steps", []):
                script, where = step.get("run", ""), f"{job_name} / {step.get('name', '?')}"
                finds = re.findall(r"\bfind\b([^\n]*?)\s-i?regex '([^']*)'", script)
                self.assertEqual(
                    len(finds),
                    len(re.findall(r"-i?regex\b", script)),
                    f"rule WORKFLOW: {where} has a find -regex this check cannot read; keep the quoted pattern on "
                    "the find line",
                )
                for options, pattern in finds:
                    patterns.append(pattern)
                    for option in ("-E", "-regextype"):
                        self.assertNotIn(option, options.split(), f"rule WORKFLOW: {where}: find {option}")
                    self.assertIsNone(
                        re.search(r"[+?|{]", pattern),
                        f"rule WORKFLOW: {where}: find -regex '{pattern}' is not a portable basic regular expression",
                    )
                checksums = [line.strip() for line in script.splitlines() if re.search(r"\bsha256sum\b", line)]
                if (job_name, step.get("name")) in self.PINNED_CHECKSUM_STEPS:
                    for line in checksums:
                        self.assertIsNotNone(self.PINNED_CHECKSUM.fullmatch(line), f"rule WORKFLOW: {where}: {line}")
                else:
                    self.assertEqual(checksums, [], f"rule WORKFLOW: {where} runs sha256sum; use python3's hashlib")
        # Both private test steps' attempt_logs, which the deadline tests run.
        self.assertEqual(patterns, [r".*/test_attempts/attempt_[0-9][0-9]*\.log"] * 2)

    @staticmethod
    def shell_function(script, name):
        """A shell function's definition in a step script, as stripped lines."""
        lines = [line.strip() for line in script.splitlines()]
        start = next(index for index, line in enumerate(lines) if line.startswith(name + "() {"))
        return lines[start : (start + 1 if lines[start].endswith("}") else lines.index("}", start) + 1)]

    @staticmethod
    def deadline_minutes(script):
        """The minutes from the job's start to the deadline in a private test step."""
        budget = next(line.strip() for line in script.splitlines() if line.strip().startswith("deadline="))
        match = re.fullmatch(r"deadline=\$\(\(\$\{PRIVATE_JOB_START:-\$\(date \+%s\)\} \+ (\d+) \* 60\)\)", budget)
        if not match:
            raise AssertionError(f"unexpected deadline line {budget!r}")
        return int(match.group(1))

    def test_private_deadline_counts_from_the_job_start_and_fits_the_job_limit(self):
        """Each private job records its start in its first step, and the test steps' deadline counts from it, so it
        holds however long the steps before them take. The deadline, a minute for Bazel to stop after the interrupt
        and a minute to print the output and the summary (and for the drill's own kill) leave two minutes of the
        job's limit, so the job never cancels a step that holds captured output."""
        workflow = workflow_data(ROOT / ".github/workflows/private-check.yml")
        record = {"name": "Record the job start", "run": 'echo "PRIVATE_JOB_START=$(date +%s)" >> "$GITHUB_ENV"'}
        steps = {
            "plan": "Build and test private targets",
            "shards": "Build and test private targets shard",
        }
        for job, name in steps.items():
            with self.subTest(job=job):
                self.assertEqual(workflow["jobs"][job]["steps"][0], record)
                self.assertTrue(workflow["jobs"][job]["steps"][1]["uses"].startswith("actions/checkout@"))
                minutes = self.deadline_minutes(self.private_step(job, name))
                self.assertLessEqual(minutes + 1 + 1, int(workflow["jobs"][job]["timeout-minutes"]) - 2)
        with tempfile.TemporaryDirectory() as directory:
            environment = Path(directory) / "github-env"
            before = int(time.time())
            subprocess.run(
                ["bash", "-e", "-c", record["run"]], env={**os.environ, "GITHUB_ENV": str(environment)}, check=True
            )
            match = re.fullmatch(r"PRIVATE_JOB_START=(\d+)\n", environment.read_text())
            self.assertIsNotNone(match)
            self.assertLessEqual(before, int(match.group(1)))
            self.assertLessEqual(int(match.group(1)), time.time())

    def with_short_deadline(self, script):
        """The step with Bazel killed one second after the interrupt, and an environment in which its job started
        so long ago that its deadline is one second away."""
        if "--kill-after=60 " not in script:
            raise AssertionError("the step has no --kill-after=60")
        start = int(time.time()) + 1 - self.deadline_minutes(script) * 60
        return script.replace("--kill-after=60 ", "--kill-after=1 "), {"PRIVATE_JOB_START": str(start)}

    def test_private_bazel_stops_at_the_deadline_and_still_keeps_the_failure(self):
        """A private test that hangs through its retries would outlast the job's limit, whose cancellation keeps
        nothing of the captured output. At the deadline Bazel is interrupted (and killed if it ignores the
        interrupt), and the step keeps the captured output and the logs of the test attempts that failed during the
        step (Bazel prints a test's logs only once all its attempts end), in any configuration's test logs, prints a
        fixed deadline code and the summary, then fails. It never keeps a test.log, an attempt log from before the
        step or a file a failed attempt left beside its log, and prints none of them."""
        labels = [f"@private//synthetic/hang:t{index}_test" for index in range(4)]
        single, second_of_two = "Build and test private targets", {"SHARD_INDEX": "1", "SHARD_COUNT": "2"}
        # A test with a configuration transition logs outside the top-level configuration's bazel-testlogs.
        transitioned = "k8-fastbuild-ST-0123456789ab"
        cases = (
            # job, step, shard environment, hanging command, ignores the interrupt, configuration, Bazel calls, status
            ("plan", single, {}, "test", False, "k8-fastbuild", ["build", "info", "test"], 124),
            ("plan", single, {}, "build", False, "k8-fastbuild", ["build"], 124),
            ("shards", single + " shard", second_of_two, "test", True, transitioned, ["info", "test"], 137),
        )
        for job, name, shard, hanging, stubborn, configuration, commands, expected in cases:
            with self.subTest(job=job, hanging=hanging), tempfile.TemporaryDirectory() as directory:
                temporary = Path(directory)
                if shard:
                    self.write_shard_targets(temporary, labels, int(shard["SHARD_INDEX"]), int(shard["SHARD_COUNT"]))
                else:
                    (temporary / "private-targets.txt").write_text("".join(label + "\n" for label in labels))
                # An earlier invocation's attempt log, older than the step.
                stale = temporary / "bazel-out/k8-fastbuild/testlogs/external/+local_repository+private/synthetic/old"
                stale = stale / "test_attempts/attempt_1.log"
                stale.parent.mkdir(parents=True)
                stale.write_text("synthetic stale attempt log\n")
                os.utime(stale, (time.time() - 3600, time.time() - 3600))
                script, environment = self.with_short_deadline(self.private_step(job, name))
                started = time.monotonic()
                result, combined, calls = self.run_private_step(
                    script,
                    temporary,
                    BUILD_REQUIRED="true",
                    SYNTHETIC_HANG=hanging,
                    SYNTHETIC_STUBBORN="1" if stubborn else "",
                    SYNTHETIC_CONFIG=configuration,
                    **environment,
                    **shard,
                )
                self.assertLess(time.monotonic() - started, 60, "the step waited for the hanging command")
                self.assertEqual(result.returncode, expected, "exit status")
                kept = self.kept_output(temporary)
                self.assertEqual(sorted(kept), ["attempts.log", "bazel.log"])
                self.assertIn("Testing @@+local_repository+private//", kept["bazel.log"], "the output is missing")
                self.assertNotIn("+local_repository+private", combined, "the captured output reached the log")
                self.assertNotIn("synthetic earlier attempt log", combined, "an attempt log reached the log")
                self.assertIn("::error::PRIVATE_DEADLINE_REACHED\n", result.stdout)
                self.assertNotIn("PRIVATE_COMMAND_KILLED", combined)
                minutes = self.deadline_minutes(self.private_step(job, name))
                self.assertEqual(
                    (temporary / "github-env").read_text(),
                    f"PRIVATE_DEADLINE={int(environment['PRIVATE_JOB_START']) + minutes * 60}\n",
                )
                self.assertEqual([call[0] for call in calls], commands)
                everything = combined + "".join(kept.values())
                self.assertNotIn("synthetic stale attempt log", everything, "an attempt log from before the step")
                self.assertNotIn("synthetic final test log", everything, "a test log was kept")
                self.assertNotIn("synthetic undeclared output log", everything, "an attempt's output was kept")
                if hanging == "test":
                    selected = labels[1::2] if shard else labels
                    first = selected[0].replace("@private//", "private//")
                    # Bazel named the failed first attempt but did not print its log; the step keeps it.
                    self.assertIn("FAIL: @@+local_repository+private//", kept["bazel.log"], "the output is missing")
                    package = selected[0].split("//", 1)[1].replace(":", "/")
                    attempt = f"{configuration}/testlogs/external/+local_repository+private/{package}"
                    attempt += "/test_attempts/attempt_1.log"
                    header = f"==> {attempt} <==\nsynthetic earlier attempt log\n"
                    self.assertEqual(kept["attempts.log"].count("synthetic earlier attempt log"), 1)
                    self.assertEqual(kept["attempts.log"].count("==> "), 1)
                    self.assertIn(header, kept["attempts.log"])
                    # The attempt's undeclared output log was there, beside the attempt log, and was not kept.
                    outputs = temporary / "bazel-out" / attempt.replace("attempt_1.log", "attempt_1.outputs/server.log")
                    self.assertTrue(outputs.is_file(), "the stub left no undeclared output log")
                    self.assertIn(
                        f"PRIVATE_TEST_COUNTS targets={len(selected)} passed=0 flaky=0 failed=0 timeout=0 "
                        f"other={len(selected)} retried=0\n",
                        result.stdout,
                    )
                    self.assertIn(f"PRIVATE_TEST_NO_STATUS {self.label_hash(first)} attempts=1\n", result.stdout)
                    self.assertRegex(result.stdout, r"PRIVATE_(SHARD_1_)?TEST_SECONDS=\d+\n")
                else:
                    self.assertNotIn("PRIVATE_TEST_COUNTS", result.stdout)
                    self.assertNotIn("==> ", kept["attempts.log"])
                self.assertNotIn("==> ", result.stdout)
                self.assertFalse((temporary / "private-bazel.log").exists())
                self.assertFalse((temporary / "private-bep.json").exists())
                self.assertFalse((temporary / "private-test-anchor").exists())

    def test_private_bazel_deadline_caps_attempt_logs_and_survives_a_failed_bazel_info(self):
        """At the deadline the step keeps only each attempt log's last 2000 lines. When `bazel info` failed or printed
        something other than a directory, the step has nowhere to look for attempt logs and keeps none, but it still
        keeps the captured output, prints the deadline code and the summary, and fails with the deadline's status."""
        labels = [f"@private//synthetic/capped:t{index}_test" for index in range(2)]
        single, whole = "Build and test private targets", {"SHARD_INDEX": "0", "SHARD_COUNT": "1"}
        lines = 2500
        for job, name, shard in (("plan", single, {}), ("shards", single + " shard", whole)):
            for info in ("", "fail", "extra"):
                with self.subTest(job=job, info=info), tempfile.TemporaryDirectory() as directory:
                    temporary = Path(directory)
                    if shard:
                        numbers = (int(shard["SHARD_INDEX"]), int(shard["SHARD_COUNT"]))
                        self.write_shard_targets(temporary, labels, *numbers)
                    else:
                        (temporary / "private-targets.txt").write_text("".join(label + "\n" for label in labels))
                    script, environment = self.with_short_deadline(self.private_step(job, name))
                    result, combined, calls = self.run_private_step(
                        script,
                        temporary,
                        BUILD_REQUIRED="false",
                        SYNTHETIC_HANG="test",
                        SYNTHETIC_INFO=info,
                        SYNTHETIC_ATTEMPT_LINES=str(lines),
                        **environment,
                        **shard,
                    )
                    self.assertEqual(result.returncode, 124, "exit status")
                    self.assertEqual([call[0] for call in calls], ["info", "test"])
                    kept = self.kept_output(temporary)
                    self.assertIn("FAIL: @@+local_repository+private//", kept["bazel.log"], "the output is missing")
                    self.assertNotIn("+local_repository+private", combined, "the captured output reached the log")
                    self.assertNotIn("synthetic attempt line", combined, "an attempt log reached the log")
                    self.assertIn("::error::PRIVATE_DEADLINE_REACHED\n", result.stdout)
                    self.assertIn(f"PRIVATE_TEST_COUNTS targets={len(labels)} ", result.stdout)
                    self.assertNotIn("synthetic info", combined, "bazel info's output was printed")
                    self.assertNotIn("synthetic extra info line", combined, "bazel info's output was printed")
                    attempts = kept["attempts.log"]
                    printed = re.findall(r"^synthetic attempt line (\d+)$", attempts, re.MULTILINE)
                    if info:
                        self.assertNotIn("==> ", attempts)
                        self.assertEqual(printed, [])
                    else:
                        self.assertEqual(attempts.count("==> "), 1)
                        self.assertEqual(printed, [f"{line:04}" for line in range(lines - 1999, lines + 1)])
                    self.assertFalse((temporary / "private-bazel.log").exists())
                    self.assertFalse((temporary / "private-test-anchor").exists())

    def test_private_bazel_reports_a_kill_before_the_deadline_as_a_kill(self):
        """Exit status 137 is the deadline only once the deadline has passed: a Bazel killed earlier (by the system,
        say) keeps its captured output and prints PRIVATE_COMMAND_KILLED, no deadline code, and keeps no attempt
        log."""
        labels = [f"@private//synthetic/killed:t{index}_test" for index in range(4)]
        single, second_of_two = "Build and test private targets", {"SHARD_INDEX": "1", "SHARD_COUNT": "2"}
        cases = (
            # job, step, shard environment, killed command, Bazel calls
            ("plan", single, {}, "test", ["build", "info", "test"]),
            ("plan", single, {}, "build", ["build"]),
            ("shards", single + " shard", second_of_two, "test", ["info", "test"]),
        )
        for job, name, shard, killed, commands in cases:
            with self.subTest(job=job, killed=killed), tempfile.TemporaryDirectory() as directory:
                temporary = Path(directory)
                if shard:
                    self.write_shard_targets(temporary, labels, int(shard["SHARD_INDEX"]), int(shard["SHARD_COUNT"]))
                else:
                    (temporary / "private-targets.txt").write_text("".join(label + "\n" for label in labels))
                result, combined, calls = self.run_private_step(
                    self.private_step(job, name),
                    temporary,
                    BUILD_REQUIRED="true",
                    SYNTHETIC_KILLED=killed,
                    PRIVATE_JOB_START=str(int(time.time())),
                    **shard,
                )
                self.assertEqual(result.returncode, 137, "exit status")
                self.assertEqual([call[0] for call in calls], commands)
                kept = self.kept_output(temporary)
                self.assertEqual(sorted(kept), ["bazel.log"], "an attempt log was kept")
                self.assertIn("Testing @@+local_repository+private//", kept["bazel.log"], "the output is missing")
                self.assertNotIn("+local_repository+private", combined, "the captured output reached the log")
                self.assertIn("::error::PRIVATE_COMMAND_KILLED\n", result.stdout)
                self.assertNotIn("PRIVATE_DEADLINE_REACHED", combined)
                self.assertNotIn("synthetic earlier attempt log", combined, "an attempt log was printed")
                if killed == "test":
                    self.assertRegex(result.stdout, r"PRIVATE_TEST_COUNTS targets=\d+ ")
                    self.assertRegex(result.stdout, r"PRIVATE_(SHARD_1_)?TEST_SECONDS=\d+\n")
                self.assertFalse((temporary / "private-bazel.log").exists())
                self.assertFalse((temporary / "private-bep.json").exists())
                self.assertFalse((temporary / "private-test-anchor").exists())

    # The shards' former selection: awk's round robin over the non-blank lines of the planner's list.
    AWK_ROUND_ROBIN = "NF && (c++)%n == i"
    QUERY = (
        "bazel query 'tests(@private//:check)' --output=label "
        '"--repository_cache=$HOME/.cache/personal-cloud-bazel/repository"'
    )

    def awk_shard(self, labels, shard_index, shard_count):
        awk = subprocess.run(
            ["awk", "-v", f"i={shard_index}", "-v", f"n={shard_count}", self.AWK_ROUND_ROBIN],
            input="".join(label + "\n" for label in labels).encode(),
            capture_output=True,
            check=True,
        )
        return awk.stdout

    def test_private_shards_receive_positions_not_target_names(self):
        """In sharded mode the plan job uploads only the index of its selection, kept one day: no step uploads or
        downloads the planner's target list. The index step follows the planner and precedes the upload; each shard
        downloads the index and selects its targets before its test step, which no longer reads the planner's list.
        (A failing job's sealed output is its only other artifact, tested on its own.)"""
        workflow = workflow_data(ROOT / ".github/workflows/private-check.yml")
        text = (ROOT / ".github/workflows/private-check.yml").read_text()
        sharded = "${{ !inputs.verified && steps.plan.outputs.run_mode == 'sharded' }}"
        # The order run (order: true) runs in the same workflow run as the branch's own, under its own name.
        artifact = "private-target-index-${{ github.sha }}${{ inputs.order && '-order' || '' }}"
        transfers = [
            (job, step)
            for job, body in workflow["jobs"].items()
            for step in body["steps"]
            if ("upload-artifact@" in step.get("uses", "") or "download-artifact@" in step.get("uses", ""))
            and not step["with"]["name"].startswith("private-failure-logs-")
        ]
        self.assertEqual(
            [(job, step["uses"].split("@")[0], step["with"]) for job, step in transfers],
            [
                (
                    "plan",
                    "actions/upload-artifact",
                    {
                        "name": artifact,
                        "path": "${{ runner.temp }}/private-target-index.json",
                        "retention-days": "1",
                    },
                ),
                ("shards", "actions/download-artifact", {"name": artifact, "path": "${{ runner.temp }}"}),
            ],
        )
        self.assertNotIn("private-targets-", text, "the planner's list is still an artifact")
        self.assertNotIn("awk -v i=", text, "a shard still selects from the planner's list")
        plan = workflow["jobs"]["plan"]["steps"]
        names = [step.get("name") for step in plan]
        upload = next(index for index, step in enumerate(plan) if "upload-artifact@" in step.get("uses", ""))
        self.assertEqual(plan[upload]["if"], sharded)
        self.assertEqual(names[upload - 1], self.INDEX_STEP)
        self.assertEqual(plan[upload - 1]["if"], sharded)
        self.assertLess(names.index("Select the pinned private checks and release inputs"), upload - 1)
        shards = workflow["jobs"]["shards"]["steps"]
        names = [step.get("name") for step in shards]
        download = next(index for index, step in enumerate(shards) if "download-artifact@" in step.get("uses", ""))
        self.assertEqual(names[download + 1 : download + 3], [self.SELECT_STEP, "Build and test private targets shard"])
        self.assertNotIn("if", shards[download + 1])
        self.assertEqual(
            shards[download + 1]["env"], {"SHARD_INDEX": "${{ matrix.shard }}", "SHARD_COUNT": "${{ matrix.shards }}"}
        )
        self.assertNotIn("private-targets.txt", self.private_step("shards", "Build and test private targets shard"))
        # Both steps run the planner's private test query with the planner's flags, bounded by the test steps'
        # deadline, Bazel's output in runner files the step deletes. Before it, they read the private checkout's tree
        # id, the index's key, which reaches only the index script: no export, no step env, no output.
        for job, name, command in (("plan", self.INDEX_STEP, "encode"), ("shards", self.SELECT_STEP, "decode")):
            with self.subTest(step=name):
                script = self.private_step(job, name)
                lines = [line.strip() for line in script.splitlines()]
                key = "if ! key=$(git -C private rev-parse --verify --quiet 'HEAD^{tree}' 2> /dev/null); then"
                self.assertEqual(
                    lines[lines.index(key) : lines.index(key) + 4],
                    [key, 'echo "::error::PRIVATE_TARGET_INDEX_KEY_FAILED"', "exit 1", "fi"],
                )
                self.assertLess(lines.index(key), next(i for i, line in enumerate(lines) if "bazel query" in line))
                self.assertEqual([line for line in lines if "$key" in line], [lines[-1]])
                self.assertTrue(
                    lines[-1].startswith(
                        f'PRIVATE_TARGET_INDEX_KEY="$key" python3 tools/bazel/ci/private_target_index.py {command} '
                    )
                )
                self.assertNotIn("export", script)
                step = next(step for step in workflow["jobs"][job]["steps"] if step.get("name") == name)
                self.assertNotIn("PRIVATE_TARGET_INDEX_KEY", json.dumps(step.get("env", {})))
                queries = [line.strip() for line in script.splitlines() if "bazel query" in line]
                self.assertEqual(
                    queries,
                    [
                        'timeout --signal=INT --kill-after=60 "$(left)" '
                        + self.QUERY
                        + ' > "$universe" 2> "$log" || status=$?'
                    ],
                )
                self.assertEqual(
                    self.deadline_minutes(script),
                    self.deadline_minutes(self.private_step("shards", "Build and test private targets shard")),
                )
                self.assertIn('trap \'rm -f "$universe" "$log"\' EXIT', script)

    def test_private_index_reproduces_the_awk_round_robin_for_every_shard(self):
        """The plan job's index and each shard's selection, the real step scripts on separate runners, give every
        shard the very list awk gave it from the planner's list, so its PRIVATE_SHARD count and digest do not change;
        with more shards than tests some shards get an empty list. Neither step prints anything on success, though
        Bazel's query output names every private test, and neither runner keeps the query's output or log."""
        order = (7, 2, 10, 0, 5, 8, 1, 9, 3, 6, 4)
        labels = [f"@private//synthetic/round:t{index}_test" for index in order]
        cases = [(index, 3) for index in range(3)] + [(index, 14) for index in (0, 10, 11, 13)]
        for shard_index, shard_count in cases:
            with self.subTest(shard_index=shard_index, shard_count=shard_count):
                selection = self.select_shard(labels, shard_index, shard_count)
                for step in ("index", "select"):
                    result, combined, calls = selection[step]
                    self.assertEqual(result.returncode, 0, "exit status")
                    self.assertEqual(combined, "", "a passing step printed output")
                    home = selection["homes"]["plan" if step == "index" else "shard"]
                    self.assertEqual(
                        calls,
                        [
                            [
                                "query",
                                "tests(@private//:check)",
                                "--output=label",
                                f"--repository_cache={home}/.cache/personal-cloud-bazel/repository",
                            ]
                        ],
                    )
                listing = selection["listing"]
                self.assertEqual(listing, self.awk_shard(labels, shard_index, shard_count), "a shard's list changed")
                self.assertEqual(listing == b"", shard_index >= len(labels))
                document = selection["document"].decode()
                self.assertNotIn("synthetic", document, "a private label reached the index")
                self.assertNotIn("private", document, "a private label reached the index")
                self.assertNotIn(self.PRIVATE_TREE, document, "the key reached the index")
                self.assertEqual(set(json.loads(document)), {"version", "universe_hmac", "universe_count", "selected"})
                tools = ["bazel-args", "bazel-stub.py", "bin"]
                self.assertEqual(
                    selection["kept"],
                    {
                        "plan": sorted([*tools, "private-target-index.json", "private-targets.txt"]),
                        "shard": sorted([*tools, "private-shard-targets.txt", "private-target-index.json"]),
                    },
                )

    def test_private_target_query_failure_keeps_bazel_output_and_prints_its_code(self):
        """A failing private test query fails the index or selection step with PRIVATE_TARGET_QUERY_FAILED alone and
        keeps Bazel's captured output for the sealed failure output; nothing is indexed or selected and the runner
        keeps no other query output."""
        labels = [f"@private//synthetic/query:t{index}_test" for index in range(4)]
        for scope in ("both", "shard"):
            with self.subTest(scope=scope):
                failure = {"SYNTHETIC_FAIL": "query"}
                selection = (
                    self.select_shard(labels, 0, 3, **failure)
                    if scope == "both"
                    else self.select_shard(labels, 0, 3, shard_environment=failure)
                )
                steps = ("index", "select") if scope == "both" else ("select",)
                for step in steps:
                    result, combined, _ = selection[step]
                    self.assertEqual(result.returncode, 1, "exit status")
                    self.assertEqual(combined, "::error::PRIVATE_TARGET_QUERY_FAILED\n")
                    kept = selection["failure_logs"]["plan" if step == "index" else "shard"]
                    self.assertEqual(sorted(kept), ["query.log"])
                    self.assertIn("ERROR: synthetic query failure", kept["query.log"], "Bazel's output is missing")
                    self.assertIn("WARNING: @@+local_repository+private//", kept["query.log"], "the output is missing")
                if scope == "shard":
                    self.assertEqual(selection["index"][0].returncode, 0, "exit status")
                    self.assertIsNotNone(selection["document"])
                else:
                    self.assertIsNone(selection["document"], "a failed query left an index")
                self.assertIsNone(selection["listing"], "a failed query left a shard list")
                for runner in ("plan", "shard"):
                    self.assertNotIn("private-universe.txt", selection["kept"][runner])
                    self.assertNotIn("private-query.log", selection["kept"][runner])

    def test_private_selection_refuses_a_different_private_test_list(self):
        """A shard whose query lists other private tests than the plan job's fails with the index's fixed code and
        selects nothing; the log names no private test."""
        labels = [f"@private//synthetic/drift:t{index}_test" for index in range(4)]
        universe = sorted(set(labels) | set(self.UNSELECTED) | {"@private//synthetic/drift:added_test"})
        selection = self.select_shard(labels, 1, 3, shard_universe=universe)
        self.assertEqual(selection["index"][0].returncode, 0, "exit status")
        result, combined, _ = selection["select"]
        self.assertEqual(result.returncode, 1, "exit status")
        self.assertEqual(combined, "PRIVATE_TARGET_INDEX_UNIVERSE_MISMATCH\n")
        self.assertIsNone(selection["listing"], "a refused index left a shard list")

    def test_private_selection_refuses_another_private_tree(self):
        """The index's order and digest are keyed with the private checkout's tree id: a shard on another private tree
        refuses the index though its query lists the same tests, and the log names neither a test nor a tree."""
        labels = [f"@private//synthetic/tree:t{index}_test" for index in range(4)]
        other = hashlib.sha256(b"another synthetic private tree").hexdigest()
        selection = self.select_shard(labels, 0, 3, shard_environment={"SYNTHETIC_PRIVATE_TREE": other})
        self.assertEqual(selection["index"][0].returncode, 0, "exit status")
        result, combined, _ = selection["select"]
        self.assertEqual(result.returncode, 1, "exit status")
        self.assertEqual(combined, "PRIVATE_TARGET_INDEX_UNIVERSE_MISMATCH\n")
        self.assertIsNone(selection["listing"], "a refused index left a shard list")
        # The same tree on both runners selects as before.
        same = self.select_shard(labels, 0, 3, shard_environment={"SYNTHETIC_PRIVATE_TREE": self.PRIVATE_TREE})
        self.assertEqual(same["listing"], self.awk_shard(labels, 0, 3), "a shard's list changed")

    def test_private_index_key_failure_stops_before_the_query(self):
        """Without the private checkout's tree id the index and selection steps fail with
        PRIVATE_TARGET_INDEX_KEY_FAILED alone, before any Bazel command, and write nothing."""
        for job, name in (("plan", self.INDEX_STEP), ("shards", self.SELECT_STEP)):
            with self.subTest(step=name), tempfile.TemporaryDirectory() as directory:
                temporary = Path(directory)
                (temporary / "private-targets.txt").write_text("@private//synthetic/key:t0_test\n")
                result, combined, calls = self.run_private_step(
                    self.private_step(job, name),
                    temporary,
                    SYNTHETIC_PRIVATE_TREE="",
                    SYNTHETIC_UNIVERSE=json.dumps(self.UNSELECTED),
                    SHARD_INDEX="0",
                    SHARD_COUNT="3",
                )
                self.assertEqual(result.returncode, 1, "exit status")
                self.assertEqual(combined, "::error::PRIVATE_TARGET_INDEX_KEY_FAILED\n")
                self.assertEqual(calls, [], "Bazel ran without the key")
                for kept in ("private-universe.txt", "private-query.log", "private-target-index.json"):
                    self.assertFalse((temporary / kept).exists())
                self.assertFalse((temporary / "private-shard-targets.txt").exists())

    def test_private_target_query_stops_at_the_deadline(self):
        """The query that the index and selection steps add runs before the deadline-bounded test step and is bounded
        by the same deadline: a query that hangs is interrupted there, keeps its captured output and fails with its
        fixed code before the job's limit."""
        for job, name in (("plan", self.INDEX_STEP), ("shards", self.SELECT_STEP)):
            with self.subTest(step=name), tempfile.TemporaryDirectory() as directory:
                temporary = Path(directory)
                script, environment = self.with_short_deadline(self.private_step(job, name))
                started = time.monotonic()
                result, combined, calls = self.run_private_step(
                    script,
                    temporary,
                    SYNTHETIC_HANG="query",
                    SYNTHETIC_UNIVERSE=json.dumps(self.UNSELECTED),
                    SHARD_INDEX="0",
                    SHARD_COUNT="3",
                    **environment,
                )
                self.assertLess(time.monotonic() - started, 60, "the step waited for the hanging query")
                self.assertEqual(result.returncode, 1, "exit status")
                self.assertEqual([call[0] for call in calls], ["query"])
                kept = self.kept_output(temporary)
                self.assertIn("Bazel caught interrupt signal", kept["query.log"], "the captured output is missing")
                self.assertEqual(combined, "::error::PRIVATE_TARGET_QUERY_FAILED\n")
                self.assertFalse((temporary / "private-universe.txt").exists())
                self.assertFalse((temporary / "private-query.log").exists())
                self.assertFalse((temporary / "private-target-index.json").exists())
                self.assertFalse((temporary / "private-shard-targets.txt").exists())

    def test_private_handoff_deny_list_runs_on_branch_pushes_only(self):
        """The pinned private revision's deny-list scans the public handoff files on branch pushes, never on main or
        a dispatch, with no secret, token or input; a revision without it is skipped, and its verdict passes through."""
        name = "Check the public handoff files against the private deny-list"
        steps = workflow_data(ROOT / ".github/workflows/private-check.yml")["jobs"]["plan"]["steps"]
        matching = [index for index, step in enumerate(steps) if step.get("name") == name]
        self.assertEqual(len(matching), 1)
        index = matching[0]
        step = steps[index]
        self.assertEqual(step["if"], "github.event_name == 'push' && github.ref != 'refs/heads/main'")
        self.assertNotIn("env", step)
        self.assertNotIn("with", step)
        self.assertNotIn("uses", step)
        self.assertNotIn("continue-on-error", step)
        self.assertNotIn("${{", step["run"])
        self.assertIn("[ ! -f private/ci/handoff_privacy.py ]", step["run"])
        self.assertEqual(step["run"].count("python3 private/ci/handoff_privacy.py --public-root ."), 1)
        checkout = next(
            position for position, entry in enumerate(steps) if entry.get("with", {}).get("path") == "private"
        )
        self.assertEqual(steps[checkout]["uses"], "./.github/actions/private-checkout")
        setup = next(
            position for position, entry in enumerate(steps) if entry.get("uses") == "./.github/actions/setup-bazel"
        )
        self.assertLess(checkout, index)
        self.assertLess(index, setup)

        # A python3 stub first on PATH stands in for the deny-list: under Bazel the test's own Python environment
        # would leak into a real system python3, and the step's job is only the guard and passing the verdict through.
        for code in (None, 0, 1, 2):
            with self.subTest(code=code), tempfile.TemporaryDirectory() as directory:
                temporary = Path(directory)
                work = temporary / "work"
                work.mkdir()
                tools = temporary / "bin"
                tools.mkdir()
                calls = temporary / "calls.log"
                stub = tools / "python3"
                stub.write_text(
                    "#!/bin/sh\n"
                    f'echo "python3 $*" >> "{calls}"\n'
                    'echo "synthetic deny-list arguments: $*"\n'
                    "echo 'synthetic deny-list finding' >&2\n"
                    f"exit {code or 0}\n"
                )
                stub.chmod(0o755)
                if code is not None:
                    (work / "private/ci").mkdir(parents=True)
                    (work / "private/ci/handoff_privacy.py").write_text("")
                # With no `shell:` (private-check.yml sets none), Actions runs a `run` block with bash -e.
                result = subprocess.run(
                    ["bash", "-e", "-c", step["run"]],
                    cwd=work,
                    env={**os.environ, "PATH": f"{tools}{os.pathsep}{os.environ['PATH']}"},
                    capture_output=True,
                    text=True,
                    check=False,
                )
                logged = calls.read_text().splitlines() if calls.exists() else []
                if code is None:
                    self.assertEqual(
                        (result.returncode, result.stdout, result.stderr, logged),
                        (0, "The pinned private revision has no handoff deny-list.\n", "", []),
                    )
                else:
                    self.assertEqual(
                        (result.returncode, result.stdout, result.stderr, logged),
                        (
                            code,
                            "synthetic deny-list arguments: private/ci/handoff_privacy.py --public-root .\n",
                            "synthetic deny-list finding\n",
                            ["python3 private/ci/handoff_privacy.py --public-root ."],
                        ),
                    )

    def test_private_ops_inventory_check_runs_on_branch_pushes_only(self):
        """The pinned private revision's ops inventory check reads this tree's app.toml files on branch pushes, never on
        main or a dispatch, with no secret, token or input; a revision without it is skipped, and its verdict passes
        through."""
        name = "Check the ops inventory against the apps' declared signals"
        steps = workflow_data(ROOT / ".github/workflows/private-check.yml")["jobs"]["plan"]["steps"]
        matching = [index for index, step in enumerate(steps) if step.get("name") == name]
        self.assertEqual(len(matching), 1)
        index = matching[0]
        step = steps[index]
        self.assertEqual(step["if"], "github.event_name == 'push' && github.ref != 'refs/heads/main'")
        for key in ("env", "with", "uses", "shell", "continue-on-error"):
            self.assertNotIn(key, step)
        self.assertNotIn("${{", step["run"])
        self.assertIn("[ ! -f private/ops/check_inventory.py ]", step["run"])
        self.assertEqual(step["run"].count("python3 private/ops/check_inventory.py --parent ."), 1)
        checkout = next(
            position for position, entry in enumerate(steps) if entry.get("with", {}).get("path") == "private"
        )
        setup = next(
            position for position, entry in enumerate(steps) if entry.get("uses") == "./.github/actions/setup-bazel"
        )
        self.assertLess(checkout, index)
        self.assertLess(index, setup)

        # A python3 stub first on PATH stands in for the check: the step's job is only the guard and passing the
        # verdict through.
        for code in (None, 0, 1, 2):
            with self.subTest(code=code), tempfile.TemporaryDirectory() as directory:
                temporary = Path(directory)
                work = temporary / "work"
                work.mkdir()
                tools = temporary / "bin"
                tools.mkdir()
                calls = temporary / "calls.log"
                stub = tools / "python3"
                stub.write_text(
                    "#!/bin/sh\n"
                    f'echo "python3 $*" >> "{calls}"\n'
                    "echo 'synthetic inventory verdict'\n"
                    f"exit {code or 0}\n"
                )
                stub.chmod(0o755)
                if code is not None:
                    (work / "private/ops").mkdir(parents=True)
                    (work / "private/ops/check_inventory.py").write_text("")
                # With no `shell:` (private-check.yml sets none), Actions runs a `run` block with bash -e.
                result = subprocess.run(
                    ["bash", "-e", "-c", step["run"]],
                    cwd=work,
                    env={**os.environ, "PATH": f"{tools}{os.pathsep}{os.environ['PATH']}"},
                    capture_output=True,
                    text=True,
                    check=False,
                )
                logged = calls.read_text().splitlines() if calls.exists() else []
                if code is None:
                    expected = (0, "The pinned private revision has no ops inventory check.\n", "", [])
                else:
                    expected = (
                        code,
                        "synthetic inventory verdict\n",
                        "",
                        ["python3 private/ops/check_inventory.py --parent ."],
                    )
                self.assertEqual((result.returncode, result.stdout, result.stderr, logged), expected)

    def test_private_fix_run_gate_runs_main_pins_gate_on_branch_pushes_and_fails_a_fix_branch_without_it(self):
        """The fix-run gate checks every branch push against the merge base, with no secret, token or input in its
        script. The gate that runs is the one of the private revision the base pins (the baseline checkout when the
        branch moved the pin), never the branch's own pin; without that gate or a base only a fix run's own branch
        fails, and the gate's verdict passes through."""
        name = "Check a fix run's change against the guarded paths and its size bounds"
        steps = workflow_data(ROOT / ".github/workflows/private-check.yml")["jobs"]["plan"]["steps"]
        matching = [index for index, step in enumerate(steps) if step.get("name") == name]
        self.assertEqual(len(matching), 1)
        index = matching[0]
        step = steps[index]
        # The order run checks the merge base's tree, not the branch's change, so it skips the gate.
        self.assertEqual(step["if"], "github.event_name == 'push' && github.ref != 'refs/heads/main' && !inputs.order")
        self.assertEqual(
            step["env"],
            {
                "BASE_SHA": "${{ inputs.base }}",
                "BRANCH": "${{ github.ref_name }}",
                "PRIVATE_REVISION": "${{ inputs.revision }}",
                "BASE_PRIVATE_REVISION": "${{ steps.baseline.outputs.revision }}",
                "OPS_FIX_GRANT_PUBLIC_KEY": "${{ vars.OPS_FIX_GRANT_PUBLIC_KEY }}",
            },
        )
        self.assertNotIn("with", step)
        self.assertNotIn("uses", step)
        self.assertNotIn("continue-on-error", step)
        self.assertNotIn("${{", step["run"])
        checkouts = [
            position
            for position, entry in enumerate(steps)
            if entry.get("with", {}).get("path") in {"private", ".private-baseline"}
        ]
        self.assertEqual(len(checkouts), 2)
        setup = next(
            position for position, entry in enumerate(steps) if entry.get("uses") == "./.github/actions/setup-bazel"
        )
        self.assertLess(max(checkouts), index)
        self.assertLess(index, setup)

        base, pinned, moved = "a" * 40, "b" * 40, "c" * 40
        fix, other = "claude/ops-fix-synthetic", "claude/other-work"
        skipped, unavailable = "OPS_FIX_GATE_SKIPPED_NO_GATE\n", "::error::OPS_FIX_GATE_UNAVAILABLE\n"
        # (gates present, base, base pin, branch pin, branch, stub exit) -> (exit, stdout, the gate that ran or None)
        cases = (
            ((), base, pinned, pinned, other, 0, (0, skipped, None)),
            ((), base, pinned, pinned, fix, 0, (1, unavailable, None)),
            (("private",), "", pinned, pinned, other, 0, (0, skipped, None)),
            (("private",), "", pinned, pinned, fix, 0, (1, unavailable, None)),
            (("private",), base, "", pinned, fix, 0, (1, unavailable, None)),
            (("private",), base, pinned, pinned, fix, 0, (0, "synthetic gate\n", "private")),
            (("private",), base, pinned, pinned, other, 1, (1, "synthetic gate\n", "private")),
            # The branch moved the pin: main's gate judges it, and the branch's own gate never runs.
            (
                ("private", ".private-baseline"),
                base,
                pinned,
                moved,
                fix,
                1,
                (1, "synthetic gate\n", ".private-baseline"),
            ),
            (
                ("private", ".private-baseline"),
                base,
                pinned,
                moved,
                other,
                0,
                (0, "synthetic gate\n", ".private-baseline"),
            ),
            (("private",), base, pinned, moved, fix, 0, (1, unavailable, None)),
            (("private",), base, pinned, moved, other, 0, (0, skipped, None)),
        )
        for present, base_sha, base_pin, branch_pin, branch, code, expected in cases:
            with (
                self.subTest(present=present, base=bool(base_sha), moved=base_pin != branch_pin, branch=branch),
                tempfile.TemporaryDirectory() as directory,
            ):
                temporary = Path(directory)
                work = temporary / "work"
                work.mkdir()
                tools = temporary / "bin"
                tools.mkdir()
                calls = temporary / "calls.log"
                stub = tools / "python3"
                stub.write_text(f'#!/bin/sh\necho "python3 $*" >> "{calls}"\necho "synthetic gate"\nexit {code}\n')
                stub.chmod(0o755)
                for checkout in present:
                    (work / checkout / "ops").mkdir(parents=True)
                    (work / checkout / "ops/fix_gate.py").write_text("")
                result = subprocess.run(
                    ["bash", "-e", "-c", step["run"]],
                    cwd=work,
                    env={
                        **os.environ,
                        "PATH": f"{tools}{os.pathsep}{os.environ['PATH']}",
                        "BASE_SHA": base_sha,
                        "BRANCH": branch,
                        "PRIVATE_REVISION": branch_pin,
                        "BASE_PRIVATE_REVISION": base_pin,
                    },
                    capture_output=True,
                    text=True,
                    check=False,
                )
                logged = calls.read_text().splitlines() if calls.exists() else []
                self.assertEqual((result.returncode, result.stdout, result.stderr), (expected[0], expected[1], ""))
                gate = expected[2]
                command = f"python3 {gate}/ops/fix_gate.py --parent . --base {base_sha} --branch {branch}"
                self.assertEqual(logged, [command] if gate else [])

    def test_private_check_holds_the_private_workers_to_homes_ops_bindings(self):
        """The pinned private revision's Worker configs are checked with ops_bindings.py (only an app's own OpsReportApi
        binding to Home) before the private targets run; it prints no finding, the log being public."""
        steps = workflow_data(ROOT / ".github/workflows/private-check.yml")["jobs"]["plan"]["steps"]
        names = [step.get("name") for step in steps]
        step = next(step for step in steps if step.get("name") == "Check the private Workers' bindings of Home")
        self.assertEqual(step["if"], "${{ !inputs.verified }}")
        self.assertEqual(step["run"].strip(), "python3 .github/scripts/ops_bindings.py --private private")
        self.assertLess(names.index("Verify the parent submodule revision"), steps.index(step))
        self.assertLess(steps.index(step), names.index("Build and test private targets"))

    def test_private_check_holds_the_private_apps_to_the_platform_rules(self):
        """The pinned private revision's applications are checked with completeness.py --private (the public apps'
        platform rules) before the private targets run; the log prints finding codes only."""
        steps = workflow_data(ROOT / ".github/workflows/private-check.yml")["jobs"]["plan"]["steps"]
        names = [step.get("name") for step in steps]
        step = next(
            step for step in steps if step.get("name") == "Check the private applications' platform capabilities"
        )
        self.assertEqual(step["if"], "${{ !inputs.verified }}")
        self.assertEqual(step["run"].strip(), "python3 tools/service-catalog/completeness.py --private private")
        self.assertLess(names.index("Verify the parent submodule revision"), steps.index(step))
        self.assertLess(steps.index(step), names.index("Build and test private targets"))

    def test_private_check_gates_the_compiled_ops_policy_without_keeping_it(self):
        """The pinned private revision's compiled ops policy is checked with Home's parser and registry before the
        private targets run, from runner-local files that never outlive the step, and skipped for a revision without
        it."""
        steps = workflow_data(ROOT / ".github/workflows/private-check.yml")["jobs"]["plan"]["steps"]
        names = [step.get("name") for step in steps]
        step = next(
            step
            for step in steps
            if step.get("name") == "Check the compiled ops policy with Home's parser and registry"
        )
        self.assertEqual(step["if"], "${{ !inputs.verified }}")
        self.assertLess(names.index("Verify the parent submodule revision"), steps.index(step))
        self.assertLess(
            next(index for index, entry in enumerate(steps) if entry.get("uses") == "./.github/actions/setup-bazel"),
            steps.index(step),
        )
        self.assertLess(steps.index(step), names.index("Build and test private targets"))
        for present, failing in ((False, ""), (True, ""), (True, "node")):
            with self.subTest(present=present, failing=failing), tempfile.TemporaryDirectory() as directory:
                temporary = Path(directory)
                work = temporary / "work"
                (work / "private/ops").mkdir(parents=True)
                if present:
                    (work / "private/ops/generate.py").write_text("")
                tools = temporary / "bin"
                tools.mkdir()
                calls = temporary / "calls.log"
                for name in ("python3", "bazel", "node"):
                    tool = tools / name
                    tool.write_text(
                        "#!/bin/sh\n"
                        f'echo "{name} $*" >> "{calls}"\n'
                        'for argument in "$@"; do case "$argument" in */gate-*.json) : > "$argument";; esac; done\n'
                        f'[ "{name}" != "{failing}" ]\n'
                    )
                    tool.chmod(0o755)
                result = subprocess.run(
                    ["bash", "-e", "-c", step["run"]],
                    cwd=work,
                    env={
                        **os.environ,
                        "PATH": f"{tools}{os.pathsep}{os.environ['PATH']}",
                        "RUNNER_TEMP": str(temporary),
                        "HOME": str(temporary),
                    },
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(result.returncode == 0, failing == "", result.stderr)
                logged = calls.read_text().splitlines() if calls.exists() else []
                self.assertEqual(
                    [line.split()[0] for line in logged], ["python3", "python3", "bazel", "node"] if present else []
                )
                if present:
                    self.assertIn("private_catalog.py generate --source-root .", logged[0])
                    self.assertIn("private/ops/generate.py generate --output", logged[1])
                    self.assertIn("//dashboard:ops_policy_cli", logged[2])
                    self.assertIn("ops-policy.mjs --check", logged[3])
                self.assertEqual(list(temporary.glob("gate-*.json")), [])

    def test_the_order_run_checks_the_pin_with_the_merge_base_public_files(self):
        """The public half first: a branch push that moves the gitlink and changes public files also runs the private
        check with `order: true`, which the gate requires. Each of its jobs puts the merge base's tree in place right
        after its checkouts, the planner names the branch's commit, and the jobs that judge the branch's own change
        skip. The ops-only order step is gone: the order run's own policy gate checks the base's Home."""
        prep = self.jobs["private-prep"]
        names = [step.get("name") for step in prep["steps"]]
        decide = prep["steps"][names.index("Decide whether the pin needs the merge base's public files check")]
        self.assertEqual(
            prep["steps"].index(decide), names.index("Resolve cumulative base and same-SHA verification") + 1
        )
        self.assertEqual(decide["id"], "order")
        self.assertEqual(decide["env"], {"BASE_SHA": "${{ steps.baseline.outputs.base }}"})
        self.assertEqual(
            decide["run"].strip(),
            'python3 tools/bazel/ci/private_order.py required --base "$BASE_SHA" --github-output "$GITHUB_OUTPUT"',
        )
        self.assertEqual(prep["outputs"]["order"], "${{ steps.order.outputs.order }}")
        caller, own = self.jobs["private-order"], self.jobs["private"]
        self.assertEqual(caller["name"], "Private order")
        self.assertEqual(caller["needs"], "private-prep")
        self.assertEqual(
            caller["if"], "github.repository == 'ziyixi/todofy' && needs.private-prep.outputs.order == 'true'"
        )
        self.assertEqual(caller["uses"], own["uses"])
        self.assertEqual(
            caller["with"],
            {
                "revision": "${{ needs.private-prep.outputs.private_sha }}",
                "base": "${{ needs.private-prep.outputs.base }}",
                "order": "true",
                "slots": "${{ needs.private-prep.outputs.private_order_slots }}",
            },
        )
        self.assertEqual((caller["secrets"], caller["permissions"]), (own["secrets"], own["permissions"]))
        gate = self.jobs["gate"]["steps"][0]
        self.assertEqual(gate["env"]["PRIVATE_ORDER"], "${{ needs.private-order.result }}")
        self.assertEqual(
            gate["env"]["HAS_PRIVATE_ORDER"],
            "${{ github.repository == 'ziyixi/todofy' && needs.private-prep.outputs.order == 'true' }}",
        )

        workflow = workflow_data(ROOT / ".github/workflows/private-check.yml")
        self.assertEqual(
            workflow["on"]["workflow_call"]["inputs"]["order"],
            {"type": "boolean", "required": "false", "default": "false"},
        )
        command = 'python3 tools/bazel/ci/private_order.py tree --base "$BASE_SHA" --github-output "$GITHUB_OUTPUT"'
        tree = "Put the merge base's public files in place of the branch's"
        for job, after in (("plan", "Verify the parent submodule revision"), ("shards", None)):
            with self.subTest(job=job):
                steps = workflow["jobs"][job]["steps"]
                names = [step.get("name") for step in steps]
                self.assertEqual(names.count(tree), 1)
                step = steps[names.index(tree)]
                if after is None:
                    after_index = max(index for index, entry in enumerate(steps) if "checkout" in entry.get("uses", ""))
                else:
                    after_index = names.index(after)
                self.assertEqual(names.index(tree), after_index + 1)
                # Every step that reads public files or Bazel comes after it.
                for index, entry in enumerate(steps[: names.index(tree)]):
                    self.assertNotIn("setup-bazel", entry.get("uses", ""), index)
                    self.assertNotIn("bazel ", entry.get("run", ""), index)
                self.assertEqual(step["if"], "inputs.order")
                self.assertEqual(step["env"], {"BASE_SHA": "${{ inputs.base }}"})
                self.assertEqual(step["run"].strip(), command)
        shard_checkout = next(
            step for step in workflow["jobs"]["shards"]["steps"] if step.get("uses", "").startswith("actions/checkout@")
        )
        self.assertEqual(shard_checkout["with"]["fetch-depth"], "${{ inputs.order && '0' || '1' }}")
        plan = workflow["jobs"]["plan"]["steps"]
        self.assertEqual(next(step for step in plan if step.get("name") == tree)["id"], "order")
        # The jobs and steps that judge the branch's own change skip in the order run.
        skipped = {
            ("plan", "Check a fix run's change against the guarded paths and its size bounds"),
            ("plan", "Run the pinned rollback drill"),
            ("shards", "Run the pinned rollback drill"),
        }
        for job, name in skipped:
            step = next(step for step in workflow["jobs"][job]["steps"] if step.get("name") == name)
            self.assertTrue(step["if"].rstrip("} ").endswith("&& !inputs.order"), (job, name))
        self.assertTrue(workflow["jobs"]["pin"]["if"].endswith("&& !inputs.order"))
        text = (ROOT / ".github/workflows/private-check.yml").read_text()
        self.assertNotIn("check_order", text)
        self.assertNotIn("merge base's Home", text)

    def test_the_private_planner_gets_the_commits_that_narrow_its_selection(self):
        """The branch's commit only in the order run; else a branch's earlier green commit, or main's merged heads."""
        workflow = workflow_data(ROOT / ".github/workflows/private-check.yml")
        plan = workflow["jobs"]["plan"]["steps"]
        step = next(step for step in plan if step.get("name") == "Select the pinned private checks and release inputs")
        self.assertEqual(step["env"]["ORDER_HEAD"], "${{ steps.order.outputs.head }}")
        self.assertEqual(step["env"]["ANCESTOR"], "${{ inputs.ancestor }}")
        self.assertEqual(step["env"]["MERGED"], "${{ inputs.merged }}")
        for name in ("ancestor", "merged"):
            self.assertEqual(
                workflow["on"]["workflow_call"]["inputs"][name], {"type": "string", "required": "false", "default": ""}
            )
            self.assertEqual(
                self.jobs["private"]["with"][name], f"${{{{ needs.private-prep.outputs.private_{name} }}}}"
            )
            self.assertEqual(
                self.jobs["private-prep"]["outputs"][f"private_{name}"],
                f"${{{{ steps.baseline.outputs.private_{name} }}}}",
            )
            self.assertNotIn(name, self.jobs["private-order"]["with"])
        # The planner's options by the order run's commit, the earlier green commit, main's merged heads and whether the
        # pinned planner knows the options for them (an older one selects as before). The order run's commit wins, and a
        # head that cannot be fetched is left out.
        order, ancestor, merged, gone = "c" * 40, "d" * 40, "e" * 40, "f" * 40
        for head, earlier, heads, known, narrower in (
            ("", "", "", True, ""),
            (order, "", "", True, f" --changed-from {order}"),
            ("", ancestor, "", True, f" --verified-ancestor {ancestor}"),
            ("", ancestor, "", False, ""),
            (order, ancestor, "", True, f" --changed-from {order}"),
            ("", "", f"{gone} {merged}", True, f" --merged-head {merged}"),
            ("", "", f"{merged} {ancestor}", True, f" --merged-head {merged} --merged-head {ancestor}"),
            ("", "", merged, False, ""),
        ):
            with (
                self.subTest(head=head, earlier=earlier, heads=heads, known=known),
                tempfile.TemporaryDirectory() as directory,
            ):
                temporary = Path(directory)
                tools = temporary / "bin"
                tools.mkdir()
                calls = temporary / "calls.log"
                stub = tools / "python3"
                stub.write_text(f'#!/bin/sh\nprintf \'%s\\n\' "$*" >> "{calls}"\n')
                stub.chmod(0o755)
                fetch = tools / "git"
                fetch.write_text(f'#!/bin/sh\ncase "$*" in *{gone}) exit 128 ;; esac\n')
                fetch.chmod(0o755)
                output = temporary / "output"
                output.write_text("run_mode=skip\n")
                (temporary / "private/ci").mkdir(parents=True)
                planner = "'--verified-ancestor' '--merged-head'\n" if known else "# an older planner\n"
                (temporary / "private/ci/plan.py").write_text(planner)
                result = subprocess.run(
                    ["bash", "-e", "-c", step["run"]],
                    cwd=temporary,
                    env={
                        **os.environ,
                        "PATH": f"{tools}{os.pathsep}{os.environ['PATH']}",
                        "BASE_SHA": "b" * 40,
                        "VERIFIED": "false",
                        "ORDER_HEAD": head,
                        "ANCESTOR": earlier,
                        "MERGED": heads,
                        "GITHUB_OUTPUT": str(output),
                        "RUNNER_TEMP": str(temporary),
                    },
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                expected = (
                    f"private/ci/plan.py --base {'b' * 40} --github-output {output} --plan-checks "
                    f"--targets-output {temporary}/private-targets.txt{narrower}"
                )
                self.assertEqual(calls.read_text().splitlines(), [expected])
                # A verified run (the Private lane) compares the release inputs and selects no checks.
                calls.unlink()
                result = subprocess.run(
                    ["bash", "-e", "-c", step["run"]],
                    cwd=temporary,
                    env={
                        **os.environ,
                        "PATH": f"{tools}{os.pathsep}{os.environ['PATH']}",
                        "BASE_SHA": "b" * 40,
                        "VERIFIED": "true",
                        "ORDER_HEAD": "",
                        "ANCESTOR": "",
                        "MERGED": "",
                        "GITHUB_OUTPUT": str(output),
                        "RUNNER_TEMP": str(temporary),
                    },
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(
                    calls.read_text().splitlines(), [f"private/ci/plan.py --base {'b' * 40} --github-output {output}"]
                )

    def test_a_verified_private_run_plans_only_for_a_caller_that_reads_the_release_answer(self):
        """The Bazel set-up, both cache restores and the plan are skipped together when a green run already checked this
        tree and nobody asks whether the release inputs changed. The pin checks before them never are."""
        workflow = workflow_data(ROOT / ".github/workflows/private-check.yml")
        self.assertEqual(
            workflow["on"]["workflow_call"]["inputs"]["release"],
            {"type": "boolean", "required": "false", "default": "false"},
        )
        steps = workflow["jobs"]["plan"]["steps"]
        condition = "${{ !inputs.verified || inputs.release }}"
        planned = [step.get("name") or step["uses"].split("@")[0] for step in steps if step.get("if") == condition]
        self.assertEqual(
            planned,
            [
                "./.github/actions/setup-bazel",
                "Install fixed Target Determinator",
                "actions/cache/restore",
                "actions/cache/restore",
                "Select the pinned private checks and release inputs",
            ],
        )
        # Every other step that runs Bazel is for an unverified run.
        for step in steps:
            if re.search(r"(^|[\s;&|(])bazel\s", step.get("run", "")) and step.get("if") != condition:
                self.assertIn("!inputs.verified", step["if"], step.get("name"))
        # The lane alone reads the answer; ci.yml's callers read only the result.
        callers = {
            path.name: re.findall(r"needs\.([a-z-]+)\.outputs\.release_required", path.read_text())
            for path in sorted((ROOT / ".github/workflows").glob("*.yml"))
        }
        self.assertEqual(callers["ci.yml"], [])
        self.assertNotIn("release", self.jobs["private"]["with"])
        self.assertIn("plan", callers["private-deploy.yml"])

    def test_private_check_holds_the_guarded_public_paths(self):
        """The pinned private revision's guarded-path check runs right after the submodule revision is verified (and
        the order run's tree is in place), with a pinned GUARD_SINCE and the run's base only: required from
        GUARD_SINCE on (missing -> a fixed error), skipped
        for an older revision, refused when the revision carries the check without GUARD_SINCE in its history (a stale
        GUARD_SINCE), and the check's verdict and output pass through with the shared cases file."""
        name = "Check the guarded public paths"
        steps = workflow_data(ROOT / ".github/workflows/private-check.yml")["jobs"]["plan"]["steps"]
        names = [step.get("name") for step in steps]
        matching = [index for index, step in enumerate(steps) if step.get("name") == name]
        self.assertEqual(len(matching), 1)
        index = matching[0]
        step = steps[index]
        self.assertEqual(step["if"], "${{ !inputs.verified }}")
        self.assertEqual(set(step["env"]), {"GUARD_SINCE", "BASE_SHA"})
        self.assertRegex(step["env"]["GUARD_SINCE"], r"\A[0-9a-f]{40}\Z")
        self.assertEqual(step["env"]["BASE_SHA"], "${{ inputs.base }}")
        for key in ("with", "uses", "shell", "continue-on-error"):
            self.assertNotIn(key, step)
        self.assertNotIn("${{", step["run"])
        self.assertEqual(step["run"].count("python3 private/ops/check_paths.py"), 1)
        # Only the order run's tree step (which puts the base's public files in place) comes between.
        self.assertEqual(index, names.index("Put the merge base's public files in place of the branch's") + 1)
        self.assertEqual(index, names.index("Verify the parent submodule revision") + 2)
        self.assertLess(index, names.index("Check the public handoff files against the private deny-list"))
        setup = next(
            position for position, entry in enumerate(steps) if entry.get("uses") == "./.github/actions/setup-bazel"
        )
        self.assertLess(index, setup)
        cases = re.findall(r"--cases ([^\s)]+)", step["run"])
        self.assertEqual(cases, ["dashboard/worker/test/fixtures/guarded-path-cases.json"])
        self.assertTrue((ROOT / cases[0]).is_file(), "the shared cases file is missing")

        # A python3 stub first on PATH stands in for the check (the step's job is the GUARD_SINCE rule, the arguments
        # and passing the verdict through). Git is real, on a synthetic private history: A, then B adds the check,
        # then C drops it; B' adds the check on A again, as a rebase or a squash merge of B would.
        with tempfile.TemporaryDirectory() as directory:
            temporary = Path(directory)
            work = temporary / "work"
            private = work / "private"
            private.mkdir(parents=True)
            tools = temporary / "bin"
            tools.mkdir()
            calls = temporary / "calls.log"
            stub = tools / "python3"
            stub.write_text(
                "#!/bin/sh\n"
                f'echo "python3 $*" >> "{calls}"\n'
                "echo 'synthetic check output'\n"
                'exit "$SYNTHETIC_STATUS"\n'
            )
            stub.chmod(0o755)
            empty = temporary / "gitconfig"
            empty.write_text("")
            git_environment = {
                "GIT_CONFIG_NOSYSTEM": "1",
                "GIT_CONFIG_GLOBAL": str(empty),
                "GIT_AUTHOR_NAME": "Synthetic",
                "GIT_AUTHOR_EMAIL": "synthetic@example.com",
                "GIT_COMMITTER_NAME": "Synthetic",
                "GIT_COMMITTER_EMAIL": "synthetic@example.com",
            }

            def git(*arguments):
                return subprocess.run(
                    ["git", "-C", str(private), *arguments],
                    env={**os.environ, **git_environment},
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout.strip()

            git("init", "-q")
            (private / "synthetic.txt").write_text("synthetic\n")
            git("add", "--all")
            git("commit", "-qm", "Synthetic A")
            first = git("rev-parse", "HEAD")
            (private / "ops").mkdir()
            (private / "ops/check_paths.py").write_text("")
            git("add", "--all")
            git("commit", "-qm", "Synthetic B")
            since = git("rev-parse", "HEAD")
            git("rm", "-q", "ops/check_paths.py")
            git("commit", "-qm", "Synthetic C")
            dropped = git("rev-parse", "HEAD")
            git("checkout", "-q", first)
            (private / "ops").mkdir()
            (private / "ops/check_paths.py").write_text("")
            git("add", "--all")
            git("commit", "-qm", "Synthetic B rewritten")
            rewritten = git("rev-parse", "HEAD")
            command = (
                "python3 private/ops/check_paths.py --parent . "
                "--cases dashboard/worker/test/fixtures/guarded-path-cases.json"
            )
            with_base = f"{command} --base {'a' * 40}"
            skipped = (0, "GUARDED_PATHS_CHECK_SKIPPED_OLD_PIN\n", "", [])
            stale = (1, "::error::GUARDED_PATHS_GUARD_SINCE_STALE\n", "", [])
            cases = [
                (first, "f" * 40, "a" * 40, 0, skipped),
                (first, since, "a" * 40, 0, skipped),
                (dropped, since, "a" * 40, 0, (1, "::error::GUARDED_PATHS_CHECK_MISSING\n", "", [])),
                (since, "f" * 40, "a" * 40, 0, stale),
                (rewritten, since, "a" * 40, 0, stale),
                (since, dropped, "", 0, stale),
                *(
                    (since, since, "a" * 40, code, (code, "synthetic check output\n", "", [with_base]))
                    for code in (0, 1, 2)
                ),
                (since, since, "", 0, (0, "synthetic check output\n", "", [command])),
            ]
            for head, guard_since, base, code, expected in cases:
                with self.subTest(head=head, guard_since=guard_since, base=base, code=code):
                    git("checkout", "-q", head)
                    calls.unlink(missing_ok=True)
                    # With no `shell:` (private-check.yml sets none), Actions runs a `run` block with bash -e.
                    result = subprocess.run(
                        ["bash", "-e", "-c", step["run"]],
                        cwd=work,
                        env={
                            **os.environ,
                            **git_environment,
                            "PATH": f"{tools}{os.pathsep}{os.environ['PATH']}",
                            "GUARD_SINCE": guard_since,
                            "BASE_SHA": base,
                            "SYNTHETIC_STATUS": str(code),
                        },
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    logged = calls.read_text().splitlines() if calls.exists() else []
                    self.assertEqual((result.returncode, result.stdout, result.stderr, logged), expected)

    def test_rollback_drill_delegates_to_private_entrypoint(self):
        """The private check delegates the rollback drill to private/ci/rollback_drill.py
        without exposing private paths or Bazel targets in public workflow YAML."""
        workflow = workflow_data(ROOT / ".github/workflows/private-check.yml")
        self.assertEqual(
            self.jobs["private"]["permissions"],
            {"contents": "read", "packages": "read"},
        )
        for job_name in ("plan", "shards"):
            job = workflow["jobs"][job_name]
            self.assertEqual(job["permissions"], {"contents": "read", "packages": "read"})
            step = next(s for s in job["steps"] if s.get("name") == "Run the pinned rollback drill")
            self.assertEqual(step["env"], {"GH_TOKEN": "${{ github.token }}"})
            self.assertIn('python3 private/ci/rollback_drill.py > "$log" 2>&1 || status=$?\n', step["run"])

    def test_rollback_drill_prints_only_workflow_commands_when_it_passes(self):
        """The drill's Bazel output names a private target on every run: a passing drill shows only its own
        fixed-code notices and warnings (<PREFIX>_ROLLBACK_DRILL_<CODE>), not any other upper-case workflow command,
        a failing one also its fixed-code errors and keeps everything for the sealed failure output, and the exit
        status and cleanup hold either way. Exit status 137 is the deadline only once the deadline has passed."""
        scripts = {self.private_step(job, "Run the pinned rollback drill") for job in ("plan", "shards")}
        self.assertEqual(len(scripts), 1)
        script = scripts.pop()
        drill = (
            "import os, signal, sys, time\n"
            'assert sys.argv[1:] == ["private/ci/rollback_drill.py"]\n'
            'print("INFO: Running command line: bazel-bin/external/+local_repository+private/synthetic/drill")\n'
            'print("Target @@+local_repository+private//synthetic:drill up-to-date", file=sys.stderr)\n'
            'print("::notice::@@+local_repository+private//synthetic:drill", flush=True)\n'
            'print("::warning::SYNTHETIC_TARGET_NAME", flush=True)\n'
            'status = os.environ["SYNTHETIC_STATUS"]\n'
            'if status == "killed":\n'
            "    os.kill(os.getpid(), signal.SIGKILL)\n"
            'if status == "hang":\n'
            "    signal.signal(signal.SIGINT, lambda *_: sys.exit(130))\n"
            'if status == "stubborn":\n'
            "    signal.signal(signal.SIGINT, signal.SIG_IGN)\n"
            'if status in ("hang", "stubborn"):\n'
            "    time.sleep(120)\n"
            'print("::notice::SYNTHETIC_ROLLBACK_DRILL_PASSED" if status == "0" else\n'
            '      "::error::SYNTHETIC_ROLLBACK_DRILL_FAILED")\n'
            "sys.exit(int(status))\n"
        )
        cases = (("0", 0), ("1", 1), ("hang", 124), ("stubborn", 137), ("killed", 137))
        for status, expected in cases:
            with self.subTest(status=status), tempfile.TemporaryDirectory() as directory:
                temporary = Path(directory)
                (temporary / "drill.py").write_text(drill)
                python = temporary / "python3"
                python.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{temporary / "drill.py"}" "$@"\n')
                python.chmod(0o755)
                environment = {
                    **os.environ,
                    "PATH": f"{temporary}{os.pathsep}{os.environ['PATH']}",
                    "RUNNER_TEMP": str(temporary),
                    "SYNTHETIC_STATUS": status,
                }
                environment.pop("PRIVATE_DEADLINE", None)
                if status in ("hang", "stubborn"):
                    # The test step's deadline, one second away.
                    environment["PRIVATE_DEADLINE"] = str(int(time.time()) + 1)
                started = time.monotonic()
                result = subprocess.run(
                    ["bash", "-e", "-c", script.replace("--kill-after=60 ", "--kill-after=1 ")],
                    env=environment,
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertLess(time.monotonic() - started, 60, "the step waited for the hanging drill")
                combined = result.stdout + result.stderr
                self.assertEqual(result.returncode, expected, "exit status")
                self.assertNotIn("synthetic", combined, "a private target name reached the log")
                self.assertNotIn("SYNTHETIC_TARGET_NAME", combined, "another workflow command reached the log")
                kept = self.kept_output(temporary)
                if status != "0":
                    self.assertEqual(sorted(kept), ["rollback-drill.log"])
                    self.assertIn("synthetic:drill up-to-date", kept["rollback-drill.log"], "the output is missing")
                if status in ("hang", "stubborn"):
                    self.assertEqual(result.stdout, "::error::PRIVATE_DEADLINE_REACHED\n")
                elif status == "killed":
                    # Killed before the deadline (here the five-minute default): not the deadline.
                    self.assertEqual(result.stdout, "::error::PRIVATE_COMMAND_KILLED\n")
                elif status == "1":
                    self.assertEqual(combined, "::error::SYNTHETIC_ROLLBACK_DRILL_FAILED\n")
                else:
                    self.assertEqual(kept, {}, "a passing drill kept output")
                    self.assertEqual(
                        combined, "::notice::SYNTHETIC_ROLLBACK_DRILL_PASSED\n", "a passing drill printed more"
                    )
                self.assertFalse((temporary / "rollback-drill.log").exists())

    SEAL_STEP = "Seal the kept private failure output"
    # Opens a sealed file under the synthetic tree's key with the seal tool's own reader (run from tools/bazel/ci);
    # prints the revision and the archived files as JSON.
    OPEN_SEALED = (
        "import io, json, sys, tarfile\n"
        "import private_failure_logs as logs\n"
        "salt = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else None\n"
        "revision, bundle = logs.open_sealed(open(sys.argv[1], 'rb').read(), sys.argv[2].encode(), salt=salt)\n"
        "with tarfile.open(fileobj=io.BytesIO(bundle), mode='r:gz') as archive:\n"
        "    files = {m.name: archive.extractfile(m).read().decode() for m in archive.getmembers()}\n"
        "print(json.dumps({'revision': revision, 'files': files}))\n"
    )

    def test_failing_private_jobs_upload_only_their_sealed_output(self):
        """A failing plan or shard job seals what its steps kept, after every step that keeps output, with keys from
        the private checkout's tree id, and uploads only the sealed file, kept 3 days, under a name unique to the job,
        shard and attempt. So does a passing one whose test step kept a retried test's failed attempts (the seal does
        nothing when nothing was kept, and a cancelled job seals nothing). The kept directory never outlives the step,
        and the log shows only a fixed line or code."""
        workflow = workflow_data(ROOT / ".github/workflows/private-check.yml")
        revision = hashlib.sha1(b"synthetic private commit").hexdigest()
        for job in ("plan", "shards"):
            with self.subTest(job=job):
                steps = workflow["jobs"][job]["steps"]
                names = [step.get("name") for step in steps]
                seal = names.index(self.SEAL_STEP)
                keeping = [index for index, step in enumerate(steps) if "private-failure-logs" in step.get("run", "")]
                self.assertEqual(max(keeping), seal, "a step keeps output after the seal")
                self.assertEqual(steps[seal]["if"], "success() || failure()")
                self.assertEqual(steps[seal]["env"], {"PRIVATE_REVISION": "${{ inputs.revision }}"})
                upload = steps[seal + 1]
                self.assertTrue(upload["uses"].startswith("actions/upload-artifact@"))
                self.assertEqual(upload["if"], "success() || failure()")
                self.assertEqual(
                    upload["with"],
                    {
                        "name": "private-failure-logs-${{ github.job }}${{ inputs.order && '-order' || '' }}-"
                        "${{ strategy.job-index }}-${{ github.run_attempt }}",
                        "path": "${{ runner.temp }}/private-failure-logs.bin",
                        "retention-days": "3",
                        "if-no-files-found": "ignore",
                    },
                )
                uploads = [step["with"]["path"] for step in steps if "upload-artifact@" in step.get("uses", "")]
                self.assertNotIn("private-failure-logs", "".join(uploads).replace("private-failure-logs.bin", ""))
        script = self.private_step("plan", self.SEAL_STEP)
        self.assertEqual(script, self.private_step("shards", self.SEAL_STEP))
        for case in ("sealed", "nothing kept", "no tree"):
            with self.subTest(case=case), tempfile.TemporaryDirectory() as directory:
                temporary = Path(directory)
                kept = temporary / "private-failure-logs"
                if case != "nothing kept":
                    kept.mkdir()
                    (kept / "bazel.log").write_text("FAIL: @@+local_repository+private//synthetic/sealed:case_test\n")
                    (kept / "attempts.log").write_text("synthetic earlier attempt log\n")
                result, combined, calls = self.run_private_step(
                    script,
                    temporary,
                    PRIVATE_REVISION=revision,
                    SYNTHETIC_PRIVATE_TREE="" if case == "no tree" else self.PRIVATE_TREE,
                )
                sealed = temporary / "private-failure-logs.bin"
                self.assertEqual(calls, [])
                self.assertFalse(kept.exists(), "the kept output outlived the step")
                if case == "nothing kept":
                    self.assertEqual((result.returncode, combined), (0, ""))
                    self.assertFalse(sealed.exists())
                    continue
                if case == "no tree":
                    self.assertEqual((result.returncode, combined), (1, "::error::PRIVATE_FAILURE_LOGS_KEY_FAILED\n"))
                    self.assertFalse(sealed.exists())
                    continue
                self.assertEqual((result.returncode, combined), (0, "PRIVATE_FAILURE_LOGS_SEALED files=2\n"))
                data = sealed.read_bytes()
                self.assertNotIn(b"synthetic", data)
                self.assertNotIn(self.PRIVATE_TREE.encode(), data)
                salt_file = ROOT / "private/ci/failure_logs_salt.hex"
                salt_arg = salt_file.read_text().strip() if salt_file.is_file() else ""
                opened = subprocess.run(
                    [sys.executable, "-c", self.OPEN_SEALED, str(sealed), self.PRIVATE_TREE, salt_arg],
                    cwd=ROOT / "tools/bazel/ci",
                    env={key: value for key, value in os.environ.items() if key != "PYTHONSAFEPATH"},
                    capture_output=True,
                    text=True,
                    check=True,
                )
                self.assertEqual(
                    json.loads(opened.stdout),
                    {
                        "revision": revision,
                        "files": {
                            "attempts.log": "synthetic earlier attempt log\n",
                            "bazel.log": "FAIL: @@+local_repository+private//synthetic/sealed:case_test\n",
                        },
                    },
                )

    def test_public_planning_skips_private_submodule_initialization(self):
        step = next(step for step in self.jobs["changes"]["steps"] if step.get("id") == "plan")
        self.assertEqual(step["env"]["GIT_CONFIG_COUNT"], "1")
        self.assertEqual(step["env"]["GIT_CONFIG_KEY_0"], "submodule.private.update")
        self.assertEqual(step["env"]["GIT_CONFIG_VALUE_0"], "none")
        self.assertIn("private", (ROOT / ".bazelignore").read_text().splitlines())

    def test_handoff_branches_are_checked_on_branch_pushes_only(self):
        """The git half of the handoff rule fails Changes (and so the gate) on a branch push, never on main or
        a dispatch, so another branch's deletion can never block a production deploy."""
        changes = self.jobs["changes"]
        names = [step.get("name") for step in changes["steps"]]
        step = changes["steps"][names.index("Check that handoff files describe unmerged branches")]
        self.assertEqual(names.index(step["name"]), names.index("Select the cumulative comparison base") + 1)
        self.assertEqual(step["if"], "github.event_name == 'push' && github.ref != 'refs/heads/main'")
        self.assertEqual(
            step["env"],
            {
                "BASE": "${{ steps.baseline.outputs.base }}",
                "BRANCH": "${{ github.ref_name }}",
            },
        )
        # Branch names and the base reach the script through env, never as inline expressions.
        self.assertEqual(
            step["run"].strip(),
            'python3 tools/handoff/merged.py --base "$BASE" --branch "$BRANCH"',
        )
        self.assertNotIn("${{", step["run"])
        self.assertNotIn("secrets", str(step))
        self.assertNotIn("GH_TOKEN", str(step))
        self.assertNotIn("uses", step)
        self.assertNotIn("continue-on-error", step)
        self.assertTrue((ROOT / "tools/handoff/merged.py").is_file())
        self.assertEqual(changes["permissions"], {"contents": "read", "actions": "read", "deployments": "read"})
        self.assertEqual(changes["steps"][0]["with"]["fetch-depth"], "0")
        self.assertEqual(
            set(self.jobs["gate"]["needs"]),
            {
                "changes",
                "private-prep",
                "checks",
                "artifacts",
                "private",
                "private-order",
            },
        )

    def cache_steps(self):
        private = workflow_data(ROOT / ".github/workflows/private-check.yml")
        jobs = {
            **self.jobs,
            "private-plan": private["jobs"]["plan"],
            "private-shards": private["jobs"]["shards"],
            "private-check": private["jobs"]["check"],
        }
        return {
            name: [step for step in job.get("steps", []) if "actions/cache" in step.get("uses", "")]
            for name, job in jobs.items()
        }

    def test_release_jobs_restore_no_shared_cache(self):
        """A job that holds production secrets, or builds what a release publishes, restores only main's exact
        repository entry (downloads checked against their recorded hashes, the repository contents cache off): never
        an action cache, a package store or a prefix match, any of which a test job could have written."""
        builders = {("ci.yml", "artifacts"), ("private-deploy.yml", "home-artifact")}

        def expand(steps, seen):
            for step in steps:
                yield step
                uses = step.get("uses", "")
                if uses.startswith("./.github/actions/") and uses not in seen:
                    action = workflow_data(ROOT / uses / "action.yml")
                    yield from expand(action["runs"].get("steps", []), seen | {uses})

        checked = set()
        for path in sorted((ROOT / ".github/workflows").glob("*.yml")):
            for name, job in workflow_data(path).get("jobs", {}).items():
                environment = job.get("environment")
                if isinstance(environment, dict):
                    environment = environment.get("name")
                if environment != "production" and (path.name, name) not in builders:
                    continue
                checked.add((path.name, name))
                for step in expand(job.get("steps", []), frozenset()):
                    if "actions/cache" not in step.get("uses", ""):
                        continue
                    with self.subTest(workflow=path.name, job=name):
                        self.assertTrue(step["uses"].startswith("actions/cache/restore@"))
                        self.assertEqual(step["with"]["path"], "~/.cache/personal-cloud-bazel/repository")
                        self.assertNotIn("restore-keys", step["with"])
        self.assertLessEqual(
            builders | {("private-release.yml", "release"), ("website-release.yml", "release")}, checked
        )
        self.assertTrue(any(workflow == "worker-release.yml" for workflow, _ in checked))
        for script in ("tools/cloud-release/artifact.py", "tools/container-release/build.py"):
            with self.subTest(script=script):
                text = (ROOT / script).read_text()
                self.assertIn('"--repo_contents_cache=",', text)
                self.assertNotIn("--disk_cache", text)
        extension = next(
            step
            for step in self.jobs["artifacts"]["steps"]
            if step.get("name") == "Build Recall's independent extension archive"
        )
        self.assertIn('"--repo_contents_cache="', extension["run"])
        self.assertNotIn("--disk_cache", extension["run"])

    def test_only_main_pushes_save_bazel_caches(self):
        steps = self.cache_steps()
        saves = {}
        for job, cached in steps.items():
            restores = {step.get("id"): step for step in cached if "/restore@" in step["uses"]}
            for step in cached:
                with self.subTest(job=job, step=step["with"]["path"]):
                    action = step["uses"].split("@")[0]
                    self.assertIn(action, {"actions/cache/restore", "actions/cache/save"})
                    if action == "actions/cache/save":
                        source = re.fullmatch(
                            r"\$\{\{ steps\.([a-z-]+)\.outputs\.cache-primary-key \}\}",
                            step["with"]["key"],
                        )[1]
                        self.assertEqual(step["with"]["path"], restores[source]["with"]["path"])
                        expected_if = (
                            "github.event_name == 'push' && github.ref == 'refs/heads/main' && "
                            + (f"steps.{source}.outcome == 'success' && " if job == "private-plan" else "")
                            + f"steps.{source}.outputs.cache-hit != 'true'"
                            # The fast lane restores nothing and its exact entry exists.
                            + (" && steps.baseline.outputs.fast_lane != 'true'" if job == "changes" else "")
                        )
                        if source == "go-tools":
                            # Saved only when the step before found the tools this run compiled.
                            self.assertEqual(step["if"], "steps.go-tools-copy.outputs.found == 'true'")
                            changes = self.jobs["changes"]["steps"]
                            step = next(item for item in changes if item.get("id") == "go-tools-copy")
                        self.assertEqual(step["if"], expected_if)
                        saves.setdefault(job, []).append(restores[source]["with"]["path"])
        self.assertEqual(
            saves,
            {
                "changes": [
                    "~/.cache/personal-cloud-bazel/repository/contents",
                    "~/.cache/personal-cloud-bazel/repository",
                ],
                "checks": ["~/.cache/personal-cloud-bazel/actions"],
            },
        )
        # Private checks never save action outputs to the public Actions cache and write only to an ephemeral dir.
        private_text = (ROOT / ".github/workflows/private-check.yml").read_text()
        self.assertNotIn("actions/cache/save", private_text)
        self.assertNotIn("--disk_cache=$HOME/.cache/personal-cloud-bazel/actions", private_text)
        self.assertIn("--disk_cache=$RUNNER_TEMP/private-bazel-actions", private_text)
        script = (ROOT / "tools/bazel/ci/run.py").read_text()
        self.assertLess(
            script.index('"shutdown"]'),
            script.index('collect_garbage(cache / "actions")'),
        )

    def test_restores_reach_main_producers_across_revisions_and_dependency_changes(
        self,
    ):
        steps = self.cache_steps()
        dependencies = {
            name: name.encode()
            for name in (
                "MODULE.bazel",
                "MODULE.bazel.lock",
                "pnpm-lock.yaml",
                "uv.lock",
            )
        }
        changed = {**dependencies, "uv.lock": b"changed dependency graph"}

        def render(
            template, *, sha, family="", group=None, shard="0", files=dependencies, runner="Linux", week="2026-W48"
        ):
            values = {
                "runner.os": runner,
                "github.sha": sha,
                "matrix.cache": family,
                "matrix.group": family if group is None else group,
                "matrix.shard": shard,
                "steps.cache-bucket.outputs.week": week,
            }

            def expression(match):
                value = match[1].strip()
                if value.startswith("hashFiles("):
                    names = sorted(re.findall(r"'([^']+)'", value))
                    return hashlib.sha256(b"".join(files[name] for name in names)).hexdigest()
                return values[value]

            return re.sub(r"\$\{\{(.*?)\}\}", expression, template)

        def first_match(
            consumer, published, *, family="", group=None, files=dependencies, runner="Linux", week="2026-W48"
        ):
            requested = [consumer["key"], *consumer["restore-keys"].splitlines()]
            return next(
                (
                    index
                    for index, key in enumerate(requested)
                    if published.startswith(
                        render(key, sha="next", family=family, group=group, files=files, runner=runner, week=week)
                    )
                ),
                None,
            )

        def restore(job, path):
            return next(
                step["with"]
                for step in steps[job]
                if "/restore@" in step["uses"]
                and step["with"]["path"] == path
                and step["with"].get("lookup-only") != "true"
            )

        repository = "~/.cache/personal-cloud-bazel/repository"
        actions = "~/.cache/personal-cloud-bazel/actions"
        published = render(restore("changes", repository)["key"], sha="previous")
        for job in ("changes", "checks", "artifacts", "private-plan", "private-shards"):
            consumer = restore(job, repository)
            with self.subTest(consumer=job, cache="repository"):
                # Unchanged lockfiles hit main's entry exactly, so a new revision uploads no copy;
                # a dependency change still starts a check warm from the newest entry, and a release build cold.
                self.assertEqual(render(consumer["key"], sha="next"), published)
                if job == "artifacts":
                    self.assertNotIn("restore-keys", consumer)
                    consumer = {**consumer, "restore-keys": ""}
                    self.assertIsNone(first_match(consumer, published, files=changed))
                else:
                    self.assertEqual(first_match(consumer, published, files=changed), 1)
                self.assertIsNone(first_match(consumer, published, runner="macOS"))
        self.assertNotIn(actions, [step["with"]["path"] for step in steps["artifacts"]])
        # The compiled Go repository tools: one small entry per module lockfile for every job that plans or tests.
        # A release build restores only archives, each checked against its recorded hash.
        tools = repository + "/contents"
        relocked = {**dependencies, "MODULE.bazel.lock": b"changed module graph"}
        for job in ("changes", "checks", "private-plan", "private-shards"):
            with self.subTest(consumer=job, cache="go-tools"):
                self.assertEqual(restore(job, tools)["key"], restore("changes", tools)["key"])
                published = render(restore("changes", tools)["key"], sha="previous")
                self.assertEqual(render(restore(job, tools)["key"], sha="next"), published)
                self.assertEqual(first_match(restore(job, tools), published, files=relocked), 1)
                paths = [step["with"]["path"] for step in steps[job] if "/restore@" in step["uses"]]
                self.assertLess(paths.index(repository), paths.index(tools))
        self.assertNotIn(tools, [step["with"]["path"] for step in steps["artifacts"]])
        for path in sorted((ROOT / ".github").rglob("*.yml")):
            if path.name not in {"ci.yml", "private-check.yml", "account-drill.yml"}:
                self.assertNotIn("-go-tools-", path.read_text(), path)
        producer = restore("checks", actions)
        for family in ("node", "python", "workerd", "check"):
            published = render(producer["key"], sha="previous", family=family, week="2026-W47")
            with self.subTest(consumer="checks", family=family):
                # Same week hits primary key (0); next week restores via lockfile prefix (2);
                # changed lockfiles fall back to family prefix (3).
                self.assertEqual(first_match(producer, published, family=family, week="2026-W47"), 0)
                self.assertEqual(first_match(producer, published, family=family, week="2026-W48"), 2)
                self.assertEqual(first_match(producer, published, family=family, files=changed, week="2026-W48"), 3)
                self.assertIsNone(first_match(producer, published, family="cpu", files=changed, week="2026-W48"))
        # Shards of a family run at once: each saves an entry of its own (a shared key took only the first save), and
        # a shard without one starts from another shard's entry of the same week.
        shards = ("workerd-1", "workerd-2", "workerd-3", "workerd-4")
        keys = {render(producer["key"], sha="next", family="workerd", group=shard) for shard in shards}
        self.assertEqual(len(keys), len(shards))
        published = render(producer["key"], sha="previous", family="workerd", group="workerd-2", week="2026-W47")
        with self.subTest(consumer="checks", shards="workerd"):
            self.assertEqual(first_match(producer, published, family="workerd", group="workerd-2", week="2026-W47"), 0)
            self.assertEqual(first_match(producer, published, family="workerd", group="workerd-1", week="2026-W47"), 1)
            self.assertEqual(first_match(producer, published, family="workerd", group="workerd-1", week="2026-W48"), 2)
            self.assertIsNone(first_match(producer, published, family="browser", group="browser-1", week="2026-W47"))
        # An entry's version includes its path, so a private restore names main's save path (another one never
        # matched: every private restore missed) and then moves the outputs to its ephemeral directory.
        private_jobs = {
            "private-plan": workflow_data(ROOT / ".github/workflows/private-check.yml")["jobs"]["plan"],
            "private-shards": workflow_data(ROOT / ".github/workflows/private-check.yml")["jobs"]["shards"],
        }
        for job in ("private-plan", "private-shards"):
            private = restore(job, actions)
            for family in ("node", "python", "workerd"):
                with self.subTest(consumer=job, family=family):
                    published = render(producer["key"], sha="previous", family=family, week="2026-W48")
                    self.assertIsNotNone(first_match(private, published))
                    self.assertIsNone(first_match(private, published, runner="macOS"))
            job_steps = private_jobs[job]["steps"]
            index = next(i for i, step in enumerate(job_steps) if step.get("id") == "action-cache")
            move = job_steps[index + 1]
            with self.subTest(consumer=job, step="move"):
                self.assertEqual(move["name"], "Move the restored action cache to the ephemeral directory")
                self.assertEqual(move.get("if"), job_steps[index].get("if"))
                self.assertIn(
                    'mv "$HOME/.cache/personal-cloud-bazel/actions" "$RUNNER_TEMP/private-bazel-actions"',
                    move["run"],
                )

    def test_private_selection_uses_the_pinned_entry_point_and_only_returns_a_boolean(self):
        check = workflow_data(ROOT / ".github/workflows/private-check.yml")
        self.assertEqual(set(check["on"]["workflow_call"]["outputs"]), {"release_required"})
        self.assertEqual(
            check["on"]["workflow_call"]["outputs"]["release_required"]["value"],
            "${{ jobs.check.outputs.release_required }}",
        )
        self.assertEqual(
            check["jobs"]["check"]["outputs"]["release_required"],
            "${{ needs.plan.outputs.release_required }}",
        )
        job = check["jobs"]["plan"]
        self.assertEqual(job["outputs"]["release_required"], "${{ steps.plan.outputs.release_required }}")
        plan = next(step for step in job["steps"] if step.get("id") == "plan")
        self.assertEqual(plan["env"]["BASE_SHA"], "${{ inputs.base }}")
        self.assertIn('python3 private/ci/plan.py --base "$BASE_SHA" --github-output "$GITHUB_OUTPUT"', plan["run"])
        install = next(step["run"] for step in job["steps"] if step.get("name") == "Install fixed Target Determinator")
        public_install = next(
            step["run"]
            for step in self.jobs["changes"]["steps"]
            if step.get("name") == "Install fixed Target Determinator"
        )
        self.assertEqual(install, public_install)

    def test_private_operations_remain_a_separate_recovery_entry_point(self):
        inputs = self.workflow["on"]["workflow_dispatch"]["inputs"]
        self.assertNotIn("private_operation", inputs)
        # CI releases nothing; Deploy applies the cluster-only operations before a VPS rollout.
        callers = {
            path.name: [name for name, job in workflow_data(path)["jobs"].items() if job.get("uses") == RELEASE]
            for path in (ROOT / ".github/workflows/ci.yml", ROOT / ".github/workflows/deploy.yml")
        }
        self.assertEqual(callers, {"ci.yml": [], "deploy.yml": ["observer-access", "services-tunnel-secret"]})

        operations = workflow_data(ROOT / ".github/workflows/private-ops.yml")
        # Dispatch, plus one monthly schedule that runs restore-check only (asserted with the operate job below).
        self.assertEqual(set(operations["on"]), {"workflow_dispatch", "schedule"})
        self.assertEqual(operations["on"]["schedule"], [{"cron": "41 19 3 * *"}])
        self.assertIn(
            "data-check",
            operations["on"]["workflow_dispatch"]["inputs"]["operation"]["options"],
        )
        self.assertIn(
            "cache-reset",
            operations["on"]["workflow_dispatch"]["inputs"]["operation"]["options"],
        )
        self.assertIn("finish-worker", operations["on"]["workflow_dispatch"]["inputs"]["operation"]["options"])
        jobs = operations["jobs"]
        self.assertEqual(set(jobs), {"context", "operate"})
        context = jobs["context"]
        self.assertIn("github.ref == 'refs/heads/main'", context["if"])
        checkout = next(step for step in context["steps"] if "checkout@" in step.get("uses", ""))
        self.assertEqual(checkout["with"]["ref"], "${{ github.sha }}")
        self.assertEqual(context["outputs"]["revision"], "${{ steps.source.outputs.revision }}")
        operate = jobs["operate"]
        self.assertEqual(operate["needs"], "context")
        self.assertEqual(operate["uses"], "./.github/workflows/private-release.yml")
        self.assertEqual(operate["with"]["revision"], "${{ needs.context.outputs.revision }}")
        self.assertEqual(
            operate["with"]["operation"],
            "${{ github.event_name == 'schedule' && 'restore-check' || inputs.operation }}",
        )
        for choice in operations["on"]["workflow_dispatch"]["inputs"]["operation"]["options"]:
            with self.subTest(dispatch=choice):
                self.assertEqual(
                    evaluate(
                        operate["with"]["operation"],
                        {"github.event_name": "workflow_dispatch", "inputs.operation": choice},
                        strict=True,
                    ),
                    choice,
                )
        scheduled = {"github.event_name": "schedule", "inputs.operation": None, "inputs.manifests": None}
        self.assertEqual(evaluate(operate["with"]["operation"], scheduled, strict=True), "restore-check")
        self.assertEqual(evaluate(operate["with"]["manifests"], scheduled, strict=True), "private/k3s/manifests")
        self.assertIs(evaluate(operate["with"]["require_forward"], scheduled, strict=True), False)
        self.assertFalse(any(job.get("uses") == "./.github/workflows/ci.yml" for job in jobs.values()))
        publisher = workflow_data(ROOT / ".github/workflows/private-release.yml")
        entry = next(
            step
            for step in publisher["jobs"]["release"]["steps"]
            if step.get("name") == "Run the pinned private release entry point"
        )
        # Every operation runs the pinned entry point once, passing the operation as an argument and keeping its
        # output in the runner file. The only other Python commands are the fixed public projection of that file
        # and, for a failed operation, keeping it without its secrets for the sealed failure output; exact lines
        # reject extra invocations, inline programs and appended shell commands.
        self.assertEqual(
            [line.strip() for line in entry["run"].splitlines() if re.search(r"\bpython(?:3(?:\.[0-9]+)?)?\b", line)],
            [
                (
                    'GITHUB_SHA="$PRIVATE_PARENT_SHA" python3 private/ci/release.py'
                    ' --operation "$PRIVATE_RELEASE_OPERATION" > "$log" 2>&1 || status=$?'
                ),
                'if ! python3 tools/bazel/ci/private_diagnostics.py "$log" 2>/dev/null; then',
                (
                    'if ! python3 tools/bazel/ci/private_failure_logs.py keep --log "$log"'
                    ' --directory "$RUNNER_TEMP/private-failure-logs" 2> /dev/null; then'
                ),
            ],
        )
        self.assertEqual(entry["env"]["PRIVATE_RELEASE_OPERATION"], "${{ inputs.operation }}")
        self.assertEqual(publisher["concurrency"], {"group": "private-production", "cancel-in-progress": "false"})
        self.assertEqual(publisher["jobs"]["release"]["environment"], "production")
        # The private rollout may wait out its whole startup window before observation and checks begin.
        self.assertEqual(
            publisher["jobs"]["release"]["timeout-minutes"],
            "${{ inputs.operation == 'restore-check' && 200 || 45 }}",
        )

    def test_ci_triggers_are_only_push_and_dispatch(self):
        # With no other trigger, a job that checks for main runs only for a main push or a dispatch on main.
        # A schedule or workflow_run trigger would also run on main, so adding one needs event checks again.
        self.assertEqual(set(self.workflow["on"]), {"push", "workflow_dispatch"})

    def test_worker_publication_uses_checked_sha_artifacts_and_main_gate(self):
        for name, job in self.jobs.items():
            if job.get("uses") != "./.github/workflows/worker-release.yml":
                continue
            with self.subTest(job=name):
                self.assertIn("gate", job["needs"])
                self.assertIn("needs.gate.result == 'success'", job["if"])
                self.assertIn("github.ref == 'refs/heads/main'", job["if"])
                self.assertEqual(job["with"]["source_sha"], "${{ github.sha }}")
                self.assertEqual(
                    job["with"]["artifact_run_id"],
                    "${{ needs.changes.outputs.artifact_run_id || github.run_id }}",
                )
                self.assertEqual(job["permissions"]["actions"], "read")
        release = workflow_data(ROOT / ".github/workflows/worker-release.yml")["jobs"]["release"]
        self.assertEqual(
            release["concurrency"],
            {"group": "${{ inputs.app }}-production", "cancel-in-progress": "false"},
        )
        self.assertEqual(release["environment"]["name"], "production")

    # The image publishers mint an OIDC token only for their provenance attestation: its job_workflow_ref names
    # ci.yml, which the cluster's identity rules (the reusable private publisher's own ref) never accept.
    IMAGE_PUBLISHERS = ("newsletter-deploy", "platform-image", "codex-gateway-image", "kv-store-image")

    def test_cluster_identity_is_available_only_in_the_protected_private_publisher(
        self,
    ):
        for name, job in self.jobs.items():
            if name in ("observer-access", "services-tunnel-secret"):
                self.assertEqual(job["permissions"]["id-token"], "write")
                self.assertEqual(job["uses"], "./.github/workflows/private-release.yml")
                self.assertNotIn("steps", job)
                self.assertIn("github.ref == 'refs/heads/main'", job["if"])
                self.assertIn("needs.gate.result == 'success'", job["if"])
            elif name == "recall-extension-release":
                # Signs the extension zips' build provenance only (test_release_probes.py).
                self.assertEqual(job["permissions"]["id-token"], "write")
                self.assertEqual(
                    [step["uses"].split("@")[0] for step in job["steps"] if "uses" in step],
                    ["actions/download-artifact", "actions/attest-build-provenance"],
                )
            elif name in self.IMAGE_PUBLISHERS:
                self.assertEqual(
                    job["permissions"],
                    {
                        "contents": "read",
                        "actions": "read",
                        "packages": "write",
                        "attestations": "write",
                        "id-token": "write",
                    },
                )
                self.assertNotIn("uses", job)
                self.assertNotIn("secrets.", json.dumps(job), "an image publisher reads a secret")
            elif name == "vps-bundle-publish":
                # Its token signs the bundle image's provenance only; the artifact is this run's own (no actions: read).
                self.assertEqual(
                    job["permissions"],
                    {"contents": "read", "packages": "write", "attestations": "write", "id-token": "write"},
                )
                self.assertNotIn("uses", job)
                self.assertNotIn("secrets.", json.dumps(job), "the bundle publisher reads a secret")
            elif name == "vps-host":
                # The host converge intent's token (test_vps_host_workflow.py): its job_workflow_ref is vps-host.yml,
                # which no cluster identity rule accepts, and its audience names one intent.
                self.assertEqual(job["permissions"], {"contents": "read", "id-token": "write"})
                self.assertEqual(job["uses"], "./.github/workflows/vps-host.yml")
                self.assertNotIn("secrets", job)
            else:
                self.assertNotIn("id-token", job.get("permissions", {}), name)
                self.assertNotIn("attestations", job.get("permissions", {}), name)

    def test_image_publishers_attest_the_published_digest(self):
        """publish-image attests the digest it pushed, after the push and before the registry logout, with a pinned
        action whose subject is the publish step's name and digest outputs."""
        action = workflow_data(ROOT / ".github/actions/publish-image/action.yml")
        steps = action["runs"]["steps"]
        names = [step.get("name") or step.get("uses", "").split("@")[0] for step in steps]
        attest = names.index("actions/attest-build-provenance")
        self.assertLess(names.index("Verify and publish the tested image"), attest)
        self.assertLess(attest, names.index("Log out"))
        self.assertRegex(steps[attest]["uses"], r"^actions/attest-build-provenance@[0-9a-f]{40}$")
        self.assertEqual(
            steps[attest]["with"],
            {
                "subject-name": "${{ steps.publish.outputs.name }}",
                "subject-digest": "${{ steps.publish.outputs.digest }}",
                "push-to-registry": "true",
            },
        )
        image = (ROOT / "tools/container-release/image.py").read_text()
        self.assertIn("\\nname={name}\\ndigest={image_digest}\\n", image)
        publisher = workflow_data(ROOT / ".github/workflows/private-release.yml")
        self.assertEqual(publisher["permissions"]["id-token"], "write")
        job = publisher["jobs"]["release"]
        self.assertIn("github.ref == 'refs/heads/main'", job["if"])
        self.assertEqual(job["environment"], "production")
        environment = next(
            step for step in job["steps"] if step.get("name") == "Run the pinned private release entry point"
        )["env"]
        self.assertEqual(environment["K3S_CLUSTER_CA"], "${{ secrets.K3S_CLUSTER_CA }}")
        self.assertEqual(environment["PRIVATE_DEPLOY_VARS"], "${{ secrets.PRIVATE_DEPLOY_VARS }}")
        # Actions prints a step's env in the public log and masks only secrets, so the publisher reads no variable.
        self.assertNotIn("vars.", (ROOT / ".github/workflows/private-release.yml").read_text())
        self.assertNotIn("KUBECONFIG", environment)
        operations = workflow_data(ROOT / ".github/workflows/private-ops.yml")
        choices = operations["on"]["workflow_dispatch"]["inputs"]["operation"]["options"]
        self.assertTrue({"k3s-check", "k3s-plan", "k3s-apply", "k3s-cutover"} <= set(choices))
        self.assertTrue({"notes-infra-plan", "notes-infra-apply", "notes-release"} <= set(choices))
        self.assertTrue({"graph-infra-plan", "graph-infra-apply", "graph-release"} <= set(choices))
        self.assertEqual(operations["jobs"]["operate"]["permissions"]["id-token"], "write")

    def test_the_bundle_publisher_pushes_the_checked_tar_and_attests_its_digest(self):
        """VPS bundle publish runs on main after the bundle build, from this run's checked tar artifact (only the bytes
        whose digest and size the bundle job answered), without Bazel or a build cache, and attests the digest it
        pushed before the registry logout, as publish-image does. Deploy's host converge job acts on the image, so a
        failure fails the run."""
        job = self.jobs["vps-bundle-publish"]
        self.assertEqual(job["needs"], ["gate", "vps-bootstrap-bundle"])
        self.assertNotIn("continue-on-error", job)
        # Its `image` output only once the provenance is attested: VPS host waits on that, not on the job's result.
        self.assertEqual(
            job["outputs"], {"image": "${{ steps.attest.outcome == 'success' && steps.publish.outputs.image || '' }}"}
        )
        self.assertEqual(
            self.jobs["vps-bootstrap-bundle"]["outputs"],
            {
                "bundle_sha256": "${{ steps.package.outputs.bundle-sha256 }}",
                "bundle_bytes": "${{ steps.package.outputs.bundle-bytes }}",
            },
        )
        package = self.jobs["vps-bootstrap-bundle"]["steps"][1]
        self.assertEqual((package["id"], package["uses"]), ("package", "./.github/actions/package-vps"))
        # Only when the bundle job answered the packed tar's digest and size.
        for clause in (
            "!cancelled()",
            "needs.gate.result == 'success'",
            "needs.vps-bootstrap-bundle.result == 'success'",
            "needs.vps-bootstrap-bundle.outputs.bundle_sha256 != ''",
            "github.ref == 'refs/heads/main'",
        ):
            self.assertIn(clause, job["if"])
        self.assertEqual(job["environment"], "production")
        self.assertEqual(job["concurrency"], {"group": "vps-bundle-production", "cancel-in-progress": "false"})
        steps = job["steps"]
        names = [step.get("name") or step.get("uses", "").split("@")[0] for step in steps]
        self.assertEqual(
            names,
            [
                "actions/checkout",
                "actions/download-artifact",
                "Log in for the attestation",
                "Publish the checked bundle tar",
                "actions/attest-build-provenance",
                "Log out",
            ],
        )
        for step in steps:
            if "uses" in step:
                self.assertRegex(step["uses"], r"^actions/[a-z-]+@[0-9a-f]{40}$")
        self.assertEqual(
            steps[1]["with"], {"name": "vps-bundle-${{ github.sha }}", "path": "${{ runner.temp }}/vps-bundle"}
        )
        self.assertEqual(
            steps[3]["run"],
            'python3 tools/vps-bootstrap/host-bundle/bundle_image.py push --tar "$RUNNER_TEMP/vps-bundle/bundle.tar" '
            '--sha "$GITHUB_SHA" --bundle-sha256 "$BUNDLE_SHA256" --bundle-bytes "$BUNDLE_BYTES" '
            '--github-output "$GITHUB_OUTPUT"',
        )
        self.assertEqual(
            steps[3]["env"],
            {
                "GH_TOKEN": "${{ github.token }}",
                "BUNDLE_SHA256": "${{ needs.vps-bootstrap-bundle.outputs.bundle_sha256 }}",
                "BUNDLE_BYTES": "${{ needs.vps-bootstrap-bundle.outputs.bundle_bytes }}",
            },
        )
        self.assertEqual(steps[4]["id"], "attest")
        self.assertEqual(
            steps[4]["with"],
            {
                "subject-name": "${{ steps.publish.outputs.name }}",
                "subject-digest": "${{ steps.publish.outputs.digest }}",
                "push-to-registry": "true",
            },
        )
        self.assertEqual(steps[5]["if"], "always()")
        text = json.dumps(job)
        for word in ("bazel", "setup-bazel", "cache"):
            self.assertNotIn(word, text)
        image = (ROOT / "tools/vps-bootstrap/host-bundle/bundle_image.py").read_text()
        self.assertIn('for key in ("name", "digest", "image")', image)
        caller = self.jobs["vps-host"]
        self.assertEqual(caller["needs"], ["gate", "vps-bootstrap-bundle", "vps-bundle-publish"])
        for clause in (
            "!cancelled()",
            "needs.gate.result == 'success'",
            "needs.vps-bundle-publish.result == 'success'",
            "needs.vps-bundle-publish.outputs.image != ''",
            "github.ref == 'refs/heads/main'",
        ):
            self.assertIn(clause, caller["if"])

    def test_service_binding_predecessors_still_release_first(self):
        """Every Worker release unit's job, generated or hand-kept, waits for the units its Workers bind
        (tools/service-catalog/ci_jobs.py): a callee's new entrypoint (Storage's BackupObjects allowlist, say) is live
        before its caller releases, and Home releases after every app it binds."""
        sys.path.insert(0, str(ROOT / "tools" / "service-catalog"))
        import catalog
        import ci_jobs

        loaded = catalog.load_catalog(ROOT)
        derived = ci_jobs.predecessors(loaded)
        controlled = set(ci_jobs.controlled_units(loaded))
        deploy = workflow_data(ROOT / ".github/workflows/deploy.yml")["jobs"]
        self.assertEqual(set(derived["ui"]), set())
        self.assertEqual(set(derived["storage"]), {"ui"})
        self.assertIn("storage", derived["todofy"])
        self.assertIn("personal-mcp", derived["dashboard"])
        for unit, predecessors in derived.items():
            # A controlled unit (Deploy's) waits for the controlled units it binds; the ones CI releases finished
            # before the CI run that Deploy follows turned green.
            if unit in controlled:
                job, predecessors = deploy[f"{unit}-deploy"], [other for other in predecessors if other in controlled]
                self.assertNotIn(f"{unit}-deploy", self.jobs)
            else:
                job = self.jobs[f"{unit}-deploy"]
                self.assertFalse(set(predecessors) & controlled, unit)
            with self.subTest(unit=unit):
                self.assertLessEqual({f"{other}-deploy" for other in predecessors}, set(job["needs"]))
                self.assertIn("!cancelled()", job["if"])
                # !cancelled() alone would release after a failed predecessor.
                for other in predecessors:
                    self.assertIn(f"needs.{other}-deploy.result == 'success'", job["if"])

    def test_a_changed_shared_recipe_reaches_no_worker_before_its_preflights_pass(self):
        """releases.py selects a changed shared recipe's canary, named by its BUILD tag, and lists its other users for a
        check_only preflight. CI releases no Worker: the check is post-gate and main-only, and a failed one fails the
        run, which Deploy (desired.py, successful runs only) never folds, so the canary and every other user wait for
        all preflights without any job reading the check."""
        canaries = sorted(
            path.parent.name for path in ROOT.glob("*/BUILD.bazel") if '"recipe-canary:worker"' in path.read_text()
        )
        self.assertEqual(canaries, ["newsletter-console"])
        check = self.jobs["worker-recipe-check"]
        self.assertEqual(check["needs"], ["changes", "gate"])
        for clause in (
            "!cancelled()",
            "needs.changes.result == 'success'",
            "needs.gate.result == 'success'",
            "github.ref == 'refs/heads/main'",
            "needs.changes.outputs.recipe_check == 'true'",
        ):
            self.assertIn(clause, check["if"])
        self.assertIn(check["with"]["check_only"], (True, "true"))
        self.assertNotIn("id-token", check["permissions"])
        releases = [
            name
            for name, job in self.jobs.items()
            if job.get("uses") == "./.github/workflows/worker-release.yml" and name != "worker-recipe-check"
        ]
        self.assertEqual(releases, [])
        deploy = workflow_data(ROOT / ".github/workflows/deploy.yml")["jobs"]
        for name, job in [*self.jobs.items(), *deploy.items()]:
            if name != "worker-recipe-check":
                with self.subTest(job=name):
                    self.assertNotIn("worker-recipe-check", str(job.get("needs", "")) + str(job.get("if", "")))
        self.assertIn("&status=success", (ROOT / "tools/deploy-state/desired.py").read_text())

    def test_a_vps_rollout_never_resumes_and_ci_publishes_every_selected_image(self):
        """CI has no resume input: it publishes each selected image on main, and Deploy rolls the recorded digests out
        as new releases (the daemon itself continues a held one), so every caller of deploy-vps passes resume false."""
        self.assertNotIn("resume_vps_release", str(self.workflow["on"]))
        for name in ("newsletter-deploy", "platform-image", "codex-gateway-image", "kv-store-image"):
            with self.subTest(job=name):
                self.assertNotIn("resume", self.jobs[name]["if"])
        callers = [
            (path.name, name, step["with"])
            for path in sorted((ROOT / ".github/workflows").glob("*.yml"))
            for name, job in workflow_data(path).get("jobs", {}).items()
            for step in job.get("steps", [])
            if step.get("uses") == "./.github/actions/deploy-vps"
        ]
        self.assertEqual(
            {(workflow, name) for workflow, name, _ in callers},
            {
                ("deploy.yml", "platform-deploy"),
                ("deploy.yml", "codex-gateway-deploy"),
                ("deploy.yml", "kv-store-deploy"),
            },
        )
        for _workflow, name, given in callers:
            with self.subTest(caller=name):
                self.assertEqual(given["resume-release"], "false")
        source = (ROOT / ".github/actions/deploy-vps/action.yml").read_text()
        self.assertIn("args+=(--gateway-only)", source)
        self.assertIn("args+=(--kv-store-only)", source)
        # Every new release names the deployed source it replaces.
        self.assertEqual(source.count("--expect-current)"), 3)
        self.assertNotIn("--resume --expect-current", source)

    def test_artifact_producers_have_no_production_permissions(self):
        for name in ("changes", "checks", "artifacts", "gate"):
            with self.subTest(job=name):
                job = self.jobs[name]
                self.assertNotIn("environment", job)
                self.assertNotIn("secrets.", str(job))
                self.assertNotIn("packages", job.get("permissions", {}))
                # Changes reads the private release records for the private lane's pending comparison; no producer
                # writes deployments.
                if name == "changes":
                    self.assertEqual(job["permissions"]["deployments"], "read")
                else:
                    self.assertNotIn("deployments", job.get("permissions", {}))


# The condition that decided CI's Home marker around the private release, exactly as it read on main while CI's own
# private release was still kept behind the PRIVATE_LANE switch (the private lane mode `new`). With the old path
# removed, the current condition must decide every row as this one did in that mode. Home itself is released by Deploy
# (deploy.yml) since the controller took the Workers over.
BEFORE_SINGLE_PATH = {
    "home-lane-marker": """
      ${{ needs.changes.result == 'success'
      && github.repository == 'ziyixi/todofy'
      && github.ref == 'refs/heads/main'
      && needs.changes.outputs.private_lane == 'new'
      && needs.changes.outputs.dashboard_deploy == 'true'
      && needs.changes.outputs.private_pending == 'true'
      && github.event_name == 'push' }}""",
}
# What Home's deploy needed then, beyond what Deploy's Home release needs now: Private Bazel's plan and CI's own
# private release.
BEFORE_SINGLE_PATH_NEEDS = ("private", "private-deploy")

# What each CI event sets: event name, ref, inputs.app and inputs.resume_vps_release (a push has no inputs).
CI_EVENTS = {
    "push": ("push", "refs/heads/main", None, None),
    "all": ("workflow_dispatch", "refs/heads/main", "all", False),
    "app": ("workflow_dispatch", "refs/heads/main", "dashboard", False),
    "branch": ("push", "refs/heads/feature", None, None),
    "resume": ("workflow_dispatch", "refs/heads/main", "all", True),
    "branch-all": ("workflow_dispatch", "refs/heads/feature", "all", False),
}

# event (push and `all`/`dashboard` dispatches on main, a branch push), private_pending, dashboard_deploy,
# release_required | whether `Defer Home to the private lane` runs. The Private lane is the only path that releases the
# private application, so the private plan decides nothing here. The lane follows CI push runs only, so a dispatch
# defers no Home deploy (Changes computes private_pending only for a push; a dispatch row's value stands for a stale or
# forged output and changes nothing).
HOME_TABLE = """
push   true  true  true  | 1
push   true  true  false | 1
push   true  false true  | 0
push   true  false false | 0
push   false true  true  | 0
push   false true  false | 0
push   false false true  | 0
push   false false false | 0
all    true  true  true  | 0
all    true  true  false | 0
all    true  false true  | 0
all    true  false false | 0
all    false true  true  | 0
all    false true  false | 0
all    false false true  | 0
all    false false false | 0
app    true  true  true  | 0
app    true  true  false | 0
app    true  false true  | 0
app    true  false false | 0
app    false true  true  | 0
app    false true  false | 0
app    false false true  | 0
app    false false false | 0
branch true  true  true  | 0
branch true  true  false | 0
branch true  false true  | 0
branch true  false false | 0
branch false true  true  | 0
branch false true  false | 0
branch false false true  | 0
branch false false false | 0
"""
HOME_JOBS = ("home-lane-marker",)
# The jobs and outputs of CI's own private release, removed when the Private lane became the only path.
REMOVED_JOBS = ("private-deploy", "private-home-artifact", "private-lane-marker")
REMOVED_TEXT = (
    "vars.PRIVATE_LANE",
    "private_lane",
    "PRIVATE_LANE_MODE",
    "HAS_PRIVATE_HOME_ARTIFACT",
    "private-home-artifact",
    "Build Home artifact for private publication",
    "Private release in the private lane",
    "PRIVATE_LANE_RELEASE",
    "release_required",
)


class PrivateLaneOnly(unittest.TestCase):
    """The Private lane is the only path that releases the private application: CI releases nothing private itself
    and no Home; Deploy releases Home unless the pinned private source is not released yet, which CI's marker hands to
    the lane. Conditions are evaluated with
    workflow_sources (GitHub's semantics, implied success() included, over the whole needs chain), strictly: every
    context value a condition reads is set."""

    def setUp(self):
        self.workflow = workflow_data(ROOT / ".github/workflows/ci.yml")
        self.jobs = self.workflow["jobs"]

    def context(self, event, pending, dashboard, release, **changes):
        """A main run (or branch push) with every producer and deploy before Home succeeded or skipped, a pinned
        private commit, and the given Changes outputs and private plan."""
        name, ref, app, resume = CI_EVENTS[event]
        value = {
            "github.repository": "ziyixi/todofy",
            "github.event_name": name,
            "github.ref": ref,
            "inputs.app": app,
            "inputs.resume_vps_release": resume,
            "vars.VPS_DEPLOY_ENABLED": "true",
        }
        value.update({f"needs.{job}.result": "skipped" for job in self.jobs})
        value.update({f"needs.changes.outputs.{output}": "false" for output in self.jobs["changes"]["outputs"]})
        value.update(
            {
                "needs.changes.result": "success",
                "needs.gate.result": "success",
                "needs.private.result": "success",
                "needs.changes.outputs.private_sha": "a" * 40,
                "needs.changes.outputs.private_pending": pending,
                "needs.changes.outputs.dashboard_deploy": dashboard,
                "needs.private.outputs.release_required": release,
            }
        )
        value.update(changes)
        return value

    def decide(self, context, *, cancelled=False, before=False):
        """Whether the Home marker runs; with `before`, as its condition decided in the private lane mode `new`, when
        CI's own private release was skipped."""
        jobs = self.jobs
        if before:
            context = {**context, "needs.changes.outputs.private_lane": "new", "needs.private-deploy.result": "skipped"}
            jobs = {**jobs, "private-deploy": {"needs": ["changes", "gate", "private"]}}
        decision = {}
        for name in HOME_JOBS:
            job = self.jobs[name]
            if before:
                job = {**job, "if": BEFORE_SINGLE_PATH[name]}
            decision[name] = job_condition(job, context, cancelled=cancelled, strict=True, jobs=jobs)
        return decision

    def test_home_runs_here_or_is_deferred_to_the_lane_for_every_event_and_plan(self):
        rows = [line.split() for line in HOME_TABLE.strip().splitlines()]
        self.assertEqual(len(rows), 32)
        self.assertEqual(len({tuple(row[:4]) for row in rows}), 32)
        for event, pending, dashboard, release, bar, *expected in rows:
            self.assertEqual(bar, "|")
            with self.subTest(event=event, pending=pending, dashboard_deploy=dashboard, release_required=release):
                decision = self.decide(self.context(event, pending, dashboard, release))
                self.assertEqual([decision[name] for name in HOME_JOBS], [value == "1" for value in expected])

    def test_home_redeploys_here_when_the_pinned_private_source_is_already_released(self):
        # The #200 shape: Home and a private release input changed while the gitlink did not, so the released
        # private source is the pinned one: no marker, and Deploy releases Home before the lane's private release.
        self.assertEqual(self.decide(self.context("push", "false", "true", "true")), {"home-lane-marker": False})
        # Pinned but not released: Home waits for the lane, and the marker says so.
        self.assertEqual(self.decide(self.context("push", "true", "true", "true")), {"home-lane-marker": True})
        # A private release input alone marks nothing: the lane compares Home's private inputs.
        for event in ("push", "all"):
            with self.subTest(event=event):
                self.assertEqual(
                    self.decide(self.context(event, "false", "false", "true")), {"home-lane-marker": False}
                )
        home = workflow_data(ROOT / ".github/workflows/deploy.yml")["jobs"]["dashboard-deploy"]
        self.assertIn("needs.record.outputs.dashboard_private_pending == 'false'", home["if"])

    def test_every_row_decides_as_the_new_mode_conditions_did(self):
        """Removing the old path changed nothing the new mode decided: every combination of event, pending output,
        plan, pinned commit, upstream failure, cancellation and repository decides as it did with PRIVATE_LANE new."""
        upstream = {
            "ok": {},
            "changes": {"needs.changes.result": "failure"},
            "gate": {"needs.gate.result": "failure"},
            "deploy": {"needs.todofy-deploy.result": "failure", "needs.changes.outputs.todofy_deploy": "true"},
            "recipe": {"needs.worker-recipe-check.result": "failure", "needs.changes.outputs.recipe_check": "true"},
            "private": {"needs.private.result": "failure"},
            "fork": {"github.repository": "someone/todofy"},
        }
        rows = 0
        for event in CI_EVENTS:
            for pending in ("", "true", "false"):
                for dashboard in ("true", "false", ""):
                    for release in ("true", "false", ""):
                        for private_sha in ("a" * 40, ""):
                            for failure, changes in upstream.items():
                                for cancelled in (False, True):
                                    context = self.context(
                                        event,
                                        pending,
                                        dashboard,
                                        release,
                                        **{"needs.changes.outputs.private_sha": private_sha, **changes},
                                    )
                                    with self.subTest(
                                        event=event,
                                        pending=pending,
                                        dashboard=dashboard,
                                        release=release,
                                        private_sha=bool(private_sha),
                                        upstream=failure,
                                        cancelled=cancelled,
                                    ):
                                        self.assertEqual(
                                            self.decide(context, cancelled=cancelled),
                                            self.decide(context, cancelled=cancelled, before=True),
                                        )
                                    rows += 1
        self.assertEqual(rows, 6 * 3 * 3 * 3 * 2 * 7 * 2)

    def test_ci_releases_nothing_private_and_reads_no_switch(self):
        for name in REMOVED_JOBS:
            with self.subTest(job=name):
                self.assertNotIn(name, self.jobs)
        source = (ROOT / ".github/workflows/ci.yml").read_text()
        for text in REMOVED_TEXT:
            with self.subTest(text=text):
                self.assertNotIn(text, source)
        self.assertNotIn("private_lane", self.jobs["changes"]["outputs"])
        self.assertFalse(any(step.get("id") == "lane" for step in self.jobs["changes"]["steps"]))
        self.assertEqual(
            set(self.jobs["gate"]["needs"]),
            {"changes", "checks", "artifacts", "private-prep", "private", "private-order"},
        )
        self.assertEqual(
            set(self.jobs["gate"]["steps"][0]["env"]),
            {
                "CHANGES",
                "CHECKS",
                "ARTIFACTS",
                "HAS_CHECKS",
                "HAS_ARTIFACTS",
                "PRIVATE_PREP",
                "PRIVATE",
                "HAS_PRIVATE",
                "PRIVATE_ORDER",
                "HAS_PRIVATE_ORDER",
                "REUSE_SCOPE",
                "REUSE_RUN",
            },
        )
        self.assertNotIn("dashboard-deploy", self.jobs)
        dashboard = workflow_data(ROOT / ".github/workflows/deploy.yml")["jobs"]["dashboard-deploy"]
        for name in BEFORE_SINGLE_PATH_NEEDS:
            self.assertNotIn(name, dashboard["needs"])
            self.assertNotIn(f"needs.{name}.", dashboard["if"])
        # CI calls no private release: Deploy's Observer workload access and tunnel secret sync are the cluster-only
        # ones.
        self.assertEqual(
            [name for name, job in self.jobs.items() if job.get("uses") == "./.github/workflows/private-release.yml"],
            [],
        )

    def test_the_pending_comparison_runs_for_main_pushes_and_fails_closed(self):
        changes = self.jobs["changes"]
        step = next(step for step in changes["steps"] if step.get("id") == "pending")
        self.assertEqual(changes["outputs"]["private_pending"], "${{ steps.pending.outputs.pending }}")
        self.assertNotIn("if", changes)
        self.assertEqual(step["name"], "Compare the pinned and released private sources")
        self.assertEqual(
            step["env"], {"GH_TOKEN": "${{ github.token }}", "PRIVATE_SHA": "${{ steps.private.outputs.sha }}"}
        )
        names = [entry.get("id") for entry in changes["steps"]]
        self.assertLess(names.index("private"), names.index("pending"))
        for event, (name, ref, app, resume) in CI_EVENTS.items():
            context = {
                "github.ref": ref,
                "github.event_name": name,
                "inputs.app": app,
                "inputs.resume_vps_release": resume,
            }
            with self.subTest(event=event):
                self.assertIs(job_condition({"if": step["if"]}, context, strict=True), event == "push")
        sha, gitlink = "b" * 40, "c" * 40
        for answer, status, pending in (
            ("pending=false", 0, "false"),
            ("pending=true", 0, "true"),
            ("pending=false", 1, "true"),
            ("", 0, "true"),
            ("::error::X", 1, "true"),
            ("pending=false\npending=true", 0, "true"),
            ("pending=FALSE", 0, "true"),
        ):
            with self.subTest(answer=answer, status=status), tempfile.TemporaryDirectory() as temporary:
                stub = Path(temporary) / "bin" / "python3"
                stub.parent.mkdir()
                record = Path(temporary) / "arguments"
                stub.write_text(
                    '#!/bin/sh\nfor argument in "$@"; do printf \'%s\\n\' "$argument"; done > "$RECORD"\n'
                    f"printf '%s\\n' '{answer}'\nexit {status}\n"
                )
                stub.chmod(0o755)
                output = Path(temporary) / "output"
                output.write_text("")
                result = subprocess.run(
                    ["bash", "-e", "-c", step["run"]],
                    cwd=temporary,
                    capture_output=True,
                    text=True,
                    check=False,
                    env={
                        "PATH": f"{stub.parent}{os.pathsep}{os.environ['PATH']}",
                        "RECORD": str(record),
                        "GITHUB_OUTPUT": str(output),
                        "GITHUB_SHA": sha,
                        "PRIVATE_SHA": gitlink,
                    },
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(
                    record.read_text().splitlines(),
                    [".github/scripts/private_source.py", "pending", "--source-sha", sha, "--gitlink", gitlink],
                )
                self.assertEqual(output.read_text(), f"pending={pending}\n")
                self.assertEqual(result.stdout, f"PRIVATE_LANE_PENDING pending={pending}\n")

    def test_the_home_marker_only_prints_and_holds_nothing(self):
        job = self.jobs["home-lane-marker"]
        self.assertEqual(set(job), {"name", "needs", "if", "runs-on", "timeout-minutes", "permissions", "steps"})
        self.assertEqual(
            (job["name"], job["needs"], job["permissions"]), ("Defer Home to the private lane", ["changes"], {})
        )
        self.assertEqual(
            job["steps"],
            [{"name": "Leave Home's deploy to the private lane", "run": 'echo "PRIVATE_LANE_HOME deferred=true"'}],
        )
        self.assertIn("github.repository == 'ziyixi/todofy'", job["if"])
        # Nothing waits on the marker: the lane reads it from the run's jobs, by this exact name.
        self.assertFalse(any("home-lane-marker" in (other.get("needs") or []) for other in self.jobs.values()))
        self.assertEqual(job["name"], private_lane.HOME_MARKER)


if __name__ == "__main__":
    unittest.main()
