"""track.py on a throwaway repository with several checkouts."""

import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import track

SECTION = """标题：{title}
谁：{who}
做什么：一件事
到哪了：PR https://github.com/o/r/pull/12（草稿）a:b
下一步：再做一步
卡在：无
"""
# No setting of the machine may reach the test's git, and git needs a name to commit.
ENV = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
ENV |= {"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
ENV |= {f"GIT_{role}_{part}": "test@example.com" for role in ("AUTHOR", "COMMITTER") for part in ("NAME", "EMAIL")}


class TrackTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.git("init", "-q", "--bare", "origin.git")
        for name in "ab":
            self.git("clone", "-q", "origin.git", name)
        self.assertIn("MADE", self.track("a", "init", "店", "开一家店"))

    def git(self, *args: str) -> str:
        return subprocess.run(["git", *args], cwd=self.home, env=ENV, capture_output=True, text=True, check=True).stdout

    def start(self, checkout: str, *args: str) -> subprocess.Popen[str]:
        command, pipe = [sys.executable, "-I", track.__file__, checkout, *args], subprocess.PIPE
        env = ENV | {"PROJECT_FILES": str(self.home)}
        return subprocess.Popen(command, cwd=self.home, env=env, stdin=pipe, stdout=pipe, stderr=pipe, text=True)

    def track(self, checkout: str, *args: str, given: str = "") -> str:
        return "".join(self.start(checkout, *args).communicate(given, timeout=60))

    def document(self) -> str:
        return self.git("-C", "origin.git", "show", "tracking:TRACKING.md")

    def test_the_branch_holds_the_document_and_its_script_and_nothing_else(self):
        files = self.git("-C", "origin.git", "ls-tree", "--name-only", "tracking").split()
        self.assertEqual(files, ["TRACKING.md", "track.py"])
        self.assertIn("NOT SAVED", self.track("b", "init", "x", "y"))

    def test_a_section_changes_only_in_the_lines_given(self):
        self.track("a", "put", "login", given=SECTION.format(title="登录 · 新", who="甲"))
        self.track("b", "put", "login-page", given=SECTION.format(title="页面", who="乙"))
        before = self.document()
        self.assertIn("- 到哪了：PR https://github.com/o/r/pull/12（草稿）a:b\n", before)
        self.assertIn("SAVED", self.track("a", "put", "login", given="- 卡在: 等 https://x.test 回信\n"))
        when = re.compile("更新：.*")
        self.assertEqual(
            when.sub("", self.document()), when.sub("", before.replace("卡在：无", "卡在：等 https://x.test 回信", 1))
        )
        self.track("b", "done", "login")
        self.assertNotIn("### login ·", self.document())
        self.assertIn("### login-page · 页面\n", self.document())

    def test_what_would_harm_the_document_is_refused(self):
        self.track("a", "put", "login", given=SECTION.format(title="登录", who="甲"))
        before = self.document()
        for args, given in (
            (("put", "login"), ""),
            (("put", "login"), SECTION.format(title="别的", who="乙")),
            (("put", "login"), "进度：一半"),
            (("put", "login"), "到哪了：" + "长" * 301),
            (("put", "new"), "谁：乙"),
            (("put", "my id"), SECTION.format(title="别的", who="乙")),
            (("done", "nothing"), ""),
            (("swap", "一件事", "别的事"), ""),
        ):
            with self.subTest(args=args, given=given[:20]):
                self.assertIn("NOT SAVED", self.track("b", *args, given=given))
        self.assertIn("NOT SAVED", self.track(".", "show"))
        self.assertIn("CHECKOUT", self.track("b", "decide"))
        self.assertEqual(self.document(), before)

    def test_an_empty_submodule_never_writes_to_the_parent(self):
        (self.home / "a" / "private").mkdir()
        self.git("-C", "origin.git", "update-ref", "-d", "refs/heads/tracking")
        for args in (("init", "x", "y"), ("show",)):
            with self.subTest(args=args):
                self.assertIn("submodule update --init", self.track("a/private", *args))
        self.assertEqual(self.git("-C", "origin.git", "branch", "--list"), "")

    def test_decisions_are_added_and_corrected_in_place(self):
        self.track("a", "decide", "登录只留邮箱，因为短信要花钱")
        self.track("b", "decide", "第二件")
        self.track("b", "swap", "只留邮箱", "只留手机号")
        rows = re.findall(r"^- \d{4}-\d\d-\d\d (.*)$", self.document(), re.MULTILINE)
        self.assertEqual(rows, ["登录只留手机号，因为短信要花钱", "第二件"])

    def test_nothing_is_lost_when_several_write_at_once(self):
        work = [self.start("ab"[number % 2], "decide", f"第 {number} 件") for number in range(6)]
        for process in work:
            self.assertIn("SAVED decide", process.communicate(timeout=60)[0])
        self.assertEqual(sorted(re.findall(r"第 (\d) 件", self.document())), list("012345"))

    def test_only_one_of_several_takes_a_free_section(self):
        self.track("a", "put", "login", given=SECTION.format(title="登录", who="没有人做"))
        work = [self.start("ab"[number % 2], "put", "login") for number in range(3)]
        for number, process in enumerate(work):
            process.stdin.write(f"谁：第 {number} 个\n")
        said = [process.communicate(timeout=60)[0] for process in work]
        self.assertEqual(sum("TAKEN from «没有人做»" in text for text in said), 1, said)
        self.assertEqual(sum("TAKEN from «第" in text for text in said), 2, said)
        self.assertNotIn("TAKEN", self.track("a", "put", "login", given="卡在：等回信"))

    def test_a_project_that_made_the_folder_gets_a_copy_for_its_pages(self):
        copy = self.home / "tracking" / "TRACKING.md"
        self.track("a", "put", "login", given=SECTION.format(title="登录", who="甲"))
        self.assertFalse(copy.parent.exists())
        copy.parent.mkdir()
        self.track("a", "put", "login", given="卡在：等 Ziyi 选")
        self.assertEqual(copy.read_text(), self.document())
        copy.write_text("旧的")
        self.track("b", "show")
        self.assertEqual(copy.read_text(), self.document())
        copy.unlink()
        copy.mkdir()  # a copy that cannot be written must not hide that the change is saved
        self.assertRegex(self.track("b", "done", "login"), r"\ASAVED login: done\n\Z")

    def test_an_old_section_is_named(self):
        self.track("a", "put", "login", given=SECTION.format(title="登录", who="甲"))
        self.assertNotIn("OLD", self.track("b", "show"))
        self.git("-C", "a", "checkout", "-q", "origin/tracking")
        path = self.home / "a" / "TRACKING.md"
        path.write_text(re.sub("更新：.*", "更新：2026-01-01T00:00Z", path.read_text()))
        self.git("-C", "a", "commit", "-qam", "Age it")
        self.git("-C", "a", "push", "-q", "origin", "HEAD:tracking")
        self.assertIn("OLD login", self.track("b", "show"))

    def test_a_newer_script_replaces_the_one_on_the_branch(self):
        newer = Path(track.__file__).read_text() + "# newer\n"
        (self.home / "track.py").write_text(newer)
        subprocess.run([sys.executable, "-I", "track.py", "a", "upgrade"], cwd=self.home, env=ENV, check=True)
        self.assertEqual(self.git("-C", "origin.git", "show", "tracking:track.py"), newer)


if __name__ == "__main__":
    unittest.main()
