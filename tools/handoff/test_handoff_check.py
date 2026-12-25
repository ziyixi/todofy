"""handoff_check.py on synthetic repository trees, one rule at a time."""

import contextlib
import io
import tempfile
import unittest
from pathlib import Path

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


def note(
    body="## Remaining\n\nLook once.\n",
    *,
    updated="2026-12-01",
    area="ops, storage",
    check="owner: look once",
    old: str = "",
):
    """A note; `old` is text put before its three lines."""
    return f"# Synthetic work\n\n{old}Updated: {updated}\nArea: {area}\nCheck: {check}\n\n{body}"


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
        root, handoffs, handoff_entries = handoff_check.from_repo(self.root)
        return handoff_check.check(root, handoffs, handoff_entries=handoff_entries, profile=profile)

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

    def test_well_formed_notes_pass(self):
        for name, check in (
            ("owner-steps", "owner: verify once in console"),
            ("agent-looks", "agent: read the next drill's record"),
            ("actions-probe", "actions: ci.yml since=2026-12-01 branch=main"),
            ("healthz-probe", "healthz: https://example.org/healthz expect=status=ok"),
            ("file-probe", "file-absent: legacy/old.txt"),
        ):
            self.tree.write(f"handoff/{name}.md", note(check=check))
        # The two lines that every note carried until 2026-12-24.
        self.tree.write("handoff/older-form.md", note(old="Branch: none\nStatus: follow-up\n"))
        self.assertEqual(self.tree.rules(), [])

    def test_a_note_about_a_branch_or_finished_work_is_refused(self):
        for old in ("Branch: claude/synthetic-work\nStatus: in-progress\n", "Branch: none\nStatus: merged\n"):
            with self.subTest(old=old):
                self.tree.write("handoff/synthetic-work.md", note(old=old))
                [finding] = self.tree.findings()
                self.assertEqual((finding.rule, finding.line), ("R5", 3 if "claude/" in old else 4))
                self.assertIn("a pull request's description is its record", finding.message)

    def test_r0_missing_root_is_an_error(self):
        (self.tree.root / "HANDOFF.md").unlink()
        findings = self.tree.findings()
        self.assertEqual([(finding.rule, finding.path) for finding in findings], [("R0", "HANDOFF.md")])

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

    def test_both_profiles_enforce_the_root_rules(self):
        self.tree.write("HANDOFF.md", ROOT + "x" * handoff_check.ROOT_MAX_BYTES)
        for extra in ((), ("--profile", "private")):
            with self.subTest(profile=extra or "public"):
                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    status = handoff_check.main(["--repo", str(self.tree.root), *extra])
                self.assertEqual(status, 1, "an oversized root did not fail")
                self.assertIn("error: HANDOFF.md: R1", output.getvalue())
                self.assertIn("handoff check: 1 files, 1 errors", output.getvalue())

    def test_root_privacy_is_enforced_now(self):
        self.tree.write("HANDOFF.md", ROOT + "See https://github.com/example/repo/actions/runs/123.\n")
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(handoff_check.main(["--repo", str(self.tree.root)]), 1)
        self.assertIn("error: HANDOFF.md:12: R8", output.getvalue())

    def test_r3_names_and_entries(self):
        self.tree.write("handoff/Bad_Name.md", note())
        self.tree.write("handoff/one-two-three-four-five-six-seven.md", note())
        self.tree.write("handoff/" + "a" * 46 + ".md", note())
        self.tree.write("handoff/notes.txt", "stray\n")
        self.tree.write("handoff/Upper.MD", note())
        self.tree.write("handoff/nested/x.md", note())
        self.tree.write("handoff/nested/BUILD.bazel", "# a nested package is not allowed either\n")
        self.tree.write("handoff/" + "a" * 45 + ".md", note())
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
        self.assertEqual(
            self.tree.rules(),
            [
                ("R3", "handoff/nested/x.md", 0),
                ("R3", "handoff/notes.txt", 0),
                ("R8", "handoff/nested/x.md", 1),
                ("R8", "handoff/notes.txt", 1),
            ],
        )

    def test_r4_handoff_size(self):
        text = note()
        self.tree.write("handoff/fits.md", text + "x" * (handoff_check.HANDOFF_MAX_BYTES - len(text.encode())))
        self.tree.write(
            "handoff/too-long.md",
            note() + "x" * handoff_check.HANDOFF_MAX_BYTES,
        )
        self.assertEqual(self.tree.rules(), [("R4", "handoff/too-long.md", 0)])

    def test_r5_header(self):
        cases = {
            "missing-area": ("# X\n\nUpdated: 2026-12-01\nCheck: owner: look once\n", [("R5", 0)]),
            "late-header": (note().replace("# Synthetic work\n", "# X\n\n## Done\n"), [("R5", 0)] * 3),
            "bad-date": (note(updated="2026-13-01"), [("R5", 3)]),
            "bad-area": (note(area="Bad_Area"), [("R5", 4)]),
            "bad-check": (note(check="manual: check once"), [("R5", 5)]),
            "bad-actions-date": (note(check="actions: ci.yml since=2026-13-01"), [("R5", 5)]),
            "bad-healthz": (note(check="healthz: http://example.org/h"), [("R5", 5)]),
            "empty-owner": (note(check="owner:   "), [("R5", 5)]),
            "empty-agent": (note(check="agent:"), [("R5", 5)]),
            "repeated": (note(old="Area: ci\n"), [("R5", 5)]),
        }
        for name, (text, expected) in cases.items():
            with self.subTest(name=name):
                for stale in self.tree.root.glob("handoff/*.md"):
                    stale.unlink()
                self.tree.write(f"handoff/{name}.md", text)
                self.assertEqual([(rule, line) for rule, _, line in self.tree.rules()], sorted(expected))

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
        self.tree.write("handoff/private-words.md", note(body="## Done\n\n" + text))
        offsets = {
            "HANDOFF.md": 5,
            "handoff/private-words.md": 9,
        }
        findings = [finding for finding in self.tree.findings() if finding.rule == "R8"]
        found = {}
        for finding in findings:
            found.setdefault(finding.path, []).append(finding.line)
        for path, offset in offsets.items():
            with self.subTest(path=path):
                self.assertEqual(found[path], [line + offset - 1 for line in expected_lines])

    def test_r8_run_links_and_version_ids(self):
        text = (
            "Run https://github.com/example/repo/actions/runs/41047291998 "
            "and version 0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b.\n"
        )
        self.tree.write("handoff/ledger.md", note("## Evidence\n\n" + text))
        self.assertEqual(self.tree.rules(), [("R8", "handoff/ledger.md", 9)] * 2)

    def test_r8_file_names(self):
        name = f"{PRIVATE.lower()}-fix"
        self.tree.write(f"handoff/{name}.md", note())
        findings = self.tree.findings()
        self.assertEqual([finding.rule for finding in findings], ["R8"])
        self.assertFalse(PRIVATE.lower() in str(findings[0]).lower(), "private term printed")
        self.assertIn("handoff/***-fix.md", str(findings[0]))

    def test_messages_never_print_the_matched_text(self):
        secret_hex = "fedcba9876543210fedcba9876543210"
        text = f"{PRIVATE} owner@private-mail.test {secret_hex} [x](private/secret-notes.md)\n"
        self.tree.write("handoff/hygiene.md", note(body="## Done\n\n" + text))
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(handoff_check.main(["--repo", str(self.tree.root)]), 1)
        printed = output.getvalue()
        self.assertEqual(printed.count("handoff/hygiene.md:9: R8"), 4)
        for fragment in (PRIVATE.lower(), "private-mail", secret_hex, "secret-notes"):
            self.assertFalse(fragment in printed.lower(), "matched text printed")

    def test_explicit_file_arguments_refuse_stray_files_like_the_tree(self):
        # //handoff:check_test passes every file its `**` globs find, so the Bazel path refuses what --repo refuses.
        self.tree.write("handoff/synthetic-work.md", note())
        self.tree.write("handoff/notes.txt", f"The {PRIVATE} notes.\n")
        self.tree.write("handoff/Upper.MD", note())
        self.tree.write("handoff/nested/x.md", note())
        handoff_files = sorted(
            path.relative_to(self.tree.root).as_posix()
            for path in (self.tree.root / "handoff").rglob("*")
            if path.is_file()
        )
        self.assertIn("handoff/BUILD.bazel", handoff_files)
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.chdir(self.tree.root):
            status = handoff_check.main(["--root-file", "HANDOFF.md", "--handoff", *handoff_files])
            explicit = sorted(
                (finding.rule, finding.path, finding.line)
                for finding in handoff_check.check(
                    handoff_check.read(Path("HANDOFF.md")),
                    [handoff_check.read(Path(path)) for path in handoff_files],
                )
            )
        self.assertEqual(status, 1)
        printed = output.getvalue()
        self.assertFalse(PRIVATE.lower() in printed.lower(), "private term printed")
        self.assertIn("error: handoff/notes.txt: R3", printed)
        self.assertIn("error: handoff/notes.txt:1: R8", printed)
        self.assertIn("error: handoff/Upper.MD: R3", printed)
        self.assertIn("error: handoff/nested/x.md: R3", printed)
        self.assertNotIn("handoff/BUILD.bazel", printed)
        self.assertEqual(explicit, self.tree.rules())

    def test_explicit_file_arguments_accept_no_handoff_files(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.chdir(self.tree.root):
            self.assertEqual(handoff_check.main(["--root-file", "HANDOFF.md", "--handoff"]), 0)
            self.assertEqual(handoff_check.main(["--root-file", "HANDOFF.md", "--handoff", ""]), 0)
        self.assertEqual(output.getvalue().count("handoff check: 1 files, 0 errors"), 2)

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
        self.tree.write("handoff/own-identifiers.md", note(body="## Done\n\n" + text))
        self.assertEqual(
            self.tree.masked("public"), [("R8", "handoff/own-identifiers.md", line) for line in (9, 10, 11, 12)]
        )
        self.assertEqual(self.tree.masked("private"), [])
        self.tree.write("HANDOFF.md", ROOT + text)
        self.assertEqual(self.tree.masked("private"), [])

    def test_private_profile_keeps_emails_run_links_and_file_names(self):
        run = "https://github.com/example/repo/actions/runs/1"
        self.tree.write("handoff/mail-notes.md", note(body="## Done\n\nMail owner@gmail.example.net.\n"))
        self.tree.write("handoff/run-notes.md", note(body=f"## Done\n\nSee {run}.\n"))
        self.tree.write(f"handoff/{PRIVATE.lower()}-notes.md", note())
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
        self.assertIn("handoff check: 4 files, 3 errors", printed)

    def test_private_profile_from_the_command_line(self):
        self.tree.write("handoff/own-name.md", note(body=f"## Done\n\nThe {PRIVATE} work.\n"))
        files = ["--root-file", "HANDOFF.md", "--handoff", "handoff/own-name.md"]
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
        self.assertEqual(printed.count("handoff check: 2 files, 0 errors"), 3)

    def test_unknown_profile_is_refused(self):
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as raised:
            handoff_check.main(["--repo", str(self.tree.root), "--profile", "other"])
        self.assertEqual(raised.exception.code, 2)
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as raised:
            handoff_check.main(["--root-file", str(self.tree.root / "HANDOFF.md"), "--profile", "other"])
        self.assertEqual(raised.exception.code, 2)
        root, handoffs, _ = handoff_check.from_repo(self.tree.root)
        with self.assertRaises(ValueError):
            handoff_check.check(root, handoffs, profile="other")

    def test_explicit_paths_are_relative_to_the_root_file(self):
        # Bazel passes an external repository's files as ../<repository>/... from the main repository's runfiles
        # directory, so the paths are classified relative to the root file's directory, not the working directory.
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        tree = Tree(Path(directory.name) / "external")
        runfiles = Path(directory.name) / "_main"
        runfiles.mkdir()
        tree.write("handoff/synthetic-work.md", note())
        tree.write("handoff/notes.txt", "stray\n")
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.chdir(runfiles):
            status = handoff_check.main(
                [
                    "--root-file",
                    "../external/HANDOFF.md",
                    "--handoff",
                    "../external/handoff/BUILD.bazel",
                    "../external/handoff/synthetic-work.md",
                    "../external/handoff/notes.txt",
                ]
            )
        self.assertEqual(status, 1)
        self.assertIn("error: handoff/notes.txt: R3", output.getvalue())
        self.assertIn("handoff check: 3 files, 1 errors", output.getvalue())
        self.assertNotIn("../", output.getvalue())


if __name__ == "__main__":
    unittest.main()
