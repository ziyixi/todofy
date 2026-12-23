"""The repository audits read every public package: one AUDIT_ROOTS entry per package root, which names its
subpackages."""

import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import ClassVar

from build_text import build_text

ROOT = Path(__file__).absolute().parents[2]
SCRIPTS = Path(__file__).absolute().parent
AUDIT = re.compile(r'"//([^:"]*):source_audit_files"')


def root_build() -> str:
    return (ROOT / "BUILD.bazel").read_text()


def roots():
    """AUDIT_ROOTS: its own members and APP_ROOTS, the apps' directories catalog.py writes."""
    build = root_build()
    names = []
    for name in ("APP_ROOTS", "AUDIT_ROOTS"):
        block = build.split(f"\n{name} = [", 1)[1].split("\n]", 1)[0]
        names += re.findall(r'"//([^"]*)"', block)
    assert "\n] + APP_ROOTS\n" in build.split("\nAUDIT_ROOTS = [", 1)[1]
    return names


def aggregate(name: str) -> str:
    """The srcs of a root filegroup, as written."""
    block = root_build().split(f'name = "{name}"', 1)[1].split("\n)\n", 1)[0]
    srcs = re.search(r"srcs = (.*),\n", block)
    if srcs is None:
        raise AssertionError(f"root filegroup {name} has no srcs")
    return srcs.group(1)


def audited(package):
    """Packages whose audit sources the package's own source_audit_files reaches through deps."""
    found, pending = set(), [package]
    while pending:
        current = pending.pop()
        if current in found:
            continue
        found.add(current)
        pending += [label for label in AUDIT.findall(build_text(current)) if label != current]
    return found


def build_files() -> list[str]:
    output = subprocess.run(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "*.bazel", "*.bzl"],
        cwd=ROOT,
        capture_output=True,
        check=True,
        text=True,
    ).stdout
    return sorted(path for path in output.split("\0") if path and (ROOT / path).is_file())


class AuditSources(unittest.TestCase):
    def test_the_repository_list_names_package_roots_only(self):
        self.assertTrue(roots())
        self.assertEqual(len(roots()), len(set(roots())))
        for package in roots():
            with self.subTest(package=package):
                self.assertTrue("/" not in package or re.fullmatch(r"packages/[^/]+", package))

    def test_the_handoff_files_are_an_audit_root(self):
        self.assertIn("handoff", roots())

    def test_each_root_audits_every_subpackage_its_checks_reach(self):
        # A new subpackage joins its root's check suite; its sources must join the root's audit sources too.
        for package in roots():
            build = ROOT / package / "BUILD.bazel"
            checked = set(re.findall(r'"//(' + re.escape(package) + r'/[^:"]+):check"', build.read_text()))
            with self.subTest(package=package or "//"):
                self.assertLessEqual(checked, audited(package))

    def test_referenced_packages_are_staged_for_the_audits(self):
        # The manifest can miss a whole subpackage, including its BUILD file. Check from its users.
        for path in build_files():
            if not path.endswith("BUILD.bazel"):
                continue
            text = re.sub(r"(?m)^\s*#.*$", "", (ROOT / path).read_text())
            labels = re.findall(r'"//([A-Za-z0-9_./-]+)(?::([^"{}%$]+))?"', text)
            for package, target in set(labels):
                if package in {"visibility", "conditions"} or target in {"__pkg__", "__subpackages__"}:
                    continue
                with self.subTest(path=path, package=package):
                    self.assertTrue((ROOT / package / "BUILD.bazel").is_file(), f"{path} needs //{package}")

    def test_doc_files_mirror_audit_roots(self):
        # The aggregates are built from the same list, so a root cannot join one and miss another.
        self.assertEqual(aggregate("repository_audit_files"), '[root + ":source_audit_files" for root in AUDIT_ROOTS]')
        self.assertEqual(aggregate("repository_doc_files"), '[root + ":doc_audit_files" for root in AUDIT_ROOTS]')
        self.assertEqual(aggregate("repository_python_files"), '[root + ":python_audit_files" for root in AUDIT_ROOTS]')

    def test_every_audit_package_uses_the_macro(self):
        # Only the macro emits the doc_audit_files companion that //:repository_doc_files follows through deps.
        raw = [
            path
            for path in build_files()
            if path.endswith(".bazel")
            and re.search(r'name = "(?:source|doc|python)_audit_files"', (ROOT / path).read_text())
        ]
        self.assertEqual(raw, [])

    def test_build_files_load_the_current_macros(self):
        # The older copy in sources.bzl emits no doc_audit_files. It stays unused rather than edited (audit_files.bzl
        # says why).
        stale = {
            "//tools/bazel/audit:sources.bzl": ("source_audit_files",),
        }
        for path in build_files():
            for label, names in stale.items():
                for load in re.findall(
                    r'^load\("' + re.escape(label) + r'",([^)]*)\)', (ROOT / path).read_text(), re.MULTILINE
                ):
                    with self.subTest(path=path, label=label):
                        self.assertFalse(set(re.findall(r'"([^"]+)"', load)) & set(names))


class Manifests(unittest.TestCase):
    """The runners refuse a manifest of the wrong kind before they stage anything."""

    def run_with(self, script: str, *manifests: list[str]) -> subprocess.CompletedProcess:
        with tempfile.TemporaryDirectory() as temporary:
            paths = []
            for number, files in enumerate(manifests):
                path = Path(temporary) / f"manifest-{number}.json"
                path.write_text(json.dumps(files))
                paths.append(str(path))
            return subprocess.run(
                [sys.executable, str(SCRIPTS / script), *paths],
                cwd=temporary,
                capture_output=True,
                text=True,
                check=False,
            )

    def test_the_audit_fails_loudly_on_markdown_in_its_manifest(self):
        result = self.run_with("bazel_test.py", ["BUILD.bazel", "docs/guide.md"])
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Markdown must not enter the repository audit manifest", result.stderr)

    # A staged repository of three test modules, one that reads its own files and two that survey the repository.
    MODULES: ClassVar[dict[str, str]] = {
        "plain": "assert (ROOT / 'tools/a.txt').read_text() == 'a'",
        "root": "sorted(ROOT.glob('*/BUILD.bazel'))",
        "absent": "sorted((ROOT / 'app').rglob('*.toml'))",
    }

    def run_modules(self, *arguments: str) -> subprocess.CompletedProcess:
        with tempfile.TemporaryDirectory() as temporary:
            workspace = Path(temporary) / "runfiles/synthetic"
            files = {"tools/a.txt": "a"}
            for name, line in self.MODULES.items():
                files[f".github/scripts/test_{name}.py"] = (
                    "import unittest\nfrom pathlib import Path\nROOT = Path(__file__).absolute().parents[2]\n"
                    f"class T(unittest.TestCase):\n    def test_{name}(self):\n        {line}\n"
                )
            for path, text in files.items():
                (workspace / path).parent.mkdir(parents=True, exist_ok=True)
                (workspace / path).write_text(text)
            manifest = Path(temporary) / "manifest.json"
            manifest.write_text(json.dumps(sorted(files)))
            environment = {name: value for name, value in os.environ.items() if not name.startswith("TEST_")}
            return subprocess.run(
                [sys.executable, str(SCRIPTS / "bazel_test.py"), str(manifest), *arguments],
                cwd=temporary,
                env={
                    **environment,
                    "TEST_SRCDIR": str(workspace.parent),
                    "TEST_WORKSPACE": workspace.name,
                    "TEST_TMPDIR": temporary,
                },
                capture_output=True,
                text=True,
                check=False,
            )

    def test_the_targets_split_the_modules(self):
        everything = self.run_modules()
        self.assertEqual(everything.returncode, 0, everything.stderr)
        self.assertIn("Ran 3 tests", everything.stderr)
        self.assertIn("Ran 1 test", self.run_modules("--only", "test_root").stderr)
        self.assertIn("Ran 2 tests", self.run_modules("--except", "test_root").stderr)
        for option in ("--only", "--except"):
            with self.subTest(option=option):
                gone = self.run_modules(option, "test_plain", "test_gone")
                self.assertNotEqual(gone.returncode, 0)
                self.assertIn("No such test module: test_gone", gone.stderr)

    def test_a_part_of_the_repository_refuses_a_survey(self):
        plain = self.run_modules("--partial", "--only", "test_plain")
        self.assertEqual(plain.returncode, 0, plain.stderr)
        for name in ("root", "absent"):
            with self.subTest(name=name):
                survey = self.run_modules("--partial", "--only", f"test_{name}")
                self.assertNotEqual(survey.returncode, 0)
                self.assertIn("not in this target's manifest", survey.stderr)

    def test_the_documentation_check_takes_markdown_only(self):
        result = self.run_with("docs_test.py", ["BUILD.bazel"], ["docs/guide.md", "BUILD.bazel"])
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("The documentation manifest must hold Markdown files only", result.stderr)


if __name__ == "__main__":
    unittest.main()
