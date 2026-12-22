"""Which browsers' OS libraries a planned browser group needs."""

import contextlib
import io
import json
import re
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import browser_host


class BrowserHost(unittest.TestCase):
    def browsers(self, targets: list[str], tagged: str, group: str = "browser-2") -> tuple[str, list[str]]:
        """The step output of one run and Bazel's query, which answers `tagged`."""
        commands: list[list[str]] = []

        def run(command: list[str], **_options: object) -> subprocess.CompletedProcess:
            commands.append(command)
            return subprocess.CompletedProcess(command, 0, tagged, "")

        output = io.StringIO()
        with tempfile.TemporaryDirectory() as temporary:
            plan = Path(temporary) / "plan.json"
            plan.write_text(json.dumps({"groups": {"browser-2": targets, "node-1": ["//app:unit"]}}))
            with (
                patch.object(subprocess, "run", side_effect=run),
                contextlib.redirect_stdout(output),
                contextlib.redirect_stderr(io.StringIO()),
            ):
                browser_host.main(["--plan", str(plan), "--group", group])
        [query] = commands
        return output.getvalue(), query

    def test_a_group_without_a_webkit_test_needs_chromium_s_libraries_alone(self):
        output, query = self.browsers(["//app:ui_check", "//shop:ui_check"], "")
        self.assertIn('attr("tags", "[\\[ ]webkit[,\\]]", set(//app:ui_check //shop:ui_check))', query)
        self.assertEqual(output, "browsers=chromium\n")

    def test_one_webkit_test_in_the_group_brings_webkit_s_too(self):
        output, _query = self.browsers(["//app:ui_check", "//ext:options_test"], "//ext:options_test\n")
        self.assertEqual(output, "browsers=chromium-webkit\n")

    def test_the_query_matches_the_whole_tag(self):
        pattern = re.search(r'"tags", "(.+?)", set', browser_host.webkit_query(["//app:t"]))
        assert pattern is not None
        for tags, expected in (("[browser, exclusive, webkit]", True), ("[webkit]", True), ("[webkit-like]", False)):
            self.assertEqual(bool(re.search(pattern.group(1), tags)), expected, tags)

    def test_an_empty_or_other_group_is_refused(self):
        with self.assertRaises(SystemExit):
            self.browsers([], "")
        with self.assertRaises(SystemExit), patch("sys.stderr"):
            self.browsers(["//app:unit"], "", group="node-1")


if __name__ == "__main__":
    unittest.main()
