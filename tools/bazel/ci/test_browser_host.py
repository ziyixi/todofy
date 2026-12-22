"""Which browsers' OS libraries a planned browser group installs."""

import json
import re
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import browser_host


class BrowserHost(unittest.TestCase):
    def install(self, targets: list[str], tagged: str, group: str = "browser-2") -> list[list[str]]:
        """The commands of one run, with Bazel's query answering `tagged`."""
        commands: list[list[str]] = []

        def run(command: list[str], **_options: object) -> subprocess.CompletedProcess:
            commands.append(command)
            return subprocess.CompletedProcess(command, 0, tagged, "")

        with tempfile.TemporaryDirectory() as temporary:
            plan = Path(temporary) / "plan.json"
            plan.write_text(json.dumps({"groups": {"browser-2": targets, "node-1": ["//app:unit"]}}))
            with patch.object(subprocess, "run", side_effect=run):
                browser_host.main(["--plan", str(plan), "--group", group])
        return commands

    def test_a_group_without_a_webkit_test_installs_chromium_s_libraries_alone(self):
        query, install = self.install(["//app:ui_check", "//shop:ui_check"], "")
        self.assertIn('attr("tags", "[\\[ ]webkit[,\\]]", set(//app:ui_check //shop:ui_check))', query)
        self.assertEqual(install[:3], ["bazel", "run", "//tools/bazel/browser:install_chromium_dependencies"])

    def test_one_webkit_test_in_the_group_brings_webkit_s_too(self):
        _query, install = self.install(["//app:ui_check", "//ext:options_test"], "//ext:options_test\n")
        self.assertEqual(install[:3], ["bazel", "run", "//tools/bazel/browser:install_dependencies"])
        self.assertEqual([option.split("=")[0] for option in install[3:]], ["--repository_cache", "--disk_cache"])

    def test_the_query_matches_the_whole_tag(self):
        pattern = re.search(r'"tags", "(.+?)", set', browser_host.webkit_query(["//app:t"]))
        assert pattern is not None
        for tags, expected in (("[browser, exclusive, webkit]", True), ("[webkit]", True), ("[webkit-like]", False)):
            self.assertEqual(bool(re.search(pattern.group(1), tags)), expected, tags)

    def test_an_empty_or_other_group_is_refused(self):
        with self.assertRaises(SystemExit):
            self.install([], "")
        with self.assertRaises(SystemExit), patch("sys.stderr"):
            self.install(["//app:unit"], "", group="node-1")


if __name__ == "__main__":
    unittest.main()
