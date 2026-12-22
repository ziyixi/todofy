"""The CI selector forwards impact calculation and preserves check evidence and CPU semantics."""

import contextlib
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import ClassVar
from unittest.mock import patch

import plan
import repository_cache
import run as runner


class GroupsTest(unittest.TestCase):
    def test_language_and_execution_environment_groups(self):
        xml = (
            "<query>"
            + "".join(
                f'<rule name="//a:{name}" class="{kind}"><list name="tags">'
                + "".join(f'<string value="{tag}"/>' for tag in tags)
                + "</list></rule>"
                for name, kind, tags in [
                    ("cpu", "js_test", ["cpu", "workerd"]),
                    ("browser", "js_test", ["browser"]),
                    ("browser2", "js_test", ["browser"]),
                    ("worker1", "js_test", ["workerd"]),
                    ("worker2", "js_test", ["workerd"]),
                    ("worker3", "js_test", ["workerd"]),
                    ("worker4", "js_test", ["workerd"]),
                    ("container", "py_test", ["container"]),
                    ("node", "js_test", []),
                    ("node2", "js_test", []),
                    ("node3", "js_test", []),
                    ("python", "py_test", []),
                    ("go", "go_test", []),
                    ("check", "build_test", []),
                    ("manual", "py_test", ["manual"]),
                ]
            )
            + "</query>"
        )
        labels = {
            f"//a:{name}"
            for name in (
                "cpu",
                "browser",
                "browser2",
                "worker1",
                "worker2",
                "worker3",
                "worker4",
                "container",
                "node",
                "node2",
                "node3",
                "python",
                "go",
                "check",
                "manual",
            )
        }
        with patch.object(plan, "SHARD_SECONDS", 1):
            groups = plan.target_groups(xml, labels, {})
        self.assertEqual(set(groups), set(plan.GROUPS))
        self.assertEqual(groups["cpu"], ["//a:cpu"])
        self.assertEqual(groups["check"], ["//a:check", "//a:go"])
        for index in range(1, 5):
            self.assertEqual(groups[f"workerd-{index}"], [f"//a:worker{index}"])
        self.assertEqual(groups["browser-1"], ["//a:browser"])
        self.assertEqual(groups["browser-2"], ["//a:browser2"])
        self.assertEqual([groups[shard] for shard in plan.NODE_SHARDS], [["//a:node"], ["//a:node2"], ["//a:node3"]])
        self.assertNotIn("//a:manual", [label for group in groups.values() for label in group])

    def test_workerd_shards_share_one_cache_and_omit_empty_shards(self):
        xml = (
            '<query><rule name="//a:worker" class="js_test">'
            '<list name="tags"><string value="workerd"/></list></rule></query>'
        )
        groups = plan.target_groups(xml, {"//a:worker"})
        self.assertEqual(groups, {"workerd-1": ["//a:worker"]})
        shards = {shard: [] for shard in (*plan.BROWSER_SHARDS, *plan.NODE_SHARDS, *plan.WORKERD_SHARDS)}
        # The matrix starts the longest groups first, whatever order the plan lists them in.
        self.assertEqual(
            plan.ci_matrix({"check": [], **shards}),
            {
                "include": [
                    {"group": "workerd-1", "cache": "workerd"},
                    {"group": "workerd-2", "cache": "workerd"},
                    {"group": "workerd-3", "cache": "workerd"},
                    {"group": "workerd-4", "cache": "workerd"},
                    {"group": "node-1", "cache": "node"},
                    {"group": "node-2", "cache": "node"},
                    {"group": "node-3", "cache": "node"},
                    {"group": "browser-1", "cache": "browser"},
                    {"group": "browser-2", "cache": "browser"},
                    {"group": "check", "cache": "check"},
                ]
            },
        )

    def test_equal_or_unrecorded_times_deal_sorted_labels_round_robin(self):
        labels = [f"//a:w{index}" for index in range(7)]
        expected = {
            "workerd-1": ["//a:w0", "//a:w4"],
            "workerd-2": ["//a:w1", "//a:w5"],
            "workerd-3": ["//a:w2", "//a:w6"],
            "workerd-4": ["//a:w3"],
        }
        for seconds in ({}, {"//b:other": 40}, {label: 9 for label in labels}):
            with self.subTest(seconds=seconds), patch.object(plan, "SHARD_SECONDS", 1):
                self.assertEqual(plan.pack(reversed(labels), plan.WORKERD_SHARDS, seconds), expected)
        self.assertEqual(plan.pack(["//a:w0"], plan.WORKERD_SHARDS, {}), {"workerd-1": ["//a:w0"]})

    def test_a_small_selection_takes_no_more_shards_than_its_recorded_time_fills(self):
        full = plan.SHARD_SECONDS
        for weights, shards in (
            ([10, 10, 10], 1),
            ([full], 1),
            ([full, 1], 2),
            ([full, full, 1], 3),
            ([full] * 9, 4),
            ([5 * full], 1),  # one leaf cannot be split
        ):
            seconds = {f"//a:w{index}": weight for index, weight in enumerate(weights)}
            with self.subTest(weights=weights):
                groups = plan.pack(seconds, plan.WORKERD_SHARDS, seconds)
                self.assertEqual(list(groups), list(plan.WORKERD_SHARDS[:shards]))
                self.assertEqual(sorted(label for group in groups.values() for label in group), sorted(seconds))

    def test_recorded_times_are_packed_longest_first(self):
        seconds = {
            "//a:backup": 160,
            "//a:gate": 77,
            "//a:restore": 70,
            "//a:runner": 42,
            "//a:jobs": 40,
            "//a:ops": 40,
            "//a:sync": 30,
        }
        groups = plan.pack(seconds, ("one", "two", "three"), seconds)
        self.assertEqual(
            groups,
            {
                "one": ["//a:backup"],
                "two": ["//a:gate", "//a:jobs", "//a:sync"],
                "three": ["//a:ops", "//a:restore", "//a:runner"],
            },
        )
        loads = [sum(seconds[label] for label in group) for group in groups.values()]
        self.assertLessEqual(max(loads) - min(loads), max(seconds.values()))
        # Round-robin over the sorted labels put backup, ops and sync together: 230 / 147 / 82.
        self.assertLess(max(loads), 230)

    def test_unrecorded_labels_weigh_the_median_recorded_time(self):
        seconds = {"//a:x": 10, "//a:y": 20, "//a:z": 30, "//a:w": 40}
        self.assertEqual(plan.weights(["//a:new", "//a:x"], seconds), {"//a:new": 20, "//a:x": 10})
        self.assertEqual(plan.weights(["//a:new"], {}), {"//a:new": 1})
        # Weighing 20, the new test ties y and sorts first; at 1 it would follow x onto the second shard.
        with patch.object(plan, "SHARD_SECONDS", 1):
            groups = plan.pack(["//a:new", "//a:x", "//a:y"], ("one", "two"), seconds)
        self.assertEqual(groups, {"one": ["//a:new", "//a:x"], "two": ["//a:y"]})

    def test_packing_ignores_query_order_and_keeps_shard_names_and_cache(self):
        seconds = {f"//a:t{index}": 5 + (index * 37) % 101 for index in range(20)}
        rules = [
            f'<rule name="{label}" class="js_test"><list name="tags"><string value="workerd"/></list></rule>'
            for label in sorted(seconds)
        ] + ['<rule name="//a:unit" class="js_test"/>']
        selected = {*seconds, "//a:unit", "//a:new"}
        rules.append('<rule name="//a:new" class="js_test"><list name="tags"><string value="workerd"/></list></rule>')
        expected = plan.target_groups("<query>" + "".join(rules) + "</query>", selected, seconds)
        for order in (rules[::-1], rules[1::2] + rules[::2], rules[7:] + rules[:7]):
            with self.subTest(order=order[0]):
                self.assertEqual(
                    plan.target_groups("<query>" + "".join(order) + "</query>", selected, seconds),
                    expected,
                )
        self.assertEqual(set(expected), {"node-1", *plan.WORKERD_SHARDS})
        self.assertEqual(
            sorted(label for shard in plan.WORKERD_SHARDS for label in expected[shard]),
            sorted([*seconds, "//a:new"]),
        )
        self.assertEqual(
            [item["cache"] for item in plan.ci_matrix(expected)["include"]],
            ["workerd", "workerd", "workerd", "workerd", "node"],
        )

    def test_committed_durations_are_well_formed_and_public(self):
        text = plan.DURATIONS.read_text(encoding="utf-8")
        document = json.loads(text)
        seconds = document["seconds"]
        self.assertTrue(seconds)
        self.assertEqual(list(seconds), sorted(seconds))
        for label, value in seconds.items():
            self.assertTrue(label.startswith("//"), label)
            self.assertFalse(label.startswith(("@private", "@@private")), label)
            self.assertNotIn("@", label)
            self.assertNotRegex(label, r"^//private(/|:|$)")
            self.assertIs(type(value), int)
            self.assertGreater(value, 0)
        # The tool's own output format, so a refresh shows only real changes.
        self.assertEqual(text, json.dumps(document, indent=2) + "\n")
        self.assertEqual(plan.recorded_durations(), seconds)
        groups = plan.pack(seconds, plan.WORKERD_SHARDS, seconds)
        loads = [sum(seconds[label] for label in group) for group in groups.values()]
        self.assertEqual(len(groups), len(plan.WORKERD_SHARDS))
        self.assertLessEqual(max(loads) - min(loads), max(seconds.values()))

    def test_recorded_durations_reject_anything_but_public_integer_seconds(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "test_durations.json"
            self.assertEqual(plan.recorded_durations(path), {})
            for seconds in (
                {"//a:x": 1.5},
                {"//a:x": 0},
                {"//a:x": True},
                {"//a:x": "3"},
                {"@private//a:x": 3},
                {"@@private//a:x": 3},
                [],
            ):
                with self.subTest(seconds=seconds):
                    path.write_text(json.dumps({"seconds": seconds}))
                    with self.assertRaises(ValueError):
                        plan.recorded_durations(path)
            path.write_text(json.dumps({"seconds": {"//a:x": 4}}))
            self.assertEqual(plan.recorded_durations(path), {"//a:x": 4})

    def test_targets_not_selected_by_determinator_are_omitted(self):
        xml = '<query><rule name="//a:one" class="py_test"/><rule name="//a:two" class="py_test"/></query>'
        self.assertEqual(plan.target_groups(xml, {"//a:two"}), {"python": ["//a:two"]})

    def test_only_cpu_group_disables_test_result_caching(self):
        for group in plan.GROUPS:
            command = runner.command("bazel", group, "/tmp/targets.txt", Path("/tmp/cache"))
            self.assertEqual(command[:2], ["bazel", "test"])
            self.assertEqual("--nocache_test_results" in command, group == "cpu")
            parallel = group in (*plan.NODE_SHARDS, "python", "check")
            self.assertIn("--local_test_jobs=" + ("4" if parallel else "1"), command)
            self.assertIn("--target_pattern_file=/tmp/targets.txt", command)
            self.assertNotIn("--keep_going", command)
            self.assertIn("--keep_going", runner.command("bazel", group, "/t", Path("/c"), keep_going=True))

    def test_only_the_keep_going_flag_builds_past_a_broken_target(self):
        """A target that fails to build stops a CI group; the drill's --keep-going builds and tests the rest.

        Failing tests never stop a group: Bazel's --test_keep_going is on by default.
        """
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "plan.json"
            path.write_text(json.dumps({"groups": {"workerd-2": ["//a:one", "//a:two"]}}))
            for flags, expected in (([], False), (["--keep-going"], True)):
                with (
                    self.subTest(flags=flags),
                    patch.object(runner.subprocess, "run") as run,
                    patch.object(runner, "collect_garbage"),
                    patch.object(runner.Path, "home", return_value=Path(temporary)),
                ):
                    run.return_value.returncode = 0
                    runner.main(["--plan", str(path), "--group", "workerd-2", *flags])
                test, shutdown = (call.args[0] for call in run.call_args_list)
                self.assertEqual(test[:2], ["bazel", "test"])
                self.assertEqual("--keep_going" in test, expected)
                self.assertIn("--local_test_jobs=1", test)
                self.assertEqual(shutdown, ["bazel", "shutdown"])
            with (
                patch.object(runner.subprocess, "run") as run,
                contextlib.redirect_stderr(io.StringIO()),
                self.assertRaises(SystemExit),
            ):
                runner.main(["--plan", str(path), "--group", "node-1", "--keep-going"])
            run.assert_not_called()


class BoundReportTest(unittest.TestCase):
    """run.py prints what executed bounded tests measured, so the weekly CI health run sees a test near its bound."""

    @staticmethod
    def outputs(directory, name, lines, zipped=False):
        text = "".join(json.dumps(line) + "\n" for line in lines) + "not json\n"
        if not zipped:
            path = Path(directory) / name / "bounds.jsonl"
            path.parent.mkdir()
            path.write_text(text)
            return [("test.outputs/bounds.jsonl", path.as_uri()), ("test.outputs/other.txt", path.as_uri())]
        path = Path(directory) / f"{name}.zip"
        with zipfile.ZipFile(path, "w") as archive:
            archive.writestr("bounds.jsonl", text)
            archive.writestr("other.txt", "x")
        return [("test.outputs__outputs.zip", path.as_uri())]

    @staticmethod
    def result(label, outputs=(), duration="1.5s", **cached):
        actions = [{"name": "test.log", "uri": "file:///nowhere/test.log"}]
        actions += [{"name": name, "uri": uri} for name, uri in outputs]
        return {
            "id": {"testResult": {"label": label, "run": 1, "shard": 1, "attempt": 1}},
            "testResult": {
                "status": "PASSED",
                "testAttemptDuration": duration,
                "testActionOutput": actions,
                "executionInfo": {"cachedRemotely": cached.pop("remote", False)},
                "cachedLocally": cached.pop("local", False),
            },
        }

    @staticmethod
    def completed(label, timeout):
        return {"id": {"targetCompleted": {"label": label}}, "completed": {"success": True, "testTimeout": timeout}}

    def test_executed_bounds_are_printed_and_near_ones_marked(self):
        with tempfile.TemporaryDirectory() as directory:
            measured = [
                {"name": "first request", "value": 9.5, "bound": 10, "unit": "reference ms"},
                {"name": "warm median", "value": 1.25, "bound": 5, "unit": "reference ms"},
                {"name": "over", "value": 12, "bound": 10},
                {"name": "no bound", "value": 1, "bound": 0},
                {"value": 1, "bound": 2},
            ]
            events = [
                self.result("//a:cpu_test", self.outputs(directory, "a", measured)),
                self.result("//z:zipped_test", self.outputs(directory, "z", measured[:1], zipped=True)),
                self.result("//b:cached_test", self.outputs(directory, "b", measured), local=True),
                self.result("//c:remote_test", self.outputs(directory, "c", measured), remote=True),
                self.result("//d:missing_test", [("test.outputs/bounds.jsonl", Path(directory, "gone").as_uri())]),
                self.result("//e:plain_test"),
            ]
            self.assertEqual(
                runner.bound_report(events),
                [
                    "TEST_BOUND_NEAR //a:cpu_test 95% 9.50/10.00 reference ms: first request",
                    "TEST_BOUND //a:cpu_test 25% 1.25/5.00 reference ms: warm median",
                    "TEST_BOUND_NEAR //a:cpu_test 120% 12.00/10.00: over",
                    "TEST_BOUND_NEAR //z:zipped_test 95% 9.50/10.00 reference ms: first request",
                ],
            )

    def test_an_attempt_near_its_bazel_timeout_is_printed(self):
        events = [
            self.completed("//a:slow_test", "300s"),
            self.completed("//a:quick_test", "300s"),
            self.completed("//a:cached_test", "60s"),
            self.result("//a:slow_test", duration="285.2s"),
            self.result("//a:quick_test", duration="12s"),
            self.result("//a:cached_test", duration="59s", local=True),
            self.result("//a:unknown_test", duration="900s"),
        ]
        self.assertEqual(runner.bound_report(events), ["TEST_NEAR_TIMEOUT //a:slow_test 95% 285/300 s"])

    def test_events_file_lines_that_are_not_events_are_skipped(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "events.json"
            self.assertEqual(runner.read_events(path), [])
            path.write_text('{"id": {}}\n[1]\nnot json\n{"id": {"x": 1}}\n')
            self.assertEqual(runner.read_events(path), [{"id": {}}, {"id": {"x": 1}}])

    def test_the_command_writes_build_events_only_when_asked(self):
        self.assertFalse(any("build_event" in arg for arg in runner.command("bazel", "cpu", "t", Path("/c"))))
        command = runner.command("bazel", "cpu", "t", Path("/c"), events="/tmp/events.json")
        self.assertIn("--build_event_json_file=/tmp/events.json", command)


class MainAlwaysTest(unittest.TestCase):
    @staticmethod
    def xml(entries):
        return (
            "<query>"
            + "".join(
                f'<rule name="//a:{name}" class="{kind}"><list name="tags">'
                + "".join(f'<string value="{tag}"/>' for tag in tags)
                + "</list></rule>"
                for name, kind, tags in entries
            )
            + "</query>"
        )

    def test_cpu_container_and_explicit_leaves_are_listed_when_selected(self):
        xml = self.xml(
            [
                ("cpu", "js_test", ["cpu", "exclusive", "external", "workerd"]),
                ("image", "py_test", ["container", "no-cache"]),
                ("clock", "js_test", ["main_always", "external"]),
                ("unselected_cpu", "js_test", ["cpu", "external"]),
                ("manual_cpu", "js_test", ["cpu", "manual"]),
                ("workerd", "js_test", ["workerd"]),
                ("node", "js_test", []),
            ]
        )
        selected = {"//a:" + name for name in ("cpu", "image", "clock", "manual_cpu", "workerd", "node")}
        self.assertEqual(
            plan.main_always_targets(xml, selected),
            ["//a:clock", "//a:cpu", "//a:image"],
        )
        self.assertEqual(plan.main_always_targets(xml, set()), [])
        # The CI groups are unchanged: main_always is an extra list, not a group.
        self.assertEqual(plan.target_groups(xml, selected)["cpu"], ["//a:cpu"])

    def test_a_rerun_leaf_that_bazel_could_cache_fails_even_when_unselected(self):
        for tags in (["cpu", "exclusive", "workerd"], ["container"], ["main_always"]):
            with (
                self.subTest(tags=tags),
                self.assertRaisesRegex(ValueError, "//a:leaf.*external or no-cache"),
            ):
                plan.main_always_targets(self.xml([("leaf", "js_test", tags)]), set())

    def test_the_tree_is_read_from_the_checked_out_commit(self):
        with patch.object(plan, "run", return_value="e" * 40) as run:
            self.assertEqual(plan.source_tree(), "e" * 40)
        run.assert_called_once_with(["git", "rev-parse", "HEAD^{tree}"])


class GarbageCollectionTest(unittest.TestCase):
    def test_least_recently_used_files_go_first_until_the_cache_fits(self):
        with tempfile.TemporaryDirectory() as temporary:
            cache = Path(temporary)
            for age, name in enumerate(("cas/new", "ac/middle", "cas/old")):
                path = cache / name
                path.parent.mkdir(exist_ok=True)
                path.write_bytes(b"x" * 10)
                os.utime(path, (1000 - age, 1000 - age))
            runner.collect_garbage(cache, limit=20)
            self.assertEqual(
                sorted(path.name for path in cache.rglob("*") if path.is_file()),
                ["middle", "new"],
            )
            runner.collect_garbage(cache, limit=20)
            self.assertTrue((cache / "ac/middle").exists())
            runner.collect_garbage(cache / "missing", limit=0)


class SelectionTest(unittest.TestCase):
    def test_pre_bazel_base_selects_every_current_test_without_calling_determinator(
        self,
    ):
        with (
            patch.object(plan.subprocess, "run", return_value=subprocess.CompletedProcess([], 1)),
            patch.object(plan, "run", return_value="old-commit") as run,
        ):
            before = plan.baseline_targets("old", "bazel", [], False)
            targets, why = plan.affected_targets(
                "old",
                "bazel",
                "target-determinator",
                [],
                candidates={"//a:one"},
                before=before,
            )
        self.assertEqual(targets, {"//a:one"})
        self.assertIn("no MODULE.bazel", why)
        run.assert_called_once()

    def test_current_graph_selection_is_delegated_to_the_pinned_binary(self):
        with (
            patch.object(plan.shutil, "which", return_value="/bin/bazel"),
            patch.object(
                plan,
                "run",
                side_effect=[
                    "//a:new_test",
                    plan.TD_VERSION,
                    "//a:two\n//other:unselected",
                ],
            ) as run,
        ):
            targets, why = plan.affected_targets(
                "base",
                "bazel",
                "target-determinator",
                ["--output_user_root=/tmp/cache"],
                candidates={
                    "//a:one",
                    "//a:two",
                    "//a:new_test",
                    "//a:incompatible_test",
                    "//a:release",
                },
                before={"//a:one", "//a:two", "//a:removed_test", "//a:release"},
            )
        self.assertEqual(targets, {"//a:two", "//a:new_test"})
        command = run.call_args.args[0]
        self.assertEqual(command[-1], "base")
        self.assertIn("--nocache_results", command)
        self.assertIn("--before-query-error-behavior=fatal", command)
        self.assertIn("--targets=set(//a:one //a:release //a:two)", command)
        self.assertIn("v0.34.0", why)

    def test_wrong_determinator_version_fails(self):
        with (
            patch.object(plan, "run", return_value="target-determinator v0.33.2"),
            self.assertRaisesRegex(RuntimeError, "v0.34.0"),
        ):
            plan.affected_targets("base", "bazel", "td", [], candidates={"//a:one"}, before={"//a:one"})

    def test_no_affected_leaves_produces_no_runner_work(self):
        xml = '<query><rule name="//new-app:leaf_test" class="js_test"/></query>'
        with (
            patch.object(plan.shutil, "which", return_value="/bin/bazel"),
            patch.object(plan, "run", side_effect=[plan.TD_VERSION, ""]),
        ):
            selected, _ = plan.affected_targets(
                "base",
                "bazel",
                "td",
                [],
                candidates={"//new-app:leaf_test"},
                before={"//new-app:leaf_test"},
            )
        self.assertEqual(plan.target_groups(xml, selected), {})


class ScopeTest(unittest.TestCase):
    def test_missing_tests_or_hidden_releases_fail_before_app_and_impact_selection(self):
        args = ["plan.py", "--base", "base", "--release-input-query", "--app", "tasks", "--output", "plan.json"]
        for replies, message in (
            (["//other:unit_test\n//other:lint"], "outside all public :check facades: //other:lint, //other:unit_test"),
            (["", "//other:release"], "invisible to //:package.json: //other:release"),
        ):
            with (
                self.subTest(message=message),
                patch.object(sys, "argv", args),
                patch.object(plan, "run", side_effect=replies),
                patch.object(plan, "dispatch_releases") as dispatch,
                patch.object(plan, "affected_targets") as affected,
            ):
                with self.assertRaisesRegex(RuntimeError, message):
                    plan.main()
                dispatch.assert_not_called()
                affected.assert_not_called()

    def test_new_public_app_and_package_roots_drive_the_leaf_scope(self):
        roots = [
            "//new-service:check",
            "//packages/new-lib:check",
            "//proto:check",
            "//tools:check",
            "//infra:check",
        ]
        xml = '<query><rule name="//new-service/private:leaf_test" class="js_test"/></query>'
        with patch.object(plan, "run", side_effect=["\n".join(roots), xml]) as run:
            found, query, result = plan.check_scope("bazel", [])
        self.assertEqual(found, sorted(roots))
        self.assertEqual(result, xml)
        self.assertIn(plan.ROOTS_QUERY, run.call_args_list[0].args[0])
        self.assertIn(query, run.call_args_list[1].args[0])
        for root in roots:
            self.assertIn(root, query)
        self.assertNotIn("visible(", query)
        self.assertNotIn("//tasks/...", query)

    def test_missing_facades_fail_instead_of_reporting_a_vacuous_green(self):
        with (
            patch.object(plan, "run", return_value=""),
            self.assertRaisesRegex(RuntimeError, "No public :check"),
        ):
            plan.check_scope("bazel", [])


class DispatchTest(unittest.TestCase):
    def setUp(self):
        self.catalog = {
            "//" + app + ":release": {
                "app": app,
                "kind": kind,
                "target": "//" + app + ":artifact",
            }
            for app, kind in [
                ("tasks", "worker"),
                ("todofy", "worker"),
                ("mail-hero", "worker"),
                ("newsletter", "image"),
                ("platform", "image"),
                ("codex-gateway", "image"),
            ]
        }
        self.common = [
            "//proto:check",
            "//contracts:check",
            "//packages/new-lib:check",
            "//tools/bazel/ci:check",
            "//.github/scripts:check",
            "//infra:check",
        ]
        self.roots = self.common + [
            "//" + app + ":check"
            for app in [
                "tasks",
                "todofy",
                "mail-hero",
                "newsletter",
                "platform",
                "codex-gateway",
            ]
        ]

    def roots_for(self, app):
        return plan.dispatch_check_roots(self.roots, plan.dispatch_releases(self.catalog, app), app)

    def test_worker_dispatch_keeps_common_checks_and_only_that_application(self):
        self.assertEqual(set(self.roots_for("tasks")), {*self.common, "//tasks:check"})
        chosen = plan.dispatch_releases(self.catalog, "tasks")
        self.assertEqual(set(chosen), {"//tasks:release"})
        query = plan.selection_query(plan.leaf_query(self.roots_for("tasks")), chosen)
        self.assertNotIn("//newsletter", query)
        self.assertNotIn("//platform", query)
        self.assertNotIn("//codex-gateway", query)

    def test_both_means_todofy_and_mail_hero_and_all_keeps_all_roots(self):
        self.assertEqual(
            set(self.roots_for("both")),
            {*self.common, "//todofy:check", "//mail-hero:check"},
        )
        self.assertEqual(self.roots_for("all"), self.roots)

    def test_a_vps_dispatch_checks_only_its_own_application(self):
        for app in ("newsletter", "platform", "codex-gateway"):
            with self.subTest(app=app):
                self.assertEqual(set(self.roots_for(app)), {*self.common, f"//{app}:check"})

    def test_unknown_application_and_missing_public_facade_fail(self):
        with self.assertRaisesRegex(ValueError, "no release target"):
            self.roots_for("missing")
        with self.assertRaisesRegex(ValueError, "no public :check"):
            plan.dispatch_check_roots(self.common, plan.dispatch_releases(self.catalog, "tasks"), "tasks")

    def test_a_dispatch_compares_its_own_checks_and_release_in_one_td_call_and_keeps_the_catalog(self):
        xml = '<query><rule name="//newsletter:source_test" class="py_test"/></query>'
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "plan.json"
            with (
                patch.object(
                    sys,
                    "argv",
                    [
                        "plan.py",
                        "--base",
                        "base",
                        "--app",
                        "newsletter",
                        "--release-input-query",
                        "--output",
                        str(output),
                    ],
                ),
                patch.dict(plan.os.environ, {"GITHUB_OUTPUT": ""}),
                patch.object(plan, "release_scope", return_value=self.catalog),
                patch.object(plan, "run", side_effect=["", "", "\n".join(self.roots), xml]) as run,
                patch.object(plan, "source_tree", return_value="c" * 40),
                patch.object(
                    plan,
                    "baseline_targets",
                    return_value={"//newsletter:source_test", *self.catalog},
                ),
                patch.object(
                    plan,
                    "affected_targets",
                    return_value=({"//newsletter:source_test"}, "native TD"),
                ) as affected,
                contextlib.redirect_stdout(io.StringIO()),
            ):
                plan.main()
            result = json.loads(output.read_text())
        queries = [call.args[0][2] for call in run.call_args_list]
        self.assertEqual(
            queries[:2],
            [
                rf'tests(//...) except attr("tags", "\bmanual\b", //...) except tests({plan.ROOTS_QUERY})',
                f'attr("tags", "release:", //...) except {plan.RELEASES_QUERY}',
            ],
        )
        self.assertNotIn("//tasks:check", queries[-1])
        affected.assert_called_once()
        candidates = affected.call_args.kwargs["candidates"]
        self.assertEqual(candidates, {"//newsletter:source_test", "//newsletter:release"})
        self.assertEqual(result["groups"], {"python": ["//newsletter:source_test"]})
        self.assertEqual(len(result["release_catalog"]), len(self.catalog))
        self.assertEqual(result["releases"], [])
        # A dispatch names its releases: no recipe comparison, no trailer.
        self.assertEqual((result["recipes"], result["release_all"]), ([], False))

    def test_normal_changed_selection_keeps_container_checks(self):
        xml = (
            '<query><rule name="//newsletter:image_test" class="py_test">'
            '<list name="tags"><string value="container"/></list></rule></query>'
        )
        selected, _ = plan.affected_targets(
            "",
            "bazel",
            "td",
            [],
            candidates={"//newsletter:image_test"},
            before=None,
        )
        self.assertEqual(
            plan.target_groups(xml, selected),
            {"container": ["//newsletter:image_test"]},
        )


class ReleaseTest(unittest.TestCase):
    @staticmethod
    def metadata_xml(entries):
        root = ET.Element("query")
        for label, tags, kind in entries:
            rule = ET.SubElement(root, "rule", name=label, **{"class": kind})
            values = ET.SubElement(rule, "list", name="tags")
            for tag in tags:
                ET.SubElement(values, "string", value=tag)
        return ET.tostring(root, encoding="unicode")

    def test_native_metadata_declares_worker_image_extension_and_website(self):
        entries = [
            (
                "//tasks:release",
                ["release:worker:tasks", "artifact://tasks:tasks"],
                "filegroup",
            ),
            (
                "//newsletter:release",
                ["release:image:newsletter", "artifact://newsletter:newsletter"],
                "filegroup",
            ),
            (
                "//recall:release_extension",
                ["release:extension:recall", "artifact://recall:extension_artifact"],
                "filegroup",
            ),
            (
                "//website:release_site",
                ["release:website:website", "artifact://website:website"],
                "filegroup",
            ),
            (
                "//website-relay:release",
                ["release:worker:website-relay", "artifact://website-relay:website-relay"],
                "filegroup",
            ),
        ]
        records = plan.release_metadata(self.metadata_xml(entries))
        self.assertEqual({record["kind"] for record in records.values()}, plan.RELEASE_KINDS)
        self.assertEqual(
            records["//website-relay:release"],
            {"app": "website-relay", "kind": "worker", "target": "//website-relay:website-relay"},
        )

    def test_missing_ambiguous_or_cross_app_tags_fail(self):
        cases = [
            ("//tasks:release", ["release:worker:tasks"], "filegroup"),
            ("//tasks:release", ["artifact://tasks:tasks"], "filegroup"),
            (
                "//tasks:release",
                [
                    "release:worker:tasks",
                    "release:image:tasks",
                    "artifact://tasks:tasks",
                ],
                "filegroup",
            ),
            (
                "//tasks:release",
                ["release:unknown:tasks", "artifact://tasks:tasks"],
                "filegroup",
            ),
            (
                "//tasks:release",
                ["release:worker:bad_app", "artifact://tasks:tasks"],
                "filegroup",
            ),
            (
                "//tasks:release",
                ["release:worker:tasks", "artifact://other:other"],
                "filegroup",
            ),
            (
                "//tasks:release",
                ["release:worker:tasks", "artifact://tasks/worker:bundle"],
                "filegroup",
            ),
            (
                "//tasks/worker:release",
                ["release:worker:tasks", "artifact://tasks:tasks"],
                "filegroup",
            ),
            (
                "//tasks:release",
                ["release:worker:tasks", "artifact://tasks:tasks"],
                "genrule",
            ),
        ]
        for entry in cases:
            with self.subTest(entry=entry), self.assertRaises(ValueError):
                plan.release_metadata(self.metadata_xml([entry]))

    def test_duplicate_release_identity_fails(self):
        entries = [
            (
                "//tasks:release_one",
                ["release:worker:tasks", "artifact://tasks:one"],
                "filegroup",
            ),
            (
                "//tasks:release_two",
                ["release:worker:tasks", "artifact://tasks:two"],
                "filegroup",
            ),
        ]
        with self.assertRaisesRegex(ValueError, "duplicate release"):
            plan.release_metadata(self.metadata_xml(entries))

    def test_test_and_release_candidates_use_one_determinator_comparison(self):
        candidates = {"//tasks/private:leaf_test", "//tasks:release"}
        with (
            patch.object(plan.shutil, "which", return_value="/bin/bazel"),
            patch.object(
                plan,
                "run",
                side_effect=[
                    plan.TD_VERSION,
                    "//tasks/private:leaf_test\n//tasks:release",
                ],
            ) as run,
        ):
            selected, _ = plan.affected_targets(
                "base",
                "bazel",
                "td",
                [],
                candidates=candidates,
                before=candidates,
            )
        self.assertEqual(selected, {"//tasks/private:leaf_test", "//tasks:release"})
        self.assertEqual(run.call_count, 2)  # version check and one native comparison
        self.assertIn(
            "--targets=set(//tasks/private:leaf_test //tasks:release)",
            run.call_args.args[0],
        )

    def test_release_only_change_schedules_no_test_group(self):
        records = {
            "//other:release": {"app": "other", "kind": "worker", "target": "//other:other"},
            "//tasks:release": {
                "app": "tasks",
                "kind": "worker",
                "target": "//tasks:tasks",
            },
        }
        xml = '<query><rule name="//tasks/private:leaf_test" class="js_test"/></query>'
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "plan.json"
            github_output = Path(temporary) / "github-output"
            with (
                patch.object(
                    sys,
                    "argv",
                    [
                        "plan.py",
                        "--base",
                        "base",
                        "--release-input-query",
                        "--output",
                        str(output),
                    ],
                ),
                patch.dict(plan.os.environ, {"GITHUB_OUTPUT": str(github_output)}),
                patch.object(plan, "source_tree", return_value="d" * 40),
                patch.object(plan, "run", side_effect=["", ""]),
                patch.object(
                    plan,
                    "check_scope",
                    return_value=(["//tasks:check"], "tests(//tasks:check)", xml),
                ),
                patch.object(plan, "release_scope", return_value=records),
                patch.object(plan, "recipe_scope", return_value={}),
                patch.object(plan, "release_all", return_value=False),
                patch.object(
                    plan,
                    "baseline_targets",
                    return_value={"//tasks/private:leaf_test", *records},
                ),
                patch.object(
                    plan,
                    "affected_targets",
                    return_value=({"//tasks:release"}, "native TD"),
                ) as affected,
                contextlib.redirect_stdout(io.StringIO()),
            ):
                plan.main()
            result = json.loads(output.read_text())
            written = github_output.read_text().splitlines()
        affected.assert_called_once()
        self.assertEqual(result["groups"], {})
        self.assertEqual(result["releases"], [records["//tasks:release"]])
        self.assertEqual((result["recipes"], result["release_all"]), ([], False))
        # The code tree names the plan; main_always is present even when it is empty.
        self.assertEqual(result["tree"], "d" * 40)
        self.assertEqual(result["main_always"], [])
        self.assertIn("tree=" + "d" * 40, written)
        self.assertIn("has_work=false", written)


class RecipeTest(unittest.TestCase):
    RECIPE = "//tools/cloud-release:worker_recipe"

    def xml(self, entries):
        return ReleaseTest.metadata_xml(entries)

    def releases(self, **tags):
        """Release facades for tasks, links and newsletter-console (the canary) plus an image, with overrides."""
        entries = {
            "//tasks:release": ["artifact://tasks:tasks", "recipe-user:worker", "release:worker:tasks"],
            "//links:release": ["artifact://links:links", "recipe-user:worker", "release:worker:links"],
            "//newsletter-console:release": [
                "artifact://newsletter-console:newsletter-console",
                "recipe-canary:worker",
                "recipe-user:worker",
                "release:worker:newsletter-console",
            ],
            "//newsletter:release": ["artifact://newsletter:newsletter", "release:image:newsletter"],
        }
        entries.update(tags)
        return self.xml([(label, values, "filegroup") for label, values in entries.items()])

    def recipe(self, tags=("recipe:worker",), kind="filegroup"):
        return self.xml([(self.RECIPE, list(tags), kind)])

    def test_the_recipe_names_its_users_and_its_one_canary(self):
        self.assertEqual(
            plan.recipe_metadata(self.recipe(), self.releases()),
            {
                self.RECIPE: {
                    "kind": "worker",
                    "target": self.RECIPE,
                    "users": ["links", "newsletter-console", "tasks"],
                    "canary": "newsletter-console",
                }
            },
        )

    def test_missing_extra_unknown_or_misplaced_recipe_tags_fail(self):
        worker = ["artifact://tasks:tasks", "release:worker:tasks"]
        for name, recipe, releases in (
            ("worker release without a recipe", self.recipe(), self.releases(**{"//tasks:release": worker})),
            (
                "two recipe-user tags",
                self.recipe(),
                self.releases(**{"//tasks:release": [*worker, "recipe-user:worker", "recipe-user:image"]}),
            ),
            (
                "another kind's recipe",
                self.recipe(),
                self.releases(**{"//tasks:release": [*worker, "recipe-user:image"]}),
            ),
            ("no recipe facade", self.xml([]), self.releases()),
            (
                "two canaries",
                self.recipe(),
                self.releases(**{"//tasks:release": [*worker, "recipe-canary:worker", "recipe-user:worker"]}),
            ),
            (
                "no canary",
                self.recipe(),
                self.releases(
                    **{
                        "//newsletter-console:release": [
                            "artifact://newsletter-console:newsletter-console",
                            "recipe-user:worker",
                            "release:worker:newsletter-console",
                        ]
                    }
                ),
            ),
            (
                "canary of another kind",
                self.recipe(),
                self.releases(**{"//tasks:release": [*worker, "recipe-canary:image", "recipe-user:worker"]}),
            ),
            (
                "image release naming a recipe",
                self.recipe(),
                self.releases(
                    **{
                        "//newsletter:release": [
                            "artifact://newsletter:newsletter",
                            "recipe-user:worker",
                            "release:image:newsletter",
                        ]
                    }
                ),
            ),
            ("recipe facade that is not a filegroup", self.recipe(kind="genrule"), self.releases()),
            (
                "recipe facade with a release tag",
                self.recipe(("recipe:worker", "release:worker:tasks")),
                self.releases(),
            ),
            ("recipe facade naming a recipe", self.recipe(("recipe:worker", "recipe-user:worker")), self.releases()),
            ("recipe of a kind without recipes", self.recipe(("recipe:image",)), self.releases()),
            ("two recipe tags", self.recipe(("recipe:worker", "recipe:image")), self.releases()),
            (
                "two recipes of one kind",
                self.xml(
                    [
                        (self.RECIPE, ["recipe:worker"], "filegroup"),
                        ("//tools:other_recipe", ["recipe:worker"], "filegroup"),
                    ]
                ),
                self.releases(),
            ),
        ):
            with self.subTest(case=name), self.assertRaises(ValueError):
                plan.recipe_metadata(recipe, releases)

    def test_the_recipe_query_matches_only_the_exact_recipe_tag(self):
        """Bazel matches attr() on a list as the string "[a, b]"; the release query matches "release:" anywhere."""
        pattern = re.search(r'attr\("tags", "([^"]+)"', plan.RECIPES_QUERY)[1]
        for tags, recipe in (
            (["recipe:worker"], True),
            (["artifact://x:y", "recipe:worker"], True),
            (["recipe:worker", "z"], True),
            (["recipe-user:worker", "release:worker:tasks"], False),
            (["recipe-canary:worker", "recipe-user:worker"], False),
            (["norecipe:worker"], False),
        ):
            with self.subTest(tags=tags):
                value = "[" + ", ".join(tags) + "]"
                self.assertEqual(bool(re.search(pattern, value)), recipe)
        for tag in ("recipe:worker", "recipe-user:worker", "recipe-canary:worker"):
            self.assertNotIn("release:", tag)

    def test_release_all_is_the_exact_trailer_in_the_compared_commits(self):
        with tempfile.TemporaryDirectory() as temporary, contextlib.chdir(temporary):

            def git(*args, message=None):
                return subprocess.run(
                    [
                        "git",
                        "-c",
                        "user.name=Fixture",
                        "-c",
                        "user.email=fixture@example.com",
                        "-c",
                        "commit.gpgsign=false",
                        *args,
                    ],
                    input=message,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout.strip()

            git("init", "-q")
            git("commit", "-q", "--allow-empty", "-m", "base")
            base = git("rev-parse", "HEAD")
            for message in (
                "Body line only\n\nRelease-All: true\nmore body text follows the line\n",
                "Other value\n\nRelease-All: yes\n",
                "Capitalised value\n\nRelease-All: True\n",
                "Lowercase key\n\nrelease-all: true\n",
                "Other trailer\n\nCo-Authored-By: Fixture <fixture@example.com>\n",
            ):
                git("commit", "-q", "--allow-empty", "-F", "-", message=message)
                with self.subTest(message=message):
                    self.assertFalse(plan.release_all(base))
            git(
                "commit",
                "-q",
                "--allow-empty",
                "-F",
                "-",
                message=(
                    "Release everything\n\nWhy.\n\nRelease-All: true\nCo-Authored-By: Fixture <fixture@example.com>\n"
                ),
            )
            self.assertTrue(plan.release_all(base))
            # An earlier commit of the compared range still counts; without a base the whole graph is selected anyway.
            git("commit", "-q", "--allow-empty", "-m", "later")
            self.assertTrue(plan.release_all(base))
            self.assertFalse(plan.release_all(git("rev-parse", "HEAD~1")))
            self.assertFalse(plan.release_all(""))

    def test_a_push_plan_lists_the_affected_recipe_and_the_trailer(self):
        catalog = {
            "//newsletter-console:release": {
                "app": "newsletter-console",
                "kind": "worker",
                "target": "//newsletter-console:newsletter-console",
            },
            "//tasks:release": {"app": "tasks", "kind": "worker", "target": "//tasks:tasks"},
        }
        recipes = {
            self.RECIPE: {
                "kind": "worker",
                "target": self.RECIPE,
                "users": ["newsletter-console", "tasks"],
                "canary": "newsletter-console",
            }
        }
        xml = '<query><rule name="//tasks/private:leaf_test" class="js_test"/></query>'
        for selected, trailer in (({self.RECIPE}, False), (set(), True), ({self.RECIPE, "//tasks:release"}, True)):
            with self.subTest(selected=selected, trailer=trailer), tempfile.TemporaryDirectory() as temporary:
                output = Path(temporary) / "plan.json"
                with (
                    patch.object(
                        sys, "argv", ["plan.py", "--base", "base", "--release-input-query", "--output", str(output)]
                    ),
                    patch.dict(plan.os.environ, {"GITHUB_OUTPUT": ""}),
                    patch.object(plan, "source_tree", return_value="d" * 40),
                    patch.object(plan, "check_coverage"),
                    patch.object(plan, "check_scope", return_value=(["//tasks:check"], "q", xml)),
                    patch.object(plan, "release_scope", return_value=catalog),
                    patch.object(plan, "recipe_scope", return_value=recipes),
                    patch.object(plan, "release_all", return_value=trailer) as release_all,
                    patch.object(plan, "baseline_targets", return_value={*catalog, *recipes}),
                    patch.object(plan, "affected_targets", return_value=(selected, "native TD")) as affected,
                    contextlib.redirect_stdout(io.StringIO()),
                ):
                    plan.main()
                result = json.loads(output.read_text())
                # The recipe facade is a Target Determinator candidate beside the releases and the leaves.
                self.assertEqual(
                    affected.call_args.kwargs["candidates"], {"//tasks/private:leaf_test", *catalog, self.RECIPE}
                )
                release_all.assert_called_once_with("base")
                self.assertEqual(result["recipes"], [recipes[self.RECIPE]] if self.RECIPE in selected else [])
                self.assertEqual(result["release_all"], trailer)
                self.assertEqual(result["releases"], [catalog[label] for label in sorted(selected & catalog.keys())])

    def test_the_baseline_graph_lists_recipe_facades_with_the_releases(self):
        calls = []

        def fake(command, cwd=None):
            calls.append(command)
            return "" if command[0] == "git" else "//tools/cloud-release:worker_recipe"

        with (
            patch.object(plan, "run", side_effect=fake),
            patch.object(plan.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)),
        ):
            labels = plan.baseline_targets("base", "bazel", [], True)
        self.assertEqual(labels, {"//tools/cloud-release:worker_recipe"})
        query = next(command for command in calls if "query" in command)
        self.assertIn(plan.RECIPES_QUERY, query[query.index("query") + 1])


class BaselineTest(unittest.TestCase):
    def test_main_and_dispatch_without_explicit_base_check_the_complete_graph(self):
        for env in (
            {"GITHUB_REF": "refs/heads/main"},
            {"GITHUB_EVENT_NAME": "workflow_dispatch"},
        ):
            with (
                patch.dict(plan.os.environ, env, clear=True),
                patch.object(plan.subprocess, "run") as git,
            ):
                self.assertEqual(plan.baseline()[0], "")
            git.assert_not_called()

    def test_local_branch_uses_its_merge_base(self):
        with (
            patch.dict(plan.os.environ, {"GITHUB_SHA": "head"}, clear=True),
            patch.object(
                plan.subprocess,
                "run",
                return_value=subprocess.CompletedProcess([], 0, "base\n"),
            ) as git,
        ):
            self.assertEqual(plan.baseline()[0], "base")
        self.assertEqual(git.call_args.args[0], ["git", "merge-base", "origin/main", "head"])


class VerifiedPlanTest(unittest.TestCase):
    """Tree reuse on a main push: plan.py acts on the branch plan `releases.py baseline` verified."""

    TREE = "d" * 40
    BASE = "b" * 40
    RECIPE_LABEL = "//tools/cloud-release:worker_recipe"
    CATALOG: ClassVar[dict[str, dict[str, str]]] = {
        "//newsletter-console:release": {
            "app": "newsletter-console",
            "kind": "worker",
            "target": "//newsletter-console:newsletter-console",
        },
        "//platform:release": {"app": "platform", "kind": "image", "target": "//platform:platform"},
        "//tasks:release": {"app": "tasks", "kind": "worker", "target": "//tasks:tasks"},
    }
    RECIPES: ClassVar[dict[str, dict[str, object]]] = {
        RECIPE_LABEL: {
            "kind": "worker",
            "target": RECIPE_LABEL,
            "users": ["newsletter-console", "tasks"],
            "canary": "newsletter-console",
        }
    }
    LEAVES: ClassVar[list[tuple[str, str, list[str]]]] = [
        ("//tasks:unit_test", "js_test", []),
        ("//tasks:clock_test", "js_test", ["main_always", "external"]),
        ("//tasks:bound_test", "js_test", ["cpu", "external", "workerd"]),
        ("//tasks:runtime_test", "js_test", ["workerd"]),
        ("//tasks:new_test", "js_test", []),
        ("//platform:image_test", "py_test", ["container", "no-cache"]),
    ]
    ALWAYS: ClassVar[list[str]] = ["//platform:image_test", "//tasks:bound_test", "//tasks:clock_test"]

    def branch_plan(self, **changes):
        document = {
            "tree": self.TREE,
            "base": self.BASE,
            "reason": "explicit baseline",
            "selector": "Target Determinator v0.34.0",
            "check_roots": ["//platform:check", "//tasks:check"],
            "groups": {
                "container": ["//platform:image_test"],
                "cpu": ["//tasks:bound_test"],
                "node-1": ["//tasks:clock_test", "//tasks:unit_test"],
                "workerd-1": ["//tasks:runtime_test"],
            },
            "release_catalog": [self.CATALOG[label] for label in sorted(self.CATALOG)],
            "releases": [self.CATALOG["//tasks:release"]],
            "recipes": [self.RECIPES[self.RECIPE_LABEL]],
            # The branch's own commits carried the trailer; main reads its own range instead.
            "release_all": True,
            "main_always": list(self.ALWAYS),
            "main_always_groups": {},
        }
        document.update(changes)
        if "main_always_groups" not in changes:
            always = {
                group: [label for label in members if label in document["main_always"]]
                for group, members in document["groups"].items()
            }
            document["main_always_groups"] = {group: members for group, members in always.items() if members}
        return document

    @classmethod
    def xml(cls):
        return (
            "<query>"
            + "".join(
                f'<rule name="{label}" class="{kind}"><list name="tags">'
                + "".join(f'<string value="{tag}"/>' for tag in tags)
                + "</list></rule>"
                for label, kind, tags in cls.LEAVES
            )
            + "</query>"
        )

    def run_plan(self, verified, *extra, selected=frozenset(), catalog=None, recipes=None, trailer=False):
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "plan.json"
            github_output = Path(temporary) / "github-output"
            verified_path = Path(temporary) / "verified-plan.json"
            verified_path.write_text(json.dumps(verified) if not isinstance(verified, str) else verified)
            argv = [
                "plan.py",
                "--base",
                self.BASE,
                "--release-input-query",
                "--output",
                str(output),
                "--verified-plan",
                str(verified_path),
                *extra,
            ]
            with (
                patch.object(sys, "argv", argv),
                patch.dict(plan.os.environ, {"GITHUB_OUTPUT": str(github_output)}),
                # Every Bazel, Git and Target Determinator call goes through a patched function below.
                patch.object(plan, "run", side_effect=AssertionError("unexpected command")),
                patch.object(plan, "source_tree", return_value=self.TREE),
                patch.object(plan, "check_coverage") as coverage,
                patch.object(
                    plan, "check_scope", return_value=(["//platform:check", "//tasks:check"], "q", self.xml())
                ) as scope,
                patch.object(
                    plan, "release_scope", return_value=self.CATALOG if catalog is None else catalog
                ) as release_scope,
                patch.object(
                    plan, "recipe_scope", return_value=self.RECIPES if recipes is None else recipes
                ) as recipe_scope,
                patch.object(plan, "release_all", return_value=trailer) as release_all,
                patch.object(plan, "baseline_targets", return_value=set(self.CATALOG)) as before,
                patch.object(plan, "affected_targets", return_value=(set(selected), "native TD")) as affected,
                patch.object(plan, "recorded_durations", return_value={}),
                contextlib.redirect_stdout(io.StringIO()) as stdout,
            ):
                # Kept on the test so a refusal can still show which calls happened before it.
                self.mocks = mocks = {
                    "coverage": coverage,
                    "scope": scope,
                    "release_scope": release_scope,
                    "recipe_scope": recipe_scope,
                    "release_all": release_all,
                    "before": before,
                    "affected": affected,
                }
                plan.main()
            return json.loads(output.read_text()), github_output.read_text().splitlines(), mocks, stdout.getvalue()

    def test_full_scope_is_the_branch_plan_restricted_to_main_always_without_target_determinator(self):
        branch = self.branch_plan()
        result, written, mocks, stdout = self.run_plan(branch, "--verified-scope", "full")
        self.assertEqual(
            result,
            {
                **branch,
                "selector": plan.FULL_SCOPE_SELECTOR,
                "groups": {
                    "container": ["//platform:image_test"],
                    "cpu": ["//tasks:bound_test"],
                    "node-1": ["//tasks:clock_test"],
                },
                "release_all": False,
            },
        )
        # Same keys, same order as a fresh plan.
        self.assertEqual(list(result), list(branch))
        for name in ("scope", "before", "affected"):
            mocks[name].assert_not_called()
        # The catalog and recipes are read from this commit to check the copies; the trailer over main's own range.
        mocks["release_scope"].assert_called_once()
        mocks["recipe_scope"].assert_called_once()
        mocks["release_all"].assert_called_once_with(self.BASE)
        self.assertIn(
            'matrix={"include":[{"group":"node-1","cache":"node"},{"group":"cpu","cache":"cpu"},'
            '{"group":"container","cache":"container"}]}',
            written,
        )
        self.assertIn("has_work=true", written)
        self.assertIn("tree=" + self.TREE, written)
        self.assertIn("base=" + self.BASE, written)
        self.assertIn(plan.FULL_SCOPE_SELECTOR + ": 3 targets in 3 groups", stdout)
        # Main's own trailer still releases every Worker.
        result, _, _, _ = self.run_plan(self.branch_plan(release_all=False), "--verified-scope", "full", trailer=True)
        self.assertTrue(result["release_all"])

    def test_full_scope_without_main_always_leaves_runs_no_check(self):
        result, written, _, _ = self.run_plan(self.branch_plan(main_always=[]), "--verified-scope", "full")
        self.assertEqual(result["groups"], {})
        self.assertIn("has_work=false", written)
        self.assertEqual(result["releases"], [self.CATALOG["//tasks:release"]])

    def test_full_scope_refuses_a_plan_that_does_not_match_this_commit(self):
        other_catalog = {
            **self.CATALOG,
            "//links:release": {"app": "links", "kind": "worker", "target": "//links:links"},
        }
        changed_recipe = {self.RECIPE_LABEL: {**self.RECIPES[self.RECIPE_LABEL], "canary": "tasks"}}
        for name, branch, kwargs, message in (
            ("tree", self.branch_plan(tree="e" * 40), {}, "another code tree"),
            ("base", self.branch_plan(base="f" * 40), {}, "another cumulative base"),
            ("catalog differs", self.branch_plan(), {"catalog": other_catalog}, "release catalog differs"),
            (
                "catalog order",
                self.branch_plan(release_catalog=list(reversed(self.branch_plan()["release_catalog"]))),
                {},
                "release catalog differs",
            ),
            (
                "release outside",
                self.branch_plan(releases=[{"app": "links", "kind": "worker", "target": "//links:links"}]),
                {},
                "outside this commit's catalog",
            ),
            (
                "release changed",
                self.branch_plan(releases=[{**self.CATALOG["//tasks:release"], "target": "//tasks:x"}]),
                {},
                "outside this commit's catalog",
            ),
            ("recipe", self.branch_plan(), {"recipes": changed_recipe}, "recipes differ"),
            ("main_always without a group", self.branch_plan(main_always=["//tasks:other_test"]), {}, "in one group"),
            (
                "main_always in two groups",
                self.branch_plan(main_always_groups={"cpu": self.ALWAYS, "node-1": ["//tasks:clock_test"]}),
                {},
                "in one group",
            ),
        ):
            with self.subTest(case=name):
                with self.assertRaisesRegex(ValueError, message):
                    self.run_plan(branch, "--verified-scope", "full", **kwargs)
                # Refused before any Target Determinator work.
                for call in ("scope", "before", "affected"):
                    self.mocks[call].assert_not_called()

    def test_a_malformed_verified_plan_is_refused_before_any_bazel_work(self):
        branch = self.branch_plan()
        for name, document in (
            ("not json", "{"),
            ("list", ["not", "a", "plan"]),
            ("short tree", self.branch_plan(tree="d" * 39)),
            ("unknown group", self.branch_plan(groups={"shell": ["//a:b"]})),
            ("label", self.branch_plan(groups={"node-1": ["//a:b; rm -rf /"]})),
            ("main_always group", self.branch_plan(main_always_groups={"shell": ["//a:b"]})),
            ("relative label", self.branch_plan(main_always=["a:b"])),
            ("release keys", self.branch_plan(releases=[{"app": "tasks"}])),
            ("no recipes", {key: value for key, value in branch.items() if key != "recipes"}),
            ("no main_always", {key: value for key, value in branch.items() if key != "main_always"}),
        ):
            for scope in ("full", "partial"):
                with self.subTest(case=name, scope=scope):
                    with self.assertRaises(ValueError):
                        self.run_plan(document, "--verified-scope", scope)
                    for call in self.mocks.values():
                        call.assert_not_called()

    def test_partial_scope_drops_the_leaves_the_branch_run_proved_and_keeps_main_always(self):
        # Main's cumulative base differs: Target Determinator selects more than the branch run checked.
        selected = {
            "//tasks:unit_test",
            "//tasks:clock_test",
            "//tasks:bound_test",
            "//tasks:runtime_test",
            "//tasks:new_test",
            "//platform:image_test",
            "//tasks:release",
            "//platform:release",
        }
        branch = self.branch_plan(base="e" * 40)
        result, written, mocks, _stdout = self.run_plan(branch, "--verified-scope", "partial", selected=selected)
        mocks["affected"].assert_called_once()
        self.assertEqual(mocks["affected"].call_args.args[0], self.BASE)
        self.assertEqual(
            result["groups"],
            {
                "container": ["//platform:image_test"],
                "cpu": ["//tasks:bound_test"],
                "node-1": ["//tasks:clock_test", "//tasks:new_test"],
            },
        )
        # Releases and main_always come from main's own selection, never from the branch plan.
        self.assertEqual(result["releases"], [self.CATALOG["//platform:release"], self.CATALOG["//tasks:release"]])
        self.assertEqual(result["main_always"], ["//platform:image_test", "//tasks:bound_test", "//tasks:clock_test"])
        self.assertEqual((result["base"], result["tree"]), (self.BASE, self.TREE))
        self.assertEqual(result["selector"], "native TD; " + plan.PARTIAL_SCOPE_NOTE)
        self.assertIn("has_work=true", written)

        # Without a verified plan the same selection runs every leaf, as before.
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "plan.json"
            with (
                patch.object(
                    sys, "argv", ["plan.py", "--base", self.BASE, "--release-input-query", "--output", str(output)]
                ),
                patch.dict(plan.os.environ, {"GITHUB_OUTPUT": ""}),
                patch.object(plan, "source_tree", return_value=self.TREE),
                patch.object(plan, "check_coverage"),
                patch.object(plan, "check_scope", return_value=(["//tasks:check"], "q", self.xml())),
                patch.object(plan, "release_scope", return_value=self.CATALOG),
                patch.object(plan, "recipe_scope", return_value=self.RECIPES),
                patch.object(plan, "release_all", return_value=False),
                patch.object(plan, "baseline_targets", return_value=set(self.CATALOG)),
                patch.object(plan, "affected_targets", return_value=(selected, "native TD")),
                patch.object(plan, "recorded_durations", return_value={}),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                plan.main()
            fresh = json.loads(output.read_text())
        self.assertEqual(
            sorted(label for group in fresh["groups"].values() for label in group),
            sorted(label for label in selected if label.endswith("_test")),
        )
        self.assertEqual(fresh["selector"], "native TD")
        self.assertEqual(
            {key: fresh[key] for key in ("releases", "main_always", "release_catalog", "recipes")},
            {key: result[key] for key in ("releases", "main_always", "release_catalog", "recipes")},
        )

    def empty_branch_plan(self, **changes):
        """A verified plan with nothing to run or release on main: its checks passed on the branch, none is
        main_always, no release, no recipe (its own trailer is never read on main)."""
        return self.branch_plan(
            **{
                "groups": {"node-1": ["//tasks:unit_test"], "workerd-1": ["//tasks:runtime_test"]},
                "main_always": [],
                "releases": [],
                "recipes": [],
                **changes,
            }
        )

    def test_the_fast_lane_writes_the_full_scope_plan_without_bazel(self):
        branch = self.empty_branch_plan()
        normal, normal_written, _, _ = self.run_plan(branch, "--verified-scope", "full")
        result, written, mocks, stdout = self.run_plan(branch, "--verified-scope", "full", "--fast-lane")
        # The very document and outputs the full path writes for this plan: no check, no release, main's own trailer.
        self.assertEqual(result, normal)
        self.assertEqual(list(result), list(normal))
        self.assertEqual(written, normal_written)
        self.assertEqual(result["groups"], {})
        self.assertEqual((result["releases"], result["recipes"], result["release_all"]), ([], [], False))
        self.assertEqual(result["selector"], plan.FULL_SCOPE_SELECTOR)
        self.assertIn('matrix={"include":[]}', written)
        self.assertIn("has_work=false", written)
        # No Bazel query and no Target Determinator: only main's own trailer range is read (git).
        for name in ("coverage", "scope", "release_scope", "recipe_scope", "before", "affected"):
            mocks[name].assert_not_called()
        mocks["release_all"].assert_called_once_with(self.BASE)
        self.assertIn("planned without Bazel", stdout)

    def test_the_fast_lane_refuses_a_plan_with_anything_to_run_or_release_on_main(self):
        website = {"app": "website", "kind": "website", "target": "//website:website"}
        for name, branch, trailer, message in (
            (
                "check",
                self.empty_branch_plan(groups={"cpu": ["//tasks:bound_test"]}, main_always=["//tasks:bound_test"]),
                False,
                "PLAN_HAS_CHECKS",
            ),
            (
                "main_always leaf",
                self.empty_branch_plan(main_always=["//tasks:clock_test"]),
                False,
                "PLAN_HAS_MAIN_ALWAYS",
            ),
            (
                "recipe check",
                self.empty_branch_plan(recipes=[self.RECIPES[self.RECIPE_LABEL]]),
                False,
                "PLAN_HAS_RECIPES",
            ),
            ("release all", self.empty_branch_plan(), True, "PLAN_RELEASE_ALL"),
            (
                "worker artifact",
                self.empty_branch_plan(releases=[self.CATALOG["//tasks:release"]]),
                False,
                "PLAN_HAS_ARTIFACTS",
            ),
            (
                "image artifact",
                self.empty_branch_plan(releases=[self.CATALOG["//platform:release"]]),
                False,
                "PLAN_HAS_ARTIFACTS",
            ),
            ("release without artifact", self.empty_branch_plan(releases=[website]), False, "PLAN_HAS_RELEASES"),
            ("tree", self.empty_branch_plan(tree="e" * 40), False, "another code tree"),
            ("base", self.empty_branch_plan(base="f" * 40), False, "another cumulative base"),
        ):
            with self.subTest(case=name):
                with self.assertRaisesRegex(ValueError, message):
                    self.run_plan(branch, "--verified-scope", "full", "--fast-lane", trailer=trailer)
                # Refused without any Bazel or Target Determinator work.
                for call in ("coverage", "scope", "release_scope", "recipe_scope", "before", "affected"):
                    self.mocks[call].assert_not_called()
        self.assertEqual(
            set(plan.FAST_LANE_REFUSALS),
            {
                "PLAN_HAS_CHECKS",
                "PLAN_HAS_MAIN_ALWAYS",
                "PLAN_HAS_RECIPES",
                "PLAN_RELEASE_ALL",
                "PLAN_HAS_ARTIFACTS",
                "PLAN_HAS_RELEASES",
            },
        )

    def test_the_fast_lane_refusal_reads_only_what_main_would_run_or_release(self):
        # The branch run's own checks and trailer are not main's work in full scope.
        self.assertEqual(plan.fast_lane_refusal(self.empty_branch_plan(release_all=True), False), "")
        self.assertEqual(plan.fast_lane_refusal(self.branch_plan(), False), "PLAN_HAS_CHECKS")
        for code in plan.FAST_LANE_REFUSALS:
            self.assertRegex(code, r"^[A-Z_]+$")

    def test_the_fast_lane_needs_a_verified_full_scope(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "verified-plan.json"
            path.write_text(json.dumps(self.empty_branch_plan()))
            output = str(Path(temporary) / "plan.json")
            for argv in (
                ["--base", self.BASE, "--release-input-query", "--fast-lane"],
                [
                    "--base",
                    self.BASE,
                    "--release-input-query",
                    "--verified-plan",
                    str(path),
                    "--verified-scope",
                    "partial",
                    "--fast-lane",
                ],
                ["--base", self.BASE, "--release-input-query", "--verified-plan", str(path), "--fast-lane"],
                [
                    "--base",
                    self.BASE,
                    "--release-input-query",
                    "--app",
                    "tasks",
                    "--verified-plan",
                    str(path),
                    "--verified-scope",
                    "full",
                    "--fast-lane",
                ],
            ):
                with (
                    self.subTest(argv=argv),
                    patch.object(sys, "argv", ["plan.py", "--output", output, *argv]),
                    patch.object(plan, "run", side_effect=AssertionError("unexpected command")),
                    contextlib.redirect_stderr(io.StringIO()),
                    self.assertRaises(SystemExit) as raised,
                ):
                    plan.main()
                self.assertEqual(raised.exception.code, 2)

    def test_the_fast_lane_starts_no_bazel_server(self):
        """The real entry point in a fixture repository, with Bazel and Target Determinator stubs that record every
        call: the fast lane calls neither, while the same full scope without it starts with a Bazel query."""
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            repository = directory / "repository"
            repository.mkdir()

            def git(*args):
                return subprocess.run(
                    [
                        "git",
                        "-c",
                        "user.name=Fixture",
                        "-c",
                        "user.email=fixture@example.com",
                        "-c",
                        "commit.gpgsign=false",
                        *args,
                    ],
                    cwd=repository,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout.strip()

            git("init", "-q")
            git("commit", "-q", "--allow-empty", "-m", "base")
            base = git("rev-parse", "HEAD")
            git("commit", "-q", "--allow-empty", "-m", "docs only")
            tree = git("rev-parse", "HEAD^{tree}")
            calls = directory / "calls"
            stub = directory / "stub"
            stub.write_text(f'#!/bin/sh\necho "$0 $*" >> "{calls}"\nexit 3\n')
            stub.chmod(0o755)
            verified = directory / "verified-plan.json"
            verified.write_text(json.dumps(self.empty_branch_plan(tree=tree, base=base)))
            output = directory / "plan.json"
            command = [
                sys.executable,
                plan.__file__,
                "--bazel",
                str(stub),
                "--determinator",
                str(stub),
                "--base",
                base,
                "--output",
                str(output),
                "--release-input-query",
                'attr(tags, "release:", //...)',
                "--verified-plan",
                str(verified),
                "--verified-scope",
                "full",
            ]
            environment = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "HOME": str(directory),
                "GITHUB_OUTPUT": str(directory / "github-output"),
            }
            result = subprocess.run(
                [*command, "--fast-lane"], cwd=repository, env=environment, capture_output=True, text=True, check=False
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertFalse(calls.exists(), "the fast lane called Bazel or Target Determinator")
            written = json.loads(output.read_text())
            self.assertEqual((written["tree"], written["base"], written["groups"]), (tree, base, {}))
            self.assertIn("has_work=false", (directory / "github-output").read_text().splitlines())
            # Without the fast lane the full scope queries the current graph.
            result = subprocess.run(
                command, cwd=repository, env=environment, capture_output=True, text=True, check=False
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn(" query ", calls.read_text())

    def test_partial_scope_refuses_another_tree(self):
        with self.assertRaisesRegex(ValueError, "another code tree"):
            self.run_plan(
                self.branch_plan(tree="e" * 40), "--verified-scope", "partial", selected={"//tasks:unit_test"}
            )

    def test_a_verified_plan_needs_its_scope_and_a_push_plan(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "verified-plan.json"
            path.write_text(json.dumps(self.branch_plan()))
            output = str(Path(temporary) / "plan.json")
            for argv in (
                ["--base", self.BASE, "--release-input-query", "--verified-plan", str(path)],
                ["--base", self.BASE, "--release-input-query", "--verified-scope", "full"],
                ["--base", self.BASE, "--verified-plan", str(path), "--verified-scope", "full"],
                [
                    "--base",
                    self.BASE,
                    "--release-input-query",
                    "--app",
                    "tasks",
                    "--verified-plan",
                    str(path),
                    "--verified-scope",
                    "full",
                ],
                [
                    "--base",
                    self.BASE,
                    "--release-input-query",
                    "--app",
                    "platform",
                    "--verified-plan",
                    str(path),
                    "--verified-scope",
                    "partial",
                ],
                [
                    "--base",
                    self.BASE,
                    "--release-input-query",
                    "--verified-plan",
                    str(path),
                    "--verified-scope",
                    "none",
                ],
            ):
                with (
                    self.subTest(argv=argv),
                    patch.object(sys, "argv", ["plan.py", "--output", output, *argv]),
                    patch.object(plan, "run", side_effect=AssertionError("unexpected command")),
                    contextlib.redirect_stderr(io.StringIO()),
                    self.assertRaises(SystemExit) as raised,
                ):
                    plan.main()
                self.assertEqual(raised.exception.code, 2)


class RepositoryCacheTest(unittest.TestCase):
    """Main saves only the downloaded archives its planning run read, never extracted copies or older versions."""

    @staticmethod
    def archive(cache, digest, *, mtime, size=8):
        entry = cache / "content_addressable" / "sha256" / digest
        entry.mkdir(parents=True)
        (entry / "file").write_bytes(b"x" * size)
        (entry / f"id-{digest}").write_bytes(b"")
        os.utime(entry / "file", (mtime, mtime))
        return entry

    def test_start_drops_extracted_copies_and_prune_keeps_only_read_archives(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "repository"
            stamp = Path(directory) / "stamp" / "restored"
            old = self.archive(cache, "a" * 64, mtime=1_000, size=3 * 1024 * 1024)
            (cache / "contents" / "b" / "uuid").mkdir(parents=True)
            repository_cache.start(cache, stamp)
            self.assertFalse((cache / "contents").exists())
            os.utime(stamp, (2_000, 2_000))
            read = self.archive(cache, "c" * 64, mtime=1_000, size=2 * 1024 * 1024)
            os.utime(read / "file", (2_000, 2_000))  # Bazel refreshes an archive it reads
            fresh = self.archive(cache, "d" * 64, mtime=3_000)  # downloaded during the run
            missing = self.archive(cache, "e" * 64, mtime=3_000)
            (missing / "file").unlink()  # an alias without its archive
            (cache / "contents" / "f").mkdir(parents=True)  # Bazel extracted again during the run
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                code = repository_cache.main(["prune", "--cache", str(cache), "--stamp", str(stamp)])
            self.assertEqual(code, 0)
            self.assertEqual(output.getvalue(), "REPOSITORY_CACHE_PRUNE kept=2 kept_mib=2 removed=2 removed_mib=3\n")
            self.assertEqual(repository_cache.entries(cache), [read, fresh])
            self.assertFalse(old.exists())
            self.assertFalse((cache / "contents").exists())

    def test_go_tools_keeps_only_the_copy_that_holds_the_compiled_tools(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "repository"
            output = Path(directory) / "output"
            archive = self.archive(cache, "a" * 64, mtime=1_000)

            def copied(digest, *files, record=True):
                copy = cache / "contents" / digest / "id"
                for name in files:
                    (copy / name).parent.mkdir(parents=True, exist_ok=True)
                    (copy / name).write_bytes(b"x")
                if record:
                    copy.with_name("id.recorded_inputs").write_text("inputs")
                return copy

            def run():
                output.write_text("")
                with contextlib.redirect_stdout(io.StringIO()) as printed:
                    arguments = ["go-tools", "--cache", str(cache), "--github-output", str(output)]
                    self.assertEqual(repository_cache.main(arguments), 0)
                return printed.getvalue(), output.read_text()

            self.assertEqual(run(), ("REPOSITORY_CACHE_GO_TOOLS kept=0\n", "found=false\n"))
            tools = copied("b", "bin/gazelle", "bin/fetch_repo")
            others = [
                copied("c", "node/bin/node"),
                copied("d", "bin/gazelle"),  # a Go module, not the tools
                copied("e", "bin/gazelle", "bin/fetch_repo", record=False),  # Bazel accepts no copy without its record
            ]
            (cache / "contents" / "gc_lock").write_bytes(b"")
            self.assertEqual(run(), ("REPOSITORY_CACHE_GO_TOOLS kept=1\n", "found=true\n"))
            self.assertTrue((tools / "bin/gazelle").is_file())
            self.assertTrue(tools.with_name("id.recorded_inputs").is_file())
            self.assertEqual([copy for copy in others if copy.exists()], [])
            self.assertEqual([entry.name for entry in (cache / "contents").iterdir()], ["b"])
            self.assertEqual(repository_cache.entries(cache), [archive])  # the archives are untouched

    def test_prune_removes_nothing_without_a_stamp_or_a_read_archive(self):
        with tempfile.TemporaryDirectory() as directory:
            cache = Path(directory) / "repository"
            stamp = Path(directory) / "restored"
            entry = self.archive(cache, "a" * 64, mtime=1_000)
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                repository_cache.main(["prune", "--cache", str(cache), "--stamp", str(stamp)])
                stamp.write_bytes(b"")
                os.utime(stamp, (2_000, 2_000))
                repository_cache.main(["prune", "--cache", str(cache), "--stamp", str(stamp)])
            self.assertTrue(entry.exists())
            self.assertEqual(
                re.findall(r"REPOSITORY_CACHE_PRUNE_SKIPPED: [a-z ',]+", output.getvalue()),
                [
                    "REPOSITORY_CACHE_PRUNE_SKIPPED: the run's start stamp is missing",
                    "REPOSITORY_CACHE_PRUNE_SKIPPED: the run read no archive, so nothing was removed",
                ],
            )
            self.assertEqual(repository_cache.entries(Path(directory) / "absent"), [])


class IncrementalPlanTest(unittest.TestCase):
    """A branch push with an earlier run drops the leaves that run proved whose inputs are the same here; releases,
    recipes and main_always keep the full selection, so main may still reuse the plan."""

    NEAREST = "a" * 40
    GREEN = "9" * 40
    BASE = VerifiedPlanTest.BASE
    TREE = VerifiedPlanTest.TREE
    CATALOG = VerifiedPlanTest.CATALOG
    RECIPES = VerifiedPlanTest.RECIPES
    # The groups of a run that checked every leaf of VerifiedPlanTest.
    EVERY: ClassVar[dict[str, list[str]]] = {
        "container": ["//platform:image_test"],
        "cpu": ["//tasks:bound_test"],
        "node-1": ["//tasks:clock_test", "//tasks:unit_test"],
        "workerd-1": ["//tasks:runtime_test"],
    }

    def run_plan(self, groups=None, *, since=(), raised=None, green="nearest", **document):
        """The plan of a push whose nearest run passed these groups; no groups means no earlier run. That run is green
        too, unless `green` names another commit or none. `since` maps a commit to what changed since it."""
        since = since if isinstance(since, dict) else {self.NEAREST: since}
        selected = {
            "//tasks:unit_test",
            "//tasks:clock_test",
            "//tasks:bound_test",
            "//tasks:runtime_test",
            "//platform:image_test",
            "//tasks:release",
            "//platform:release",
        }

        def affected(base, *args, candidates, before):
            if base == self.BASE:
                return set(selected), "native TD"
            if raised is not None:
                raise raised
            return set(since.get(base, ())) & candidates, "native TD"

        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "plan.json"
            argv = ["plan.py", "--base", self.BASE, "--release-input-query", "--output", str(output)]
            if groups is not None:
                earlier = Path(temporary) / "verified-plan.json"
                proven = VerifiedPlanTest().branch_plan(tree="e" * 40, groups=groups, **document)
                nearest = {"head": self.NEAREST, "run_id": "71", "plan": proven}
                other = green and {**nearest, "head": green, "run_id": "70"}
                earlier.write_text(json.dumps({"nearest": nearest, "green": nearest if green == "nearest" else other}))
                argv += ["--earlier-runs", str(earlier)]
            with (
                patch.object(sys, "argv", argv),
                patch.dict(plan.os.environ, {"GITHUB_OUTPUT": ""}),
                patch.object(plan, "run", side_effect=AssertionError("unexpected command")),
                patch.object(plan, "source_tree", return_value=self.TREE),
                patch.object(plan, "check_coverage"),
                patch.object(
                    plan,
                    "check_scope",
                    return_value=(["//platform:check", "//tasks:check"], "q", VerifiedPlanTest.xml()),
                ),
                patch.object(plan, "release_scope", return_value=self.CATALOG),
                patch.object(plan, "recipe_scope", return_value=self.RECIPES),
                patch.object(plan, "release_all", return_value=False),
                patch.object(plan, "baseline_targets", return_value={"//tasks:unit_test"}) as before,
                patch.object(plan, "affected_targets", side_effect=affected) as compared,
                patch.object(plan, "recorded_durations", return_value={}),
                contextlib.redirect_stdout(io.StringIO()) as stdout,
            ):
                plan.main()
            return json.loads(output.read_text()), compared, before, stdout.getvalue()

    def test_only_leaves_changed_since_the_earlier_run_and_the_full_releases(self):
        full, _, _, _ = self.run_plan()
        self.assertEqual((full["proven"], full["unproven_releases"]), ([], full["releases"]))
        # Main's merge touched the clock test and the platform image; the branch's own changes touched the rest.
        result, compared, before, stdout = self.run_plan(
            self.EVERY, since={"//tasks:clock_test", "//platform:image_test", "//platform:release"}
        )
        # One comparison for the leaves that run proved and the releases it knew. All exist at its commit, so no
        # baseline query runs there.
        every = {label for labels in self.EVERY.values() for label in labels}
        known = every | {"//platform:release", "//tasks:release"}
        self.assertEqual([call.args[0] for call in compared.call_args_list], [self.BASE, self.NEAREST])
        self.assertEqual(compared.call_args_list[1].kwargs, {"candidates": known, "before": known})
        self.assertEqual([call.args[0] for call in before.call_args_list], [self.BASE])
        self.assertEqual(result["groups"], {"container": ["//platform:image_test"], "node-1": ["//tasks:clock_test"]})
        self.assertEqual(result["proven"], ["//tasks:bound_test", "//tasks:runtime_test", "//tasks:unit_test"])
        # The releases keep the full selection; the ones changed since the green run are named apart for the drill.
        self.assertEqual([item["app"] for item in result["unproven_releases"]], ["platform"])
        self.assertEqual(
            {key: result[key] for key in ("releases", "main_always", "recipes", "release_catalog", "base", "tree")},
            {key: full[key] for key in ("releases", "main_always", "recipes", "release_catalog", "base", "tree")},
        )
        self.assertEqual(result["selector"], "native TD; " + plan.INCREMENTAL_NOTE.format(ancestor=self.NEAREST))
        self.assertIn(
            f"INCREMENTAL_REUSE head={self.NEAREST} known=7 unchanged=4 comparison=compared", stdout.splitlines()
        )
        # Nothing changed since that run: no check group, the releases unchanged.
        empty, _, _, _ = self.run_plan(self.EVERY)
        self.assertEqual((empty["groups"], empty["releases"]), ({}, full["releases"]))
        self.assertEqual((empty["proven"], empty["unproven_releases"]), (sorted(every), []))

    def test_a_red_or_cancelled_run_proves_its_passed_groups_and_no_release(self):
        # releases.py left out the groups that did not pass; no green run before it.
        result, compared, _, _ = self.run_plan({"node-1": self.EVERY["node-1"]}, green=None)
        self.assertEqual(compared.call_args_list[1].kwargs["candidates"], {"//tasks:clock_test", "//tasks:unit_test"})
        self.assertEqual(result["groups"], {group: labels for group, labels in self.EVERY.items() if group != "node-1"})
        self.assertEqual(result["proven"], self.EVERY["node-1"])
        self.assertEqual(result["unproven_releases"], result["releases"])

    def test_the_releases_compare_with_the_green_run_before_a_red_one(self):
        result, compared, _, stdout = self.run_plan(
            {"node-1": self.EVERY["node-1"]},
            green=self.GREEN,
            since={self.NEAREST: {"//tasks:clock_test"}, self.GREEN: {"//tasks:release"}},
        )
        self.assertEqual([call.args[0] for call in compared.call_args_list], [self.BASE, self.NEAREST, self.GREEN])
        self.assertEqual(compared.call_args_list[2].kwargs["candidates"], {"//platform:release", "//tasks:release"})
        self.assertEqual(result["proven"], ["//tasks:unit_test"])
        self.assertEqual([item["app"] for item in result["unproven_releases"]], ["tasks"])
        self.assertEqual(
            [line for line in stdout.splitlines() if line.startswith("INCREMENTAL_REUSE ")],
            [
                f"INCREMENTAL_REUSE head={self.NEAREST} known=2 unchanged=1 comparison=compared",
                f"INCREMENTAL_REUSE head={self.GREEN} known=2 unchanged=1 comparison=compared",
            ],
        )

    def test_a_release_the_green_run_did_not_know_stays_unproven(self):
        catalog = [item for item in VerifiedPlanTest().branch_plan()["release_catalog"] if item["app"] != "tasks"]
        result, _, _, _ = self.run_plan(self.EVERY, release_catalog=catalog)
        self.assertEqual([item["app"] for item in result["unproven_releases"]], ["tasks"])

    def test_what_a_run_left_out_as_proven_counts_for_the_next_push(self):
        # The second push ran one test and left out three; the third push builds on the second alone.
        second = {"node-1": ["//tasks:clock_test"]}
        left_out = ["//platform:image_test", "//tasks:runtime_test", "//tasks:unit_test"]
        result, _, _, _ = self.run_plan(second, since={"//tasks:runtime_test"}, proven=left_out)
        self.assertEqual(result["groups"], {"cpu": ["//tasks:bound_test"], "workerd-1": ["//tasks:runtime_test"]})
        self.assertEqual(result["proven"], ["//platform:image_test", "//tasks:clock_test", "//tasks:unit_test"])

    def test_main_reuses_an_incremental_plan_with_every_main_always_leaf(self):
        full, _, _, _ = self.run_plan()
        # The last push touched one test. The runner-dependent leaves passed before it, so no group has them.
        branch, _, _, _ = self.run_plan(self.EVERY, since={"//tasks:unit_test"})
        self.assertEqual(branch["groups"], {"node-1": ["//tasks:unit_test"]})
        self.assertEqual(branch["main_always_groups"], full["main_always_groups"])
        always = {
            "container": ["//platform:image_test"],
            "cpu": ["//tasks:bound_test"],
            "node-1": ["//tasks:clock_test"],
        }
        for verified in (branch, full):
            result, _, _, _ = VerifiedPlanTest().run_plan(verified, "--verified-scope", "full")
            self.assertEqual(result["groups"], always)
            self.assertEqual(result["releases"], full["releases"])
        # Another base: main plans for itself and drops the leaf this run checked and the ones it left out as proven.
        every = {label for labels in self.EVERY.values() for label in labels}
        self.assertEqual(
            plan.unproven_leaves(every | {"//tasks:release"}, branch, self.TREE, branch["main_always"]),
            {*(label for labels in always.values() for label in labels), "//tasks:release"},
        )

    def test_a_failed_comparison_runs_every_affected_leaf(self):
        full, _, _, _ = self.run_plan()
        result, _, _, stdout = self.run_plan(self.EVERY, raised=subprocess.CalledProcessError(1, "target-determinator"))
        self.assertEqual(
            (result["groups"], result["proven"], result["unproven_releases"]), (full["groups"], [], full["releases"])
        )
        self.assertIn(f"INCREMENTAL_REUSE head={self.NEAREST} known=7 unchanged=0 comparison=failed", stdout)

    def test_the_earlier_runs_are_checked_and_belong_to_a_branch_push_plan_only(self):
        good = {"head": self.NEAREST, "run_id": "71", "plan": VerifiedPlanTest().branch_plan()}
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "earlier.json"
            for name, document in {
                "a list": [good],
                "no nearest": {"nearest": None, "green": good},
                "no green key": {"nearest": good},
                "short head": {"nearest": {**good, "head": "a" * 12}, "green": None},
                "run not numeric": {"nearest": good, "green": {**good, "run_id": "run"}},
                "not a push plan": {"nearest": {**good, "plan": {"tree": self.TREE}}, "green": None},
            }.items():
                path.write_text(json.dumps(document))
                with self.subTest(case=name), self.assertRaises(ValueError):
                    plan.earlier_runs(path)
            for extra in (["--base", self.BASE], ["--base", self.BASE, "--release-input-query", "--app", "tasks"]):
                argv = ["plan.py", "--output", "/dev/null", *extra, "--earlier-runs", str(path)]
                with (
                    self.subTest(extra=extra),
                    patch.object(sys, "argv", argv),
                    contextlib.redirect_stderr(io.StringIO()),
                    self.assertRaises(SystemExit) as stopped,
                ):
                    plan.main()
                self.assertEqual(stopped.exception.code, 2)


class MergedPlanTest(unittest.TestCase):
    """Merged scope on a main push: each merged pull request's green run proved its leaves at its head, so a leaf
    whose inputs are the same there as here drops out; main_always leaves and releases always stay."""

    BASE = VerifiedPlanTest.BASE
    TREE = VerifiedPlanTest.TREE
    NEWER = "1" * 40
    OLDER = "2" * 40
    SELECTED = frozenset(
        {
            "//tasks:unit_test",
            "//tasks:clock_test",
            "//tasks:bound_test",
            "//tasks:runtime_test",
            "//platform:image_test",
            "//tasks:release",
            "//platform:release",
        }
    )

    def head(self, head, groups, run_id="71"):
        return {"head": head, "run_id": run_id, "plan": VerifiedPlanTest().branch_plan(tree="e" * 40, groups=groups)}

    def heads(self):
        return [
            self.head(
                self.NEWER,
                {
                    "cpu": ["//tasks:bound_test"],
                    "node-1": ["//tasks:clock_test", "//tasks:unit_test"],
                    "workerd-1": ["//tasks:runtime_test"],
                },
            ),
            self.head(self.OLDER, {"workerd-1": ["//tasks:runtime_test"]}, "72"),
        ]

    def run_plan(self, heads, *extra, changed=None, raised=None):
        changed = changed or {}

        def affected(base, *args, candidates, before):
            if base == self.BASE:
                return set(self.SELECTED), "native TD"
            if raised is not None:
                raise raised
            return set(changed.get(base, set())) & candidates, "native TD"

        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "plan.json"
            merged_path = Path(temporary) / "verified-plan.json"
            merged_path.write_text(json.dumps(heads) if not isinstance(heads, str) else heads)
            argv = [
                "plan.py",
                "--base",
                self.BASE,
                "--release-input-query",
                "--output",
                str(output),
                "--merged-plans",
                str(merged_path),
                *extra,
            ]
            with (
                patch.object(sys, "argv", argv),
                patch.dict(plan.os.environ, {"GITHUB_OUTPUT": ""}),
                patch.object(plan, "run", side_effect=AssertionError("unexpected command")),
                patch.object(plan, "source_tree", return_value=self.TREE),
                patch.object(plan, "check_coverage"),
                patch.object(
                    plan,
                    "check_scope",
                    return_value=(["//platform:check", "//tasks:check"], "q", VerifiedPlanTest.xml()),
                ),
                patch.object(plan, "release_scope", return_value=VerifiedPlanTest.CATALOG),
                patch.object(plan, "recipe_scope", return_value=VerifiedPlanTest.RECIPES),
                patch.object(plan, "release_all", return_value=False),
                patch.object(plan, "baseline_targets", return_value={"//tasks:unit_test"}) as before,
                patch.object(plan, "affected_targets", side_effect=affected) as compared,
                patch.object(plan, "recorded_durations", return_value={}),
                contextlib.redirect_stdout(io.StringIO()) as stdout,
            ):
                plan.main()
            return json.loads(output.read_text()), compared, before, stdout.getvalue()

    def test_each_head_drops_the_leaves_its_run_proved_at_unchanged_inputs(self):
        # The newer head's run proved the unit and runtime tests; the runtime test's inputs changed since that head
        # (an older pull request merged after it branched), but not since the older head, whose run proved it too.
        result, compared, before, stdout = self.run_plan(
            self.heads(), changed={self.NEWER: {"//tasks:runtime_test"}, self.OLDER: set()}
        )
        self.assertEqual([call.args[0] for call in compared.call_args_list], [self.BASE, self.NEWER, self.OLDER])
        # Each head compares only the leaves still left that its run checked, main_always ones excepted, and those
        # labels exist at the head (its plan listed them), so no baseline query runs for it.
        self.assertEqual(
            [(call.kwargs["candidates"], call.kwargs["before"]) for call in compared.call_args_list[1:]],
            [
                ({"//tasks:unit_test", "//tasks:runtime_test"}, {"//tasks:unit_test", "//tasks:runtime_test"}),
                ({"//tasks:runtime_test"}, {"//tasks:runtime_test"}),
            ],
        )
        self.assertEqual([call.args[0] for call in before.call_args_list], [self.BASE])
        self.assertEqual(
            result["groups"],
            {"container": ["//platform:image_test"], "cpu": ["//tasks:bound_test"], "node-1": ["//tasks:clock_test"]},
        )
        self.assertEqual([item["app"] for item in result["releases"]], ["platform", "tasks"])
        self.assertEqual(result["main_always"], ["//platform:image_test", "//tasks:bound_test", "//tasks:clock_test"])
        self.assertEqual(result["selector"], "native TD; " + plan.MERGED_NOTE)
        self.assertEqual(
            [line for line in stdout.splitlines() if line.startswith(plan.MERGED_PREFIX)],
            [
                f"MERGED_REUSE head={self.NEWER} run=71 proven=2 dropped=1 comparison=compared",
                f"MERGED_REUSE head={self.OLDER} run=72 proven=1 dropped=1 comparison=compared",
            ],
        )

    def test_what_a_head_run_left_out_as_proven_drops_too(self):
        [newer, _] = self.heads()
        newer["plan"]["groups"] = {"node-1": ["//tasks:unit_test"]}
        newer["plan"]["proven"] = ["//tasks:bound_test", "//tasks:runtime_test"]
        result, _, _, stdout = self.run_plan([newer])
        # The bound test is a main_always leaf: main reruns it.
        self.assertEqual(
            result["groups"],
            {"container": ["//platform:image_test"], "cpu": ["//tasks:bound_test"], "node-1": ["//tasks:clock_test"]},
        )
        self.assertIn(f"MERGED_REUSE head={self.NEWER} run=71 proven=2 dropped=2 comparison=compared", stdout)

    def test_a_failed_comparison_or_nothing_proven_keeps_the_leaves(self):
        full = {"container", "cpu", "node-1", "workerd-1"}
        result, compared, _, stdout = self.run_plan(
            self.heads(), raised=subprocess.CalledProcessError(1, "target-determinator")
        )
        self.assertEqual(set(result["groups"]), full)
        self.assertIn(
            "//tasks:unit_test", [test for shard in plan.NODE_SHARDS for test in result["groups"].get(shard, [])]
        )
        self.assertIn(f"MERGED_REUSE head={self.NEWER} run=71 proven=2 dropped=0 comparison=failed", stdout)
        # A head whose run checked none of the leaves left compares nothing.
        result, compared, _, stdout = self.run_plan([self.head(self.NEWER, {"cpu": ["//tasks:bound_test"]})])
        self.assertEqual([call.args[0] for call in compared.call_args_list], [self.BASE])
        self.assertEqual(set(result["groups"]), full)
        self.assertIn(f"MERGED_REUSE head={self.NEWER} run=71 proven=0 dropped=0 comparison=compared", stdout)

    def test_the_merged_heads_are_checked_before_any_bazel_work(self):
        good = self.heads()
        for name, heads in {
            "not a list": json.dumps(good[0]),
            "empty": "[]",
            "too many": json.dumps(good * 3),
            "short head": json.dumps([{**good[0], "head": "1" * 12}]),
            "run not numeric": json.dumps([{**good[0], "run_id": "run"}]),
            "extra key": json.dumps([{**good[0], "url": "u"}]),
            "not a push plan": json.dumps([{**good[0], "plan": {"tree": "e" * 40}}]),
        }.items():
            with self.subTest(case=name), self.assertRaises(ValueError):
                self.run_plan(heads)

    def test_merged_scope_is_its_own_main_push_scope(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "plan.json"
            path.write_text(json.dumps(self.heads()))
            for extra in (
                ["--base", self.BASE, "--merged-plans", str(path)],
                ["--base", self.BASE, "--release-input-query", "--app", "tasks", "--merged-plans", str(path)],
                [
                    "--base",
                    self.BASE,
                    "--release-input-query",
                    "--merged-plans",
                    str(path),
                    "--verified-plan",
                    str(path),
                    "--verified-scope",
                    "partial",
                ],
                [
                    "--base",
                    self.BASE,
                    "--release-input-query",
                    "--merged-plans",
                    str(path),
                    "--earlier-runs",
                    str(path),
                ],
            ):
                with (
                    self.subTest(extra=extra),
                    patch.object(sys, "argv", ["plan.py", "--output", "/dev/null", *extra]),
                    contextlib.redirect_stderr(io.StringIO()),
                    self.assertRaises(SystemExit) as stopped,
                ):
                    plan.main()
                self.assertEqual(stopped.exception.code, 2)


if __name__ == "__main__":
    unittest.main()
