"""Whether a private head differs from the commit CI checked in its handoff notes only, and still passes their checks.

private_merge.py asks it before a private merge and private_merge_audit.py after one. A pin run proves the private tree
it checked out, so a later commit that only archives or edits handoff notes needs no pin of its own: no private target
reads those files, except the two checks repeated here on the new head's files, with the parent's own code. They are
`@private//handoff:check` (tools/handoff/handoff_check.py, `--profile private`) and the link and fence half of the
private rule DOCS check (.github/scripts/doc_links.py, mounted), because a living document may link to a note that
moved.

The two trees are compared whole, by path, mode and object, not through a commit range, so whatever else reached the
head (a merge of the private main, a fix) is seen and refused. Every read goes through the caller's fetch function.
"""

from __future__ import annotations

import base64
import re
import sys
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from functools import cache
from pathlib import Path
from typing import Any

try:
    import doc_links
    import handoff_check
except ImportError:  # run as a script from the checkout: both are standard-library files elsewhere in it
    sys.path += [str(Path(__file__).resolve().parents[3] / folder) for folder in ("tools/handoff", ".github/scripts")]
    import doc_links
    import handoff_check

READERS = 8
ARCHIVES = f"{handoff_check.ARCHIVE_DIR}/"
NOTES = f"{handoff_check.HANDOFF_DIR}/"
# A note or an archive, directly in its directory; handoff/BUILD.bazel is code.
NOTE = re.compile(rf"(?:{NOTES}|{ARCHIVES})[^/]+\.md")
FILE_MODE = "100644"

Fetch = Callable[[str], Any]
Tree = dict[str, tuple[str, str]]  # path -> (mode, object)


def tree(fetch: Fetch, repo: str, commit: str) -> Tree:
    """Every file of a commit; a symlink keeps its mode, a submodule its mode and commit. A listing GitHub cut short
    is a ValueError: the two trees could not be compared."""
    answer = fetch(f"repos/{repo}/git/trees/{commit}?recursive=1")
    if answer["truncated"]:
        raise ValueError("truncated tree")
    return {
        str(entry["path"]): (str(entry["mode"]), str(entry["sha"]))
        for entry in answer["tree"]
        if entry["type"] != "tree"
    }


def is_note(path: str, *trees: Tree) -> bool:
    """Whether a path is a handoff note, and a plain file in each tree that has it."""
    return bool(NOTE.fullmatch(path)) and all(files[path][0] == FILE_MODE for files in trees if path in files)


def problems(fetch: Fetch, repo: str, files: Tree, changed: list[str]) -> list[str]:
    """What the two private checks that read handoff notes report on a tree's files. An archive that did not change
    lends only its name (a slug is used once): the run on the pinned commit checked its text."""

    @cache
    def read(path: str) -> bytes:
        return base64.b64decode(fetch(f"repos/{repo}/git/blobs/{files[path][1]}")["content"])

    archives = [path for path in files if path.startswith(ARCHIVES)]
    unchanged = {path for path in archives if path not in changed}
    with ThreadPoolExecutor(max_workers=READERS) as pool:
        list(pool.map(read, [path for path in {*doc_links.living_markdown(files), *archives} if path not in unchanged]))

    def document(path: str) -> handoff_check.Document:
        return handoff_check.Document(path, b"" if path in unchanged else read(path))

    findings = handoff_check.check(
        document(handoff_check.ROOT_NAME) if handoff_check.ROOT_NAME in files else None,
        [document(path) for path in files if path.startswith(NOTES) and path.endswith(".md")],
        [document(path) for path in archives],
        profile="private",
    )
    return [str(finding) for finding in findings if finding.path not in unchanged] + doc_links.markdown_problems(
        list(files), lambda path: read(path).decode("utf-8", errors="replace"), mounted=True
    )


def compare(fetch: Fetch, repo: str, pinned: str, head: str) -> tuple[str, list[str]]:
    """("", the notes that changed) when the pinned commit's run speaks for the head too; else ("PIN_MISMATCH", the
    other paths that changed) or ("HANDOFF_CHECK_FAILED", what the checks report)."""
    before, after = tree(fetch, repo, pinned), tree(fetch, repo, head)
    changed = sorted(path for path in before.keys() | after.keys() if before.get(path) != after.get(path))
    others = [path for path in changed if not is_note(path, before, after)]
    if others:
        return "PIN_MISMATCH", others
    found = problems(fetch, repo, after, changed) if changed else []
    return ("HANDOFF_CHECK_FAILED", found) if found else ("", changed)
