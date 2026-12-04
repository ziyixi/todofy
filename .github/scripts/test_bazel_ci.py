"""The native graph selects work; the original production locks and ordering still gate writes."""

import hashlib
from graphlib import TopologicalSorter
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

from workflow_sources import workflow_data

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
        scripts = "\n".join(
            step.get("run", "") for step in self.jobs["changes"]["steps"]
        )
        self.assertIn("tools/bazel/ci/plan.py", scripts)
        self.assertIn('--base "$BASE"', scripts)
        self.assertIn("--release-input-query", scripts)
        self.assertNotIn("ci_changes.py", scripts)
        self.assertFalse(any(name.endswith("-checks") for name in self.jobs))

    def test_plan_artifact_is_named_by_the_checked_out_code_tree(self):
        changes = self.jobs["changes"]
        self.assertEqual(changes["name"], "Changes")
        self.assertEqual(
            changes["outputs"]["tree"], "${{ steps.tree.outputs.tree }}"
        )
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
        download = [
            step
            for step in checks["steps"]
            if "download-artifact" in step.get("uses", "")
        ]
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
                "private-home-artifact",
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
                        "PRIVATE_HOME_ARTIFACT": "success",
                        "HAS_PRIVATE_HOME_ARTIFACT": "true",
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
                    "PRIVATE_HOME_ARTIFACT": "skipped",
                    "HAS_PRIVATE_HOME_ARTIFACT": "false",
                },
                check=False,
            ).returncode,
            0,
        )
        for status in ("failure", "cancelled", "skipped"):
            with self.subTest(private_home_artifact=status):
                result = subprocess.run(
                    ["bash", "-e", "-c", script],
                    env={
                        **os.environ,
                        "CHANGES": "success",
                        "PRIVATE_PREP": "success",
                        "CHECKS": "success",
                        "ARTIFACTS": "success",
                        "HAS_CHECKS": "true",
                        "HAS_ARTIFACTS": "true",
                        "PRIVATE": "success",
                        "HAS_PRIVATE": "true",
                        "PRIVATE_HOME_ARTIFACT": status,
                        "HAS_PRIVATE_HOME_ARTIFACT": "true",
                    },
                    check=False,
                )
                self.assertNotEqual(result.returncode, 0)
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
                    "PRIVATE_HOME_ARTIFACT": "skipped",
                    "HAS_PRIVATE_HOME_ARTIFACT": "false",
                },
                check=False,
            ).returncode,
            0,
        )

    def test_reuse_mode_reaches_only_the_two_baseline_steps(self):
        """CI_REUSE_MODE (unset means sha) reaches `releases.py baseline` in Changes and private-prep and nothing
        else. Only Changes records the shadow decision in sha mode (--shadow); private-prep looks it up only in tree
        mode. The decision's reuse_* outputs are emitted but not read yet, so the gate and every job are unchanged."""
        commands = {
            "changes": "python3 tools/bazel/ci/releases.py baseline --shadow",
            "private-prep": "python3 tools/bazel/ci/releases.py baseline",
        }
        baselines = {}
        for job_name, job in self.jobs.items():
            for step in job.get("steps", []):
                environment = step.get("env", {})
                if "CI_REUSE_MODE" in environment:
                    baselines[job_name] = step
                    self.assertEqual(
                        environment["CI_REUSE_MODE"], "${{ vars.CI_REUSE_MODE }}"
                    )
                    self.assertEqual(step["id"], "baseline")
                    self.assertEqual(step["run"].strip(), commands.get(job_name))
                    self.assertEqual(
                        environment,
                        {
                            "GH_TOKEN": "${{ github.token }}",
                            "CI_REUSE_MODE": "${{ vars.CI_REUSE_MODE }}",
                        },
                    )
                    self.assertNotIn("if", step)
                    self.assertNotIn("continue-on-error", step)
            self.assertNotIn("CI_REUSE_MODE", job.get("env", {}), job_name)
        self.assertEqual(set(baselines), {"changes", "private-prep"})
        self.assertNotIn("CI_REUSE_MODE", self.workflow.get("env", {}))
        for job_name in ("changes", "private-prep"):
            self.assertEqual(
                self.jobs[job_name]["permissions"], {"contents": "read", "actions": "read"}
            )
        text = (ROOT / ".github/workflows/ci.yml").read_text()
        self.assertEqual(text.count("vars.CI_REUSE_MODE"), 2)
        self.assertEqual(text.count("releases.py baseline --shadow"), 1)
        self.assertNotIn("reuse_scope", text)
        self.assertNotIn("reuse_run_", text)
        self.assertNotIn("REUSE", str(self.jobs["gate"]))
        self.assertEqual(
            set(self.jobs["gate"]["needs"]),
            {"changes", "private-prep", "checks", "artifacts", "private", "private-home-artifact"},
        )
        self.assertEqual(self.jobs["gate"]["name"], "CI gate")
        self.assertEqual(self.jobs["gate"]["if"], "always()")

    def test_private_sources_are_pinned_and_share_main_bazel_caches(self):
        caller = self.jobs["private"]
        self.assertIn("github.repository == 'ziyixi/todofy'", caller["if"])
        self.assertEqual(
            caller["with"]["revision"], "${{ needs.private-prep.outputs.private_sha }}"
        )
        self.assertEqual(caller["with"]["base"], "${{ needs.private-prep.outputs.base }}")
        self.assertEqual(
            caller["secrets"],
            {"private_ssh_key": "${{ secrets.TODOFY_PRIVATE_SSH_KEY }}"},
        )
        workflow = workflow_data(ROOT / ".github/workflows/private-check.yml")
        self.assertEqual(set(workflow["on"]), {"workflow_call"})
        self.assertEqual(workflow["permissions"], {"contents": "read"})
        for job_name in ("plan", "shards", "check"):
            self.assertNotIn("environment", workflow["jobs"][job_name])
        plan_steps = workflow["jobs"]["plan"]["steps"]
        plan_checkout = next(
            step for step in plan_steps if step.get("with", {}).get("path") == "private"
        )
        self.assertEqual(plan_checkout["uses"], "./.github/actions/private-checkout")
        self.assertEqual(
            plan_checkout["with"],
            {
                "revision": "${{ inputs.revision }}",
                "path": "private",
                "ssh-key": "${{ secrets.private_ssh_key }}",
                "history": "ancestry",
            },
        )
        self.assertEqual(plan_steps[0]["with"]["fetch-depth"], "0")
        shard_steps = workflow["jobs"]["shards"]["steps"]
        shard_checkout = next(
            step for step in shard_steps if step.get("with", {}).get("path") == "private"
        )
        self.assertEqual(shard_checkout["uses"], "./.github/actions/private-checkout")
        self.assertEqual(
            shard_checkout["with"],
            {
                "revision": "${{ inputs.revision }}",
                "path": "private",
                "ssh-key": "${{ secrets.private_ssh_key }}",
                "history": "commit",
            },
        )
        for job_name in ("plan", "shards"):
            steps = workflow["jobs"][job_name]["steps"]
            cache_actions = [
                step["uses"].split("@")[0]
                for step in steps
                if "cache" in step.get("uses", "")
            ]
            self.assertEqual(
                cache_actions,
                ["actions/cache/restore", "actions/cache/restore", "actions/cache/save"],
            )

    # A stand-in for Bazel. It records its arguments and, like a real run, prints label-bearing progress, INFO,
    # WARNING and PASSED lines even when everything passes; asked to fail a command, it adds a FAIL block with the
    # test's log. Given --build_event_json_file, it writes a test summary per selected label. Asked to hang, it
    # prints a first attempt's TIMEOUT block and records that attempt, then waits until it is interrupted (or, when
    # it is stubborn, until it is killed).
    STUB_BAZEL = """
import json, os, signal, sys, time
args = sys.argv[1:]
temporary = os.environ["RUNNER_TEMP"]
with open(os.path.join(temporary, "bazel-args"), "a") as log:
    log.write(json.dumps(args) + "\\n")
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
for label in canonical:
    print(f"[1 / 4] Testing {label}; 0s linux-sandbox")
    print(f"INFO: From Testing {label}:", file=sys.stderr)
    print(f"WARNING: {label}: synthetic warning", file=sys.stderr)
    print(f"{label}  PASSED in 0.1s")
if failing:
    print(f"FAIL: {canonical[0]} (see /synthetic/testlogs/test.log)", file=sys.stderr)
    print("synthetic private test log", file=sys.stderr)
if os.environ.get("SYNTHETIC_HANG") == args[0]:
    print(f"TIMEOUT: {canonical[0]} (attempt 1 of 3, see /synthetic/testlogs/test.log)", file=sys.stderr)
    print("synthetic private test log", file=sys.stderr, flush=True)
    sys.stdout.flush()
    if events:
        with open(events, "w") as output:
            attempt = {"label": canonical[0], "run": 1, "shard": 1, "attempt": 1}
            output.write(json.dumps({"id": {"testResult": attempt}, "testResult": {"status": "TIMEOUT"}}) + "\\n")
    def interrupted(*_):
        print("Bazel caught interrupt signal; cancelling pending invocation.", file=sys.stderr, flush=True)
        sys.exit(8)
    signal.signal(signal.SIGINT, signal.SIG_IGN if os.environ.get("SYNTHETIC_STUBBORN") else interrupted)
    time.sleep(120)
    sys.exit(99)
statuses = json.loads(os.environ.get("SYNTHETIC_STATUSES", "{}"))
if events:
    with open(events, "w") as output:
        for label in canonical:
            status, attempts = statuses.get(label.rsplit(":", 1)[1], ["FAILED", 3] if failing else ["PASSED", 1])
            summary = {"overallStatus": status, "attemptCount": attempts}
            output.write(json.dumps({"id": {"testSummary": {"label": label}}, "testSummary": summary}) + "\\n")
sys.exit((1 if args[0] == "build" else 3) if failing else 0)
"""

    def private_step(self, job, name):
        workflow = workflow_data(ROOT / ".github/workflows/private-check.yml")
        return next(step["run"] for step in workflow["jobs"][job]["steps"] if step.get("name") == name)

    def run_private_step(self, script, temporary, **environment):
        """Run a private check step from the repository root with the stub Bazel and the test's own Python."""
        (temporary / "bazel-stub.py").write_text(self.STUB_BAZEL)
        for name, command in (
            ("bazel", '"$SYNTHETIC_PYTHON" "$SYNTHETIC_BAZEL" "$@"'),
            ("python3", '"$SYNTHETIC_PYTHON" "$@"'),
        ):
            tool = temporary / "bin" / name
            tool.parent.mkdir(exist_ok=True)
            tool.write_text(f"#!/bin/sh\nexec {command}\n")
            tool.chmod(0o755)
        result = subprocess.run(
            ["bash", "-e", "-c", script],
            cwd=ROOT,
            env={
                **os.environ,
                "PATH": f"{temporary / 'bin'}{os.pathsep}{os.environ['PATH']}",
                "RUNNER_TEMP": str(temporary),
                "HOME": str(temporary),
                "GITHUB_STEP_SUMMARY": str(temporary / "step-summary.md"),
                "GITHUB_ENV": str(temporary / "github-env"),
                "SYNTHETIC_PYTHON": sys.executable,
                "SYNTHETIC_BAZEL": str(temporary / "bazel-stub.py"),
                **environment,
            },
            capture_output=True,
            text=True,
            check=False,
        )
        arguments = temporary / "bazel-args"
        calls = [json.loads(line) for line in arguments.read_text().splitlines()] if arguments.exists() else []
        return result, result.stdout + result.stderr, calls

    @staticmethod
    def label_hash(label):
        return hashlib.sha256(label.encode()).hexdigest()[:10]

    def test_private_bazel_prints_private_output_only_for_failures(self):
        """A passing private build and test print counts and timings but no line of Bazel's output, which names
        private targets; a failing one prints all of it, with the exit status preserved."""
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
                self.assertEqual([call[0] for call in calls], ["build"] if failing == "build" else ["build", "test"])
                build = calls[0]
                self.assertEqual(build[:2], ["build", "@private//:private"])
                self.assertLessEqual({"--noshow_progress", "--show_result=0"}, set(build))
                if failing:
                    self.assertIn("synthetic private test log", combined, "failing output is missing")
                    self.assertIn("FAIL: ", combined, "failing output is missing")
                else:
                    self.assertNotIn("synthetic:test", combined, "a private label reached a passing log")
                    self.assertNotIn("private//", combined, "a private label reached a passing log")
                    self.assertIn("PRIVATE_BUILD_SECONDS=", combined)
                    self.assertIn("PRIVATE_TEST_SECONDS=", combined)
                    self.assertIn(
                        "PRIVATE_TEST_COUNTS targets=1 passed=1 flaky=0 failed=0 timeout=0 other=0 retried=0\n",
                        result.stdout,
                    )
                if failing != "build":
                    test = calls[1]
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
                # Neither Bazel's output nor the build event file outlives the step.
                self.assertFalse((temporary / "private-bazel.log").exists())
                self.assertFalse((temporary / "private-bep.json").exists())

    def test_private_shard_prints_counts_not_target_labels(self):
        script = self.private_step("shards", "Build and test private targets shard")
        labels = [f"@private//synthetic/shard:t{index}_test" for index in range(7)]
        for shard, failing, expected in ((1, "", 0), (1, "test", 3), (0, "build", 1)):
            with self.subTest(shard=shard, failing=failing), tempfile.TemporaryDirectory() as directory:
                temporary = Path(directory)
                (temporary / "private-targets.txt").write_text("".join(label + "\n" for label in labels))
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
                if failing:
                    self.assertIn("synthetic private test log", combined, "failing output is missing")
                    continue
                self.assertNotIn("synthetic/shard", combined, "a private label reached a passing log")
                self.assertNotIn("private//", combined, "a private label reached a passing log")
                self.assertEqual([call[0] for call in calls], ["test"])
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
        for prefix in ("quiet=", "retry=", "deadline=", 'echo "PRIVATE_DEADLINE=', "left()", "failed()"):
            definitions = [
                [line.strip() for line in script.splitlines() if line.strip().startswith(prefix)] for script in scripts
            ]
            self.assertEqual(len(definitions[0]), 1, prefix)
            self.assertEqual(definitions[0], definitions[1], prefix)
        text = (ROOT / ".github/workflows/private-check.yml").read_text()
        self.assertNotIn('cat "$RUNNER_TEMP/private', text)
        self.assertIsNone(re.search(r"\b(cat|head|tail|tee)\b[^\n]*private-(shard-)?targets\.txt", text))
        private_bazel = [
            line for line in text.splitlines() if "bazel test" in line or "bazel build @private" in line
        ]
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
        # The deadline, a minute for Bazel to stop and the earlier steps (under 7 minutes, measured) fit the job's
        # limit, so the job never cancels a step that holds captured output.
        budget = next(line.strip() for line in scripts[0].splitlines() if line.strip().startswith("deadline="))
        minutes = int(re.fullmatch(r"deadline=\$\(\(\$\(date \+%s\) \+ (\d+) \* 60\)\)", budget).group(1))
        workflow = workflow_data(ROOT / ".github/workflows/private-check.yml")
        for job in ("plan", "shards"):
            self.assertLessEqual(minutes + 1 + 7, int(workflow["jobs"][job]["timeout-minutes"]), job)

    @staticmethod
    def with_short_deadline(script):
        """The step with its deadline one second after it starts and Bazel killed one second after the interrupt."""
        for old, new in (("+ 26 * 60))", "+ 1))"), ("--kill-after=60 ", "--kill-after=1 ")):
            if old not in script:
                raise AssertionError(f"the step has no {old!r}")
            script = script.replace(old, new)
        return script

    def test_private_bazel_stops_at_the_deadline_and_still_prints_the_failure(self):
        """A private test that hangs through its retries would outlast the job's limit, whose cancellation prints
        nothing of the captured output. At the step's deadline Bazel is interrupted (and killed if it ignores the
        interrupt), and the step prints the captured output, a fixed deadline code and the summary, then fails."""
        labels = [f"@private//synthetic/hang:t{index}_test" for index in range(4)]
        single, second_of_two = "Build and test private targets", {"SHARD_INDEX": "1", "SHARD_COUNT": "2"}
        cases = (
            # job, step, shard environment, hanging command, ignores the interrupt, Bazel calls, exit status
            ("plan", single, {}, "test", False, ["build", "test"], 124),
            ("plan", single, {}, "build", False, ["build"], 124),
            ("shards", single + " shard", second_of_two, "test", True, ["test"], 137),
        )
        for job, name, shard, hanging, stubborn, commands, expected in cases:
            with self.subTest(job=job, hanging=hanging), tempfile.TemporaryDirectory() as directory:
                temporary = Path(directory)
                (temporary / "private-targets.txt").write_text("".join(label + "\n" for label in labels))
                started = time.monotonic()
                result, combined, calls = self.run_private_step(
                    self.with_short_deadline(self.private_step(job, name)),
                    temporary,
                    BUILD_REQUIRED="true",
                    SYNTHETIC_HANG=hanging,
                    SYNTHETIC_STUBBORN="1" if stubborn else "",
                    **shard,
                )
                self.assertLess(time.monotonic() - started, 60, "the step waited for the hanging command")
                self.assertEqual(result.returncode, expected, "exit status")
                self.assertIn("synthetic private test log", combined, "the captured output is missing")
                self.assertIn("TIMEOUT: ", combined, "the captured output is missing")
                self.assertIn("::error::PRIVATE_DEADLINE_REACHED\n", result.stdout)
                self.assertRegex((temporary / "github-env").read_text(), r"\APRIVATE_DEADLINE=\d+\n\Z")
                self.assertEqual([call[0] for call in calls], commands)
                if hanging == "test":
                    selected = labels[1::2] if shard else labels
                    first = selected[0].replace("@private//", "private//")
                    self.assertIn(
                        f"PRIVATE_TEST_COUNTS targets={len(selected)} passed=0 flaky=0 failed=0 timeout=0 "
                        f"other={len(selected)} retried=0\n",
                        result.stdout,
                    )
                    self.assertIn(f"PRIVATE_TEST_NO_STATUS {self.label_hash(first)} attempts=1\n", result.stdout)
                    self.assertRegex(result.stdout, r"PRIVATE_(SHARD_1_)?TEST_SECONDS=\d+\n")
                else:
                    self.assertNotIn("PRIVATE_TEST_COUNTS", result.stdout)
                self.assertFalse((temporary / "private-bazel.log").exists())
                self.assertFalse((temporary / "private-bep.json").exists())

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

    def test_private_check_gates_the_compiled_ops_policy_without_keeping_it(self):
        """The pinned private revision's compiled ops policy is checked with Home's parser and registry before the
        private targets run, from runner-local files that never outlive the step, and skipped for a revision without it."""
        steps = workflow_data(ROOT / ".github/workflows/private-check.yml")["jobs"]["plan"]["steps"]
        names = [step.get("name") for step in steps]
        step = next(step for step in steps if step.get("name") == "Check the compiled ops policy with Home's parser and registry")
        self.assertEqual(step["if"], "${{ !inputs.verified }}")
        self.assertLess(names.index("Verify the parent submodule revision"), steps.index(step))
        self.assertLess(next(index for index, entry in enumerate(steps) if entry.get("uses") == "./.github/actions/setup-bazel"), steps.index(step))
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
                    env={**os.environ, "PATH": f"{tools}{os.pathsep}{os.environ['PATH']}", "RUNNER_TEMP": str(temporary), "HOME": str(temporary)},
                    capture_output=True,
                    text=True,
                    check=False,
                )
                self.assertEqual(result.returncode == 0, failing == "", result.stderr)
                logged = calls.read_text().splitlines() if calls.exists() else []
                self.assertEqual([line.split()[0] for line in logged], ["python3", "python3", "bazel", "node"] if present else [])
                if present:
                    self.assertIn("private_catalog.py generate --source-root .", logged[0])
                    self.assertIn("private/ops/generate.py generate --output", logged[1])
                    self.assertIn("//dashboard:ops_policy_cli", logged[2])
                    self.assertIn("ops-policy.mjs --check", logged[3])
                self.assertEqual(list(temporary.glob("gate-*.json")), [])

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
            step = next(
                s for s in job["steps"] if s.get("name") == "Run the pinned rollback drill"
            )
            self.assertEqual(step["env"], {"GH_TOKEN": "${{ github.token }}"})
            self.assertIn('python3 private/ci/rollback_drill.py > "$log" 2>&1 || status=$?\n', step["run"])

    def test_rollback_drill_prints_only_workflow_commands_when_it_passes(self):
        """The drill's Bazel output names a private target on every run: a passing drill shows only its fixed-code
        workflow commands, a failing one shows everything, and the exit status and cleanup hold either way."""
        scripts = {self.private_step(job, "Run the pinned rollback drill") for job in ("plan", "shards")}
        self.assertEqual(len(scripts), 1)
        script = scripts.pop()
        drill = (
            "import os, signal, sys, time\n"
            'assert sys.argv[1:] == ["private/ci/rollback_drill.py"]\n'
            'print("INFO: Running command line: bazel-bin/external/+local_repository+private/synthetic/drill")\n'
            'print("Target @@+local_repository+private//synthetic:drill up-to-date", file=sys.stderr)\n'
            'print("::notice::@@+local_repository+private//synthetic:drill", flush=True)\n'
            'status = os.environ["SYNTHETIC_STATUS"]\n'
            'if status == "hang":\n'
            "    signal.signal(signal.SIGINT, lambda *_: sys.exit(130))\n"
            "    time.sleep(120)\n"
            'print("::notice::SYNTHETIC_DRILL_PASSED" if status == "0" else "::error::SYNTHETIC_DRILL_FAILED")\n'
            "sys.exit(int(status))\n"
        )
        for status, expected in (("0", 0), ("1", 1), ("hang", 124)):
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
                if status == "hang":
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
                if status == "hang":
                    self.assertIn("synthetic:drill up-to-date", combined, "the captured output is missing")
                    self.assertIn("::error::PRIVATE_DEADLINE_REACHED\n", result.stdout)
                elif status == "1":
                    self.assertIn("synthetic:drill up-to-date", combined, "failing output is missing")
                    self.assertIn("::error::SYNTHETIC_DRILL_FAILED", combined)
                    self.assertNotIn("PRIVATE_DEADLINE_REACHED", combined)
                else:
                    self.assertEqual(combined, "::notice::SYNTHETIC_DRILL_PASSED\n", "a passing drill printed more")
                self.assertFalse((temporary / "rollback-drill.log").exists())

    def test_public_planning_skips_private_submodule_initialization(self):
        step = next(
            step for step in self.jobs["changes"]["steps"] if step.get("id") == "plan"
        )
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
        self.assertEqual(
            names.index(step["name"]), names.index("Select the cumulative comparison base") + 1
        )
        self.assertEqual(
            step["if"], "github.event_name == 'push' && github.ref != 'refs/heads/main'"
        )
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
        self.assertEqual(changes["permissions"], {"contents": "read", "actions": "read"})
        self.assertEqual(changes["steps"][0]["with"]["fetch-depth"], "0")
        self.assertEqual(
            set(self.jobs["gate"]["needs"]),
            {
                "changes",
                "private-prep",
                "checks",
                "artifacts",
                "private",
                "private-home-artifact",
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
            name: [
                step
                for step in job.get("steps", [])
                if "actions/cache" in step.get("uses", "")
            ]
            for name, job in jobs.items()
        }

    def test_only_main_pushes_save_bazel_caches(self):
        steps = self.cache_steps()
        saves = {}
        for job, cached in steps.items():
            restores = {
                step.get("id"): step for step in cached if "/restore@" in step["uses"]
            }
            for step in cached:
                with self.subTest(job=job, step=step["with"]["path"]):
                    action = step["uses"].split("@")[0]
                    self.assertIn(
                        action, {"actions/cache/restore", "actions/cache/save"}
                    )
                    if action == "actions/cache/save":
                        source = re.fullmatch(
                            r"\$\{\{ steps\.([a-z-]+)\.outputs\.cache-primary-key \}\}",
                            step["with"]["key"],
                        )[1]
                        self.assertEqual(
                            step["with"]["path"], restores[source]["with"]["path"]
                        )
                        expected_if = (
                            "github.event_name == 'push' && github.ref == 'refs/heads/main' && "
                            + (
                                f"steps.{source}.outcome == 'success' && "
                                if job == "private-plan"
                                else ""
                            )
                            + f"steps.{source}.outputs.cache-hit != 'true'"
                        )
                        self.assertEqual(step["if"], expected_if)
                        saves.setdefault(job, []).append(step["with"]["path"])
        self.assertEqual(
            saves,
            {
                "changes": ["~/.cache/personal-cloud-bazel/repository"],
                "checks": ["~/.cache/personal-cloud-bazel/actions"],
                "private-plan": ["~/.cache/personal-cloud-bazel/actions"],
                "private-shards": ["~/.cache/personal-cloud-bazel/actions"],
            },
        )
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

        def render(template, *, sha, family="", shard="0", files=dependencies, runner="Linux", week="2026-W48"):
            values = {
                "runner.os": runner,
                "github.sha": sha,
                "matrix.cache": family,
                "matrix.shard": shard,
                "steps.cache-bucket.outputs.week": week,
            }

            def expression(match):
                value = match[1].strip()
                if value.startswith("hashFiles("):
                    names = sorted(re.findall(r"'([^']+)'", value))
                    return hashlib.sha256(
                        b"".join(files[name] for name in names)
                    ).hexdigest()
                return values[value]

            return re.sub(r"\$\{\{(.*?)\}\}", expression, template)

        def first_match(
            consumer, published, *, family="", files=dependencies, runner="Linux", week="2026-W48"
        ):
            requested = [consumer["key"], *consumer["restore-keys"].splitlines()]
            return next(
                (
                    index
                    for index, key in enumerate(requested)
                    if published.startswith(
                        render(
                            key, sha="next", family=family, files=files, runner=runner, week=week
                        )
                    )
                ),
                None,
            )

        def restore(job, path):
            return next(
                step["with"]
                for step in steps[job]
                if "/restore@" in step["uses"] and step["with"]["path"] == path
            )

        repository = "~/.cache/personal-cloud-bazel/repository"
        actions = "~/.cache/personal-cloud-bazel/actions"
        published = render(restore("changes", repository)["key"], sha="previous")
        for job in ("changes", "checks", "artifacts", "private-plan", "private-shards"):
            consumer = restore(job, repository)
            with self.subTest(consumer=job, cache="repository"):
                # Unchanged lockfiles hit main's entry exactly, so a new revision uploads no copy;
                # a dependency change still starts warm from the newest entry.
                self.assertEqual(render(consumer["key"], sha="next"), published)
                self.assertEqual(first_match(consumer, published, files=changed), 1)
                self.assertIsNone(first_match(consumer, published, runner="macOS"))
        self.assertNotIn(actions, [step["with"]["path"] for step in steps["artifacts"]])
        producer = restore("checks", actions)
        for family in ("node", "python", "workerd", "check"):
            published = render(producer["key"], sha="previous", family=family, week="2026-W47")
            with self.subTest(consumer="checks", family=family):
                # Same week hits primary key (0); next week restores via lockfile prefix (1);
                # changed lockfiles fall back to family prefix (2).
                self.assertEqual(first_match(producer, published, family=family, week="2026-W47"), 0)
                self.assertEqual(first_match(producer, published, family=family, week="2026-W48"), 1)
                self.assertEqual(
                    first_match(producer, published, family=family, files=changed, week="2026-W48"), 2
                )
                self.assertIsNone(
                    first_match(producer, published, family="cpu", files=changed, week="2026-W48")
                )
        for job in ("private-plan", "private-shards"):
            private = restore(job, actions)
            for family in ("node", "python", "workerd"):
                with self.subTest(consumer=job, family=family):
                    published = render(producer["key"], sha="previous", family=family, week="2026-W48")
                    self.assertIsNotNone(first_match(private, published))
                    self.assertIsNone(first_match(private, published, runner="macOS"))
            published_self = render(private["key"], sha="previous", week="2026-W47")
            with self.subTest(consumer=job, family="self"):
                self.assertEqual(first_match(private, published_self, week="2026-W47"), 0)
                self.assertEqual(first_match(private, published_self, week="2026-W48"), 1)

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
        install = next(step["run"] for step in job["steps"]
                       if step.get("name") == "Install fixed Target Determinator")
        public_install = next(step["run"] for step in self.jobs["changes"]["steps"]
                              if step.get("name") == "Install fixed Target Determinator")
        self.assertEqual(install, public_install)

    def test_private_operations_remain_a_separate_recovery_entry_point(self):
        inputs = self.workflow["on"]["workflow_dispatch"]["inputs"]
        self.assertNotIn("private_operation", inputs)
        self.assertEqual(
            [name for name, job in self.jobs.items()
             if job.get("uses") == "./.github/workflows/private-release.yml"],
            ["observer-access", "private-deploy"],
        )

        operations = workflow_data(ROOT / ".github/workflows/private-ops.yml")
        self.assertEqual(set(operations["on"]), {"workflow_dispatch"})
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
        checkout = next(
            step for step in context["steps"] if "checkout@" in step.get("uses", "")
        )
        self.assertEqual(checkout["with"]["ref"], "${{ github.sha }}")
        self.assertEqual(
            context["outputs"]["revision"], "${{ steps.source.outputs.revision }}"
        )
        operate = jobs["operate"]
        self.assertEqual(operate["needs"], "context")
        self.assertEqual(operate["uses"], "./.github/workflows/private-release.yml")
        self.assertEqual(
            operate["with"]["revision"], "${{ needs.context.outputs.revision }}"
        )
        self.assertEqual(operate["with"]["operation"], "${{ inputs.operation }}")
        self.assertFalse(
            any(
                job.get("uses") == "./.github/workflows/ci.yml" for job in jobs.values()
            )
        )
        publisher = workflow_data(ROOT / ".github/workflows/private-release.yml")
        entry = next(step for step in publisher["jobs"]["release"]["steps"]
                     if step.get("name") == "Run the pinned private release entry point")
        # Every operation runs the pinned entry point once, passing the operation as an argument and keeping its
        # output in the runner file. The only other Python command is the fixed public projection of that file;
        # exact lines reject extra invocations, inline programs and appended shell commands.
        self.assertEqual(
            [line.strip() for line in entry["run"].splitlines()
             if re.search(r"\bpython(?:3(?:\.[0-9]+)?)?\b", line)],
            [
                'python3 private/ci/release.py --operation "$PRIVATE_RELEASE_OPERATION" > "$log" 2>&1 || status=$?',
                'if ! python3 tools/bazel/ci/private_diagnostics.py "$log" 2>/dev/null; then',
            ],
        )
        self.assertEqual(
            entry["env"]["PRIVATE_RELEASE_OPERATION"], "${{ inputs.operation }}"
        )
        self.assertEqual(publisher["concurrency"], {"group": "private-production", "cancel-in-progress": "false"})
        self.assertEqual(publisher["jobs"]["release"]["environment"], "production")
        # The private rollout may wait out its whole startup window before observation and checks begin.
        self.assertEqual(
            publisher["jobs"]["release"]["timeout-minutes"],
            "${{ inputs.operation == 'restore-check' && 75 || 45 }}",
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
                    "${{ needs.changes.outputs.dashboard_deploy != 'true' && github.run_id || needs.changes.outputs.artifact_run_id || github.run_id }}"
                    if name == "dashboard-deploy"
                    else "${{ needs.changes.outputs.artifact_run_id || github.run_id }}",
                )
                self.assertEqual(job["permissions"]["actions"], "read")
        release = workflow_data(ROOT / ".github/workflows/worker-release.yml")["jobs"][
            "release"
        ]
        self.assertEqual(
            release["concurrency"],
            {"group": "${{ inputs.app }}-production", "cancel-in-progress": "false"},
        )
        self.assertEqual(release["environment"]["name"], "production")

    def test_cluster_identity_is_available_only_in_the_protected_private_publisher(
        self,
    ):
        for name, job in self.jobs.items():
            if name in {"observer-access", "private-deploy"}:
                self.assertEqual(job["permissions"]["id-token"], "write")
                self.assertEqual(job["uses"], "./.github/workflows/private-release.yml")
                self.assertNotIn("steps", job)
                self.assertIn("github.ref == 'refs/heads/main'", job["if"])
                self.assertIn("needs.gate.result == 'success'", job["if"])
            else:
                self.assertNotIn("id-token", job.get("permissions", {}), name)
        publisher = workflow_data(ROOT / ".github/workflows/private-release.yml")
        self.assertEqual(publisher["permissions"]["id-token"], "write")
        job = publisher["jobs"]["release"]
        self.assertIn("github.ref == 'refs/heads/main'", job["if"])
        self.assertEqual(job["environment"], "production")
        environment = next(step for step in job["steps"]
                           if step.get("name") == "Run the pinned private release entry point")["env"]
        self.assertEqual(environment["K3S_CLUSTER_CA"], "${{ vars.K3S_CLUSTER_CA }}")
        self.assertNotIn("KUBECONFIG", environment)
        operations = workflow_data(ROOT / ".github/workflows/private-ops.yml")
        choices = operations["on"]["workflow_dispatch"]["inputs"]["operation"][
            "options"
        ]
        self.assertTrue({"k3s-check", "k3s-plan", "k3s-apply"} <= set(choices))
        self.assertEqual(
            operations["jobs"]["operate"]["permissions"]["id-token"], "write"
        )

    def test_service_binding_predecessors_still_release_first(self):
        for app, predecessors in {
            # Storage's BackupObjects allowlist is live before the apps whose second copies bind it.
            "todofy-deploy": {"model-router-deploy", "storage-deploy"},
            "links-deploy": {"storage-deploy"},
            "tasks-deploy": {"todofy-deploy", "storage-deploy"},
            "watch-deploy": {"tasks-deploy", "storage-deploy"},
            "mailsort-deploy": {"model-router-deploy", "storage-deploy"},
            "personal-mcp-deploy": {
                "tasks-deploy",
                "todofy-deploy",
                "watch-deploy",
                "recall-deploy",
                "storage-deploy",
            },
            "dashboard-deploy": {
                "todofy-deploy",
                "mail-hero-deploy",
                "links-deploy",
                "watch-deploy",
                "tasks-deploy",
                "mailsort-deploy",
                "recall-deploy",
                "fleet-deploy",
                "personal-mcp-deploy",
                "website-relay-deploy",
                "storage-deploy",
                "newsletter-console-deploy",
            },
        }.items():
            with self.subTest(app=app):
                self.assertLessEqual(predecessors, set(self.jobs[app]["needs"]))
                self.assertIn("!cancelled()", self.jobs[app]["if"])
                # !cancelled() alone would release after a failed predecessor.
                for predecessor in predecessors:
                    self.assertIn(f"needs.{predecessor}.result == 'success'", self.jobs[app]["if"])

    def test_a_changed_shared_recipe_holds_every_worker_but_its_canary_on_the_recipe_check(self):
        """releases.py really releases a changed shared recipe's canary and lists its other users for a check_only
        preflight. The check is post-gate and main-only; the canary, named by its BUILD tag, does not wait for it, the
        other 13 Worker deploys (Home included) do, and neither the gate nor the private publisher waits for it."""
        canaries = sorted(
            path.parent.name
            for path in ROOT.glob("*/BUILD.bazel")
            if '"recipe-canary:worker"' in path.read_text()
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
        self.assertNotIn("id-token", check["permissions"])
        self.assertNotIn("worker-recipe-check", self.jobs["gate"]["needs"])
        self.assertNotIn("worker-recipe-check", self.jobs["private-deploy"]["needs"])
        self.assertNotIn("worker-recipe-check", self.jobs["private-deploy"]["if"])
        wait = (
            "&& (needs.worker-recipe-check.result == 'success'"
            " || needs.changes.outputs.recipe_check != 'true')"
        )
        deploys = {
            name
            for name, job in self.jobs.items()
            if job.get("uses") == "./.github/workflows/worker-release.yml"
            and name != "worker-recipe-check"
        }
        self.assertEqual(len(deploys), 14)
        waiting = {
            name
            for name, job in self.jobs.items()
            if "worker-recipe-check" in job.get("needs", [])
        }
        self.assertEqual(waiting, deploys - {canaries[0] + "-deploy"})
        for name in sorted(deploys):
            with self.subTest(job=name):
                self.assertEqual(
                    self.jobs[name]["if"].count(wait), int(name in waiting)
                )
                self.assertEqual(
                    "worker-recipe-check" in self.jobs[name]["if"], name in waiting
                )

    def test_resume_never_publishes_new_images(self):
        for name in ("newsletter-deploy", "platform-image", "codex-gateway-image"):
            self.assertIn(
                "!(github.event_name == 'workflow_dispatch' && inputs.resume_vps_release)",
                self.jobs[name]["if"],
            )
        source = (ROOT / ".github/actions/deploy-vps/action.yml").read_text()
        self.assertIn("args+=(--resume)", source)
        self.assertIn("args+=(--gateway-only)", source)

    def test_artifact_producers_have_no_production_permissions(self):
        for name in ("changes", "checks", "artifacts", "private-home-artifact", "gate"):
            with self.subTest(job=name):
                job = self.jobs[name]
                self.assertNotIn("environment", job)
                self.assertNotIn("secrets.", str(job))
                self.assertNotIn("packages", job.get("permissions", {}))
                self.assertNotIn("deployments", job.get("permissions", {}))


if __name__ == "__main__":
    unittest.main()
