"""Check the root HANDOFF.md and the notes on unfinished work, handoff/<slug>.md (rule HANDOFF of
tools/rules/rules.toml).

The check reads only the files it is given, so Bazel can cache it (//handoff:check). Locally:

    python3 tools/handoff/handoff_check.py --repo .

Rules (each message names its file, line and rule id, never the text that matched):

- R0  the root HANDOFF.md exists.
- R1  the root HANDOFF.md is at most ROOT_MAX_BYTES.
- R2  the root is static: no Branch/Status/Updated lines and no backticked commit SHAs (fenced
      code blocks, such as the file template, are exempt).
- R3  handoff/ holds only BUILD.bazel and <slug>.md files; any other file there still gets the R8 scan.
- R4  each note is at most HANDOFF_MAX_BYTES.
- R5  each note declares `Updated: YYYY-MM-DD`, `Area: <slug[, slug...]>` and `Check:` (a probe, `agent: <look>` or
      `owner: <step>`) before its first section. A note about a branch or finished work is refused: its pull request
      is the record.
- R8  privacy, on the root and handoff/: no private application name, no email outside example.org/example.com, no
      32-hex identifier, no link into private/ other than private/HANDOFF.md, no Actions run link and no UUID-like
      version identifier.

--profile private checks the private submodule's own files. They are about the private application and may hold its
identifiers, so R8 there keeps file names, emails and Actions run links, and drops the name in text, links into
private/, 32-hex and UUID-like identifiers. The submodule's deny-list covers the public files instead
(private/ci/handoff_privacy.py, run by the Private Bazel workflow). Paths passed with --root-file/--handoff are
reported and classified relative to the root file's directory, so Bazel's ../<repository>/ paths for an external
repository's files classify like the main repository's.
"""

from __future__ import annotations

import argparse
import contextlib
import datetime as dt
import posixpath
import re
import sys
import urllib.parse
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import TextIO

ROOT_MAX_BYTES = 6144
HANDOFF_MAX_BYTES = 8192
ROOT_NAME = "HANDOFF.md"
HANDOFF_DIR = "handoff"
HANDOFF_BUILD = f"{HANDOFF_DIR}/BUILD.bazel"
ALLOWED_PRIVATE_LINK = "private/HANDOFF.md"
PROFILES = ("public", "private")

SLUG = r"[a-z0-9]+(?:-[a-z0-9]+){0,5}"
MAX_NAME = 48
HANDOFF_NAME = re.compile(rf"{SLUG}\.md")
DATE = re.compile(r"\d{4}-\d{2}-\d{2}")
REQUIRED = ("Updated", "Area", "Check")
# Lines that older notes carry, with the only value that still fits a note: anything else tells of a branch.
OLD_LINES = {"Branch": "none", "Status": "follow-up"}
HEADER_KEYS = (*REQUIRED, *OLD_LINES)
# Checks that no program can try: `agent:` is read by whoever works on the area, `owner:` only the owner can do.
PEOPLE = ("agent", "owner")
HEADER = re.compile(r"(Branch|Status|Updated|Area|Check):[ \t]*(.*?)[ \t]*")
AREA_SLUG = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
WORKFLOW_FILE = re.compile(r"[A-Za-z0-9._-]+\.ya?ml")
CHECK_KEY_VALUE = re.compile(r"([a-z]+)=([^\s]+)")

# The private application's name, built like .github/scripts/test_private_release_workflow.py so that no
# public file under tools/ spells it. contracts/private-name-v1 states both levels: R8 flags the name as a word (no
# ASCII letter or digit next to it, so `_` ends it, as in the private deny-list scan), and `shown` masks every
# occurrence, inside other words too, because what it returns goes to the public log.
_PRIVATE_TERM = "quan" + "t"
PRIVATE_NAME = re.compile(rf"(?<![A-Za-z0-9]){_PRIVATE_TERM}(?![A-Za-z0-9])", re.IGNORECASE)
PRIVATE_SUBSTRING = re.compile(_PRIVATE_TERM, re.IGNORECASE)
EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})")
ALLOWED_EMAIL_DOMAINS = ("example.org", "example.com")
HEX32 = re.compile(r"(?<![0-9A-Fa-f-])[0-9A-Fa-f]{32}(?![0-9A-Fa-f-])")
RUN_LINK = re.compile(r"actions/runs/\d")
UUID = re.compile(
    r"(?<![0-9A-Fa-f])[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}(?![0-9A-Fa-f])"
)
INLINE_LINK = re.compile(r"\]\(\s*<?([^)\s>]+)")
REFERENCE_LINK = re.compile(r"^ {0,3}\[[^\]]+\]:\s*<?([^\s>]+)")
URL = re.compile(r"https?://[^\s)>\]]+")
REPOSITORY_PRIVATE_URL = re.compile(r"github\.com/[^/\s]+/[^/\s]+/(?:blob|tree|raw)/[^/\s]+/(private(?:/[^\s?#]*)?)")
SCHEME = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*:")
STATIC_LINE = re.compile(r" {0,3}(?:[-*+] +|\d+[.)] +)?(?:\*\*|__)?(?:Branch|Status|Updated)(?:\*\*|__)?\s*:")
DATED_LINE = re.compile(r" {0,3}Updated\s+\d{4}-\d{2}-\d{2}")
BACKTICKED_SHA = re.compile(r"`(?=[0-9a-f]*[a-f])(?=[0-9a-f]*[0-9])[0-9a-f]{7,40}`")
FENCE = re.compile(r" {0,3}(```|~~~)")


@dataclass(frozen=True)
class Document:
    """A file's repository-relative path and its bytes."""

    path: str
    data: bytes

    @property
    def lines(self) -> list[str]:
        return self.data.decode("utf-8", errors="replace").splitlines()


@dataclass(frozen=True)
class Finding:
    path: str
    line: int
    rule: str
    message: str

    def __str__(self) -> str:
        location = shown(self.path) + (f":{self.line}" if self.line else "")
        return f"{location}: {self.rule} {self.message}"


def shown(path: str) -> str:
    """A path safe to print: a file named after the private application does not spell it in logs."""
    return PRIVATE_SUBSTRING.sub("***", path)


def parse_header(lines: list[str]) -> dict[str, list[tuple[str, int]]]:
    """Header fields before the first `## ` section: key -> [(value, line number), ...]."""
    found: dict[str, list[tuple[str, int]]] = {}
    for number, line in enumerate(lines, 1):
        if line.startswith("## "):
            break
        if match := HEADER.fullmatch(line):
            found.setdefault(match[1], []).append((match[2], number))
    return found


def header_value(lines: list[str], key: str) -> str | None:
    values = parse_header(lines).get(key)
    return values[0][0] if values else None


def valid_date(value: str) -> bool:
    if not DATE.fullmatch(value):
        return False
    try:
        dt.date.fromisoformat(value)
    except ValueError:
        return False
    return True


def parse_areas(value: str) -> list[str] | None:
    """Comma-separated lowercase area slugs (`kv-store, storage`), or None if empty or malformed."""
    parts = [part.strip() for part in value.split(",")]
    if not parts or any(not AREA_SLUG.fullmatch(part) for part in parts):
        return None
    return parts


def _valid_actions_check(rest: str) -> bool:
    tokens = rest.split()
    if len(tokens) < 2 or not WORKFLOW_FILE.fullmatch(tokens[0]):
        return False
    options: dict[str, str] = {}
    for token in tokens[1:]:
        match = CHECK_KEY_VALUE.fullmatch(token)
        if not match or match[1] not in {"since", "branch", "event", "min"} or match[1] in options:
            return False
        options[match[1]] = match[2]
    if "since" not in options or not valid_date(options["since"]):
        return False
    return "min" not in options or (options["min"].isdigit() and int(options["min"]) >= 1)


def _valid_healthz_check(rest: str) -> bool:
    tokens = rest.split()
    if not tokens or len(tokens) > 2:
        return False
    parsed = urllib.parse.urlparse(tokens[0])
    if parsed.scheme != "https" or not parsed.netloc or not parsed.path.startswith("/"):
        return False
    return len(tokens) != 2 or (tokens[1].startswith("expect=") and len(tokens[1]) > len("expect="))


def _valid_file_absent_check(rest: str) -> bool:
    path = rest.strip()
    if not path or " " in path or path.startswith("/"):
        return False
    parts = path.split("/")
    return not any(part in ("", ".", "..") for part in parts)


def valid_check(value: str) -> bool:
    """Structured follow-up completion check: `actions:`, `healthz:`, `file-absent:`, `agent:` or `owner:`."""
    kind, sep, rest = value.partition(":")
    if not sep:
        return False
    body = rest.strip()
    if kind in PEOPLE:
        return bool(body)
    if kind == "actions":
        return _valid_actions_check(body)
    if kind == "healthz":
        return _valid_healthz_check(body)
    if kind == "file-absent":
        return _valid_file_absent_check(body)
    return False


def link_targets(line: str) -> list[str]:
    targets = INLINE_LINK.findall(line)
    if match := REFERENCE_LINK.match(line):
        targets.append(match[1])
    return targets


def private_link(document_path: str, target: str) -> bool:
    """Whether a Markdown link target or URL reaches into private/ other than private/HANDOFF.md.

    A relative target counts when it lands in private/ either from the file's directory or read from the
    repository root, so a mis-relative link into private/ is caught too."""
    if match := REPOSITORY_PRIVATE_URL.search(target):
        candidates = [match[1]]
    elif SCHEME.match(target) or target.startswith("#"):
        return False
    else:
        path = urllib.parse.unquote(re.split(r"[#?]", target, maxsplit=1)[0])
        if not path:
            return False
        relative = path if path.startswith("/") else posixpath.join(posixpath.dirname(document_path), path)
        candidates = [relative, path]
    for candidate in candidates:
        parts = posixpath.normpath(candidate.lstrip("/")).split("/")
        while parts and parts[0] == "..":
            parts.pop(0)
        resolved = "/".join(parts).rstrip("/")
        if (resolved == "private" or resolved.startswith("private/")) and resolved != ALLOWED_PRIVATE_LINK:
            return True
    return False


def privacy(document: Document, *, profile: str = "public") -> list[Finding]:
    """R8. The private profile keeps only the file name, email and run-link rules: the private submodule's own files may
    name the private application and hold its identifiers."""
    public = profile == "public"
    findings = []

    def add(number: int, message: str) -> None:
        findings.append(Finding(document.path, number, "R8", message))

    if PRIVATE_NAME.search(document.path):
        add(0, "file name names the private application; use a generic name")
    for number, line in enumerate(document.lines, 1):
        if public and PRIVATE_NAME.search(line):
            add(number, "names the private application; say 'the private application'")
        for match in EMAIL.finditer(line):
            domain = match[1].lower()
            if not any(domain == allowed or domain.endswith("." + allowed) for allowed in ALLOWED_EMAIL_DOMAINS):
                add(number, "has an email address outside example.org/example.com")
                break
        if public and HEX32.search(line):
            add(number, "has a 32-hex identifier (account, zone or dataset IDs stay private)")
        targets = link_targets(line) + URL.findall(line)
        if public and any(private_link(document.path, target) for target in targets):
            add(number, f"links into private/; only {ALLOWED_PRIVATE_LINK} may be linked")
        if RUN_LINK.search(line):
            add(number, "links an Actions run; handoff files keep no run-ID ledger")
        if public and UUID.search(line):
            add(number, "has a UUID-like version identifier; handoff files keep no Worker version ledger")
    return findings


def root_rules(document: Document) -> list[Finding]:
    findings = []
    size = len(document.data)
    if size > ROOT_MAX_BYTES:
        findings.append(
            Finding(document.path, 0, "R1", f"is {size} bytes; the static root is at most {ROOT_MAX_BYTES}")
        )
    fenced = False
    for number, line in enumerate(document.lines, 1):
        if FENCE.match(line):
            fenced = not fenced
            continue
        if fenced:
            continue
        if STATIC_LINE.match(line) or DATED_LINE.match(line):
            findings.append(
                Finding(document.path, number, "R2", "is a Branch/Status/Updated line; it belongs in handoff/<slug>.md")
            )
        if BACKTICKED_SHA.search(line):
            findings.append(
                Finding(document.path, number, "R2", "has a backticked commit SHA; release records stay in Actions")
            )
    return findings


def header_rules(document: Document) -> list[Finding]:
    header = parse_header(document.lines)
    findings = []

    def add(number: int, message: str) -> None:
        findings.append(Finding(document.path, number, "R5", message))

    for key, expected in OLD_LINES.items():
        for value, number in header.get(key, [])[:1]:
            if value != expected:
                add(
                    number,
                    "is a note about a branch; a pull request's description is its record. Delete the note, or keep "
                    "only what stays open after the merge",
                )
                return findings
    values: dict[str, tuple[str, int]] = {}
    for key in HEADER_KEYS:
        entries = header.get(key, [])
        if len(entries) > 1:
            add(entries[1][1], f"repeats `{key}:`; a note has one")
        if entries:
            values[key] = entries[0]
        elif key in REQUIRED:
            add(0, f"needs a `{key}:` line before its first section")
    if "Updated" in values and not valid_date(values["Updated"][0]):
        add(values["Updated"][1], "needs `Updated:` to be a date, YYYY-MM-DD")
    if "Area" in values and parse_areas(values["Area"][0]) is None:
        add(values["Area"][1], "needs `Area:` to be comma-separated lowercase slugs (e.g. `kv-store, storage`)")
    if "Check" in values and not valid_check(values["Check"][0]):
        add(
            values["Check"][1],
            "needs `Check:` to start with `actions: <workflow> since=YYYY-MM-DD`, `healthz: https://...`, "
            "`file-absent: <path>`, `agent: <what to look at>` or `owner: <step>`",
        )
    return findings


def check(
    root: Document | None,
    handoffs: list[Document],
    *,
    handoff_entries: Sequence[str] = (),
    profile: str = "public",
) -> list[Finding]:
    """All findings. `handoff_entries` are other names found in handoff/; `profile` is "public" for this repository
    and "private" for the private submodule's own files."""
    if profile not in PROFILES:
        raise ValueError("unknown profile")
    findings: list[Finding] = []
    if root is None:
        findings.append(Finding(ROOT_NAME, 0, "R0", "is missing"))
    else:
        findings += root_rules(root)
        findings += privacy(root, profile=profile)

    for entry in handoff_entries:
        findings.append(
            Finding(entry, 0, "R3", f"is not allowed; {HANDOFF_DIR}/ holds only BUILD.bazel and <slug>.md files")
        )
    for document in handoffs:
        name = posixpath.basename(document.path)
        if document.path == HANDOFF_BUILD:
            continue
        if posixpath.dirname(document.path) != HANDOFF_DIR or not name.endswith(".md"):
            # A stray or nested file: refused, but still scanned so a private value in it is reported too.
            findings.append(
                Finding(
                    document.path,
                    0,
                    "R3",
                    f"is not allowed; {HANDOFF_DIR}/ holds only BUILD.bazel and <slug>.md files",
                )
            )
            findings += privacy(document, profile=profile)
            continue
        if not HANDOFF_NAME.fullmatch(name) or len(name) > MAX_NAME:
            findings.append(
                Finding(
                    document.path,
                    0,
                    "R3",
                    f"needs a slug name: lowercase words and digits joined by at most five hyphens, "
                    f"at most {MAX_NAME} characters with .md",
                )
            )
        size = len(document.data)
        if size > HANDOFF_MAX_BYTES:
            findings.append(Finding(document.path, 0, "R4", f"is {size} bytes; a note is at most {HANDOFF_MAX_BYTES}"))
        findings += header_rules(document)
        findings += privacy(document, profile=profile)
    return findings


def read(path: Path, display: str | None = None) -> Document:
    """A file and the repository-relative path it is reported and classified by."""
    if display is None:
        display = path.as_posix()
        if path.is_absolute():
            with contextlib.suppress(ValueError):
                display = path.relative_to(Path.cwd()).as_posix()
    return Document(display, path.read_bytes())


def tree_files(repo: Path, directory: str) -> tuple[list[Document], list[str]]:
    """Every file under `directory`, nested ones included, and the entries that are not regular files.

    Bazel's filegroups glob the same directories with `**`, so //handoff:check sees the same files."""
    documents, entries = [], []
    top = repo / directory
    if top.is_dir():
        for entry in sorted(top.rglob("*")):
            display = f"{directory}/{entry.relative_to(top).as_posix()}"
            if entry.is_dir() and not entry.is_symlink():
                continue
            if entry.is_file() and not entry.is_symlink():
                documents.append(read(entry, display))
            else:
                entries.append(display)
    return documents, entries


def from_repo(repo: Path) -> tuple[Document | None, list[Document], list[str]]:
    """The working tree's root, notes and directory entries that are not regular files."""
    root_path = repo / ROOT_NAME
    root = read(root_path, ROOT_NAME) if root_path.is_file() else None
    handoffs, handoff_entries = tree_files(repo, HANDOFF_DIR)
    handoffs = [document for document in handoffs if document.path != HANDOFF_BUILD]
    return root, handoffs, handoff_entries


def report(findings: list[Finding], files: int, out: TextIO | None = None) -> int:
    out = out or sys.stdout
    for finding in findings:
        print(f"error: {finding}", file=out)
    print(f"handoff check: {files} files, {len(findings)} errors", file=out)
    return 1 if findings else 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--repo", type=Path, help="check the working tree of this repository")
    parser.add_argument("--root-file", type=Path, help="the root HANDOFF.md")
    parser.add_argument(
        "--handoff", type=Path, nargs="*", default=[], help="every file under handoff/ (R3 refuses all but <slug>.md)"
    )
    parser.add_argument(
        "--profile",
        choices=PROFILES,
        default="public",
        help="public for this repository; private for the private submodule's own files (see R8)",
    )
    arguments = parser.parse_args(argv)
    if arguments.repo:
        if arguments.root_file or arguments.handoff:
            parser.error("--repo reads the working tree; do not pass files as well")
        root, handoffs, handoff_entries = from_repo(arguments.repo)
    else:
        if not arguments.root_file:
            parser.error("pass --repo or --root-file")
        # Every path is classified and reported relative to the root file's directory, so Bazel's ../<repository>/
        # runfiles paths for an external repository's files read as handoff/... too.
        base = arguments.root_file.parent

        def display(path: Path) -> str:
            return posixpath.relpath(path.as_posix(), base.as_posix() or ".")

        root = read(arguments.root_file, ROOT_NAME)
        # An empty Bazel glob can expand to one empty argument. check() classifies each path, so a stray or
        # nested file Bazel's `**` glob passes in is refused (R3) and still scanned for privacy (R8).
        handoffs = [read(path, display(path)) for path in arguments.handoff if str(path) not in ("", ".")]
        handoffs = [document for document in handoffs if document.path != HANDOFF_BUILD]
        handoff_entries = []
    findings = check(root, handoffs, handoff_entries=handoff_entries, profile=arguments.profile)
    return report(findings, (root is not None) + len(handoffs))


if __name__ == "__main__":
    raise SystemExit(main())
