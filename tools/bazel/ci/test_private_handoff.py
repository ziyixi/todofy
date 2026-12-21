"""private_handoff.py on synthetic trees served as GitHub's answers."""

import base64
import hashlib
import unittest

import private_handoff

REPO = "owner/private"
PINNED = "a" * 40
HEAD = "b" * 40
ACTIVE = "# Work\n\nBranch: claude/topic\nStatus: in-progress\nUpdated: 2026-12-20\n\n## Done\n\n- A step.\n"
ARCHIVED = "# Work\n\nBranch: claude/topic\nStatus: merged\nUpdated: 2026-12-21\nArchived: 2026-12-21\n\n## Done\n"
ARCHIVE = "docs/history/handoff/2026-12-21-topic.md"
BASE = {
    "HANDOFF.md": "# Handoff\n\nStatic.\n",
    "README.md": "# Private\n\n[Handoff](HANDOFF.md), [archive](docs/history/handoff/2026-12-01-old.md#done).\n",
    "app/main.py": "print('synthetic')\n",
    "docs/history/handoff/2026-12-01-old.md": ARCHIVED.replace("2026-12-21", "2026-12-01"),
    "handoff/BUILD.bazel": "# targets\n",
    "handoff/topic.md": ACTIVE,
}


def moved(**changes):
    """The base with its note archived, then the given changes (None removes a file)."""
    files = {**BASE, "handoff/topic.md": None, ARCHIVE: ARCHIVED, **changes}
    return {path: text for path, text in files.items() if text is not None}


class GitHub:
    """Trees and blobs of two commits; a (mode, text) value sets a file's mode."""

    def __init__(self, before, after, *, truncated=False):
        self.answers, self.blobs = {}, {}
        for commit, files in ((PINNED, before), (HEAD, after)):
            entries = [{"path": "handoff", "mode": "040000", "type": "tree", "sha": commit}]
            for path, value in files.items():
                mode, text = value if isinstance(value, tuple) else ("100644", value)
                data = text.encode()
                sha = hashlib.sha1(data, usedforsecurity=False).hexdigest()
                self.blobs[f"repos/{REPO}/git/blobs/{sha}"] = {"content": base64.encodebytes(data).decode()}
                entries.append({"path": path, "mode": mode, "type": "blob", "sha": sha})
            answer = {"tree": entries, "truncated": truncated}
            self.answers[f"repos/{REPO}/git/trees/{commit}?recursive=1"] = answer
        self.answers |= self.blobs
        self.read = []

    def __call__(self, path):
        self.read.append(path)
        return self.answers[path]


def compare(after, before=BASE):
    return private_handoff.compare(GitHub(before, after), REPO, PINNED, HEAD)


class CompareTests(unittest.TestCase):
    def test_a_head_that_only_archives_its_note_needs_no_run_of_its_own(self):
        self.assertEqual(compare(moved()), ("", [ARCHIVE, "handoff/topic.md"]))

    def test_a_note_may_become_a_follow_up_or_change_its_text(self):
        follow_up = "# Checks\n\nBranch: none\nStatus: follow-up\nUpdated: 2026-12-21\nArea: ci\nCheck: owner: look\n"
        notes = ["handoff/topic-checks.md", "handoff/topic.md"]
        self.assertEqual(compare(moved(**{"handoff/topic-checks.md": follow_up})), ("", [ARCHIVE, *notes]))
        self.assertEqual(compare({**BASE, "handoff/topic.md": ACTIVE + "- Another.\n"}), ("", ["handoff/topic.md"]))

    def test_the_same_tree_reads_no_file(self):
        github = GitHub(BASE, BASE)
        self.assertEqual(private_handoff.compare(github, REPO, PINNED, HEAD), ("", []))
        self.assertFalse([path for path in github.read if "/blobs/" in path])

    def test_any_other_changed_file_needs_a_run(self):
        cases = {
            "app/main.py": "print('changed')\n",
            "handoff/BUILD.bazel": "# changed\n",
            "HANDOFF.md": "# Handoff\n\nChanged.\n",
            "README.md": None,
            "handoff/nested/topic.md": ACTIVE,
            "handoff/topic.py": "print('synthetic')\n",
            "docs/history/handoff/notes.txt": "text\n",
            "docs/plan.md": "# Plan\n",
        }
        for path, text in cases.items():
            with self.subTest(path=path):
                self.assertEqual(compare(moved(**{path: text})), ("PIN_MISMATCH", [path]))

    def test_a_note_that_is_not_a_plain_file_needs_a_run(self):
        self.assertEqual(compare(moved(**{ARCHIVE: ("120000", "../../../app")})), ("PIN_MISMATCH", [ARCHIVE]))
        executable = {**BASE, "handoff/topic.md": ("100755", ACTIVE)}
        self.assertEqual(compare(executable), ("PIN_MISMATCH", ["handoff/topic.md"]))

    def test_the_handoff_check_judges_the_moved_note(self):
        cases = {
            "an archive that still says in-progress": (moved(**{ARCHIVE: ACTIVE}), ARCHIVE, "R7"),
            "a note archived but left active": (moved(**{"handoff/topic.md": ACTIVE}), "handoff/topic.md", "R7"),
            "a slug archived long ago": (moved(**{"handoff/old.md": ACTIVE}), "handoff/old.md", "R7"),
            "an active note without its header": (moved(**{"handoff/new.md": "# New\n"}), "handoff/new.md", "R5"),
        }
        for name, (after, path, rule) in cases.items():
            with self.subTest(name):
                reason, found = compare(after)
                self.assertEqual(reason, "HANDOFF_CHECK_FAILED")
                self.assertTrue(all(finding.startswith(path) and f": {rule} " in finding for finding in found), found)

    def test_a_living_document_that_links_the_moved_note_fails(self):
        readme = "# Private\n\nNow: [topic](handoff/topic.md).\n"
        reason, found = compare(moved(**{"README.md": readme}), {**BASE, "README.md": readme})
        self.assertEqual(reason, "HANDOFF_CHECK_FAILED")
        self.assertEqual(found, ["README.md:3: the link handoff/topic.md names no file or directory of the repository"])

    def test_unchanged_archives_lend_only_their_names(self):
        """Their text was checked with the pinned commit, so it is neither read nor judged again."""
        before = {**BASE, "docs/history/handoff/2026-12-02-odd.md": "no header\n"}
        after = moved(**{"docs/history/handoff/2026-12-02-odd.md": "no header\n"})
        github = GitHub(before, after)
        self.assertEqual(private_handoff.compare(github, REPO, PINNED, HEAD)[0], "")
        odd = hashlib.sha1(b"no header\n", usedforsecurity=False).hexdigest()
        self.assertNotIn(f"repos/{REPO}/git/blobs/{odd}", github.read)

    def test_a_listing_cut_short_proves_nothing(self):
        with self.assertRaises(ValueError):
            private_handoff.compare(GitHub(BASE, moved(), truncated=True), REPO, PINNED, HEAD)


if __name__ == "__main__":
    unittest.main()
