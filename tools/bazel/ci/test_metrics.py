"""The read-only CI metrics keep their counting rules, stay hermetic and never report private or personal text."""

import contextlib
import datetime as dt
import hashlib
import io
import json
import os
import re
import subprocess
import tempfile
import unittest
import zipfile
from pathlib import Path

import metrics
import releases


def repo_file(relative):
    """A declared data file from Bazel runfiles, or the source checkout for direct runs."""
    if os.environ.get("TEST_SRCDIR") and os.environ.get("TEST_WORKSPACE"):
        candidate = Path(os.environ["TEST_SRCDIR"]) / os.environ["TEST_WORKSPACE"] / relative
        if candidate.exists():
            return candidate
    return Path(__file__).absolute().parents[3] / relative


FIXTURE = repo_file("tools/bazel/ci/metrics_fixture.json")
SENTINEL = "SENTINEL-"


def fixture():
    return json.loads(FIXTURE.read_text())


class FakeGitHub:
    """Answer `gh api` paths from a table of values or callables; unknown paths are a test failure."""

    def __init__(self, routes=None, texts=None, binaries=None):
        self.routes = routes or {}
        self.texts = texts or {}
        self.binaries = binaries or {}
        self.paths = []

    def json(self, path):
        self.paths.append(path)
        value = self.routes[path]
        return value(path) if callable(value) else value

    def text(self, path):
        self.paths.append(path)
        return self.texts.get(path)

    def binary(self, path):
        self.paths.append(path)
        return self.binaries[path]


class FakeGit:
    def __init__(self, commits=(), changes=None, gitlinks=None, merges=None):
        self.commits = set(commits)
        self.changes = changes or {}
        self.gitlinks = gitlinks or {}
        self.merges = merges or {}
        self.calls = []

    def has(self, revision):
        return revision in self.commits

    def changed(self, base, head):
        self.calls.append(("changed", base, head))
        return self.changes.get((base, head))

    def first_parent_changed(self, sha):
        return self.changed(sha + "^1", sha) if sha in self.commits else None

    def gitlink(self, revision):
        return self.gitlinks.get(revision)

    def merging_parent(self, sha, ref):
        self.calls.append(("merging_parent", sha, ref))
        return self.merges.get(sha)

    def first_parent_count(self, path, since, until, ref):
        return 0


def completed(stdout=b"", stderr=b"", returncode=0):
    return subprocess.CompletedProcess([], returncode, stdout=stdout, stderr=stderr)


class PureRules(unittest.TestCase):
    def test_log_outputs_keep_only_allowlisted_keys(self):
        log = "\n".join(
            [
                "﻿2026-01-05T10:00:00.1Z ##[group]Run python3 tools/bazel/ci/releases.py baseline",
                "2026-01-05T10:00:00.2Z base=" + "c" * 40,
                "2026-01-05T10:00:00.3Z private_verified=false",
                "2026-01-05T10:00:00.4Z tasks_deploy=true",
                "2026-01-05T10:00:00.5Z model_router_deploy=false",
                "2026-01-05T10:00:00.6Z artifacts_reused=true",
                "2026-01-05T10:00:00.7Z artifact_run_id=123456",
                "2026-01-05T10:00:00.8Z artifact_run_url=https://example.test/run",
                '2026-01-05T10:00:00.9Z artifact_matrix={"include":[]}',
                "2026-01-05T10:00:01.0Z secret=x",
                "2026-01-05T10:00:01.1Z proto_breaking=not-a-flag",
                "2026-01-05T10:00:01.2Z reuse_basis=tree",
                "2026-01-05T10:00:01.3Z recipe_check=true",
                '2026-01-05T10:00:01.4Z recipe_check_matrix={"include":[{"app":"links"},{"app":"website-relay"}]}',
                "2026-01-05T10:00:01.5Z release_all=false",
                # The matrix is read only as Worker app names, and only under its own key.
                '2026-01-05T10:00:01.6Z recipe_check_matrix={"include":[{"app":"links","x":"y"}]}',
                '2026-01-05T10:00:01.7Z recipe_check={"include":[]}',
                "  tasks_deploy=true",
                "2026-01-05T10:00:01.3Z echo base=" + "d" * 40,
                "2026-01-05T10:00:01.4Z tree=" + "e" * 40,
                "2026-01-05T10:00:01.5Z reuse_scope=none",
                "2026-01-05T10:00:01.6Z reuse_run_id=",
                "2026-01-05T10:00:01.7Z reuse_run_url=https://github.com/o/r/actions/runs/42",
                "2026-01-05T10:00:01.8Z reuse_run_url=https://example.test/run",
                "2026-01-05T10:00:01.9Z reuse_scope=everything",
                '2026-01-05T10:00:02.0Z REUSE_SHADOW {"scope":"full"}',
            ]
        )
        self.assertEqual(
            metrics.parse_outputs(log),
            {
                "base": "c" * 40,
                "private_verified": "false",
                "tasks_deploy": "true",
                "model_router_deploy": "false",
                "artifacts_reused": "true",
                "artifact_run_id": "123456",
                "reuse_basis": "tree",
                "tree": "e" * 40,
                "reuse_scope": "none",
                "reuse_run_id": "",
                "reuse_run_url": "https://github.com/o/r/actions/runs/42",
                "recipe_check": "true",
                "recipe_check_matrix": '{"include":[{"app":"links"},{"app":"website-relay"}]}',
                "release_all": "false",
            },
        )
        self.assertEqual(metrics.parse_outputs("2026-01-05T10:00:00Z base=not-hex\n"), {})

    def test_pin_classes(self):
        self.assertEqual(metrics.pin_class(["private"]), "pin-only")
        self.assertEqual(metrics.pin_class(["private", "HANDOFF.md"]), "pin+md")
        self.assertEqual(metrics.pin_class(["private", "tasks/x.ts"]), "pin+code")
        self.assertEqual(metrics.pin_class(["tasks/x.ts"]), "no-pin")
        self.assertEqual(metrics.pin_class([]), "no-pin")
        self.assertIsNone(metrics.pin_class(None))

    def test_percentile_matches_linear_interpolation(self):
        values = list(range(10, 0, -1))
        self.assertEqual(metrics.percentile(values, 0.5), 5.5)
        self.assertAlmostEqual(metrics.percentile(values, 0.9), 9.1)
        self.assertEqual(metrics.percentile([7], 0.9), 7)
        self.assertIsNone(metrics.percentile([], 0.5))

    def test_selected_apps_and_their_directories(self):
        outputs = {
            "tasks_deploy": "true",
            "website_relay_deploy": "true",
            "dashboard_deploy": "false",
            "recall_extension_publish": "true",
        }
        self.assertEqual(metrics.selected_apps(outputs), ["tasks", "website-relay", "recall"])

    def test_rerun_copies_of_passed_jobs_count_once(self):
        first = {
            "name": "Changes",
            "run_attempt": 1,
            "conclusion": "success",
            "started_at": "2026-01-05T10:00:00Z",
            "completed_at": "2026-01-05T10:02:00Z",
        }
        copy = {**first, "run_attempt": 2}
        skipped = {**first, "name": "Tasks deploy", "conclusion": "skipped"}
        self.assertEqual(metrics.executed([copy, first, skipped]), [first])

    def test_aggregators_count_only_when_nothing_else_failed(self):
        gate_only = {
            "id": 1,
            "lane": "main",
            "event": "push",
            "status": "completed",
            "conclusion": "failure",
            "run_attempt": 1,
            "jobs": [
                {
                    "name": "CI gate",
                    "run_attempt": 1,
                    "conclusion": "failure",
                    "steps": [{"name": "Require all selected checks and compiled artifacts", "conclusion": "failure"}],
                }
            ],
        }
        self.assertEqual(
            metrics.compute_failures([gate_only]),
            {
                "runs": 1,
                "by_category": {"gate": 1},
                "public_failed_steps": {"Require all selected checks and compiled artifacts": 1},
            },
        )


class WorkflowContract(unittest.TestCase):
    """Later CI changes that rename jobs or steps must update the metrics in the same change."""

    def jobs(self, relative):
        body = repo_file(relative).read_text().split("\njobs:\n", 1)[1]
        body = re.split(r"^(?=\S)", body, maxsplit=1, flags=re.MULTILINE)[0]
        parts = re.split(r"^  ([a-z][a-z0-9-]*):\n", body, flags=re.MULTILINE)
        jobs = dict(zip(parts[1::2], parts[2::2], strict=True))
        # Any other key at job depth (an ID with `_` or capitals, or a trailing comment) would hide in the job above.
        self.assertEqual(list(jobs), re.findall(r"^  ([^\s#][^:\n]*):", body, re.MULTILINE), relative)
        return jobs

    def job_names(self, relative=".github/workflows/ci.yml"):
        names = set()
        for job_id, body in self.jobs(relative).items():
            name = re.search(r"^    name: (.+)$", body, re.MULTILINE)
            self.assertIsNotNone(name, job_id)
            names.add(name.group(1))
            call = re.search(r"^    uses: \./(\.github/workflows/[a-z-]+\.yml)$", body, re.MULTILINE)
            if not call:
                continue
            app = re.search(r"^      app: (\S+)$", body, re.MULTILINE)
            for callee in self.jobs(call.group(1)).values():
                callee_name = re.search(r"^    name: (.+)$", callee, re.MULTILINE).group(1)
                if app:
                    callee_name = callee_name.replace("${{ inputs.app }}", app.group(1))
                names.add(name.group(1) + " / " + callee_name)
        return names

    def test_every_ci_job_name_has_a_category(self):
        # The controlled Workers and Home release in Deploy (deploy.yml) under the same job names; its record, read,
        # failed-release, skipped-schedule and waiting-release jobs release nothing. The metrics read CI's runs, so
        # those releases are not counted there yet.
        controller = {
            "Record what production should run",
            "Read what production should run",
            "Fail while a release waits after its failure",
            "Start what GitHub skipped or gave no machine",
            "Go on once the waiting releases may",
            "Record what a dispatched run released",
        }
        names = self.job_names() | (self.job_names(".github/workflows/deploy.yml") - controller)
        self.assertEqual(sorted(name for name in names if metrics.classify_job(name) == "other"), [])
        for name in names:
            if name.startswith(("Private", "Prepare private")):
                self.assertIn(metrics.classify_job(name), metrics.PRIVATE_CATEGORIES, name)
        for exact in (
            metrics.CHANGES,
            metrics.GATE,
            metrics.HOME_RELEASE,
            metrics.PRIVATE_PLAN,
            metrics.PRIVATE_AGGREGATE,
            metrics.EXTENSION_JOB,
        ):
            self.assertIn(exact, names)
        self.assertTrue(any(name.startswith(metrics.PRIVATE_SHARD) for name in names))
        releases = {name for name in names if metrics.WORKER_RELEASE_JOB.match(name)}
        # FULL_FLEET stays the threshold the recorded runs were judged by; a new app's release job only adds to it.
        self.assertGreaterEqual(len(releases - {metrics.HOME_RELEASE}), metrics.FULL_FLEET)
        # A shared recipe's check_only preflight is its own category and never a Worker release, by template or by
        # the name a run gives each matrix leg.
        checks = {name for name in names if name.startswith("Recipe check (")}
        self.assertEqual(
            checks,
            {
                "Recipe check (${{ matrix.app }})",
                "Recipe check (${{ matrix.app }}) / ${{ inputs.app }} production release",
                "Recipe check (${{ matrix.app }}) / ${{ inputs.app }} receipt only",
            },
        )
        for name in (
            *checks,
            "Recipe check (links) / links production release",
            "Recipe check (website-relay) / website-relay receipt only",
        ):
            with self.subTest(name=name):
                self.assertEqual(metrics.classify_job(name), "recipe-check")
                self.assertIsNone(metrics.WORKER_RELEASE_JOB.match(name))
        self.assertEqual(metrics.classify_job("Bazel (${{ matrix.group }})"), "public-check")
        for name in ("infra deploy", "Compare the infrastructure again"):
            self.assertEqual(metrics.classify_job(name), "infra")
        # The private lane's markers are their own private category; Private deploy keeps its historical one. CI
        # still runs the Home marker; the release marker, the private Home artifact and Private deploy are gone from
        # it and keep their categories for older runs.
        for name in ("Private release in the private lane", "Defer Home to the private lane"):
            with self.subTest(name=name):
                self.assertEqual(name in names, name == metrics.LANE_HOME_MARKER)
                self.assertEqual(metrics.classify_job(name), "private-lane")
                self.assertIn("private-lane", metrics.PRIVATE_CATEGORIES)
        self.assertEqual(metrics.classify_job("Private deploy"), "private-release")
        self.assertEqual(metrics.classify_job("Private deploy / Release pinned private sources"), "private-release")
        self.assertEqual(metrics.classify_job(metrics.HOME_ARTIFACT), "artifact")
        self.assertFalse({"Private deploy", metrics.HOME_ARTIFACT} & names)
        self.assertFalse(any(name.startswith("Private deploy / ") for name in names))
        self.assertEqual(metrics.classify_job("Build artifact (${{ matrix.kind }}, ${{ matrix.app }})"), "artifact")
        deploys = self.job_names(".github/workflows/deploy.yml")
        for unit in ("newsletter", "platform", "codex-gateway", "books-convert"):
            self.assertIn(f"{unit} deploy", deploys)
            self.assertIn(f"{unit} image", names)
            self.assertEqual(metrics.classify_job(f"{unit} deploy"), "vps")
            self.assertEqual(metrics.classify_job(f"{unit} image"), "vps")
        # The names of older runs.
        for name in ("Newsletter image publish", "KV store image", "Codex gateway deploy"):
            self.assertEqual(metrics.classify_job(name), "vps")

    def test_step_names_the_metrics_rely_on_exist(self):
        def steps(relative):
            return set(re.findall(r"^      - name: (.+)$", repo_file(relative).read_text(), re.MULTILINE))

        release = steps(".github/workflows/worker-release.yml")
        self.assertIn(metrics.RELEASE_STEP, release)
        private = steps(".github/workflows/private-check.yml")
        self.assertLessEqual({metrics.VERIFIED_SKIP_STEP, metrics.PRIVATE_TEST_STEP}, private)
        self.assertLessEqual(metrics.VERIFIED_SKIP_STEPS, private)
        self.assertIn("Install fixed Target Determinator", steps(".github/workflows/ci.yml"))

    def test_a_release_job_read_from_github_still_says_whether_it_deployed(self):
        for step in (metrics.RELEASE_STEP, "Release links"):
            with self.subTest(step=step):
                job = metrics.sanitize_job(
                    {
                        "name": "Links deploy / links production release",
                        "steps": [
                            {"name": "Set up Node", "conclusion": "success"},
                            {"name": step, "conclusion": "success"},
                        ],
                    }
                )
                self.assertEqual(job["steps"], [{"name": step, "conclusion": "success"}])
                self.assertTrue(metrics.uploaded(job))

    def test_the_lane_report_reads_jobs_and_lines_that_exist(self):
        ci = self.job_names()
        self.assertIn(metrics.LANE_HOME_MARKER, ci)
        # CI's release marker and private Home artifact are gone; the report still reads them in older runs, and a
        # run that lists neither nor any private release job is new mode.
        for name in (metrics.LANE_MARKER, metrics.HOME_ARTIFACT):
            self.assertNotIn(name, ci)
        lane = self.job_names(".github/workflows/private-deploy.yml")
        for name in (
            metrics.LANE_ADMIT,
            metrics.LANE_HOME_COMPARE,
            metrics.LANE_DEFERRED,
            metrics.LANE_SETTLED,
            metrics.HOME_RELEASE,
        ):
            self.assertIn(name, lane)
        # The shadow report is gone from the lane; the report still reads it in runs from before the lane released.
        self.assertNotIn(metrics.LANE_REPORT, lane)
        # The lane's release is the private-release category.
        self.assertEqual(
            {name for name in lane if metrics.classify_job(name) == "private-release"},
            {"Private deploy", "Private deploy / Release pinned private sources"},
        )
        workflow = repo_file(".github/workflows/private-deploy.yml").read_text()
        self.assertIn('echo "::notice::PRIVATE_LANE_DEFERRED reason=$LANE_ADMIT_REASON"', workflow)
        # The line as the log shows it matches; the echoed command does not.
        self.assertEqual(
            metrics.log_match(
                "2026-12-18T09:31:01.0Z ##[notice]PRIVATE_LANE_DEFERRED reason=busy", metrics.LANE_DEFERRED_LINE
            ),
            ("busy",),
        )
        self.assertIsNone(
            metrics.log_match(
                'echo "::notice::PRIVATE_LANE_DEFERRED reason=$LANE_ADMIT_REASON"', metrics.LANE_DEFERRED_LINE
            )
        )
        self.assertEqual(
            metrics.log_match("PRIVATE_LANE_HOME redeploy=true reason=force_home", metrics.LANE_HOME_LINE),
            ("true", "force_home"),
        )
        for line in (
            "XPRIVATE_LANE_HOME redeploy=true reason=digest",
            "PRIVATE_LANE_HOME redeploy=true reason=other",
            "PRIVATE_LANE_HOME redeploy=true reason=digest extra",
        ):
            with self.subTest(line=line):
                self.assertIsNone(metrics.log_match(line, metrics.LANE_HOME_LINE))


class SnapshotMetrics(unittest.TestCase):
    def test_snapshot_metrics_match_expected(self):
        report = metrics.compute(fixture())
        self.assertEqual(
            report["coverage"],
            {
                "runs": 12,
                "completed": 11,
                "main": 6,
                "branch": 4,
                "other_events": 1,
                "jobs": 11,
                "logs": 10,
                "main_logs": 5,
                "main_plans": 0,
                "files": 11,
                "truncated": 1,
                "release_bases": 5,
                "main_gitlinks": 6,
            },
        )
        self.assertEqual(
            report["main_wall"], {"n": 6, "p50": 17.5, "p90": 22.5, "success": {"n": 4, "p50": 13.5, "p90": 18.5}}
        )
        self.assertEqual(
            report["reuse"],
            {
                "main_runs": 6,
                "sha_eligible": 1,
                "tree_eligible": 3,
                "tree_base_eligible": 2,
                "actual": {
                    "artifacts_reused": 1,
                    "private_verified": 2,
                    "tree_reused": 0,
                    "known_artifacts": 5,
                    "known_private": 6,
                },
                "wall_p50_sha_eligible": 5.0,
                "wall_p50_other": 20.0,
            },
        )
        self.assertEqual(
            report["runner_minutes"],
            {
                "total": 211.0,
                "by_pin_class": {"pin-only": 98.0, "pin+md": 45.0, "pin+code": 3.0, "no-pin": 65.0},
                "runs_by_pin_class": {"pin-only": 5, "pin+md": 1, "pin+code": 1, "no-pin": 4},
                "pin_share": 0.6919,
                "pure_pin": {"runs": 6, "runner_share": 0.6777, "wall_share": 0.5829},
                "by_category": {
                    "artifact": 13.0,
                    "gate": 10.0,
                    "plan": 21.0,
                    "private-check": 70.0,
                    "private-release": 28.0,
                    "public-check": 34.0,
                    "recipe-check": 1.0,
                    "worker-release": 34.0,
                },
                "private_share": 0.4645,
            },
        )
        self.assertEqual(
            report["releases_without_app_change"],
            {
                # Run 104 changed the shared Worker recipe: its canary released without an app change and one
                # recipe check ran, which is neither a Worker release job nor an upload.
                "app_releases": 6,
                "without_app_change": 2,
                "share": 0.3333,
                "by_app": {
                    "dashboard": {"releases": 1, "without_app_change": 0},
                    "model-router": {"releases": 1, "without_app_change": 1},
                    "newsletter-console": {"releases": 1, "without_app_change": 1},
                    "tasks": {"releases": 2, "without_app_change": 0},
                    "website-relay": {"releases": 1, "without_app_change": 0},
                },
                "worker_release_jobs": 9,
                "worker_uploads": 8,
                "image_jobs": 0,
                "extension_jobs": 0,
            },
        )
        self.assertEqual(
            report["home"],
            {
                "release_jobs": 4,
                "runs_succeeded": 3,
                "uploads": 3,
                "own": 1,
                "private_triggered": 3,
                "dashboard_commits": 2,
            },
        )
        self.assertEqual(
            report["main_failures"],
            {
                "runs": 2,
                "by_category": {"private-check": 1, "worker-release": 1},
                "public_failed_steps": {"Release dashboard": 1},
            },
        )
        self.assertEqual(report["reruns"], {"runs": 2, "recovered": 1, "main_runs": 2, "main_recovered": 1})
        self.assertEqual(
            report["private_retests"],
            {"main_moved": 4, "tested": 3, "sharded": 2, "already_passed_on_branch": 1, "runner_minutes": 4.0},
        )
        self.assertEqual(report["post_gate"], {"full_fleet": {"n": 0, "p50": None}, "narrow": {"n": 6, "p50": 4.5}})

    def test_a_main_run_without_its_first_parent_is_a_gap_not_a_gitlink_move(self):
        snapshot = fixture()
        report = metrics.compute(snapshot)
        run = next(run for run in snapshot["runs"] if run["id"] == 102)
        self.assertNotEqual(run["gitlink"], run["parent_gitlink"])
        run["parent_gitlink"], run["gitlinks_read"] = None, False
        gap = metrics.compute(snapshot)
        self.assertEqual(gap["coverage"]["main_gitlinks"], report["coverage"]["main_gitlinks"] - 1)
        self.assertEqual(gap["private_retests"]["main_moved"], report["private_retests"]["main_moved"] - 1)
        _, main, branches, _ = metrics.lanes(snapshot)
        self.assertEqual(
            gap["private_retests"],
            metrics.compute_private_retests([item for item in main if item["id"] != 102], branches),
        )

    def test_dispatch_cancelled_and_in_progress_runs_are_excluded_from_main_and_green_sets(self):
        runs, main, branches, green = metrics.lanes(fixture())
        self.assertNotIn(112, [run["id"] for run in runs])
        self.assertEqual([run["id"] for run in main], [102, 104, 105, 107, 108, 110])
        self.assertEqual([run["id"] for run in branches], [101, 103, 106, 109])
        self.assertEqual([run["id"] for run in green], [101, 103, 109])
        rows = {row["id"]: row for row in metrics.details(fixture())}
        self.assertIsNone(rows[111]["sha_eligible"])
        self.assertFalse(rows[107]["tree_eligible"])

    def test_reports_never_contain_titles_branch_names_job_names_or_gitlinks(self):
        snapshot = fixture()
        report = metrics.compute(snapshot)
        rows = metrics.details(snapshot)
        outputs = [
            json.dumps(report),
            metrics.render_text(report, metrics.compare_reports(report, report)),
            json.dumps(rows),
            metrics.render_details(rows),
        ]
        job_names = {job["name"] for run in snapshot["runs"] for job in run["jobs"]}
        tokens = {run[key] for run in snapshot["runs"] for key in ("gitlink", "parent_gitlink") if run[key]}
        for text in outputs:
            self.assertNotIn(SENTINEL, text)
            self.assertNotIn(snapshot["raw"]["gitlink"], text)
            for name in job_names | tokens:
                self.assertNotIn(name, text)
            self.assertNotIn("Private", text)
        self.assertEqual(
            {label for label in report["runner_minutes"]["by_category"] if "private" in label},
            {"private-check", "private-release"},
        )

    def test_cli_computes_a_saved_snapshot_without_network_or_git(self):
        output = io.StringIO()
        with tempfile.TemporaryDirectory() as directory:
            code = metrics.main(
                ["--snapshot", str(FIXTURE), "--json", "--details"],
                roots=lambda _: [Path(directory)],
                stdout=output,
            )
        self.assertEqual(code, 0)
        result = json.loads(output.getvalue())
        self.assertEqual(result["main_wall"], metrics.compute(fixture())["main_wall"])
        self.assertEqual(len(result["details"]), 11)


class Collection(unittest.TestCase):
    def test_github_reads_retry_server_errors_and_lost_connections_only(self):
        outcomes = [
            completed(stderr=b"gh: Server Error (HTTP 502)", returncode=1),
            completed(stderr=b"error connecting to api.github.com", returncode=1),
            completed(stdout=b'{"ok": true}'),
        ]
        calls, sleeps = [], []

        def runner(arguments, **_):
            calls.append(arguments)
            return outcomes[min(len(calls), len(outcomes)) - 1]

        github = metrics.GitHub(runner=runner, sleep=sleeps.append)
        self.assertEqual(github.json("repos/o/r"), {"ok": True})
        self.assertEqual(sleeps, [2, 5])
        self.assertEqual(calls[0][:2], ["gh", "api"])

        for status in (403, 404):
            calls.clear()
            outcomes[:] = [completed(stderr=f"gh: Error (HTTP {status})".encode(), returncode=1)]
            with self.assertRaises(metrics.GitHubError) as raised:
                github.json("repos/o/r")
            self.assertEqual((raised.exception.status, len(calls)), (status, 1))

        calls.clear()
        sleeps.clear()
        outcomes[:] = [completed(stderr=b"gh: Server Error (HTTP 504)", returncode=1)]
        with self.assertRaises(metrics.GitHubError):
            github.json("repos/o/r")
        self.assertEqual((len(calls), sleeps), (3, [2, 5]))

        calls.clear()
        outcomes[:] = [completed(stderr=b"gh: Gone (HTTP 410)", returncode=1)]
        self.assertIsNone(github.text("repos/o/r/actions/jobs/1/logs"))
        self.assertEqual(len(calls), 1)

    def test_job_pages_are_collected_until_total_count(self):
        jobs = [{"id": index, "name": f"Job {index}", "run_attempt": 1 + index % 3} for index in range(193)]

        def page(path):
            number = int(re.search(r"&page=(\d+)$", path).group(1))
            return {"total_count": 193, "jobs": jobs[(number - 1) * 50 : number * 50]}

        prefix = "repos/o/r/actions/runs/7/jobs?filter=all&per_page=50&page="
        github = FakeGitHub({prefix + str(number): page for number in range(1, 6)})
        self.assertEqual(metrics.run_jobs(github, "o/r", 7), jobs)
        self.assertEqual(github.paths, [prefix + str(number) for number in range(1, 5)])

    def test_branch_base_falls_back_to_merge_commit_parent_when_branch_is_merged(self):
        sha, parent, base = "b" * 40, "c" * 40, "d" * 40
        run = {"id": 1, "head_sha": sha, "lane": "branch", "outputs": None}
        compare = "repos/o/r/compare/main..." + sha

        merged = FakeGitHub({compare: {"merge_base_commit": {"sha": sha}, "files": []}})
        git = FakeGit(commits={sha, parent}, changes={(parent, sha): ["docs/x.md", "private"]}, merges={sha: parent})
        self.assertEqual(metrics.run_files(merged, git, "o/r", run, "origin/main"), (["docs/x.md", "private"], False))
        self.assertIn(("merging_parent", sha, "origin/main"), git.calls)

        listed = [{"filename": f"tasks/{index}.ts"} for index in range(300)]
        listed[0] = {"filename": "tasks/new.ts", "previous_filename": "links/old.ts"}
        open_branch = FakeGitHub({compare: {"merge_base_commit": {"sha": base}, "files": listed}})
        files, truncated = metrics.run_files(open_branch, FakeGit(), "o/r", run, "origin/main")
        self.assertTrue(truncated)
        self.assertIn("links/old.ts", files)

        logged = {**run, "outputs": {"base": base}}
        remote = FakeGitHub({f"repos/o/r/compare/{base}...{sha}": {"files": [{"filename": "private"}]}})
        self.assertEqual(metrics.run_files(remote, FakeGit(), "o/r", logged, "origin/main"), (["private"], False))

    def test_plan_artifact_fallback_reads_commit_and_tree_names(self):
        sha, tree = "a" * 40, "e" * 40
        plan = {
            "base": "c" * 40,
            "releases": [
                {"app": "newsletter", "kind": "image", "target": "//newsletter:image"},
                {"app": "recall", "kind": "extension", "target": "//recall:extension"},
                {"app": "website-relay", "kind": "worker", "target": "//website-relay"},
            ],
        }
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as bundle:
            bundle.writestr("bazel-plan.json", json.dumps(plan))
        listing = "repos/o/r/actions/runs/5/artifacts?name=bazel-plan-{}&per_page=10"
        github = FakeGitHub(
            {
                listing.format(sha): {"artifacts": []},
                listing.format(tree): {"artifacts": [{"id": 77, "name": "bazel-plan-" + tree, "expired": False}]},
            },
            binaries={"repos/o/r/actions/artifacts/77/zip": archive.getvalue()},
        )
        self.assertEqual(
            metrics.plan_outputs(github, "o/r", {"id": 5, "head_sha": sha, "tree_id": tree}),
            {
                "base": "c" * 40,
                "newsletter_deploy": "true",
                "recall_extension_publish": "true",
                "website_relay_deploy": "true",
            },
        )
        self.assertEqual(github.paths[:2], [listing.format(sha), listing.format(tree)])

    def test_plan_fallback_adds_recipe_canaries_and_release_all_like_releases_select(self):
        catalog = [
            {"app": "links", "kind": "worker", "target": "//links:release"},
            {"app": "newsletter", "kind": "image", "target": "//newsletter:image"},
            {"app": "newsletter-console", "kind": "worker", "target": "//newsletter-console:release"},
            {"app": "recall", "kind": "extension", "target": "//recall:extension"},
            {"app": "website-relay", "kind": "worker", "target": "//website-relay:release"},
        ]
        recipe = {
            "kind": "worker",
            "target": "//tools/cloud-release:worker_recipe",
            "users": ["links", "newsletter-console", "website-relay"],
            "canary": "newsletter-console",
        }
        plan = {"base": "c" * 40, "release_catalog": catalog, "releases": [], "recipes": [recipe], "release_all": False}
        self.assertEqual(metrics.plan_selection(plan), {"base": "c" * 40, "newsletter_console_deploy": "true"})
        self.assertEqual(
            metrics.plan_selection({**plan, "releases": [catalog[0]]}),
            {"base": "c" * 40, "links_deploy": "true", "newsletter_console_deploy": "true"},
        )
        self.assertEqual(
            metrics.plan_selection({**plan, "recipes": [], "release_all": True}),
            {
                "base": "c" * 40,
                "links_deploy": "true",
                "newsletter_console_deploy": "true",
                "website_relay_deploy": "true",
            },
        )
        # A plan from before recipes, and a dispatch's plan, select only their releases.
        self.assertEqual(
            metrics.plan_selection({"base": "c" * 40, "releases": [catalog[0]]}),
            {"base": "c" * 40, "links_deploy": "true"},
        )
        self.assertEqual(metrics.plan_selection({**plan, "recipes": [], "release_all": False}), {"base": "c" * 40})

    def test_collection_keeps_no_titles_branch_names_or_raw_gitlinks(self):
        raw = fixture()["raw"]
        run = raw["run"]
        tree = run["head_commit"]["tree_id"]
        github = FakeGitHub(
            {
                "repos/o/r/actions/workflows/ci.yml/runs?created=A..B&per_page=100&page=1": {
                    "total_count": 1,
                    "workflow_runs": [run],
                },
                "repos/o/r/actions/runs/900/jobs?filter=all&per_page=50&page=1": {
                    "total_count": 2,
                    "jobs": raw["jobs"],
                },
                f"repos/o/r/compare/{'c2' * 20}...{run['head_sha']}": {"files": [{"filename": "private"}]},
                f"repos/o/r/git/trees/{tree}": raw["tree"],
            },
            texts={"repos/o/r/actions/jobs/9001/logs": raw["log"]},
        )
        snapshot = metrics.collect(github, FakeGit(), "o/r", "ci.yml", since="A", until="B", workers=1)
        stored = snapshot["runs"][0]
        self.assertEqual(
            stored["outputs"],
            {
                "base": "c2" * 20,
                "private_verified": "false",
                "tasks_deploy": "true",
                "recipe_check": "true",
                "recipe_check_matrix": '{"include":[{"app":"links"}]}',
                "release_all": "false",
            },
        )
        self.assertEqual(stored["files"], ["private"])
        self.assertEqual(stored["gitlink"], metrics.gitlink_token(raw["gitlink"]))
        self.assertEqual(
            stored["jobs"][1]["steps"],
            [
                {"name": metrics.VERIFIED_SKIP_STEP, "conclusion": "skipped"},
                {"name": metrics.PRIVATE_TEST_STEP, "conclusion": "skipped"},
            ],
        )
        self.assertEqual(stored["jobs"][0]["steps"], [])
        dumped = json.dumps(snapshot)
        self.assertNotIn(SENTINEL, dumped)
        self.assertNotIn(raw["gitlink"], dumped)
        self.assertNotIn("example.org", dumped)

    def test_gitlinks_of_a_main_run_need_its_first_parent_in_the_clone(self):
        sha, tree, link, parent_link = "a" * 40, "7" * 40, "e" * 40, "d" * 40
        github = FakeGitHub(
            {f"repos/o/r/git/trees/{tree}": {"tree": [{"path": "private", "type": "commit", "sha": link}]}}
        )
        token, parent = metrics.gitlink_token(link), metrics.gitlink_token(parent_link)
        main = {"head_sha": sha, "lane": "main", "tree_id": tree}
        branch = {**main, "lane": "branch"}
        self.assertEqual(metrics.run_gitlinks(github, FakeGit(), "o/r", main), (token, None, False))
        self.assertEqual(metrics.run_gitlinks(github, FakeGit(), "o/r", branch), (token, None, True))
        local = FakeGit(commits={sha, sha + "^1"}, gitlinks={sha: link, sha + "^1": parent_link})
        self.assertEqual(metrics.run_gitlinks(github, local, "o/r", main), (token, parent, True))
        self.assertEqual(
            metrics.run_gitlinks(github, FakeGit(commits={sha}, gitlinks={sha: link}), "o/r", main),
            (token, None, False),
        )
        unchanged = FakeGit(commits={sha, sha + "^1"}, gitlinks={sha: link, sha + "^1": link})
        self.assertEqual(metrics.run_gitlinks(github, unchanged, "o/r", main), (token, token, True))

    def test_runs_whose_commits_the_clone_lacked_are_not_cached(self):
        sha, base = "a" * 40, "b" * 40
        commits = {sha, sha + "^1", base}
        main = {"head_sha": sha, "lane": "main", "outputs": {"base": base}, "files": []}
        self.assertTrue(metrics.local_history(FakeGit(commits=commits), main))
        for missing in sorted(commits):
            self.assertFalse(metrics.local_history(FakeGit(commits=commits - {missing}), main), missing)
        self.assertTrue(metrics.local_history(FakeGit(commits={sha, sha + "^1"}), {**main, "outputs": None}))
        branch = {"head_sha": sha, "lane": "branch", "outputs": None, "files": ["tasks/a.py"]}
        self.assertTrue(metrics.local_history(FakeGit(), branch))
        self.assertFalse(metrics.local_history(FakeGit(commits=commits), {**branch, "files": None}))

    def test_a_main_run_collected_before_main_was_fetched_is_not_cached(self):
        raw = fixture()["raw"]
        run = {**raw["run"], "head_branch": "main"}
        sha, base, tree = run["head_sha"], "c2" * 20, run["head_commit"]["tree_id"]
        routes = {
            "repos/o/r/actions/workflows/ci.yml/runs?created=A..B&per_page=100&page=1": {
                "total_count": 1,
                "workflow_runs": [run],
            },
            "repos/o/r/actions/runs/900/jobs?filter=all&per_page=50&page=1": {"total_count": 2, "jobs": raw["jobs"]},
            f"repos/o/r/git/trees/{tree}": raw["tree"],
        }
        texts = {"repos/o/r/actions/jobs/9001/logs": raw["log"]}
        fetched = FakeGit(
            commits={sha, sha + "^1", base},
            changes={(sha + "^1", sha): ["private"], (base, sha): ["private"]},
            gitlinks={sha: raw["gitlink"], sha + "^1": "d" * 40},
        )
        with tempfile.TemporaryDirectory() as directory:
            cache = metrics.Cache(Path(directory), "o/r")

            def collect(git):
                github = FakeGitHub(routes, texts)
                return metrics.collect(github, git, "o/r", "ci.yml", since="A", until="B", cache=cache, workers=1)

            before = collect(FakeGit())
            self.assertFalse(before["runs"][0]["gitlinks_read"])
            self.assertEqual(metrics.compute(before)["private_retests"]["main_moved"], 0)
            self.assertEqual(metrics.compute(before)["coverage"]["main_gitlinks"], 0)
            self.assertEqual(list(Path(directory).iterdir()), [])

            after = collect(fetched)
            self.assertTrue(after["runs"][0]["gitlinks_read"])
            self.assertEqual(after["runs"][0]["files"], ["private"])
            self.assertEqual(metrics.compute(after)["private_retests"]["main_moved"], 1)
            self.assertEqual(len(list(Path(directory).iterdir())), 1)
            self.assertEqual(collect(FakeGit())["runs"], after["runs"])


class Durations(unittest.TestCase):
    """`metrics.py durations` rebuilds the planner's workerd and browser weights from public shard logs only."""

    RUNS = "repos/o/r/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=2&page=1"

    @staticmethod
    def jobs(run_id):
        return f"repos/o/r/actions/runs/{run_id}/jobs?filter=latest&per_page=50&page=1"

    @staticmethod
    def log(job_id):
        return f"repos/o/r/actions/jobs/{job_id}/logs"

    @staticmethod
    def lines(*rows):
        """A job log as Actions serves it: a byte-order mark, then each line behind its UTC time."""
        return "\ufeff" + "".join(f"2026-12-03T03:10:00.1234567Z {row}\n" for row in rows)

    def github(self, logs=None):
        jobs = {
            1: [
                {"id": 11, "name": "Bazel (workerd-1)", "conclusion": "success"},
                {"id": 12, "name": "Bazel (workerd-2)", "conclusion": "success"},
                {"id": 13, "name": "Bazel (workerd-3)", "conclusion": "failure"},
                {"id": 14, "name": "Bazel (node)", "conclusion": "success"},
                {"id": 15, "name": "Private Bazel / Test private targets shard 0", "conclusion": "success"},
                {"id": 16, "name": "Bazel (browser-2)", "conclusion": "success"},
            ],
            2: [
                {"id": 21, "name": "Bazel (workerd-1)", "conclusion": "success"},
                {"id": 22, "name": "Bazel (browser)", "conclusion": "success"},
            ],
        }
        if logs is None:
            logs = {
                self.log(11): self.lines(
                    "//a/test:backup_test      PASSED in 160.4s",
                    "//a/test:jobs_test        (cached) PASSED in 3.0s",
                    "Executed 1 out of 2 tests: 2 tests pass.",
                ),
                self.log(12): self.lines(
                    "//b:gate_test   PASSED in 0.2s", "//b:flaky_test   FLAKY, failed in 1 out of 2 in 9.0s"
                ),
                self.log(13): self.lines("//c:broken_test   FAILED in 4.0s"),
                self.log(16): self.lines("//ui/web:ui_check   PASSED in 12.4s"),
                self.log(21): self.lines(
                    "//a/test:backup_test      PASSED in 150.0s", "//a/test:jobs_test        PASSED in 6.0s"
                ),
                self.log(22): self.lines("//ui/web:ui_check   PASSED in 13.6s"),
            }
        return FakeGitHub(
            {
                "repos/o/r": {"private": False},
                self.RUNS: {"workflow_runs": [{"id": 1}, {"id": 2}, {"id": 3}]},
                **{self.jobs(run): {"total_count": len(items), "jobs": items} for run, items in jobs.items()},
            },
            logs,
        )

    def run_main(self, arguments, github):
        stdout = io.StringIO()
        with contextlib.redirect_stderr(io.StringIO()) as stderr:
            code = metrics.main(["durations", "--repo", "o/r", "--runs", "2", *arguments], github=github, stdout=stdout)
        return code, stdout.getvalue(), stderr.getvalue()

    def test_summary_lines_of_passed_public_tests_only(self):
        stamp = "2026-12-03T03:10:00Z "
        log = "\n".join(
            [
                "\ufeff" + stamp + "//a:one_test        PASSED in 12.5s",
                stamp + "  //a:two_test (cached) PASSED in 3.0s",
                "//a:three_test PASSED in 1s",
                stamp + "//a:four_test   FAILED in 2.0s",
                stamp + "//a:five_test   FLAKY, failed in 1 out of 2 in 9.0s",
                stamp + "@private//x:y_test   PASSED in 5.0s",
                stamp + "@@private//x:y_test   PASSED in 5.0s",
                stamp + "//a:six_test   PASSED in 5.0s (with a suffix)",
                stamp + "INFO: //a:seven_test PASSED in 5.0s",
            ]
        )
        self.assertEqual(
            metrics.passed_seconds(log), {"//a:one_test": 12.5, "//a:two_test": 3.0, "//a:three_test": 1.0}
        )

    def test_medians_are_whole_positive_seconds_sorted_by_label(self):
        self.assertEqual(
            list(metrics.median_seconds({"//b:t": [0.2], "//a:t": [10.0, 30.0, 20.0, 41.0]}).items()),
            [("//a:t", 25), ("//b:t", 1)],
        )
        for label in ("//private/x:y_test", "//private:y_test", "//a:b@c"):
            with self.subTest(label=label), self.assertRaises(metrics.DataError) as raised:
                metrics.median_seconds({label: [1.0]})
            self.assertNotIn(label, str(raised.exception))

    def test_the_file_holds_medians_of_successful_workerd_and_browser_shards_of_green_main_pushes(self):
        github = self.github()
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "test_durations.json"
            code, stdout, stderr = self.run_main(["--output", str(output)], github)
            self.assertEqual(code, 0, stderr)
            self.assertEqual(stdout, "")
            text = output.read_text()
            self.assertEqual(os.listdir(directory), ["test_durations.json"])
            self.assertEqual(output.stat().st_mode & 0o777, 0o644)
        document = json.loads(text)
        self.assertEqual(text, json.dumps(document, indent=2) + "\n")
        self.assertEqual(
            document["seconds"],
            {"//a/test:backup_test": 155, "//a/test:jobs_test": 4, "//b:gate_test": 1, "//ui/web:ui_check": 13},
        )
        self.assertIn("last 2 successful main push runs", document["source"])
        self.assertIn("4 tests from 5 shard logs in 2 main runs", stderr)
        # Run 3 is beyond --runs; only the successful workerd and browser logs are read, never a private job's.
        self.assertNotIn(self.jobs(3), github.paths)
        self.assertEqual(
            [path for path in github.paths if path.endswith("/logs")],
            [self.log(11), self.log(12), self.log(16), self.log(21), self.log(22)],
        )

        code, stdout, _ = self.run_main([], self.github())
        self.assertEqual((code, stdout), (0, text))

    def test_refusals_and_empty_logs_write_nothing(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "test_durations.json"
            private = FakeGitHub({"repos/x/y": {"private": True}})
            code, _, _ = self.run_main(["--repo", "x/y", "--output", str(output)], private)
            self.assertEqual((code, private.paths), (2, ["repos/x/y"]))
            code, _, stderr = self.run_main(["--output", str(output)], self.github(logs={}))
            self.assertEqual(code, 1)
            self.assertIn("No workerd or browser test times", stderr)
            leaked = self.github(logs={self.log(11): "//private/x:y_test PASSED in 3.0s\n"})
            code, _, stderr = self.run_main(["--output", str(output)], leaked)
            self.assertEqual(code, 1)
            self.assertNotIn("//private/x", stderr)
            self.assertEqual(self.run_main(["--runs", "0"], self.github())[0], 2)
            code, _, stderr = self.run_main(["--output", str(Path(directory) / "missing" / "file.json")], self.github())
            self.assertEqual(code, 1)
            self.assertIn("No such file or directory", stderr)
            self.assertEqual(os.listdir(directory), [])


def worker_zip(app, tree, *, archive=b"worker archive", recorded=None):
    """A Worker artifact as `artifact.py build` uploads it: the archive and its manifest."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as bundle:
        manifest = {
            "app": app,
            "tree": tree,
            "source_sha": "0" * 40,
            "archive_sha256": recorded or hashlib.sha256(archive).hexdigest(),
        }
        bundle.writestr("manifest.json", json.dumps(manifest, sort_keys=True) + "\n")
        bundle.writestr("worker.tar.gz", archive)
    return buffer.getvalue()


class ReuseShadow(unittest.TestCase):
    """`metrics.py reuse` aggregates the logged decisions of recent main pushes from recorded API answers only."""

    TREE_A = "a" * 40
    TREE_B = "b" * 40
    RUNS = "repos/o/r/actions/workflows/ci.yml/runs?branch=main&event=push&status=completed&per_page=4&page=1"

    @staticmethod
    def jobs(run_id):
        return f"repos/o/r/actions/runs/{run_id}/jobs?filter=latest&per_page=50&page=1"

    @staticmethod
    def artifacts(run_id):
        return f"repos/o/r/actions/runs/{run_id}/artifacts?per_page=100"

    @staticmethod
    def zip_path(artifact_id):
        return f"repos/o/r/actions/artifacts/{artifact_id}/zip"

    @staticmethod
    def job(job_id, name, minutes_=0, conclusion="success"):
        start = dt.datetime(2026, 12, 3, 10, 0, tzinfo=dt.UTC)
        return {
            "id": job_id,
            "name": name,
            "conclusion": conclusion,
            "started_at": metrics.iso(start),
            "completed_at": metrics.iso(start + dt.timedelta(minutes=minutes_)),
        }

    @staticmethod
    def log(*decisions, extra=()):
        rows = [*extra, *(releases.shadow_line(decision) for decision in decisions)]
        return "\ufeff" + "".join(f"2026-12-03T10:00:00.1234567Z {row}\n" for row in rows)

    def decision(self, scope, reason, tree, run_id="", head=""):
        return {
            "mode": "sha",
            "tree": tree,
            "base": "c" * 40,
            "scope": scope,
            "reason": reason,
            "run_id": run_id,
            "branch_head_sha": head,
            "run_url": "https://github.com/o/r/actions/runs/1",
        }

    def github(self):
        a, b = self.TREE_A, self.TREE_B
        jobs = {
            # Full scope against branch run 201.
            301: [
                self.job(3011, "Changes", 2),
                self.job(3012, "Bazel (node)", 5),
                self.job(3013, "Bazel (workerd-1)", 4),
                self.job(3014, "Bazel (cpu)", 3),
                self.job(3015, "Bazel (${{ matrix.group }})", 0, "skipped"),
                self.job(3016, "Build artifact (worker, tasks)", 2),
                self.job(3017, "Build artifact (image, newsletter)", 3),
                self.job(3018, "Private Bazel / Test private targets shard 0", 6),
                self.job(3019, "Build Home artifact for private publication", 1.5),
                self.job(3020, "Bazel (container)", 2),
            ],
            # Partial scope against branch run 202.
            302: [self.job(3021, "Changes", 2), self.job(3022, "Bazel (node)", 7)],
            # Before the shadow: no decision line, only malformed or forged ones.
            303: [self.job(3031, "Changes", 2)],
            # No green branch run of the tree.
            304: [self.job(3041, "Changes", 2), self.job(3042, "Bazel (python)", 9)],
        }
        texts = {
            "repos/o/r/actions/jobs/3011/logs": self.log(
                self.decision("none", "NO_GREEN_TREE_RUN", a),
                self.decision("full", "SAME_TREE_SAME_BASE", a, "201", "d" * 40),
                extra=("base=" + "c" * 40,),
            ),
            "repos/o/r/actions/jobs/3021/logs": self.log(
                self.decision("partial", "SAME_TREE_OTHER_BASE", b, "202", "e" * 40)
            ),
            "repos/o/r/actions/jobs/3031/logs": self.log(
                extra=(
                    "REUSE_SHADOW {not json",
                    'REUSE_SHADOW {"mode":"sha","scope":"everything"}',
                    "REUSE_SHADOW " + json.dumps({**self.decision("full", "SAME_TREE_SAME_BASE", a), "run_id": ""}),
                    "REUSE_SHADOW " + json.dumps({**self.decision("none", "X", a), "branch_head_sha": "feature/x"}),
                    "echo REUSE_SHADOW " + json.dumps(self.decision("none", "X", a)),
                )
            ),
            "repos/o/r/actions/jobs/3041/logs": self.log(self.decision("none", "NO_GREEN_TREE_RUN", "f" * 40)),
        }
        listings = {
            301: [
                ("worker-tasks-" + a, 5001),
                ("worker-storage-" + a, 5002),
                ("worker-dashboard-" + a, 5003),
                ("bazel-plan-" + a, 5004),
                ("newsletter-image-" + "1" * 40, 5005),
            ],
            201: [
                ("worker-tasks-" + a, 6001),
                ("worker-storage-" + a, 6002),
                ("worker-links-" + a, 6003),
                ("worker-tasks-" + b, 6004),
                ("worker-recall-" + a, 6005, True),
                ("worker-dashboard-" + a, 6006, True),
            ],
            302: [("worker-tasks-" + b, 5101), ("worker-mail-hero-" + b, 5102)],
            202: [("worker-tasks-" + b, 6101), ("worker-mail-hero-" + b, 6102)],
        }
        binaries = {
            self.zip_path(5001): worker_zip("tasks", a, archive=b"tasks"),
            self.zip_path(6001): worker_zip("tasks", a, archive=b"tasks"),
            self.zip_path(5002): worker_zip("storage", a, archive=b"storage main"),
            self.zip_path(6002): worker_zip("storage", a, archive=b"storage branch"),
            self.zip_path(5101): worker_zip("tasks", b, archive=b"tasks"),
            # Its manifest does not describe its own archive.
            self.zip_path(6101): worker_zip("tasks", b, archive=b"tasks", recorded="0" * 64),
            self.zip_path(5102): b"not a zip",
            self.zip_path(6102): worker_zip("mail-hero", b),
        }
        routes = {
            "repos/o/r": {"private": False},
            self.RUNS: {"workflow_runs": [{"id": run_id, "head_sha": str(run_id) * 13 + "0"} for run_id in jobs]},
            **{self.jobs(run_id): {"total_count": len(items), "jobs": items} for run_id, items in jobs.items()},
            **{
                self.artifacts(run_id): {
                    "artifacts": [
                        {"id": entry[1], "name": entry[0], "expired": entry[2] if len(entry) > 2 else False}
                        for entry in entries
                    ]
                }
                for run_id, entries in listings.items()
            },
        }
        return FakeGitHub(routes, texts, binaries)

    def run_main(self, arguments, github):
        stdout = io.StringIO()
        with contextlib.redirect_stderr(io.StringIO()) as stderr:
            code = metrics.main(["reuse", "--repo", "o/r", "--runs", "4", *arguments], github=github, stdout=stdout)
        return code, stdout.getvalue(), stderr.getvalue()

    def test_decisions_savings_and_archive_digests_are_counted(self):
        github = self.github()
        code, stdout, stderr = self.run_main(["--json"], github)
        self.assertEqual(code, 0, stderr)
        self.assertEqual(
            json.loads(stdout),
            {
                "main_runs": 4,
                "decisions": 3,
                "without_decision": 1,
                "modes": {"sha": 3},
                "scopes": {"full": 1, "partial": 1, "merged": 0, "none": 1},
                "reasons": {"NO_GREEN_TREE_RUN": 1, "SAME_TREE_OTHER_BASE": 1, "SAME_TREE_SAME_BASE": 1},
                "full_share": 0.3333,
                "would_save_minutes": {
                    "full_runs": 1,
                    "public_checks": 9.0,
                    "worker_artifacts": 2.0,
                    "private_tests": 6.0,
                    "total": 17.0,
                    "per_full_run": {"n": 1, "p50": 17.0, "p90": 17.0},
                },
                # Every decision here is a sha-mode shadow: main acted on none of them.
                "still_ran_minutes": {
                    "full_runs": 0,
                    "public_checks": 0,
                    "worker_artifacts": 0,
                    "private_tests": 0,
                    "total": 0,
                    "per_full_run": {"n": 0, "p50": None, "p90": None},
                },
                "archives": {
                    "checked": True,
                    "decisions_to_compare": 2,
                    # Run 302's pairs are invalid or unreadable: no digest was compared.
                    "decisions_compared": 1,
                    "decisions_unchecked": 1,
                    "match": 1,
                    "mismatch": 1,
                    "invalid": 1,
                    "unreadable": 1,
                    # dashboard: main's archive is listed, the branch's expired.
                    "expired": 1,
                    # links only in the branch run, recall only in the branch run (expired).
                    "unpaired": 2,
                    "differences": [
                        {"main_run": 301, "branch_run": 201, "app": "storage", "status": "mismatch"},
                        {"main_run": 302, "branch_run": 202, "app": "mail-hero", "status": "unreadable"},
                        {"main_run": 302, "branch_run": 202, "app": "tasks", "status": "invalid"},
                    ],
                },
            },
        )
        # Only the Changes logs are read, and only the archives of one tree in both runs are downloaded.
        self.assertEqual(
            [path for path in github.paths if path.endswith("/logs")],
            [f"repos/o/r/actions/jobs/{job}/logs" for job in (3011, 3021, 3031, 3041)],
        )
        self.assertEqual(
            sorted(path for path in github.paths if path.endswith("/zip")),
            sorted(self.zip_path(item) for item in (5001, 6001, 5002, 6002, 5101, 6101, 5102, 6102)),
        )
        self.assertNotIn(self.artifacts(304), github.paths)

        code, text, _ = self.run_main([], self.github())
        self.assertEqual(code, 0)
        self.assertIn("4 main push runs, 3 with a decision", text)
        self.assertIn("scope: full 1 (33.3%), partial 1, merged 0, none 1", text)
        self.assertIn("would-be saved on 1 full-scope runs: 17 runner min", text)
        self.assertIn("sha mode (shadow), would-be saved on 1 full-scope runs: 17 runner min", text)
        self.assertIn("tree mode (acted on), still ran on 0 full-scope runs: 0 runner min", text)
        self.assertIn("1 of 2 full or partial decisions compared digests (1 without:", text)
        self.assertIn("1 match, 1 mismatch, 1 invalid, 1 unreadable, 1 expired, 2 unpaired", text)
        self.assertIn("mismatch: storage (main run 301, branch run 201)", text)
        self.assertNotIn("feature", text)

    def test_without_archives_nothing_is_downloaded(self):
        github = self.github()
        code, stdout, _ = self.run_main(["--json", "--no-archives"], github)
        self.assertEqual(code, 0)
        report = json.loads(stdout)
        self.assertEqual(report["archives"]["checked"], False)
        self.assertEqual(report["archives"]["decisions_compared"], 0)
        self.assertEqual(report["archives"]["decisions_unchecked"], 2)
        self.assertFalse([path for path in github.paths if "/artifacts" in path])
        self.assertEqual(report["scopes"], {"full": 1, "partial": 1, "merged": 0, "none": 1})

    def test_a_run_github_no_longer_serves_leaves_its_apps_unpaired(self):
        def answer(status):
            def read(path):
                raise metrics.GitHubError(status)

            return read

        listing = {"artifacts": [{"id": 5001, "name": "worker-tasks-" + self.TREE_A, "expired": False}]}
        github = FakeGitHub({self.artifacts(301): listing, self.artifacts(201): answer(404)})
        self.assertEqual(
            metrics.compare_archives(github, "o/r", 301, "201", self.TREE_A), [{"app": "tasks", "status": "unpaired"}]
        )
        github = FakeGitHub({self.artifacts(301): listing, self.artifacts(201): answer(502)})
        with self.assertRaises(metrics.GitHubError):
            metrics.compare_archives(github, "o/r", 301, "201", self.TREE_A)

    def test_expired_archives_and_failed_lookups_are_counted_not_hidden(self):
        # A step that could not read its own tree logs it empty, with a failed lookup; nothing else may omit it.
        failed = {**self.decision("none", metrics.LOOKUP_FAILED, ""), "private_check": False}
        self.assertEqual(metrics.LOOKUP_FAILED, releases.REUSE_LOOKUP_FAILED)
        self.assertEqual(metrics.shadow_decision(self.log(failed)), {key: failed[key] for key in releases.SHADOW_KEYS})
        for scope, reason, run_id, head in (
            ("none", "NO_GREEN_TREE_RUN", "", ""),
            ("full", "SAME_TREE_SAME_BASE", "201", "d" * 40),
            ("full", metrics.LOOKUP_FAILED, "201", "d" * 40),
        ):
            with self.subTest(scope=scope, reason=reason):
                self.assertIsNone(metrics.shadow_decision(self.log(self.decision(scope, reason, "", run_id, head))))

        # Both runs' archives expired after 7 days: listed, but nothing to compare.
        listing = {"artifacts": [{"id": 5001, "name": "worker-tasks-" + self.TREE_A, "expired": True}]}
        github = FakeGitHub({self.artifacts(301): listing, self.artifacts(201): listing})
        expired = metrics.compare_archives(github, "o/r", 301, "201", self.TREE_A)
        self.assertEqual(expired, [{"app": "tasks", "status": "expired"}])
        self.assertFalse([path for path in github.paths if path.endswith("/zip")])

        full = self.decision("full", "SAME_TREE_SAME_BASE", self.TREE_A, "201", "d" * 40)
        rows = [
            {"run_id": 301, "decision": full, "saved": dict.fromkeys(metrics.SAVED_PARTS, 1.0), "archives": expired},
            # No Worker archive in either run (never built, or GitHub stopped listing them).
            {"run_id": 302, "decision": full, "saved": dict.fromkeys(metrics.SAVED_PARTS, 1.0), "archives": []},
            {"run_id": 303, "decision": failed, "saved": None, "archives": []},
        ]
        report = metrics.compute_reuse_shadow(rows)
        self.assertEqual(report["reasons"], {"REUSE_LOOKUP_FAILED": 1, "SAME_TREE_SAME_BASE": 2})
        self.assertEqual(
            {
                key: report["archives"][key]
                for key in (
                    "decisions_to_compare",
                    "decisions_compared",
                    "decisions_unchecked",
                    "expired",
                    "match",
                    "mismatch",
                )
            },
            {
                "decisions_to_compare": 2,
                "decisions_compared": 0,
                "decisions_unchecked": 2,
                "expired": 1,
                "match": 0,
                "mismatch": 0,
            },
        )
        text = metrics.render_reuse(report)
        self.assertIn("0 of 2 full or partial decisions compared digests (2 without:", text)
        self.assertIn("reasons: REUSE_LOOKUP_FAILED 1", text)

    def test_full_scope_minutes_are_split_by_mode(self):
        """In sha mode a full decision is a shadow, so its jobs are what main would have skipped; in tree mode main
        acted on it, so they are what main still ran. A window spanning the switch reports the two apart."""

        def row(run_id, mode, minutes):
            decision = {**self.decision("full", "SAME_TREE_SAME_BASE", self.TREE_A, "201", "d" * 40), "mode": mode}
            return {
                "run_id": run_id,
                "decision": decision,
                "archives": [],
                "saved": {"public_checks": minutes, "worker_artifacts": 1.0, "private_tests": 2.0},
            }

        none = {**self.decision("none", "NO_GREEN_TREE_RUN", self.TREE_A), "mode": "tree"}
        rows = [
            row(301, "sha", 20.0),
            row(302, "sha", 4.0),
            row(303, "tree", 0.0),
            {"run_id": 304, "decision": none, "saved": None, "archives": []},
        ]
        report = metrics.compute_reuse_shadow(rows)
        self.assertEqual(report["modes"], {"sha": 2, "tree": 2})
        self.assertEqual(report["scopes"], {"full": 3, "partial": 0, "merged": 0, "none": 1})
        self.assertEqual(
            report["would_save_minutes"],
            {
                "full_runs": 2,
                "public_checks": 24.0,
                "worker_artifacts": 2.0,
                "private_tests": 4.0,
                "total": 30.0,
                "per_full_run": {"n": 2, "p50": 15.0, "p90": 21.4},
            },
        )
        self.assertEqual(
            report["still_ran_minutes"],
            {
                "full_runs": 1,
                "public_checks": 0.0,
                "worker_artifacts": 1.0,
                "private_tests": 2.0,
                "total": 3.0,
                "per_full_run": {"n": 1, "p50": 3.0, "p90": 3.0},
            },
        )
        text = metrics.render_reuse(report)
        self.assertIn("sha mode (shadow), would-be saved on 2 full-scope runs: 30 runner min (public checks 24,", text)
        self.assertIn(
            "tree mode (acted on), still ran on 1 full-scope runs: 3 runner min (public checks 0, "
            "Worker archives 1, private tests 2); per run p50 3, p90 3",
            text,
        )

    def test_the_parser_reads_exactly_what_the_baseline_step_prints(self):
        decision = {**self.decision("full", "SAME_TREE_SAME_BASE", self.TREE_A, "201", "d" * 40), "private_check": True}
        stream = io.StringIO()
        releases.report_shadow(decision, "", stream)
        expected = {key: decision[key] for key in releases.SHADOW_KEYS}
        self.assertEqual(metrics.shadow_decision(stream.getvalue()), expected)
        self.assertEqual(tuple(metrics.SHADOW_FIELDS), releases.SHADOW_KEYS)
        self.assertIsNone(metrics.shadow_decision("base=" + "c" * 40 + "\n"))

    def test_merged_scope_is_counted_without_an_archive_comparison(self):
        """A merged decision names the newest merged pull request's run, whose tree differs from main's: it counts
        as its own scope, and its archives are never compared with main's (they cannot be the same)."""
        merged = {
            **self.decision(releases.MERGED, releases.MERGED_ONTO_NEWER_MAIN, self.TREE_A, "201", "d" * 40),
            "merged": [{"head": "d" * 40, "run_id": "201", "plan": {}}],
        }
        stream = io.StringIO()
        releases.report_shadow(merged, "", stream)
        decision = metrics.shadow_decision(stream.getvalue())
        self.assertEqual(decision, {key: merged[key] for key in releases.SHADOW_KEYS})
        report = metrics.compute_reuse_shadow([{"run_id": 301, "decision": decision, "saved": None, "archives": []}])
        self.assertEqual(report["scopes"], {"full": 0, "partial": 0, "merged": 1, "none": 0})
        self.assertEqual(report["archives"]["decisions_to_compare"], 0)
        self.assertIn("merged 1, none 0", metrics.render_reuse(report))

    def test_refusals_and_bad_arguments(self):
        private = FakeGitHub({"repos/x/y": {"private": True}})
        code, _, _ = self.run_main(["--repo", "x/y"], private)
        self.assertEqual((code, private.paths), (2, ["repos/x/y"]))
        self.assertEqual(self.run_main(["--runs", "0"], self.github())[0], 2)


def lane_snapshot():
    """Synthetic: an old-mode pin, eleven quiet new-mode pushes (one a pin), and the lane runs that followed."""

    def ci(identifier, sha, created, *, mode="new", pin="no-pin", release=False, artifact=False, deferred=False):
        return {
            "id": identifier,
            "head_sha": sha,
            "created_at": created,
            "conclusion": "success",
            "mode": mode,
            "private_release": release,
            "home_artifact": artifact,
            "home_deferred": deferred,
            "pin_class": pin,
        }

    def lane(
        identifier,
        sha,
        created,
        *,
        event="workflow_run",
        mode="new",
        conclusion="success",
        settled=False,
        deferred=False,
        released=False,
        home=None,
        deferral=None,
    ):
        return {
            "id": identifier,
            "head_sha": sha,
            "event": event,
            "status": "completed",
            "conclusion": conclusion,
            "created_at": created,
            "mode": mode,
            "settled": settled,
            "deferred": deferred,
            "released": released,
            "home_deployed": home is not None,
            "home_reason": home or None,
            "deferral_reason": deferral,
        }

    rows = [ci(100, "0" * 40, "2026-12-17T08:00:00Z", mode="old", pin="pin-only", release=True, artifact=True)]
    rows += [ci(101 + index, f"{index + 1:x}" * 40, f"2026-12-18T{index + 8:02}:00:00Z") for index in range(10)]
    rows.append(ci(120, "f" * 40, "2026-12-19T10:00:00Z", pin="pin+md", deferred=True))
    rows.append(ci(121, "e" * 40, "2026-12-20T10:00:00Z", pin=None))
    lanes = [
        lane(200, "0" * 40, "2026-12-17T09:00:00Z", mode="old"),
        # The pin's lane run deferred for the freeze; the next morning's daily run released it and redeployed Home.
        lane(201, "f" * 40, "2026-12-19T11:00:00Z", deferred=True, deferral="freeze"),
        lane(202, "f" * 40, "2026-12-19T11:30:00Z", event="workflow_dispatch", mode=None, conclusion="failure"),
        lane(203, "f" * 40, "2026-12-20T01:00:00Z", event="schedule", settled=True, released=True, home="digest"),
        lane(204, "e" * 40, "2026-12-20T11:00:00Z", settled=True, released=True),
        # A forced Home redeploy whose comparison log has expired.
        lane(205, "e" * 40, "2026-12-21T11:00:00Z", event="workflow_dispatch", settled=True, home=""),
        lane(206, "e" * 40, "2026-12-22T11:00:00Z", deferred=True, deferral="busy"),
        lane(207, "e" * 40, "2026-12-22T12:00:00Z", conclusion="skipped", mode=None),
    ]
    return {
        "schema": 1,
        "repo": "o/r",
        "window": {"since": "2026-12-15T00:00:00Z", "until": "2026-12-30T00:00:00Z"},
        "ci": rows,
        "lane": lanes,
    }


class LaneAdoption(unittest.TestCase):
    def test_the_report_counts_ci_private_jobs_lane_releases_home_reasons_and_replays(self):
        report = metrics.compute_lane(lane_snapshot())
        self.assertEqual(
            report["ci"],
            {
                "new": {
                    "runs": 12,
                    "private_release": 0,
                    "home_artifact": 0,
                    "home_deferred": 1,
                    "by_pin_class": {
                        "pin+md": {"runs": 1, "private_release": 0, "home_artifact": 0},
                        "no-pin": {"runs": 10, "private_release": 0, "home_artifact": 0},
                        "unknown": {"runs": 1, "private_release": 0, "home_artifact": 0},
                    },
                },
                "old": {
                    "runs": 1,
                    "private_release": 1,
                    "home_artifact": 1,
                    "home_deferred": 0,
                    "by_pin_class": {"pin-only": {"runs": 1, "private_release": 1, "home_artifact": 1}},
                },
            },
        )
        self.assertEqual(
            report["mode"], {"new_pushes": 12, "old_pushes": 1, "first_new": "2026-12-18T08:00:00Z", "old_after_new": 0}
        )
        self.assertEqual(
            report["pins"],
            [
                {
                    "run_id": 100,
                    "commit": "0" * 12,
                    "mode": "old",
                    "pin_class": "pin-only",
                    "private_release": True,
                    "home_artifact": True,
                    "lane_run_id": 200,
                    "lane_settled": False,
                    "lane_released": False,
                    "lane_home": None,
                },
                {
                    "run_id": 120,
                    "commit": "f" * 12,
                    "mode": "new",
                    "pin_class": "pin+md",
                    "private_release": False,
                    "home_artifact": False,
                    "lane_run_id": 201,
                    "lane_settled": False,
                    "lane_released": False,
                    "lane_home": None,
                },
            ],
        )
        self.assertEqual(
            report["lane"],
            {
                "runs": 8,
                "new_mode": 5,
                "old_mode": 1,
                "settled": 3,
                "deferred": 2,
                "released": 2,
                "failed": 1,
                "by_event": {"schedule": 1, "workflow_dispatch": 1, "workflow_run": 3},
            },
        )
        self.assertEqual(report["home_redeploys"], {"total": 2, "by_reason": {"digest": 1, "unknown": 1}})
        self.assertEqual(
            report["deferrals"],
            [
                {"run_id": 201, "reason": "freeze", "replayed_by": 203, "replay_event": "schedule", "hours": 14.0},
                {"run_id": 206, "reason": "busy", "replayed_by": None, "replay_event": None, "hours": None},
            ],
        )
        self.assertEqual(
            report["criteria"],
            {
                "new_mode_pushes_without_private_jobs": {
                    "value": 12,
                    "required": 10,
                    "with_private_jobs": 0,
                    "met": True,
                },
                "lane_releases": {"value": 2, "required": 2, "met": True},
                # A redeploy whose reason the expired log no longer shows does not count as one of the three.
                "home_redeploys_on_digest_owed_or_force_home": {"value": 1, "other": 1, "met": False},
            },
        )
        text = metrics.render_lane(report)
        self.assertIn("criterion lane_releases: 2 (met)", text)
        self.assertIn("deferral run 201 (freeze): replayed by run 203 (schedule) after 14 h", text)
        self.assertIn(
            "pin ffffffffffff (pin+md, new mode, CI run 120): private release job false, private Home "
            "artifact false; lane run 201 settled false, released false, Home not redeployed",
            text,
        )

    def test_criteria_fail_on_a_new_mode_private_job_too_few_pushes_or_releases(self):
        snapshot = lane_snapshot()
        snapshot["lane"][5]["home_reason"] = "force_home"
        self.assertTrue(all(item["met"] for item in metrics.compute_lane(snapshot)["criteria"].values()))
        # A new-mode push that still ran CI's private Home artifact.
        snapshot["ci"][3]["home_artifact"] = True
        criterion = metrics.compute_lane(snapshot)["criteria"]["new_mode_pushes_without_private_jobs"]
        self.assertEqual(criterion, {"value": 11, "required": 10, "with_private_jobs": 1, "met": False})
        snapshot = lane_snapshot()
        snapshot["ci"] = snapshot["ci"][:10]
        snapshot["lane"][4]["released"] = False
        # And an old-mode push after the first new-mode one: the variable went back.
        snapshot["ci"].append({**snapshot["ci"][0], "id": 130, "created_at": "2026-12-21T08:00:00Z"})
        report = metrics.compute_lane(snapshot)
        self.assertEqual(report["criteria"]["new_mode_pushes_without_private_jobs"]["value"], 9)
        self.assertFalse(report["criteria"]["new_mode_pushes_without_private_jobs"]["met"])
        self.assertEqual(report["criteria"]["lane_releases"], {"value": 1, "required": 2, "met": False})
        self.assertEqual(report["mode"]["old_after_new"], 1)

    def collection(self):
        ci_runs = "repos/o/r/actions/workflows/ci.yml/runs?created=A..B&per_page=100&page=1"
        lane_runs = "repos/o/r/actions/workflows/private-deploy.yml/runs?created=A..B&per_page=100&page=1"

        def jobs(*entries):
            return {
                "total_count": len(entries),
                "jobs": [
                    {"id": job_id, "name": name, "conclusion": conclusion, "run_attempt": 1}
                    for job_id, name, conclusion in entries
                ],
            }

        def run(identifier, sha, created, **extra):
            return {
                "id": identifier,
                "head_sha": sha,
                "head_branch": "main",
                "event": "push",
                "status": "completed",
                "conclusion": "success",
                "created_at": created,
                "display_title": SENTINEL + "title",
                **extra,
            }

        routes = {
            ci_runs: {
                "total_count": 6,
                "workflow_runs": [
                    run(11, "a" * 40, "2026-12-18T08:00:00Z"),
                    run(12, "b" * 40, "2026-12-18T09:00:00Z"),
                    run(13, "c" * 40, "2026-12-18T10:00:00Z", head_branch=SENTINEL + "branch"),
                    run(14, "d" * 40, "2026-12-18T11:00:00Z", event="workflow_dispatch"),
                    run(15, "e" * 40, "2026-12-18T12:00:00Z"),
                    run(16, "f" * 40, "2026-12-18T07:00:00Z"),
                ],
            },
            "repos/o/r/actions/runs/11/jobs?filter=latest&per_page=50&page=1": jobs(
                (1, "Private release in the private lane", "success"),
                (2, "Defer Home to the private lane", "success"),
                (3, "Private deploy", "skipped"),
                (4, metrics.HOME_ARTIFACT, "skipped"),
                (5, "Dashboard deploy / dashboard production release", "success"),
            ),
            "repos/o/r/actions/runs/12/jobs?filter=latest&per_page=50&page=1": jobs(
                (6, "Private release in the private lane", "skipped"),
                (7, "Private deploy / Release pinned private sources", "success"),
                (8, metrics.HOME_ARTIFACT, "success"),
            ),
            # The single path: no release marker and none of CI's own private release jobs.
            "repos/o/r/actions/runs/15/jobs?filter=latest&per_page=50&page=1": jobs(
                (9, "Defer Home to the private lane", "skipped"),
                (10, "Dashboard deploy / dashboard production release", "success"),
            ),
            # Before the release marker existed: CI's own private release, skipped with nothing to release.
            "repos/o/r/actions/runs/16/jobs?filter=latest&per_page=50&page=1": jobs(
                (17, "Private deploy", "skipped"), (18, metrics.HOME_ARTIFACT, "success")
            ),
            lane_runs: {
                "total_count": 4,
                "workflow_runs": [
                    run(21, "a" * 40, "2026-12-18T09:00:00Z", event="workflow_run"),
                    run(22, "a" * 40, "2026-12-18T09:30:00Z", event="schedule"),
                    run(23, "b" * 40, "2026-12-18T10:00:00Z", event="workflow_run", conclusion="skipped"),
                    run(
                        24, "b" * 40, "2026-12-18T10:30:00Z", event="workflow_dispatch", head_branch=SENTINEL + "branch"
                    ),
                ],
            },
            "repos/o/r/actions/runs/21/jobs?filter=latest&per_page=50&page=1": jobs(
                (31, "Admit the private release", "success"),
                (32, "Private deploy / Release pinned private sources", "success"),
                (33, "Compare Home's private inputs", "success"),
                (34, "Dashboard deploy / dashboard production release", "success"),
                (35, "Private lane settled", "success"),
                (36, "Private lane deferred", "skipped"),
                (37, "Report the shadow comparison", "skipped"),
            ),
            "repos/o/r/actions/runs/22/jobs?filter=latest&per_page=50&page=1": jobs(
                (41, "Admit the private release", "success"),
                (42, "Private lane deferred", "success"),
                (43, "Private lane settled", "skipped"),
            ),
        }
        texts = {
            "repos/o/r/actions/jobs/33/logs": (
                "﻿2026-12-18T09:05:00.1234567Z ##[group]Run python3 .github/scripts/private_lane.py home-compare\n"
                "2026-12-18T09:05:01.0000000Z PRIVATE_LANE_HOME redeploy=true reason=owed\n"
            ),
            "repos/o/r/actions/jobs/42/logs": (
                '2026-12-18T09:31:00.0000000Z   freeze|busy) echo "::notice::PRIVATE_LANE_DEFERRED '
                'reason=$LANE_ADMIT_REASON" ;;\n'
                "2026-12-18T09:31:01.0000000Z ##[notice]PRIVATE_LANE_DEFERRED reason=busy\n"
            ),
        }
        git = FakeGit(
            commits={"a" * 40, "b" * 40},
            changes={("a" * 40 + "^1", "a" * 40): ["private"], ("b" * 40 + "^1", "b" * 40): ["docs/x.md"]},
        )
        return FakeGitHub(routes, texts), git

    def test_collection_reads_conclusions_and_fixed_log_lines_only(self):
        github, git = self.collection()
        snapshot = metrics.collect_lane(github, git, "o/r", "A", "B")
        self.assertEqual(
            snapshot["ci"],
            [
                {
                    "id": 16,
                    "head_sha": "f" * 40,
                    "created_at": "2026-12-18T07:00:00Z",
                    "conclusion": "success",
                    "mode": "old",
                    "private_release": False,
                    "home_artifact": True,
                    "home_deferred": False,
                    "pin_class": None,
                },
                {
                    "id": 11,
                    "head_sha": "a" * 40,
                    "created_at": "2026-12-18T08:00:00Z",
                    "conclusion": "success",
                    "mode": "new",
                    "private_release": False,
                    "home_artifact": False,
                    "home_deferred": True,
                    "pin_class": "pin-only",
                },
                {
                    "id": 12,
                    "head_sha": "b" * 40,
                    "created_at": "2026-12-18T09:00:00Z",
                    "conclusion": "success",
                    "mode": "old",
                    "private_release": True,
                    "home_artifact": True,
                    "home_deferred": False,
                    "pin_class": "no-pin",
                },
                {
                    "id": 15,
                    "head_sha": "e" * 40,
                    "created_at": "2026-12-18T12:00:00Z",
                    "conclusion": "success",
                    "mode": "new",
                    "private_release": False,
                    "home_artifact": False,
                    "home_deferred": False,
                    "pin_class": None,
                },
            ],
        )
        self.assertEqual(
            snapshot["lane"],
            [
                {
                    "id": 21,
                    "head_sha": "a" * 40,
                    "event": "workflow_run",
                    "status": "completed",
                    "conclusion": "success",
                    "created_at": "2026-12-18T09:00:00Z",
                    "mode": "new",
                    "settled": True,
                    "deferred": False,
                    "released": True,
                    "home_deployed": True,
                    "home_reason": "owed",
                    "deferral_reason": None,
                },
                {
                    "id": 22,
                    "head_sha": "a" * 40,
                    "event": "schedule",
                    "status": "completed",
                    "conclusion": "success",
                    "created_at": "2026-12-18T09:30:00Z",
                    "mode": "new",
                    "settled": False,
                    "deferred": True,
                    "released": False,
                    "home_deployed": False,
                    "home_reason": None,
                    "deferral_reason": "busy",
                },
                {
                    "id": 23,
                    "head_sha": "b" * 40,
                    "event": "workflow_run",
                    "status": "completed",
                    "conclusion": "skipped",
                    "created_at": "2026-12-18T10:00:00Z",
                    "mode": None,
                    "settled": False,
                    "deferred": False,
                    "released": False,
                    "home_deployed": False,
                    "home_reason": None,
                    "deferral_reason": None,
                },
            ],
        )
        # A skipped run's jobs, a branch run and a dispatch of CI are never read; nothing private or personal is kept.
        self.assertFalse(
            any("/runs/23/" in path or "/runs/13/" in path or "/runs/14/" in path for path in github.paths)
        )
        self.assertNotIn(SENTINEL, json.dumps(snapshot))
        self.assertNotIn(SENTINEL, json.dumps(metrics.compute_lane(snapshot)))

    def test_cli_reads_a_saved_snapshot_and_refuses_in_repository_writes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = (Path(directory) / "checkout").resolve()
            root.mkdir()
            saved = Path(directory) / "lane.json"
            saved.write_text(json.dumps(lane_snapshot()))

            def run(arguments, **kwargs):
                output = io.StringIO()
                with contextlib.redirect_stderr(io.StringIO()):
                    code = metrics.main(
                        ["lane", *arguments],
                        roots=lambda _: [root],
                        now=lambda: dt.datetime(2026, 12, 30, tzinfo=dt.UTC),
                        stdout=output,
                        **kwargs,
                    )
                return code, output.getvalue()

            code, text = run(["--snapshot", str(saved), "--json"])
            self.assertEqual(code, 0)
            self.assertEqual(json.loads(text), metrics.compute_lane(lane_snapshot()))
            code, text = run(["--snapshot", str(saved)])
            self.assertEqual((code, text), (0, metrics.render_lane(metrics.compute_lane(lane_snapshot()))))
            self.assertEqual(run(["--snapshot", str(saved), "--save-snapshot", str(root / "lane.json")])[0], 2)
            self.assertEqual(run(["--snapshot", str(saved), "--since", "2026-12-31"])[0], 2)
            self.assertEqual(run(["--no-such-flag"])[0], 2)
            self.assertEqual(list(root.iterdir()), [])
            private = FakeGitHub({"repos/x/y": {"private": True}})
            self.assertEqual(run(["--repo", "x/y"], github=private, git=FakeGit())[0], 2)
            self.assertEqual(private.paths, ["repos/x/y"])
            # Collected live with the default window (the last 15 days), then saved outside the repository.
            github, git = self.collection()
            window = "created=2026-12-15T00:00:00Z..2026-12-30T00:00:00Z&per_page=100&page=1"
            github.routes = {
                path.replace("created=A..B&per_page=100&page=1", window): value for path, value in github.routes.items()
            }
            github.routes["repos/o/r"] = {"private": False}
            outside = Path(directory) / "collected.json"
            code, text = run(["--repo", "o/r", "--save-snapshot", str(outside)], github=github, git=git)
            self.assertEqual(code, 0)
            self.assertEqual(
                json.loads(outside.read_text())["window"],
                {"since": "2026-12-15T00:00:00Z", "until": "2026-12-30T00:00:00Z"},
            )
            self.assertIn("Home redeploys from the lane: 1 (owed 1)", text)


class Refusals(unittest.TestCase):
    def run_main(self, arguments, root, **kwargs):
        with contextlib.redirect_stderr(io.StringIO()):
            return metrics.main(
                arguments,
                roots=lambda _: [root],
                now=lambda: dt.datetime(2026, 1, 6, tzinfo=dt.UTC),
                stdout=io.StringIO(),
                **kwargs,
            )

    def test_refuses_private_repository_and_in_repo_paths(self):
        with tempfile.TemporaryDirectory() as directory:
            root = (Path(directory) / "checkout").resolve()
            root.mkdir()
            inside = root / "tools" / "snapshot.json"
            self.assertEqual(self.run_main(["--snapshot", str(FIXTURE), "--save-snapshot", str(inside)], root), 2)
            self.assertEqual(self.run_main(["--snapshot", str(FIXTURE), "--cache-dir", str(root / "c")], root), 2)
            self.assertEqual(list(root.iterdir()), [])

            private = FakeGitHub({"repos/x/y": {"private": True}})
            self.assertEqual(self.run_main(["--repo", "x/y"], root, github=private, git=FakeGit()), 2)
            self.assertEqual(private.paths, ["repos/x/y"])

            self.assertEqual(self.run_main(["--snapshot", str(FIXTURE), "--since", "2026-01-07"], root), 2)
            self.assertEqual(self.run_main(["--no-such-flag"], root), 2)
            outside = Path(directory) / "cache"
            self.assertEqual(self.run_main(["--snapshot", str(FIXTURE), "--cache-dir", str(outside)], root), 0)

    def test_git_commands_are_read_only(self):
        git = metrics.Git(Path("."), runner=lambda *args, **kwargs: completed())
        for command in ("fetch", "checkout", "commit", "update-ref", "gc"):
            with self.assertRaises(ValueError):
                git.run(command)


if __name__ == "__main__":
    unittest.main()
