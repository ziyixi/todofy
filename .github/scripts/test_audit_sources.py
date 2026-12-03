"""The repository audits read every public package: one AUDIT_ROOTS entry per package root, which names its subpackages."""

import re
import subprocess
import unittest
from pathlib import Path

ROOT = Path(__file__).absolute().parents[2]
AUDIT = re.compile(r'"//([^:"]*):source_audit_files"')


def root_build() -> str:
    return (ROOT / "BUILD.bazel").read_text()


def roots():
    block = root_build().split("AUDIT_ROOTS = [", 1)[1].split("\n]\n", 1)[0]
    return re.findall(r'"//([^"]*)"', block)


def aggregate(name: str) -> str:
    """The srcs of a root filegroup, as written."""
    block = root_build().split(f'name = "{name}"', 1)[1].split("\n)\n", 1)[0]
    return re.search(r"srcs = (.*),\n", block).group(1)


def audited(package):
    """Packages whose audit sources the package's own source_audit_files reaches through deps."""
    found, pending = set(), [package]
    while pending:
        current = pending.pop()
        if current in found:
            continue
        found.add(current)
        build = ROOT / current / "BUILD.bazel"
        if build.is_file():
            pending += [label for label in AUDIT.findall(build.read_text()) if label != current]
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

    def test_doc_files_mirror_audit_roots(self):
        # Both aggregates are built from the same list, so a root cannot join one and miss the other.
        self.assertEqual(aggregate("repository_audit_files"), '[root + ":source_audit_files" for root in AUDIT_ROOTS]')
        self.assertEqual(aggregate("repository_doc_files"), '[root + ":doc_audit_files" for root in AUDIT_ROOTS]')

    def test_every_audit_package_uses_the_macro(self):
        # Only the macro emits the doc_audit_files companion that //:repository_doc_files follows through deps.
        raw = [
            path
            for path in build_files()
            if path.endswith(".bazel") and re.search(r'name = "(?:source|doc)_audit_files"', (ROOT / path).read_text())
        ]
        self.assertEqual(raw, [])

    def test_build_files_load_the_current_macros(self):
        # The older copies in sources.bzl and website/bazel.bzl emit no doc_audit_files. They stay unused rather than
        # edited, because the Website release's rules load both files (audit_files.bzl says why).
        stale = {
            "//tools/bazel/audit:sources.bzl": ("source_audit_files",),
            "//website:bazel.bzl": ("website_sources",),
        }
        for path in build_files():
            for label, names in stale.items():
                for load in re.findall(r'^load\("' + re.escape(label) + r'",([^)]*)\)', (ROOT / path).read_text(), re.M):
                    with self.subTest(path=path, label=label):
                        self.assertFalse(set(re.findall(r'"([^"]+)"', load)) & set(names))


if __name__ == "__main__":
    unittest.main()
