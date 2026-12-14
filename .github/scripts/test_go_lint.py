"""Every Go file is formatted, within size limits and covered by Bazel nogo.

This enforces rule GO-STYLE, rule SIZE (Go AST limits) and rule LINT-COVERAGE (Go BUILD coverage)
from tools/rules/rules.toml. Standard library only.
"""

from __future__ import annotations

import os
import re
import subprocess
import unittest
from pathlib import Path, PurePosixPath

REPO = Path(__file__).absolute().parents[2]
GO_RULE = re.compile(r"\bgo_(?:library|binary|test)\s*\(")


def go_check_binary() -> str | None:
    found = os.environ.get("GO_CHECK")
    if not found:
        return None
    if not Path(found).is_absolute() and "TEST_SRCDIR" in os.environ:
        found = str(Path(os.environ["TEST_SRCDIR"]) / os.environ["TEST_WORKSPACE"] / found)
    return str(Path(found).absolute())


def go_files(root: Path = REPO) -> list[PurePosixPath]:
    out = subprocess.run(
        ["git", "-C", str(root), "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "*.go"],
        check=True,
        capture_output=True,
    ).stdout.decode()
    return sorted(
        PurePosixPath(name)
        for name in out.split("\0")
        if name and not name.startswith("private/") and (root / name).is_file()
    )


def uncovered_go_files(files: list[PurePosixPath], root: Path = REPO) -> list[str]:
    """Go files not declared in their directory's BUILD.bazel (and thus outside go_sdk.nogo)."""
    problems: list[str] = []
    for path in files:
        build = root / path.parent / "BUILD.bazel"
        if not build.is_file():
            problems.append(f"{path}: missing BUILD.bazel (rule LINT-COVERAGE)")
            continue
        text = build.read_text(encoding="utf-8")
        if not GO_RULE.search(text) or f'"{path.name}"' not in text:
            problems.append(f"{path}: not listed in a go_library/go_binary/go_test target (rule LINT-COVERAGE)")
    return problems


class GoLintTest(unittest.TestCase):
    def test_module_registers_nogo_for_public_and_private_targets(self) -> None:
        module = (REPO / "MODULE.bazel").read_text(encoding="utf-8")
        match = re.search(r"go_sdk\.nogo\((.*?)\)", module, flags=re.DOTALL)
        self.assertIsNotNone(match, "MODULE.bazel must register go_sdk.nogo (rule GO-STYLE)")
        body = match.group(1) if match else ""
        self.assertIn("//tools/bazel/go:nogo", body, "go_sdk.nogo must use //tools/bazel/go:nogo (rule GO-STYLE)")
        self.assertIn("//:__subpackages__", body, "go_sdk.nogo must include //:__subpackages__ (rule GO-STYLE)")
        self.assertIn(
            "@private//:__subpackages__", body, "go_sdk.nogo must include @private//:__subpackages__ (rule GO-STYLE)"
        )

    def test_every_go_file_is_declared_in_bazel_for_nogo_coverage(self) -> None:
        files = go_files()
        self.assertTrue(files, "expected tracked .go files")
        problems = uncovered_go_files(files)
        self.assertFalse(problems, "\n".join(problems))

    def test_go_files_pass_gofmt_and_ast_size_checks(self) -> None:
        binary = go_check_binary()
        if binary is None:
            if os.environ.get("GITHUB_ACTIONS") == "true":
                self.fail("GO_CHECK must be set in CI (rule GO-STYLE / rule SIZE)")
            self.skipTest("GO_CHECK is provided by Bazel audit_test")
        files = [str(p) for p in go_files()]
        self.assertTrue(files, "expected tracked .go files")
        for mode, rule_name in (("format", "rule GO-STYLE"), ("size", "rule SIZE")):
            result = subprocess.run(
                [binary, f"-mode={mode}", "-root", str(REPO), *files],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(
                result.returncode,
                0,
                f"goclean -mode={mode} failed ({rule_name}):\n{result.stdout}{result.stderr}",
            )


if __name__ == "__main__":
    unittest.main()
