"""Every web UI has a browser check: python3 -m unittest discover -s .github/scripts

This is rule UI of tools/rules/rules.toml (what it means, its ledger, how to fix a failure).

A package that bundles a web UI (its BUILD.bazel calls `web_package(` or `vite_bundle(`) also calls `ui_check(`
(tools/bazel/browser/defs.bzl): the built UI in Chromium with a synthetic API, checked by tools/ui-check/ui.spec.mjs
for axe violations, sideways scroll and errors at 1440 px, 390 px and 390 px dark. Its ui_check.json names the pages
and holds the API answers.

Ratchet. ui_check_coverage_baseline.json lists the UI packages that have no check yet. A new UI package that is not
listed fails; a listed one that has its check now passes and says so (drop it with
`python3 .github/scripts/test_ui_check_coverage.py --write-baseline`).

Standard library only.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import unittest
from pathlib import Path

REPO = Path(__file__).absolute().parents[2]
BASELINE = Path(__file__).with_name("ui_check_coverage_baseline.json")
BUNDLES = re.compile(r"^\s*(?:web_package|vite_bundle)\(", re.M)
CHECK = re.compile(r"^\s*ui_check\(", re.M)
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


def current() -> tuple[list[str], list[str]]:
    return coverage({path: (REPO / path).read_text(encoding="utf-8") for path in build_files()})


def baseline() -> list[str]:
    return json.loads(BASELINE.read_text(encoding="utf-8"))["unchecked"]


class UiCheckCoverageTest(unittest.TestCase):
    def test_no_new_ui_without_its_browser_check(self) -> None:
        packages, missing = current()
        self.assertTrue(packages, "found no web UI package")
        allowed = set(baseline())
        new = [package for package in missing if package not in allowed]
        self.assertFalse(
            new,
            "these web UIs have no ui_check (rule UI in tools/rules/rules.toml): add `ui_check()` and a "
            "ui_check.json to " + " ".join(new),
        )
        done = sorted(allowed - set(missing))
        if done:
            print(f"ui_check now covers {done}: python3 .github/scripts/test_ui_check_coverage.py --write-baseline")

    def test_only_an_unlisted_package_fails(self) -> None:
        texts = {
            "a/web/BUILD.bazel": "web_package(\n    app = 'a',\n)\nui_check()\n",
            "b/web/BUILD.bazel": "vite_bundle(\n    name = 'bundle',\n)\n",
            "c/web/BUILD.bazel": "    web_package(app = 'c')\n",
            "d/lib/BUILD.bazel": "js_library(name = 'lib')\n# ui_check() in a comment\n",
        }
        self.assertEqual(coverage(texts), (["a/web", "b/web", "c/web"], ["b/web", "c/web"]))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--write-baseline", action="store_true", help="record the UI packages still unchecked")
    if parser.parse_args().write_baseline:
        _, missing = current()
        BASELINE.write_text(json.dumps({"unchecked": missing}, indent=2) + "\n", encoding="utf-8")
        print(f"{BASELINE.name}: {len(missing)} unchecked UI packages")
        return 0
    return 0 if unittest.main(argv=[sys.argv[0]], exit=False).result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
