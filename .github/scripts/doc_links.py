"""Rule DOCS: the living Markdown's links lead somewhere, and AGENTS.md indexes every agent's instructions.

docs_audit.py runs these checks (DocLinks, AgentIndex) in //.github/scripts:docs_test; the functions here only read
what they are given, so the tests feed them synthetic documents too.

- Living Markdown is every tracked .md outside docs/history/, whose archives keep the links they were written with.
- A relative link or image names a tracked file or directory; one into the private submodule (not checked out) or an
  external URL is not checked. A link to a heading of a Markdown file names a heading that file has (GitHub's anchor:
  lower case, punctuation dropped, spaces as hyphens, a repeat suffixed -1, -2), or an explicit `<a id>`.
- A code fence opens at the start of its own line and is closed: a ```lang joined to the end of a paragraph does not
  open a block on GitHub, and the next bare ``` then swallows the text and headings that follow it.
- A repository path written as code (`tools/rules/rules.toml`, `docs/` or `storage/worker/src/drill.ts:12`) names a
  tracked file or directory, from the repository root or from the document's directory or any directory above it (an
  app's document names `worker/src/x.ts` from the app). Only a single path token is a path, and only when its first
  part is a top-level directory of the repository: a glob, a placeholder (`handoff/<slug>.md`), a command or a path
  Git ignores (`.dev.vars`, `node_modules/`) is not one. A paragraph that names a commit (`4ed50919`) refers to that
  commit's tree, and the records of the past (docs/history.md, besides docs/history/) and the branches' working notes
  (handoff/, whose follow-ups name paths that are yet to come or to go) are not checked. Neither is a mounted checkout:
  its documents name the parent's files, which it cannot see.
- The root AGENTS.md is the agents' index: it links every other AGENTS.md, and the README of every application
  directory (one with an app.toml) that has no AGENTS.md. Each AGENTS.md has a CLAUDE.md beside it that only imports
  it, because Claude Code reads CLAUDE.md while Codex and Antigravity read AGENTS.md; no CLAUDE.md stands alone.

Paths in messages pass through shown(), so a file named after the private application is masked in public logs.
Standard library only. The upkeep that keeps the documents current is docs/doc-upkeep.md; it also runs the link and
fence checks on the private checkout:

    python3 .github/scripts/doc_links.py --repo <private checkout> --mounted
"""

import argparse
import os
import posixpath
import re
import subprocess
import sys
import unicodedata
from collections.abc import Callable, Iterable
from pathlib import Path
from urllib.parse import unquote

from private_name_scan import shown

ARCHIVE_PREFIX = "docs/history/"
PRIVATE_PREFIX = "private/"
# Living Markdown whose code-span paths are not checked: the history's index and the branches' working notes.
PATH_RECORDS = ("docs/history.md",)
PATH_NOTES_PREFIX = "handoff/"
AGENTS = "AGENTS.md"
CLAUDE = "CLAUDE.md"
APP_DECLARATION = "app.toml"
# The whole of every CLAUDE.md: an import of its AGENTS.md and why there is nothing else.
CLAUDE_TEXT = (
    "<!-- Claude Code reads CLAUDE.md; Codex and Antigravity read AGENTS.md. Write rules in AGENTS.md only. -->\n"
    "@AGENTS.md\n"
)

INLINE_LINK = re.compile(r"!?\[(?:[^\[\]]|\[[^\]]*\])*\]\(\s*<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\s*\)")
REFERENCE_LINK = re.compile(r"^ {0,3}\[[^\]]+\]:\s*<?([^\s>]+)>?")
FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})(.*)$")
JOINED_FENCE = re.compile(r"\S.*`{3,}[A-Za-z][\w+-]*\s*$")
HEADING = re.compile(r"^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$")
EXPLICIT_ANCHOR = re.compile(r"<a\s+(?:name|id)=\"([^\"]+)\"")
SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")
LINE_FRAGMENT = re.compile(r"L\d+(?:-L\d+)?")
# A single-backtick code span, and a repository path as its whole text: path characters with at least one `/`, an
# optional trailing `/`, and an optional line suffix (`:12`, `:12-20`, `#L12`).
CODE_SPAN = re.compile(r"(?<!`)`([^`\n]+)`(?!`)")
CODE_PATH = re.compile(r"([A-Za-z0-9_.@-]+(?:/[A-Za-z0-9_.@+-]+)+)/?(?::\d+(?:-\d+)?|#L\d+(?:-L\d+)?)?")
COMMIT = re.compile(r"`[0-9a-f]{7,40}`")


def living_markdown(files: Iterable[str]) -> list[str]:
    """The tracked Markdown that describes the current repository: everything outside the dated archives."""
    return sorted(path for path in files if path.endswith(".md") and not path.startswith(ARCHIVE_PREFIX))


class Fences:
    """CommonMark fenced code blocks, one line at a time: a close repeats the opening character, at least as many of
    them, with nothing after it."""

    def __init__(self) -> None:
        self.opening: str | None = None
        self.opened_at = 0

    def inside(self, line: str, number: int) -> bool:
        """Whether the line belongs to a fenced block (its fences included)."""
        match = FENCE.match(line)
        if self.opening is None:
            if match and not (match[1][0] == "`" and "`" in match[2]):
                self.opening, self.opened_at = match[1], number
                return True
            return False
        if match and match[1][0] == self.opening[0] and len(match[1]) >= len(self.opening) and not match[2].strip():
            self.opening = None
        return True


def prose_lines(text: str) -> Iterable[tuple[int, str]]:
    """The numbered lines outside fenced code blocks."""
    fences = Fences()
    for number, line in enumerate(text.splitlines(), 1):
        if not fences.inside(line, number):
            yield number, line


def slug(heading: str) -> str:
    """GitHub's anchor for a heading's text."""
    text = re.sub(r"<[^>]+>", "", heading)
    text = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", text).replace("`", "").strip().lower()
    kept = []
    for character in text:
        category = unicodedata.category(character)
        if character in "-_" or category[0] in "LN" or category == "Mn":
            kept.append(character)
        elif character == " ":
            kept.append("-")
    return "".join(kept)


def anchors(text: str) -> set[str]:
    """Every anchor a Markdown document offers: its headings' slugs (repeats numbered) and explicit `<a id>`s."""
    found: set[str] = set()
    seen: dict[str, int] = {}
    for _, line in prose_lines(text):
        if heading := HEADING.match(line):
            name = slug(heading[2])
            count = seen.get(name, 0)
            found.add(name if count == 0 else f"{name}-{count}")
            seen[name] = count + 1
        found.update(EXPLICIT_ANCHOR.findall(line))
    return found


def link_targets(line: str) -> list[str]:
    """The targets of a line's inline links, images and reference definitions."""
    return INLINE_LINK.findall(line) + REFERENCE_LINK.findall(line)


def resolve(document: str, target: str) -> tuple[str, str] | None:
    """A relative target as (repository path, fragment); None for a URL, a site path or a link into private/."""
    if SCHEME.match(target) or target.startswith(("/", "//")):
        return None
    path, _, fragment = target.partition("#")
    resolved = posixpath.normpath(posixpath.join(posixpath.dirname(document), unquote(path))) if path else document
    if resolved == "private" or resolved.startswith(PRIVATE_PREFIX):
        return None
    return resolved, fragment


def missing_anchor(path: str, fragment: str, read: Callable[[str], str]) -> bool:
    """Whether a fragment of a link to a Markdown file names none of its anchors (line fragments are not checked)."""
    if not fragment or not path.endswith(".md") or LINE_FRAGMENT.fullmatch(fragment):
        return False
    return fragment not in anchors(read(path))


def link_problems(
    document: str,
    text: str,
    exists: Callable[[str], bool],
    read: Callable[[str], str],
    *,
    mounted: bool = False,
) -> list[str]:
    """`path:line: why` for each relative link of one document that leads nowhere. In a `mounted` checkout (the
    private one, inside the parent) a link that leaves the checkout is not checked."""
    problems = []
    for number, line in prose_lines(text):
        for target in link_targets(line):
            resolved = resolve(document, target)
            if resolved is None:
                continue
            path, fragment = resolved
            where = f"{shown(document)}:{number}"
            outside = path.startswith("../") or path == ".."
            if outside and mounted:
                continue
            if outside or not exists(path):
                problems.append(f"{where}: the link {shown(target)} names no file or directory of the repository")
            elif missing_anchor(path, fragment, read):
                problems.append(f"{where}: the link {shown(target)} names no heading of {shown(path)}")
    return problems


def paragraphs(text: str) -> Iterable[list[tuple[int, str]]]:
    """The numbered prose lines, a paragraph at a time: a blank line or a fenced block ends one."""
    current: list[tuple[int, str]] = []
    for number, line in prose_lines(text):
        if current and (not line.strip() or number != current[-1][0] + 1):
            yield current
            current = []
        if line.strip():
            current.append((number, line))
    if current:
        yield current


def code_paths(text: str, tops: set[str]) -> list[tuple[int, str, str]]:
    """(line, code span, path) for each repository path a document writes as code outside fenced blocks: a span whose
    whole text is one path whose first part is one of `tops`, in a paragraph that names no commit; never one into
    private/."""
    found = []
    for paragraph in paragraphs(text):
        if any(COMMIT.search(line) for _, line in paragraph):
            continue
        for number, line in paragraph:
            for span in CODE_SPAN.findall(line):
                match = CODE_PATH.fullmatch(span.strip())
                if match is None or ".." in match[1].split("/"):
                    continue
                path = match[1]
                top = path.split("/", 1)[0]
                if top in tops and top != PRIVATE_PREFIX.rstrip("/"):
                    found.append((number, span.strip(), path))
    return found


def path_candidates(document: str, path: str) -> list[str]:
    """Where a code-span path may lead: the repository root, then the document's directory and each one above it."""
    candidates = [path]
    directory = posixpath.dirname(document)
    while directory:
        candidates.append(posixpath.join(directory, path))
        directory = posixpath.dirname(directory)
    return candidates


def path_problems(
    document: str, text: str, exists: Callable[[str], bool], tops: set[str], ignored: Callable[[str], bool]
) -> list[str]:
    """`path:line: why` for each repository path one document writes as code that names nothing tracked, from the root
    or from any of its directories, and that Git does not ignore."""
    if document in PATH_RECORDS or document.startswith(PATH_NOTES_PREFIX):
        return []
    problems = []
    for number, span, path in code_paths(text, tops):
        candidates = path_candidates(document, path)
        if any(exists(candidate) for candidate in candidates) or any(ignored(candidate) for candidate in candidates):
            continue
        problems.append(f"{shown(document)}:{number}: `{shown(span)}` names no file or directory of the repository")
    return problems


def fence_problems(document: str, text: str) -> list[str]:
    """`path:line: why` for a fence joined to the end of a line, or one never closed."""
    problems = []
    fences = Fences()
    for number, line in enumerate(text.splitlines(), 1):
        if not fences.inside(line, number) and JOINED_FENCE.match(line):
            problems.append(f"{shown(document)}:{number}: a code fence joined to text; start it on its own line")
    if fences.opening is not None:
        problems.append(f"{shown(document)}:{fences.opened_at}: this code fence is never closed")
    return problems


def directories(files: Iterable[str]) -> set[str]:
    """Every directory that holds one of the files."""
    found = set()
    for path in files:
        parent = posixpath.dirname(path)
        while parent and parent not in found:
            found.add(parent)
            parent = posixpath.dirname(parent)
    return found


def markdown_problems(
    files: list[str],
    read: Callable[[str], str],
    *,
    mounted: bool = False,
    ignored: Callable[[str], bool] = lambda path: False,
) -> list[str]:
    """Link, fence and code-span path problems of all living Markdown among the tracked files; `ignored` says whether
    Git ignores a path. A `mounted` checkout's code-span paths are not checked."""
    known = set(files) | directories(files)
    tops = {path.split("/", 1)[0] for path in files if "/" in path}
    cache: dict[str, str] = {}

    def cached(path: str) -> str:
        if path not in cache:
            cache[path] = read(path)
        return cache[path]

    problems = []
    for document in living_markdown(files):
        text = cached(document)
        problems += fence_problems(document, text)
        problems += link_problems(document, text, known.__contains__, cached, mounted=mounted)
        if not mounted:
            problems += path_problems(document, text, known.__contains__, tops, ignored)
    return problems


def git_ignored(repo: Path) -> Callable[[str], bool]:
    """Whether the checkout's ignore rules match a path, as a file or as a directory (tracked or not)."""

    command = ["git", "-C", str(repo), "check-ignore", "-q", "--no-index"]

    def ignored(path: str) -> bool:
        return any(subprocess.run([*command, name], check=False).returncode == 0 for name in (path, path + "/"))

    return ignored


def agent_index_problems(files: list[str], read: Callable[[str], str]) -> list[str]:
    """What the root AGENTS.md index misses, and every CLAUDE.md that is missing, extra or more than an import."""
    tracked = set(files)
    if AGENTS not in tracked:
        return [f"{AGENTS} is missing"]
    indexed = set()
    for _, line in prose_lines(read(AGENTS)):
        for target in link_targets(line):
            if (resolved := resolve(AGENTS, target)) is not None:
                indexed.add(resolved[0])
    problems = []
    agents = sorted(path for path in tracked if posixpath.basename(path) == AGENTS)
    for path in agents:
        if path != AGENTS and path not in indexed:
            problems.append(f"{AGENTS} does not link {shown(path)} in its index")
    for app in sorted(
        posixpath.dirname(path) for path in tracked if path.count("/") == 1 and path.endswith(APP_DECLARATION)
    ):
        readme = f"{app}/README.md"
        if f"{app}/{AGENTS}" not in tracked and readme not in indexed:
            problems.append(f"{AGENTS} does not link {shown(readme)}, the instructions of an app without {AGENTS}")
    for path in agents:
        claude = posixpath.join(posixpath.dirname(path), CLAUDE)
        if claude not in tracked:
            problems.append(f"{shown(path)} has no {CLAUDE} beside it (copy another {CLAUDE} unchanged)")
        elif read(claude) != CLAUDE_TEXT:
            problems.append(f"{shown(claude)} must only import its {AGENTS} (doc_links.CLAUDE_TEXT); move rules there")
    for path in sorted(path for path in tracked if posixpath.basename(path) == CLAUDE):
        if posixpath.join(posixpath.dirname(path), AGENTS) not in tracked:
            problems.append(f"{shown(path)} has no {AGENTS} beside it; write the rules in an {AGENTS}")
    return problems


def main(argv: list[str] | None = None) -> int:
    """Print the link, fence and code-span path problems of a checkout's living Markdown; 1 when there are any."""
    workspace = os.environ.get("BUILD_WORKSPACE_DIRECTORY")
    default_repo = Path(workspace) if workspace else Path(__file__).absolute().parents[2]
    parser = argparse.ArgumentParser(
        description="Links, anchors, code fences and code-span paths of a checkout's living Markdown."
    )
    parser.add_argument("--repo", type=Path, default=default_repo, help="the checkout")
    parser.add_argument("--mounted", action="store_true", help="the checkout is mounted inside another repository")
    args = parser.parse_args(argv)
    repo = args.repo if args.repo.is_absolute() or not workspace else (Path(workspace) / args.repo)
    listed = subprocess.run(["git", "-C", str(repo), "ls-files", "-z"], capture_output=True, check=True, text=True)
    files = [path for path in listed.stdout.split("\0") if path and (repo / path).is_file()]
    problems = markdown_problems(
        files,
        lambda path: (repo / path).read_text(errors="replace"),
        mounted=args.mounted,
        ignored=git_ignored(repo),
    )
    for problem in problems:
        print(problem)
    print(f"{len(problems)} problem(s) in {len(living_markdown(files))} living Markdown files", file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    raise SystemExit(main())
