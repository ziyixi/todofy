"""The new-account drill's shards cover every planned test once and test the very tree the plan job rebuilt."""

import contextlib
import hashlib
import io
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import drill_shards
import plan

# (name, rule class, tags): every family the drill's query can return, and more workerd and browser leaves than shards.
RULES = [
    ("python", "py_test", []),
    ("node", "js_test", []),
    ("go", "go_test", []),
    ("build", "build_test", []),
    *((f"worker{index}", "js_test", ["workerd"]) for index in range(5)),
    *((f"runtime{index}", "py_test", ["exclusive", "workerd"]) for index in range(3)),
    *((f"ui{index}", "js_test", ["browser", "exclusive"]) for index in range(3)),
]


def query(rules):
    """`bazel query --output=xml` as plan.target_groups reads it."""
    return (
        '<?xml version="1.1" encoding="UTF-8" standalone="no"?>\n<query version="2">'
        + "".join(
            f'<rule class="{kind}" name="//a:{name}"><list name="tags">'
            + "".join(f'<string value="{tag}"/>' for tag in tags)
            + "</list></rule>"
            for name, kind, tags in rules
        )
        + "</query>"
    )


def git(checkout, *arguments):
    return subprocess.run(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", *arguments],
        cwd=checkout,
        capture_output=True,
        check=True,
    ).stdout


def sha256(data):
    return hashlib.sha256(data).hexdigest()


class ShardsTest(unittest.TestCase):
    def setUp(self):
        # Neither the test's git nor the module's reads a machine's own configuration (excludes, diff drivers).
        environment = patch.dict(os.environ, {"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"})
        environment.start()
        self.addCleanup(environment.stop)
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        self.source, self.clone, self.work = root / "source", root / "clone", root / "work"
        self.source.mkdir()
        self.work.mkdir()
        git(self.source, "init", "-q", "-b", "main")
        (self.source / "config").mkdir()
        (self.source / "config/cloud.toml").write_text('account = "old"\n')
        (self.source / "config/resources.toml").write_text("version = 1\n")
        (self.source / "archive.bin").write_bytes(b"\x00\x01old")
        (self.source / ".gitignore").write_text("__pycache__/\n")
        git(self.source, "add", ".")
        git(self.source, "commit", "-q", "-m", "synthetic")
        git(root, "clone", "-q", str(self.source), str(self.clone))
        # The rebuild: two tracked text edits, a binary edit, a new file and an ignored one.
        (self.source / "config/cloud.toml").write_text('account = "drill"\n')
        (self.source / "config/resources.toml").write_text("version = 1\n[d1_databases]\n")
        (self.source / "archive.bin").write_bytes(b"\x00\x02new")
        (self.source / "generated").mkdir()
        (self.source / "generated/new.json").write_text("{}\n")
        (self.source / "__pycache__").mkdir()
        (self.source / "__pycache__/drill.pyc").write_bytes(b"ignored")
        (self.work / "changed.txt").write_bytes(git(self.source, "diff", "--name-only"))
        (self.work / "tests.xml").write_text(query(RULES))
        self.output = root / "github-output"
        self.output.write_text("")

    def main(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with (
            patch.dict(os.environ, {"GITHUB_OUTPUT": str(self.output)}),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(err),
        ):
            code = drill_shards.main(list(argv))
        lines = out.getvalue().splitlines()
        self.assertEqual(len(lines), 1, out.getvalue())
        return code, json.loads(lines[0]), err.getvalue()

    def plan(self):
        with patch.object(plan, "SHARD_SECONDS", 1):
            code, event, err = self.main("plan", "--work", str(self.work), "--checkout", str(self.source))
        self.assertEqual((code, event["status"]), (0, "ok"), (event, err))
        return dict(line.split("=", 1) for line in self.output.read_text().splitlines())

    def apply(self, digest, checkout=None):
        return self.main(
            "apply", "--work", str(self.work), "--checkout", str(checkout or self.clone), "--plan-sha256", digest
        )

    def test_the_plan_puts_every_queried_test_in_exactly_one_ci_group(self):
        outputs = self.plan()
        document = json.loads((self.work / "plan.json").read_text())
        tests = sorted(f"//a:{name}" for name, _, _ in RULES)
        self.assertEqual(document["tests"], tests)
        members = [label for group in document["groups"].values() for label in group]
        self.assertEqual(sorted(members), tests)
        with patch.object(plan, "SHARD_SECONDS", 1):
            self.assertEqual(document["groups"], plan.target_groups(query(RULES), set(tests)))
        # Every workerd and browser shard, and the check group (go_test, build_test) the first plan forgot.
        self.assertEqual(
            set(document["groups"]),
            {"python", "node-1", "check", *plan.WORKERD_SHARDS, *plan.BROWSER_SHARDS},
        )
        self.assertEqual(document["groups"]["check"], ["//a:build", "//a:go"])
        self.assertEqual(json.loads(outputs["matrix"]), plan.ci_matrix(document["groups"]))
        self.assertEqual(
            {entry["group"]: entry["cache"] for entry in json.loads(outputs["matrix"])["include"]}["workerd-2"],
            "workerd",
        )
        self.assertEqual(outputs["has_work"], "true")
        self.assertEqual(outputs["plan_sha256"], sha256((self.work / "plan.json").read_bytes()))
        self.assertEqual(document["changed_sha256"], sha256((self.work / "changed.txt").read_bytes()))
        self.assertEqual(document["patch_sha256"], sha256((self.work / "drill.patch").read_bytes()))

    def test_a_grouping_that_loses_a_test_fails_the_plan(self):
        def lossy(xml, selected):
            groups = plan.target_groups(xml, selected)
            groups["python"] = []
            return {name: members for name, members in groups.items() if members}

        with patch.object(drill_shards, "target_groups", lossy):
            code, event, err = self.main("plan", "--work", str(self.work), "--checkout", str(self.source))
        self.assertEqual((code, event["code"]), (1, "SHARDS_DO_NOT_COVER_THE_PLAN"))
        self.assertIn("planned but in no group: //a:python", err)
        self.assertFalse((self.work / "plan.json").exists())
        self.assertEqual(self.output.read_text(), "")

    def test_a_query_with_no_tests_is_no_work_and_not_a_failure(self):
        (self.work / "tests.xml").write_text(query([]))
        outputs = self.plan()
        self.assertEqual(outputs["has_work"], "false")
        self.assertEqual(json.loads(outputs["matrix"]), {"include": []})

    def test_the_plan_refuses_a_changed_list_the_checkout_no_longer_has(self):
        (self.work / "changed.txt").write_text("config/cloud.toml\n")
        code, event, _ = self.main("plan", "--work", str(self.work), "--checkout", str(self.source))
        self.assertEqual((code, event["code"]), (1, "CHANGED_LIST_STALE"))

    def test_each_job_rebuilds_the_planned_tree_from_the_patch(self):
        digest = self.plan()["plan_sha256"]
        code, event, err = self.apply(digest)
        self.assertEqual((code, event["status"], event["tests"]), (0, "ok", len(RULES)), err)
        for name in ("config/cloud.toml", "config/resources.toml", "archive.bin", "generated/new.json"):
            with self.subTest(file=name):
                self.assertEqual((self.clone / name).read_bytes(), (self.source / name).read_bytes())
        self.assertFalse((self.clone / "__pycache__").exists())
        # Tracked edits stay unstaged and the new file is marked intent-to-add, so `git diff` shows the whole rebuild.
        self.assertEqual(git(self.clone, "diff", "--cached", "--name-only"), b"")
        self.assertEqual(
            git(self.clone, "diff", "--name-only"), (self.work / "changed.txt").read_bytes() + b"generated/new.json\n"
        )

    def test_a_job_refuses_a_plan_or_patch_the_plan_job_did_not_write(self):
        digest = self.plan()["plan_sha256"]
        for code_expected, change in (
            ("PLAN_DIGEST_INVALID", lambda: "not-a-digest"),
            ("PLAN_DIGEST_MISMATCH", lambda: "0" * 64),
        ):
            with self.subTest(code=code_expected):
                code, event, _ = self.apply(change())
                self.assertEqual((code, event["code"]), (1, code_expected))
        patch_path = self.work / "drill.patch"
        patch_path.write_bytes(patch_path.read_bytes().replace(b"drill", b"other"))
        code, event, _ = self.apply(digest)
        self.assertEqual((code, event["code"]), (1, "PATCH_DIGEST_MISMATCH"))
        self.assertEqual(git(self.clone, "status", "--porcelain"), b"")

    def test_a_job_refuses_a_plan_whose_groups_do_not_cover_its_tests(self):
        self.plan()
        document = json.loads((self.work / "plan.json").read_text())
        for name, change, expected in (
            ("dropped", lambda groups: groups["python"].clear(), "GROUP_EMPTY"),
            ("unplanned", lambda groups: groups["node-1"].append("//a:other"), "SHARDS_DO_NOT_COVER_THE_PLAN"),
            ("twice", lambda groups: groups["node-1"].append("//a:python"), "TEST_IN_TWO_GROUPS"),
            ("unknown", lambda groups: groups.update(fast=groups.pop("python")), "GROUP_UNKNOWN"),
        ):
            with self.subTest(change=name):
                groups = json.loads(json.dumps(document["groups"]))
                change(groups)
                text = json.dumps({**document, "groups": groups}).encode()
                (self.work / "plan.json").write_bytes(text)
                code, event, _ = self.apply(sha256(text))
                self.assertEqual((code, event["code"]), (1, expected))
        text = json.dumps({**document, "extra": 1}).encode()
        (self.work / "plan.json").write_bytes(text)
        code, event, _ = self.apply(sha256(text))
        self.assertEqual((code, event["code"]), (1, "PLAN_MALFORMED"))
        self.assertEqual(git(self.clone, "status", "--porcelain"), b"")

    def test_a_job_refuses_a_checkout_that_is_not_the_planned_commit(self):
        digest = self.plan()["plan_sha256"]
        (self.clone / "config/cloud.toml").write_text('account = "local edit"\n')
        code, event, _ = self.apply(digest)
        self.assertEqual((code, event["code"]), (1, "CHECKOUT_NOT_CLEAN"))
        git(self.clone, "commit", "-q", "-a", "-m", "another commit")
        code, event, _ = self.apply(digest)
        self.assertEqual((code, event["code"]), (1, "BASE_TREE_MISMATCH"))

    def test_a_job_whose_tree_differs_after_the_patch_fails(self):
        """A runner that ignores a file the rebuild added (here its own exclude list) would test without it."""
        digest = self.plan()["plan_sha256"]
        (self.clone / ".git/info/exclude").write_text("generated/\n")
        code, event, _ = self.apply(digest)
        self.assertEqual((code, event["code"]), (1, "TREE_DIGEST_MISMATCH"))

    def test_coverage_names_the_failure(self):
        for groups, tests, expected in (
            ({"python": ["//a:x"]}, ["//a:x"], None),
            ({}, [], None),
            ({"python": ["//a:x"]}, ["//a:x", "//a:y"], "SHARDS_DO_NOT_COVER_THE_PLAN"),
            ({"python": ["//a:x", "//a:y"]}, ["//a:x"], "SHARDS_DO_NOT_COVER_THE_PLAN"),
            ({"python": ["//a:x"], "node-1": ["//a:x"]}, ["//a:x"], "TEST_IN_TWO_GROUPS"),
            ({"python": []}, [], "GROUP_EMPTY"),
            ({"workerd": ["//a:x"]}, ["//a:x"], "GROUP_UNKNOWN"),
        ):
            with self.subTest(groups=groups, tests=tests):
                with contextlib.redirect_stderr(io.StringIO()):
                    if expected is None:
                        drill_shards.coverage(groups, tests)
                        continue
                    with self.assertRaises(drill_shards.ShardError) as raised:
                        drill_shards.coverage(groups, tests)
                self.assertEqual(str(raised.exception), expected)


if __name__ == "__main__":
    unittest.main()
