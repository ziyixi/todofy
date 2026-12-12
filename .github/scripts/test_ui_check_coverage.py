"""Every web UI has a browser check: python3 -m unittest discover -s .github/scripts

This is rule UI of tools/rules/rules.toml (what it means, its ledger, how to fix a failure).

A package that bundles a web UI (its BUILD.bazel calls `web_package(` or `vite_bundle(`) also calls `ui_check(`
(tools/bazel/browser/defs.bzl): the built UI in Chromium with a synthetic API, checked by tools/ui-check/ui.spec.mjs
for axe violations, sideways scroll and errors at 1440 px, 390 px and 390 px dark. Its ui_check.json names the pages
and holds the API answers. Every UI has one, so there is no ledger: a new UI comes with its check.

Standard library only.
"""

from __future__ import annotations

import re
import subprocess
import unittest
from pathlib import Path

REPO = Path(__file__).absolute().parents[2]
BUNDLES = re.compile(r"^\s*(?:web_package|vite_bundle)\(", re.MULTILINE)
CHECK = re.compile(r"^\s*ui_check\(", re.MULTILINE)
# The website keeps its own browser tests (website/tests/e2e, with axe); the private checkout has its own rules.
EXCLUDED = ("website/", "private/")


def build_files(root: Path = REPO) -> list[str]:
    out = subprocess.run(["git", "ls-files", "-z"], cwd=root, check=True, capture_output=True).stdout
    return sorted(
        path for path in out.decode().split("\0") if path.endswith("BUILD.bazel") and not path.startswith(EXCLUDED)
    )


def coverage(texts: dict[str, str]) -> tuple[list[str], list[str]]:
    """(UI packages, those of them without a ui_check), from each BUILD.bazel's text by its path."""
    packages = sorted(str(Path(path).parent) for path, text in texts.items() if BUNDLES.search(text))
    missing = [package for package in packages if not CHECK.search(texts[f"{package}/BUILD.bazel"])]
    return packages, missing


class UiCheckCoverageTest(unittest.TestCase):
    def test_every_ui_has_its_browser_check(self) -> None:
        packages, missing = coverage({path: (REPO / path).read_text(encoding="utf-8") for path in build_files()})
        self.assertTrue(packages, "found no web UI package")
        self.assertFalse(
            missing,
            "these web UIs have no ui_check (rule UI in tools/rules/rules.toml): add `ui_check()` and a "
            "ui_check.json to " + " ".join(missing),
        )

    def test_a_bundle_without_its_check_is_named(self) -> None:
        texts = {
            "a/web/BUILD.bazel": "web_package(\n    app = 'a',\n)\nui_check()\n",
            "b/web/BUILD.bazel": "vite_bundle(\n    name = 'bundle',\n)\n",
            "c/web/BUILD.bazel": "    web_package(app = 'c')\n",
            "d/lib/BUILD.bazel": "js_library(name = 'lib')\n# ui_check() in a comment\n",
        }
        self.assertEqual(coverage(texts), (["a/web", "b/web", "c/web"], ["b/web", "c/web"]))


if __name__ == "__main__":
    unittest.main()
