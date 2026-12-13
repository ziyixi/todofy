"""handoff_check.py on synthetic repository trees, one rule at a time."""

import contextlib
import io
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import handoff_check

# Synthetic values only. The private application's name is built as in handoff_check.py, never spelled.
PRIVATE = "Quan" + "t"
ROOT = """# Handoff

Read [AGENTS](AGENTS.md) and the handoff files. Private work is in [private/HANDOFF.md](private/HANDOFF.md).

## File format

```text
Branch: <branch name, or none>
Status: in-progress
Updated: YYYY-MM-DD
```
"""


def handoff(
    branch="claude/synthetic-work",
    status="in-progress",
    updated="2026-12-01",
    body="## Done\n\nNothing yet.\n",
    *,
    area: str | None = None,
    check: str | None = None,
):
    lines = ["# Synthetic work", "", f"Branch: {branch}", f"Status: {status}", f"Updated: {updated}"]
    if area is not None:
        lines.append(f"Area: {area}")
    if check is not None:
        lines.append(f"Check: {check}")
    return "\n".join(lines) + f"\n\n{body}"


def archive(branch="claude/synthetic-work", status="merged", archived="2026-12-02", body="## Done\n\nLanded.\n"):
    return f"# Synthetic work\n\nBranch: {branch}\nStatus: {status}\nArchived: {archived}\n\n{body}"


class Tree:
    def __init__(self, directory: Path):
        self.root = directory
        self.write("HANDOFF.md", ROOT)
        self.write("handoff/BUILD.bazel", "# synthetic\n")

    def write(self, path: str, text: str | bytes) -> None:
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(text, bytes):
            target.write_bytes(text)
        else:
            target.write_text(text, encoding="utf-8")

    def findings(self, profile: str = "public") -> list[handoff_check.Finding]:
        root, handoffs, archives, handoff_entries, archive_entries = handoff_check.from_repo(self.root)
        return handoff_check.check(
            root, handoffs, archives, handoff_entries=handoff_entries, archive_entries=archive_entries, profile=profile
        )

    def masked(self, profile: str = "public") -> list[tuple[str, str, int]]:
        """(rule, path, line) with the path masked as printed, so a failing assertion never spells the private name."""
        findings = self.findings(profile)
        return sorted((finding.rule, handoff_check.shown(finding.path), finding.line) for finding in findings)

    def rules(self) -> list[tuple[str, str, int]]:
        return sorted((finding.rule, finding.path, finding.line) for finding in self.findings())


class HandoffCheck(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.tree = Tree(Path(directory.name))

    def test_static_root_and_empty_handoff_directory_pass(self):
        self.assertEqual(self.tree.rules(), [])

    def test_well_formed_files_and_archives_pass(self):
        self.tree.write("handoff/synthetic-work.md", handoff())
        self.tree.write(
            "handoff/owner-steps.md",
            handoff(branch="none", status="follow-up", area="ops, storage", check="owner: verify once in console"),
        )
        self.tree.write(
            "handoff/actions-probe.md",
            handoff(
                branch="none",
                status="follow-up",
                area="ci",
                check="actions: ci.yml since=2026-12-01 branch=main",
            ),
        )
        self.tree.write(
            "handoff/healthz-probe.md",
            handoff(
                branch="none",
                status="follow-up",
                area="dashboard",
                check="healthz: https://example.org/healthz expect=status=ok",
            ),
        )
        self.tree.write(
            "handoff/file-probe.md",
            handoff(
                branch="none",
                status="follow-up",
                area="platform",
                check="file-absent: legacy/old.txt",
            ),
        )
        self.tree.write("docs/history/handoff/2026-12-02-earlier-work.md", archive())
        self.tree.write("docs/history/handoff/2026-12-02-dropped-idea.md", archive(branch="none", status="abandoned"))
        self.tree.write("docs/history/handoff-2026-11-01.md", "# Daily archive\n\nRun 41047291998 is fine here.\n")
        self.assertEqual(self.tree.rules(), [])

    def test_r0_missing_root_is_an_error(self):
        (self.tree.root / "HANDOFF.md").unlink()
        findings = self.tree.findings()
        self.assertEqual([(finding.rule, finding.path) for finding in findings], [("R0", "HANDOFF.md")])
        self.assertEqual(handoff_check.split(findings, enforce_root=False), (findings, []))

    def test_r1_root_size(self):
        self.tree.write("HANDOFF.md", ROOT + "x" * (handoff_check.ROOT_MAX_BYTES - len(ROOT.encode())))
        self.assertEqual(self.tree.rules(), [])
        self.tree.write("HANDOFF.md", ROOT + "x" * (handoff_check.ROOT_MAX_BYTES + 1 - len(ROOT.encode())))
        self.assertEqual(self.tree.rules(), [("R1", "HANDOFF.md", 0)])

    def test_r2_root_is_static(self):
        self.tree.write(
            "HANDOFF.md",
            ROOT
            + "\nBranch: claude/synthetic\n- Status: in-progress\n**Updated:** 2026-12-03\nUpdated 2026-12-03 UTC.\n"
            + "Main `1a2b3c4d` released; `deadbeef` and `1234567` are not SHAs.\n",
        )
        self.assertEqual(
            self.tree.rules(),
            [("R2", "HANDOFF.md", line) for line in (13, 14, 15, 16, 17)],
        )

    def test_root_rules_are_warnings_until_enforced(self):
        self.tree.write("HANDOFF.md", ROOT + "Status: in-progress\n" + "x" * handoff_check.ROOT_MAX_BYTES)
        findings = self.tree.findings()
        self.assertEqual({finding.rule for finding in findings}, {"R1", "R2"})
        errors, warnings = handoff_check.split(findings, enforce_root=False)
        self.assertEqual((errors, len(warnings)), ([], 2))
        errors, warnings = handoff_check.split(findings, enforce_root=True)
        self.assertEqual((len(errors), warnings), (2, []))

        output = io.StringIO()
        with mock.patch.object(handoff_check, "ROOT_RULES_ENFORCED", False), contextlib.redirect_stdout(output):
            self.assertEqual(handoff_check.main(["--repo", str(self.tree.root)]), 0)
        self.assertIn("warning: HANDOFF.md: R1", output.getvalue())
        self.assertIn("warning: HANDOFF.md:12: R2", output.getvalue())
        with mock.patch.object(handoff_check, "ROOT_RULES_ENFORCED", True), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(handoff_check.main(["--repo", str(self.tree.root)]), 1)

    def test_root_rules_are_enforced(self):
        # The public root's R1/R2 are errors; the private submodule's root keeps its own switch, still advisory.
        self.assertTrue(handoff_check.ROOT_RULES_ENFORCED is True, "the public root rules are not enforced")
        self.assertTrue(handoff_check.PRIVATE_ROOT_RULES_ENFORCED is False, "the private root rules were flipped too")
        self.tree.write("HANDOFF.md", ROOT + "x" * handoff_check.ROOT_MAX_BYTES)

        def run(*extra: str) -> tuple[int, str]:
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                status = handoff_check.main(["--repo", str(self.tree.root), *extra])
            return status, output.getvalue()

        status, printed = run()
        self.assertEqual(status, 1, "an oversized public root did not fail")
        self.assertTrue("error: HANDOFF.md: R1" in printed, "the public root's R1 is not an error")
        self.assertTrue("handoff check: 1 files, 1 errors, 0 warnings" in printed, "unexpected public summary")
        status, printed = run("--profile", "private")
        self.assertEqual(status, 0, "an oversized private root failed")
        self.assertTrue("warning: HANDOFF.md: R1" in printed, "the private root's R1 is not a warning")
        self.assertTrue("error:" not in printed, "the private profile reported an error")
        self.assertTrue("handoff check: 1 files, 0 errors, 1 warnings" in printed, "unexpected private summary")

    def test_root_privacy_is_enforced_now(self):
        self.tree.write("HANDOFF.md", ROOT + "See https://github.com/example/repo/actions/runs/123.\n")
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(handoff_check.main(["--repo", str(self.tree.root)]), 1)
        self.assertIn("error: HANDOFF.md:12: R8", output.getvalue())

    def test_r3_names_and_entries(self):
        self.tree.write("handoff/Bad_Name.md", handoff())
        self.tree.write("handoff/one-two-three-four-five-six-seven.md", handoff(branch="claude/b"))
        self.tree.write("handoff/" + "a" * 46 + ".md", handoff(branch="claude/c"))
        self.tree.write("handoff/notes.txt", "stray\n")
        self.tree.write("handoff/Upper.MD", handoff(branch="claude/f"))
        self.tree.write("handoff/nested/x.md", handoff(branch="claude/d"))
        self.tree.write("handoff/nested/BUILD.bazel", "# a nested package is not allowed either\n")
        self.tree.write("handoff/" + "a" * 45 + ".md", handoff(branch="claude/e"))
        self.assertEqual(
            [rule for rule in self.tree.rules() if rule[0] == "R3"],
            [
                ("R3", "handoff/Bad_Name.md", 0),
                ("R3", "handoff/Upper.MD", 0),
                ("R3", "handoff/" + "a" * 46 + ".md", 0),
                ("R3", "handoff/nested/BUILD.bazel", 0),
                ("R3", "handoff/nested/x.md", 0),
                ("R3", "handoff/notes.txt", 0),
                ("R3", "handoff/one-two-three-four-five-six-seven.md", 0),
            ],
        )

    def test_stray_files_are_still_scanned_for_privacy(self):
        self.tree.write("handoff/notes.txt", f"The {PRIVATE} notes.\n")
        self.tree.write("handoff/nested/x.md", "Mail owner@gmail.example.net.\n")
        self.tree.write("docs/history/handoff/notes.txt", f"The {PRIVATE} notes.\n")
        self.tree.write("docs/history/handoff/nested/2026-12-02-x.md", archive(archived="2026-12-02"))
        self.assertEqual(
            self.tree.rules(),
            [
                ("R3", "handoff/nested/x.md", 0),
                ("R3", "handoff/notes.txt", 0),
                ("R7", "docs/history/handoff/nested/2026-12-02-x.md", 0),
                ("R7", "docs/history/handoff/notes.txt", 0),
                ("R8", "docs/history/handoff/notes.txt", 1),
                ("R8", "handoff/nested/x.md", 1),
                ("R8", "handoff/notes.txt", 1),
            ],
        )

    def test_r4_handoff_size(self):
        text = handoff()
        self.tree.write("handoff/fits.md", text + "x" * (handoff_check.HANDOFF_MAX_BYTES - len(text.encode())))
        self.tree.write(
            "handoff/too-long.md",
            handoff(branch="claude/other") + "x" * handoff_check.HANDOFF_MAX_BYTES,
        )
        self.assertEqual(self.tree.rules(), [("R4", "handoff/too-long.md", 0)])

    def test_r5_header(self):
        cases = {
            "missing-branch": ("# X\n\nStatus: in-progress\nUpdated: 2026-12-01\n", [("R5", 0)]),
            "late-header": (
                "# X\n\n## Done\n\nBranch: claude/x\nStatus: blocked\nUpdated: 2026-12-01\n",
                [("R5", 0)] * 3,
            ),
            "bad-status": (handoff(status="done"), [("R5", 4)]),
            "bad-date": (handoff(updated="2026-13-01"), [("R5", 5)]),
            "none-in-progress": (handoff(branch="none"), [("R5", 3)]),
            "main-branch": (handoff(branch="main"), [("R5", 3)]),
            "odd-branch": (handoff(branch="claude/x..y"), [("R5", 3)]),
            "spaced-branch": (handoff(branch="claude/x y"), [("R5", 3)]),
            "repeated": ("# X\n\nBranch: a\nBranch: b\nStatus: blocked\nUpdated: 2026-12-01\n", [("R5", 4)]),
            "archived-key": (handoff(body="") + "Archived: 2026-12-01\n", [("R5", 7)]),
            "followup-missing-meta": (handoff(branch="none", status="follow-up"), [("R5", 0), ("R5", 0)]),
            "followup-bad-area": (
                handoff(branch="none", status="follow-up", area="Bad_Area", check="owner: check once"),
                [("R5", 6)],
            ),
            "followup-bad-check": (
                handoff(branch="none", status="follow-up", area="ci", check="manual: check once"),
                [("R5", 7)],
            ),
            "followup-bad-actions-date": (
                handoff(branch="none", status="follow-up", area="ci", check="actions: ci.yml since=2026-13-01"),
                [("R5", 7)],
            ),
            "followup-bad-healthz": (
                handoff(branch="none", status="follow-up", area="dashboard", check="healthz: http://example.org/h"),
                [("R5", 7)],
            ),
            "followup-empty-owner": (
                handoff(branch="none", status="follow-up", area="ops", check="owner:   "),
                [("R5", 7)],
            ),
        }
        for name, (text, expected) in cases.items():
            with self.subTest(name=name):
                for stale in self.tree.root.glob("handoff/*.md"):
                    stale.unlink()
                self.tree.write(f"handoff/{name}.md", text)
                self.assertEqual(
                    [(rule, line) for rule, _, line in self.tree.rules()],
                    sorted(expected),
                )

    def test_branch_names_may_repeat_across_slugs(self):
        self.tree.write("handoff/first-part.md", handoff(branch="claude/one-agent"))
        self.tree.write("handoff/second-part.md", handoff(branch="claude/one-agent"))
        self.tree.write(
            "docs/history/handoff/2026-11-30-zeroth-part.md", archive(branch="claude/one-agent", archived="2026-11-30")
        )
        self.assertEqual(self.tree.rules(), [])

    def test_r7_slug_is_used_once(self):
        self.tree.write("handoff/synthetic-work.md", handoff(branch="claude/new-branch"))
        self.tree.write("docs/history/handoff/2026-11-30-synthetic-work.md", archive(archived="2026-11-30"))
        self.assertEqual(self.tree.rules(), [("R7", "handoff/synthetic-work.md", 0)])

    def test_r7_archive_headers_and_names(self):
        self.tree.write("docs/history/handoff/2026-12-02-wrong-date.md", archive(archived="2026-12-01"))
        self.tree.write("docs/history/handoff/2026-12-02-still-open.md", archive(status="in-progress"))
        self.tree.write("docs/history/handoff/2026-12-02-no-branch.md", "# X\n\nStatus: merged\nArchived: 2026-12-02\n")
        self.tree.write("docs/history/handoff/undated.md", archive())
        self.tree.write("docs/history/handoff/2026-02-30-bad-day.md", archive(archived="2026-02-30"))
        self.tree.write("docs/history/handoff/notes.txt", "stray\n")
        self.assertEqual(
            self.tree.rules(),
            [
                ("R7", "docs/history/handoff/2026-02-30-bad-day.md", 0),
                ("R7", "docs/history/handoff/2026-02-30-bad-day.md", 5),
                ("R7", "docs/history/handoff/2026-12-02-no-branch.md", 0),
                ("R7", "docs/history/handoff/2026-12-02-still-open.md", 4),
                ("R7", "docs/history/handoff/2026-12-02-wrong-date.md", 5),
                ("R7", "docs/history/handoff/notes.txt", 0),
                ("R7", "docs/history/handoff/undated.md", 0),
            ],
        )

    def test_r8_privacy_everywhere(self):
        lines = [
            f"The {PRIVATE} work.",  # 1 private name as a word
            f"私有应用（{PRIVATE.lower()}）",  # 2 next to CJK punctuation is still a word
            "Mail owner@gmail.example.net about it.",  # 3 email
            "Mail owner@example.org or ci@mail.example.com.",  # 4 allowed
            "Account 0123456789abcdef0123456789ABCDEF.",  # 5 32-hex
            "Commit 0123456789abcdef0123456789abcdef01234567 and a sha256 " + "a" * 64 + ".",  # 6 allowed
            "[notes](private/docs/notes.md) and [pointer](private/HANDOFF.md#top).",  # 7 private link
            "[ref]: ../private/ops/x.md",  # 8 reference link into private/
            "https://github.com/example/repo/blob/main/private/ops/x.md",  # 9 repository URL into private/
            "`private/docs/history/notes.md` names a path without linking it.",  # 10 allowed
            f"{PRIVATE}s and {PRIVATE.lower()}7 words are other words.",  # 11 allowed
            f"A {PRIVATE.lower()}_like identifier still names it.",  # 12 `_` ends a word (contracts/private-name-v1)
        ]
        text = "\n".join(lines) + "\n"
        expected_lines = [1, 2, 3, 5, 7, 8, 9, 12]
        self.tree.write("HANDOFF.md", ROOT.replace("## File", text + "\n## File"))
        self.tree.write("handoff/private-words.md", handoff(body="## Done\n\n" + text))
        self.tree.write("docs/history/handoff/2026-12-02-private-words.md", archive(body="## Done\n\n" + text))
        self.tree.write("docs/history/handoff-2026-11-01.md", text)
        offsets = {
            "HANDOFF.md": 5,
            "handoff/private-words.md": 9,
            "docs/history/handoff/2026-12-02-private-words.md": 9,
        }
        findings = [finding for finding in self.tree.findings() if finding.rule == "R8"]
        found = {}
        for finding in findings:
            found.setdefault(finding.path, []).append(finding.line)
        self.assertEqual(found.pop("docs/history/handoff-2026-11-01.md"), expected_lines)
        for path, offset in offsets.items():
            with self.subTest(path=path):
                self.assertEqual(found[path], [line + offset - 1 for line in expected_lines])

    def test_r8_run_links_and_version_ids_only_in_live_files(self):
        text = (
            "Run https://github.com/example/repo/actions/runs/41047291998 "
            "and version 0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b.\n"
        )
        self.tree.write("handoff/ledger.md", handoff(body="## Evidence\n\n" + text))
        self.tree.write("docs/history/handoff/2026-12-02-ledger-kept.md", archive(body="## Evidence\n\n" + text))
        self.tree.write("docs/history/handoff-2026-11-01.md", text)
        rules = [finding for finding in self.tree.findings() if finding.rule == "R8"]
        self.assertEqual([(finding.path, finding.line) for finding in rules], [("handoff/ledger.md", 9)] * 2)

    def test_r8_file_names(self):
        name = f"{PRIVATE.lower()}-fix"
        self.tree.write(f"handoff/{name}.md", handoff())
        findings = self.tree.findings()
        self.assertEqual([finding.rule for finding in findings], ["R8"])
        self.assertFalse(PRIVATE.lower() in str(findings[0]).lower(), "private term printed")
        self.assertIn("handoff/***-fix.md", str(findings[0]))

    def test_messages_never_print_the_matched_text(self):
        secret_hex = "fedcba9876543210fedcba9876543210"
        text = f"{PRIVATE} owner@private-mail.test {secret_hex} [x](private/secret-notes.md)\n"
        self.tree.write("handoff/hygiene.md", handoff(body="## Done\n\n" + text))
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(handoff_check.main(["--repo", str(self.tree.root)]), 1)
        printed = output.getvalue()
        self.assertEqual(printed.count("handoff/hygiene.md:9: R8"), 4)
        for fragment in (PRIVATE.lower(), "private-mail", secret_hex, "secret-notes"):
            self.assertFalse(fragment in printed.lower(), "matched text printed")

    def test_explicit_file_arguments_classify_like_the_tree(self):
        self.tree.write("handoff/synthetic-work.md", handoff())
        self.tree.write("docs/history/handoff/2026-11-30-synthetic-work.md", archive(archived="2026-11-30"))
        self.tree.write("docs/history/handoff-2026-11-01.md", "# Daily\n")
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.chdir(self.tree.root):
            status = handoff_check.main(
                [
                    "--root-file",
                    "HANDOFF.md",
                    "--handoff",
                    "handoff/synthetic-work.md",
                    "--archive",
                    "docs/history/handoff/2026-11-30-synthetic-work.md",
                    "docs/history/handoff-2026-11-01.md",
                ]
            )
        self.assertEqual(status, 1)
        self.assertIn("error: handoff/synthetic-work.md: R7", output.getvalue())
        self.assertIn("handoff check: 4 files, 1 errors, 0 warnings", output.getvalue())

    def test_explicit_file_arguments_refuse_stray_files_like_the_tree(self):
        # //handoff:check_test passes every file its `**` globs find, so the Bazel path refuses what --repo refuses.
        self.tree.write("handoff/synthetic-work.md", handoff())
        self.tree.write("handoff/notes.txt", f"The {PRIVATE} notes.\n")
        self.tree.write("handoff/Upper.MD", handoff(branch="claude/f"))
        self.tree.write("handoff/nested/x.md", handoff(branch="claude/d"))
        self.tree.write("docs/history/handoff/2026-11-30-earlier-work.md", archive(archived="2026-11-30"))
        self.tree.write("docs/history/handoff/notes.txt", "stray\n")
        self.tree.write("docs/history/handoff/nested/2026-12-02-x.md", archive(archived="2026-12-02"))
        self.tree.write("docs/history/handoff-2026-11-01.md", "# Daily\n")
        handoff_files = sorted(
            path.relative_to(self.tree.root).as_posix()
            for path in (self.tree.root / "handoff").rglob("*")
            if path.is_file()
        )
        archive_files = sorted(
            path.relative_to(self.tree.root).as_posix()
            for path in (self.tree.root / "docs/history").rglob("*")
            if path.is_file()
        )
        self.assertIn("handoff/BUILD.bazel", handoff_files)
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.chdir(self.tree.root):
            status = handoff_check.main(
                ["--root-file", "HANDOFF.md", "--handoff", *handoff_files, "--archive", *archive_files]
            )
            explicit = sorted(
                (finding.rule, finding.path, finding.line)
                for finding in handoff_check.check(
                    handoff_check.read(Path("HANDOFF.md")),
                    [handoff_check.read(Path(path)) for path in handoff_files],
                    [handoff_check.read(Path(path)) for path in archive_files],
                )
            )
        self.assertEqual(status, 1)
        printed = output.getvalue()
        self.assertFalse(PRIVATE.lower() in printed.lower(), "private term printed")
        self.assertIn("error: handoff/notes.txt: R3", printed)
        self.assertIn("error: handoff/notes.txt:1: R8", printed)
        self.assertIn("error: handoff/Upper.MD: R3", printed)
        self.assertIn("error: handoff/nested/x.md: R3", printed)
        self.assertIn("error: docs/history/handoff/notes.txt: R7", printed)
        self.assertIn("error: docs/history/handoff/nested/2026-12-02-x.md: R7", printed)
        self.assertNotIn("handoff/BUILD.bazel", printed)
        self.assertEqual(explicit, self.tree.rules())

    def test_explicit_file_arguments_accept_no_handoff_files(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.chdir(self.tree.root):
            self.assertEqual(handoff_check.main(["--root-file", "HANDOFF.md", "--handoff", "--archive"]), 0)
            self.assertEqual(handoff_check.main(["--root-file", "HANDOFF.md", "--handoff", "", "--archive", ""]), 0)
        self.assertEqual(output.getvalue().count("handoff check: 1 files, 0 errors, 0 warnings"), 2)

    # The private profile. Failing assertions here never print the private term: each test checks printed output for
    # it first, with a fixed message, and compares findings only as (rule, masked path, line).

    def test_private_profile_allows_the_private_repositorys_own_identifiers(self):
        lines = [
            f"The {PRIVATE} work.",  # 9 the name in text
            "Account 0123456789abcdef0123456789ABCDEF.",  # 10 32-hex
            "Version 0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b.",  # 11 UUID-like
            "[notes](private/notes.md)",  # 12 a link into private/
        ]
        text = "\n".join(lines) + "\n"
        self.tree.write("handoff/own-identifiers.md", handoff(body="## Done\n\n" + text))
        self.assertEqual(
            self.tree.masked("public"), [("R8", "handoff/own-identifiers.md", line) for line in (9, 10, 11, 12)]
        )
        self.assertEqual(self.tree.masked("private"), [])
        self.tree.write("HANDOFF.md", ROOT + text)
        self.tree.write("docs/history/handoff/2026-12-02-own-identifiers-kept.md", archive(body="## Done\n\n" + text))
        self.tree.write("docs/history/handoff-2026-11-01.md", text)
        self.assertEqual(self.tree.masked("private"), [])

    def test_private_profile_keeps_emails_run_links_and_file_names(self):
        run = "https://github.com/example/repo/actions/runs/1"
        self.tree.write("handoff/mail-notes.md", handoff(body="## Done\n\nMail owner@gmail.example.net.\n"))
        self.tree.write("handoff/run-notes.md", handoff(body=f"## Done\n\nSee {run}.\n"))
        self.tree.write("docs/history/handoff/2026-12-02-run-kept.md", archive(body=f"## Evidence\n\nSee {run}.\n"))
        self.tree.write(f"handoff/{PRIVATE.lower()}-notes.md", handoff())
        self.assertEqual(
            self.tree.masked("private"),
            [
                ("R8", "handoff/***-notes.md", 0),
                ("R8", "handoff/mail-notes.md", 9),
                ("R8", "handoff/run-notes.md", 9),
            ],
        )
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            status = handoff_check.main(["--repo", str(self.tree.root), "--profile", "private"])
        printed = output.getvalue()
        self.assertFalse(PRIVATE.lower() in printed.lower(), "private term printed")
        self.assertEqual(status, 1)
        self.assertIn("error: handoff/***-notes.md: R8", printed)
        self.assertIn("handoff check: 5 files, 3 errors, 0 warnings", printed)

    def test_private_profile_from_the_command_line(self):
        self.tree.write("handoff/own-name.md", handoff(body=f"## Done\n\nThe {PRIVATE} work.\n"))
        files = ["--root-file", "HANDOFF.md", "--handoff", "handoff/own-name.md", "--archive"]
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            statuses = [
                handoff_check.main(["--repo", str(self.tree.root)]),
                handoff_check.main(["--repo", str(self.tree.root), "--profile", "private"]),
            ]
            with contextlib.chdir(self.tree.root):
                statuses += [
                    handoff_check.main(files),
                    handoff_check.main([*files, "--profile", "private"]),
                    handoff_check.main(["--profile", "private", *files]),
                ]
        printed = output.getvalue()
        self.assertFalse(PRIVATE.lower() in printed.lower(), "private term printed")
        self.assertEqual(statuses, [1, 0, 1, 0, 0])
        self.assertEqual(printed.count("error: handoff/own-name.md:9: R8"), 2)
        self.assertEqual(printed.count("handoff check: 2 files, 0 errors, 0 warnings"), 3)

    def test_unknown_profile_is_refused(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as raised:
            handoff_check.main(["--repo", str(self.tree.root), "--profile", "other"])
        self.assertEqual(raised.exception.code, 2)
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as raised:
            handoff_check.main(["--root-file", str(self.tree.root / "HANDOFF.md"), "--profile", "other"])
        self.assertEqual(raised.exception.code, 2)
        root, handoffs, archives, _, _ = handoff_check.from_repo(self.tree.root)
        with self.assertRaises(ValueError):
            handoff_check.check(root, handoffs, archives, profile="other")
        with self.assertRaises(ValueError):
            handoff_check.split([], profile="other")

    def test_explicit_paths_are_relative_to_the_root_file(self):
        # Bazel passes an external repository's files as ../<repository>/... from the main repository's runfiles
        # directory, so the paths are classified relative to the root file's directory, not the working directory.
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        tree = Tree(Path(directory.name) / "external")
        runfiles = Path(directory.name) / "_main"
        runfiles.mkdir()
        tree.write("handoff/synthetic-work.md", handoff())
        tree.write("docs/history/handoff/2026-11-30-synthetic-work.md", archive(archived="2026-11-30"))
        tree.write("docs/history/handoff-2026-11-01.md", "# Daily\n")
        tree.write("handoff/notes.txt", "stray\n")
        archives = [
            "--archive",
            "../external/docs/history/handoff/2026-11-30-synthetic-work.md",
            "../external/docs/history/handoff-2026-11-01.md",
        ]
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.chdir(runfiles):
            status = handoff_check.main(
                [
                    "--root-file",
                    "../external/HANDOFF.md",
                    "--handoff",
                    "../external/handoff/synthetic-work.md",
                    *archives,
                ]
            )
        self.assertEqual(status, 1)
        self.assertIn("error: handoff/synthetic-work.md: R7", output.getvalue())
        self.assertIn("handoff check: 4 files, 1 errors, 0 warnings", output.getvalue())

        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.chdir(runfiles):
            status = handoff_check.main(
                [
                    "--root-file",
                    "../external/HANDOFF.md",
                    "--handoff",
                    "../external/handoff/BUILD.bazel",
                    "../external/handoff/notes.txt",
                    "--archive",
                    "../external/docs/history/handoff-2026-11-01.md",
                ]
            )
        self.assertEqual(status, 1)
        self.assertIn("error: handoff/notes.txt: R3", output.getvalue())
        self.assertIn("handoff check: 3 files, 1 errors, 0 warnings", output.getvalue())
        self.assertNotIn("../", output.getvalue())

    def test_private_root_rules_have_their_own_switch(self):
        self.tree.write(
            "HANDOFF.md", ROOT + "Branch: claude/synthetic\nStatus: in-progress\n" + "x" * handoff_check.ROOT_MAX_BYTES
        )
        findings = self.tree.findings("private")
        self.assertEqual(
            sorted((finding.rule, finding.line) for finding in findings), [("R1", 0), ("R2", 12), ("R2", 13)]
        )

        def run(profile: str) -> tuple[int, str]:
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                status = handoff_check.main(["--repo", str(self.tree.root), "--profile", profile])
            return status, output.getvalue()

        with (
            mock.patch.object(handoff_check, "ROOT_RULES_ENFORCED", True),
            mock.patch.object(handoff_check, "PRIVATE_ROOT_RULES_ENFORCED", False),
        ):
            expected = sorted((finding.rule, finding.line) for finding in findings)
            for profile, errors, warnings in (("private", [], expected), ("public", expected, [])):
                found = handoff_check.split(findings, profile=profile)
                self.assertEqual(
                    tuple(sorted((finding.rule, finding.line) for finding in part) for part in found),
                    (errors, warnings),
                    "split() sorted the root findings into the wrong part",
                )
            status, printed = run("private")
            self.assertEqual(status, 0)
            self.assertIn("warning: HANDOFF.md: R1", printed)
            self.assertIn("(advisory until PRIVATE_ROOT_RULES_ENFORCED)", printed)
            self.assertIn("handoff check: 1 files, 0 errors, 3 warnings", printed)
            status, printed = run("public")
            self.assertEqual(status, 1)
            self.assertIn("error: HANDOFF.md: R1", printed)
            self.assertIn("handoff check: 1 files, 3 errors, 0 warnings", printed)
        with (
            mock.patch.object(handoff_check, "ROOT_RULES_ENFORCED", False),
            mock.patch.object(handoff_check, "PRIVATE_ROOT_RULES_ENFORCED", True),
        ):
            self.assertEqual(run("private")[0], 1)
            status, printed = run("public")
            self.assertEqual(status, 0)
            self.assertIn("(advisory until ROOT_RULES_ENFORCED)", printed)


if __name__ == "__main__":
    unittest.main()
