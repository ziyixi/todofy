"""The git half of the handoff rule: handoff files describe live, unmerged branches.

CI's Changes job runs this on branch pushes only, never on main or a dispatch, so it cannot block a deploy:

    python3 tools/handoff/merged.py --base "$BASE" --branch "$BRANCH"

- A handoff/<slug>.md whose Branch is neither this branch nor `none` fails when <remote>/<Branch> is gone
  (merged and deleted) or is an ancestor of <remote>/main (merged): archive it to docs/history/handoff/.
- A handoff file this branch changed since BASE must name this branch or `none`, so a branch never edits a live
  branch's file. Deleting or archiving any file is allowed. An empty BASE (no comparison base) skips this rule.
- An `Updated:` date older than STALE_DAYS is a warning only.

To see the handoff files on every remote branch without checking them out:

    python3 tools/handoff/merged.py --list

Standard library and the git CLI only; the format and privacy rules are handoff_check.py's (//handoff:check).
"""

from __future__ import annotations

import argparse
import datetime as dt
import os
import posixpath
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

from handoff_check import HANDOFF_DIR, HANDOFF_NAME, NONE, parse_header, shown, valid_date

STALE_DAYS = 14
ARCHIVE_HINT = "archive it as docs/history/handoff/<YYYY-MM-DD>-<slug>.md in this branch"


class GitError(RuntimeError):
    pass


def _escape_data(text: str) -> str:
    return text.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")


def _escape_property(text: str) -> str:
    return _escape_data(text).replace(":", "%3A").replace(",", "%2C")


@dataclass(frozen=True)
class Message:
    path: str
    line: int
    text: str

    def annotation(self, level: str) -> str:
        """The message as printed. File names and branch names come from the pushed branch, and this runs before
        //handoff:check, so both are masked like handoff_check.py's findings: the public Actions log never spells
        the private application, and a crafted name cannot start another workflow command."""
        path, text = shown(self.path), shown(self.text)
        if os.environ.get("GITHUB_ACTIONS") == "true":
            where = f"file={_escape_property(path)}" + (f",line={self.line}" if self.line else "")
            return f"::{level} {where}::{_escape_data(text)}"
        location = path + (f":{self.line}" if self.line else "")
        return f"{level}: {location}: {text}"


def git(repo: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(
        ["git", "-C", str(repo), *args], capture_output=True, text=True, check=False
    )
    if check and result.returncode != 0:
        raise GitError(f"git {' '.join(args[:2])} failed: {result.stderr.strip()}")
    return result


def commit_exists(repo: Path, revision: str) -> bool:
    return git(repo, "rev-parse", "--verify", "--quiet", revision + "^{commit}", check=False).returncode == 0


def is_ancestor(repo: Path, ancestor: str, descendant: str) -> bool:
    result = git(repo, "merge-base", "--is-ancestor", ancestor, descendant, check=False)
    if result.returncode not in (0, 1):
        raise GitError(f"git merge-base --is-ancestor failed: {result.stderr.strip()}")
    return result.returncode == 0


def header(text: str) -> dict[str, tuple[str, int]]:
    return {key: values[0] for key, values in parse_header(text.splitlines()).items()}


def working_files(repo: Path) -> dict[str, str]:
    directory = repo / HANDOFF_DIR
    if not directory.is_dir():
        return {}
    return {
        f"{HANDOFF_DIR}/{path.name}": path.read_text(encoding="utf-8", errors="replace")
        for path in sorted(directory.glob("*.md"))
        if path.is_file()
    }


def file_at(repo: Path, revision: str, path: str) -> str | None:
    result = git(repo, "show", f"{revision}:{path}", check=False)
    return result.stdout if result.returncode == 0 else None


def changed_since(repo: Path, base: str) -> list[tuple[str, str]]:
    """(status letter, path) of handoff/*.md files changed between BASE and HEAD."""
    output = git(repo, "diff", "--name-status", "--no-renames", f"{base}...HEAD", "--", HANDOFF_DIR).stdout
    changes = []
    for line in output.splitlines():
        status, _, path = line.partition("\t")
        if posixpath.dirname(path) == HANDOFF_DIR and path.endswith(".md"):
            changes.append((status[:1], path))
    return changes


class Branches:
    """Remote branch state, looked up once per name."""

    def __init__(self, repo: Path, remote: str, main: str):
        self.repo, self.remote = repo, remote
        self.main = f"refs/remotes/{remote}/{main}"
        self.has_main = commit_exists(repo, self.main)
        self._state: dict[str, str] = {}

    def state(self, branch: str) -> str:
        """'gone', 'merged' or 'live'."""
        if branch not in self._state:
            ref = f"refs/remotes/{self.remote}/{branch}"
            if not commit_exists(self.repo, ref):
                self._state[branch] = "gone"
            elif self.has_main and is_ancestor(self.repo, ref, self.main):
                self._state[branch] = "merged"
            else:
                self._state[branch] = "live"
        return self._state[branch]


def check(
    repo: Path,
    *,
    branch: str,
    base: str,
    remote: str = "origin",
    main: str = "main",
    today: dt.date,
) -> tuple[list[Message], list[Message]]:
    """(errors, warnings) for the working tree's handoff files as seen from `branch`."""
    branch = branch.removeprefix("refs/heads/")
    errors: list[Message] = []
    warnings: list[Message] = []
    branches = Branches(repo, remote, main)
    if not branches.has_main:
        warnings.append(
            Message(f"{remote}/{main}", 0, "is not fetched, so merged branches are found only when deleted")
        )
    own = {branch, NONE}
    files = working_files(repo)
    for path, text in files.items():
        fields = header(text)
        named = fields.get("Branch")
        if named and named[0] not in own:
            state = branches.state(named[0])
            if state == "gone":
                errors.append(
                    Message(path, named[1], f"names branch {named[0]}, which is gone from {remote}; {ARCHIVE_HINT}")
                )
            elif state == "merged":
                errors.append(
                    Message(
                        path,
                        named[1],
                        f"names branch {named[0]}, which is already merged into {remote}/{main}; {ARCHIVE_HINT}",
                    )
                )
        updated = fields.get("Updated")
        if updated and valid_date(updated[0]):
            age = (today - dt.date.fromisoformat(updated[0])).days
            if age > STALE_DAYS:
                warnings.append(
                    Message(path, updated[1], f"was last updated {age} days ago; refresh it or archive it")
                )

    if base:
        if not commit_exists(repo, base):
            errors.append(Message("BASE", 0, "is not a commit in this clone; cannot compare handoff edits"))
            return errors, warnings
        for status, path in changed_since(repo, base):
            if status == "D" or path not in files:
                continue  # Deleting or archiving any handoff file is allowed.
            named = header(files[path]).get("Branch")
            if named and named[0] not in own:
                errors.append(
                    Message(
                        path,
                        named[1],
                        f"changed on {branch} but names branch {named[0]}; edit only this branch's file "
                        "or a `Branch: none` follow-up",
                    )
                )
                continue
            before = file_at(repo, base, path)
            previous = header(before).get("Branch") if before is not None else None
            if previous and previous[0] not in own and branches.state(previous[0]) == "live":
                errors.append(
                    Message(path, 0, f"belongs to the live branch {previous[0]}; leave it to that branch")
                )
    return errors, warnings


def remote_files(repo: Path, remote: str, main: str) -> list[tuple[str, str, dict[str, tuple[str, int]]]]:
    """(ref, path, header) of handoff files on every <remote>/* branch; branches show only files main lacks."""
    refs = [
        ref
        for ref in git(repo, "for-each-ref", "--format=%(refname:short)", f"refs/remotes/{remote}/").stdout.split()
        if ref not in {remote, f"{remote}/HEAD"}
    ]
    main_ref = f"{remote}/{main}"
    refs.sort(key=lambda ref: (ref != main_ref, ref))

    def blobs(ref: str) -> dict[str, str]:
        listing = git(repo, "ls-tree", ref, "--", f"{HANDOFF_DIR}/", check=False).stdout
        found = {}
        for line in listing.splitlines():
            meta, _, path = line.partition("\t")
            parts = meta.split()
            if len(parts) == 3 and parts[1] == "blob" and HANDOFF_NAME.fullmatch(posixpath.basename(path)):
                found[path] = parts[2]
        return found

    on_main = blobs(main_ref) if main_ref in refs else {}
    listed = []
    for ref in refs:
        for path, blob in sorted(blobs(ref).items()):
            if ref != main_ref and on_main.get(path) == blob:
                continue
            text = git(repo, "cat-file", "blob", blob).stdout
            listed.append((ref, path, header(text)))
    return listed


def list_files(repo: Path, remote: str, main: str, out=None) -> int:
    out = out or sys.stdout
    listed = remote_files(repo, remote, main)
    if not listed:
        print(f"No handoff files on {remote}/* branches.", file=out)
        return 0
    print("ref\tfile\tBranch\tStatus\tUpdated", file=out)
    for ref, path, fields in listed:
        values = [fields.get(key, ("?", 0))[0] for key in ("Branch", "Status", "Updated")]
        print("\t".join(shown(value) for value in [ref, path, *values]), file=out)
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--repo", type=Path, default=Path("."), help="the repository (default: .)")
    parser.add_argument("--remote", default="origin")
    parser.add_argument("--main", default="main", help="the default branch on the remote")
    parser.add_argument("--branch", default="", help="the branch being checked (github.ref_name)")
    parser.add_argument("--base", default="", help="the comparison base; empty skips the edit rule")
    parser.add_argument("--today", default="", help="YYYY-MM-DD; defaults to today in UTC")
    parser.add_argument("--list", action="store_true", help="list handoff files on every remote branch")
    arguments = parser.parse_args(argv)
    try:
        if arguments.list:
            return list_files(arguments.repo, arguments.remote, arguments.main)
        if not arguments.branch:
            parser.error("--branch is required unless --list")
        today = (
            dt.date.fromisoformat(arguments.today)
            if arguments.today
            else dt.datetime.now(dt.timezone.utc).date()
        )
        errors, warnings = check(
            arguments.repo,
            branch=arguments.branch,
            base=arguments.base.strip(),
            remote=arguments.remote,
            main=arguments.main,
            today=today,
        )
    except GitError as error:
        print(f"error: {shown(str(error))}", file=sys.stderr)
        return 1
    for message in warnings:
        print(message.annotation("warning"))
    for message in errors:
        print(message.annotation("error"))
    print(f"handoff branches: {len(errors)} errors, {len(warnings)} warnings")
    return 1 if errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
