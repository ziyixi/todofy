#!/usr/bin/env python3
"""Keep a private application's features out of the public repository's branch names and titles (rule PUBLIC-NAMES).

A branch name, a pull request title and a squash commit's title are public as soon as they exist and stay so. The
words that would name a private application or say what it does are listed in the private repository only
(`ci/public-names.json`, and the application names in `ci/handoff-deny.json`), so this reads them from the pinned
private checkout and never prints one in CI.

    python3 tools/bazel/ci/public_names.py branch --branch <name> --base <merge base with main> [--titles <file>]
    python3 tools/bazel/ci/public_names.py main --since <revision>

`branch` judges the branch's name and the titles in the file, one per line; the Private Bazel plan job runs it on every
branch push with the titles of the branch's open pull requests. An application's name fails always. A feature word
fails only when the branch moves the `private` gitlink since the base (or has no base): elsewhere the same word means
something public. Renovate's branches pass, and the list excuses the names of branches older than the rule. It prints
`PUBLIC_NAMES_OK names=<n> pin=<moved|same>`, or `::error::PUBLIC_NAMES_PRIVATE_WORD where=<branch|title>` for each
finding and exits 1.

`main` judges the titles that landed on `main` after the revision, for the weekly rules audit: it prints the commits
found and `PUBLIC_NAMES_MAIN commits=<n> findings=<n>`, and exits 1 on findings.

Outside Actions, `--show` adds the word that was found: run `branch` before the first push. Anything else that goes
wrong prints only `::error::PUBLIC_NAMES_FAILED` and exits 2, since its details could hold a listed word.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).absolute().parents[3]
WORDS = "private/ci/public-names.json"
NAMES = "private/ci/handoff-deny.json"
VERSION = 1
SHA = re.compile(r"[0-9a-f]{40}")
CAMEL = re.compile(r"(?<=[a-z0-9])(?=[A-Z])")
HELP = (
    "rule PUBLIC-NAMES (tools/rules/rules.toml): say it in generic words, such as 'Update the private component pin'. "
    "Run this command with --show in a checkout to see the word."
)


class Failure(Exception):
    """Any problem that ends the run with the fixed code."""


@dataclass(frozen=True)
class Lists:
    names: dict[str, re.Pattern[str]]
    words: dict[str, re.Pattern[str]]
    # Branches from before the rule, which finish under their own name.
    branches: frozenset[str]


def pattern(term: str) -> re.Pattern[str]:
    """The term as a whole word or its plural, ignoring case, its parts joined by a space, `-`, `_` or nothing."""
    parts = [re.escape(part) for part in re.split(r"[\s_-]+", term) if part]
    if not parts:
        raise Failure("empty term")
    return re.compile(rf"(?<![A-Za-z0-9]){r'[\s_-]?'.join(parts)}s?(?![A-Za-z0-9])", re.IGNORECASE)


def strings(data: object, key: str) -> list[str]:
    value = data.get(key) if isinstance(data, dict) else None
    if not isinstance(value, list) or not value or not all(isinstance(item, str) and item.strip() for item in value):
        raise Failure(key)
    return value


def load(root: Path) -> Lists:
    words = json.loads((root / WORDS).read_text(encoding="utf-8"))
    names = json.loads((root / NAMES).read_text(encoding="utf-8"))
    if not isinstance(words, dict) or set(words) != {"version", "words", "branches"} or words["version"] != VERSION:
        raise Failure("shape")
    branches = words["branches"]
    if not isinstance(branches, list) or not all(isinstance(branch, str) for branch in branches):
        raise Failure("branches")
    return Lists(
        names={name: pattern(name) for name in strings(names, "names")},
        words={word: pattern(word) for word in strings(words, "words")},
        branches=frozenset(branches),
    )


def found(text: str, lists: Lists, moved: bool) -> str | None:
    """The first listed term in the text: an application's name, or with `moved` a feature word too."""
    spaced = CAMEL.sub(" ", text)
    terms = {**lists.names, **(lists.words if moved else {})}
    return next((term for term, regex in terms.items() if regex.search(text) or regex.search(spaced)), None)


def git(root: Path, *args: str) -> str:
    result = subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True, check=False)
    if result.returncode != 0:
        raise Failure("git")
    return result.stdout


def gitlink(root: Path, revision: str) -> str:
    """The private commit the revision pins, or nothing."""
    entry = git(root, "ls-tree", revision, "private").split()
    return entry[2] if len(entry) == 4 and entry[1] == "commit" else ""


def finding(where: str, term: str, show: bool) -> str:
    return f"::error::PUBLIC_NAMES_PRIVATE_WORD where={where}" + (f" word={term}" if show else "")


def judge_branch(root: Path, branch: str, base: str, titles: list[str], show: bool) -> tuple[list[str], int]:
    if not branch or (base and not SHA.fullmatch(base)):
        raise Failure("input")
    lists = load(root)
    moved = not base or gitlink(root, base) != gitlink(root, "HEAD")
    texts = [("title", title) for title in titles if title.strip()]
    if branch not in lists.branches:
        texts.insert(0, ("branch", branch))
    if branch.startswith("renovate/"):
        texts = []
    findings = [finding(where, term, show) for where, text in texts if (term := found(text, lists, moved)) is not None]
    if findings:
        return [*findings, HELP], 1
    return [f"PUBLIC_NAMES_OK names={len(texts)} pin={'moved' if moved else 'same'}"], 0


def judge_main(root: Path, since: str, show: bool) -> tuple[list[str], int]:
    lists = load(root)
    log = git(root, "log", "--first-parent", "--format=%H%x09%s", "--end-of-options", f"{since}..origin/main")
    commits = [line.split("\t", 1) for line in log.splitlines()]
    findings = []
    for commit, title in commits:
        term = found(title, lists, gitlink(root, f"{commit}^") != gitlink(root, commit))
        if term is not None:
            findings.append(f"{commit[:12]}" + (f" word={term}" if show else ""))
    return [*findings, f"PUBLIC_NAMES_MAIN commits={len(commits)} findings={len(findings)}"], 1 if findings else 0


def run(argv: list[str] | None, root: Path, environment: Mapping[str, str]) -> tuple[list[str], int]:
    parser = argparse.ArgumentParser(description="Keep private features out of public branch names and titles.")
    commands = parser.add_subparsers(dest="command", required=True)
    branch = commands.add_parser("branch")
    branch.add_argument("--branch", required=True)
    branch.add_argument("--base", required=True)
    branch.add_argument("--titles", type=Path)
    main_titles = commands.add_parser("main")
    main_titles.add_argument("--since", required=True)
    for command in (branch, main_titles):
        command.add_argument("--show", action="store_true")
    arguments = parser.parse_args(argv)
    if arguments.show and environment.get("GITHUB_ACTIONS"):
        raise Failure("show")
    if arguments.command == "main":
        return judge_main(root, arguments.since, arguments.show)
    titles = arguments.titles.read_text(encoding="utf-8").splitlines() if arguments.titles else []
    return judge_branch(root, arguments.branch, arguments.base, titles, arguments.show)


def main(argv: list[str] | None = None, *, root: Path = ROOT, environment: Mapping[str, str] | None = None) -> int:
    # Nothing is printed before the whole answer is known, so a failure prints the fixed code alone.
    try:
        lines, code = run(argv, root, os.environ if environment is None else environment)
    except Exception:  # noqa: BLE001 - any detail could hold a listed word.
        lines, code = ["::error::PUBLIC_NAMES_FAILED"], 2
    print("\n".join(lines))
    return code


if __name__ == "__main__":
    sys.exit(main())
