"""Trim Bazel's repository cache to what one CI run used before main saves it to the Actions cache.

`start` runs right after the restore: it drops the extracted repository copies (Bazel's repository contents cache
under `contents/`), so every repository the run needs is read from its downloaded archive, and it stamps the
start. Bazel refreshes an archive's modification time each time it reads it from the cache. `prune` runs before the
save and removes every archive the run did not read: older dependency versions, which a prefix restore carries
forward, stop accumulating. Main's planning job analyzes the whole graph at its base and head, so what it read is
what any check needs; a later job that wants a removed archive downloads it again against its recorded hash.

`go-tools` runs between the two when main's own entry of the Go repository tools is missing. Gazelle compiles them in
a repository rule, so no action cache holds them and every job that reaches a Go module waits 20 to 40 s for them.
It removes every other extracted copy, for a save of `contents/` under a separate key: the repository entry stays
archives only, since release jobs restore it and accept nothing that is not checked against a recorded hash.
"""

from __future__ import annotations

import argparse
import shutil
import sys
from pathlib import Path

CONTENTS = "contents"
ARCHIVES = "content_addressable"
# A copy is contents/<digest>/<id>/ with what it was made from beside it, in <id>.recorded_inputs.
RECORD = ".recorded_inputs"
GO_TOOLS = ("bin/gazelle", "bin/fetch_repo")
MIB = 1024 * 1024


def start(cache: Path, stamp: Path) -> None:
    shutil.rmtree(cache / CONTENTS, ignore_errors=True)
    stamp.parent.mkdir(parents=True, exist_ok=True)
    stamp.write_bytes(b"")


def entries(cache: Path) -> list[Path]:
    """Each archive is `content_addressable/<algorithm>/<digest>/file`, with `id-*` aliases beside it."""
    root = cache / ARCHIVES
    if not root.is_dir():
        return []
    return sorted(entry for algorithm in root.iterdir() if algorithm.is_dir() for entry in algorithm.iterdir())


def size(entry: Path) -> int:
    return sum(path.stat().st_size for path in entry.rglob("*") if path.is_file())


def prune(cache: Path, stamp: Path) -> tuple[int, int, int, int]:
    """Remove archives older than the stamp; returns kept, removed, kept bytes and removed bytes. Nothing is
    removed when the run read no archive at all: that means the stamp or Bazel's refresh did not work."""
    since = stamp.stat().st_mtime
    used: list[Path] = []
    unused: list[Path] = []
    for entry in entries(cache):
        archive = entry / "file"
        (used if archive.is_file() and archive.stat().st_mtime >= since else unused).append(entry)
    kept_bytes = sum(size(entry) for entry in used)
    removed_bytes = sum(size(entry) for entry in unused)
    if not used:
        return 0, 0, 0, 0
    for entry in unused:
        shutil.rmtree(entry)
    shutil.rmtree(cache / CONTENTS, ignore_errors=True)
    return len(used), len(unused), kept_bytes, removed_bytes


def keep_go_tools(cache: Path) -> int:
    """Remove every extracted copy except the compiled Go repository tools; returns how many copies stay."""
    contents = cache / CONTENTS
    kept = 0
    for digest in sorted(contents.iterdir()) if contents.is_dir() else ():
        copies = [
            record.with_name(record.name.removesuffix(RECORD))
            for record in digest.glob("*" + RECORD)
            if all((record.with_name(record.name.removesuffix(RECORD)) / tool).is_file() for tool in GO_TOOLS)
        ]
        kept += len(copies)
        if copies:
            continue
        if digest.is_dir():
            shutil.rmtree(digest)
        else:
            digest.unlink()
    return kept


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("start", "go-tools", "prune"):
        command = commands.add_parser(name)
        command.add_argument("--cache", type=Path, required=True)
        if name == "go-tools":
            command.add_argument("--github-output", type=Path, required=True)
        else:
            command.add_argument("--stamp", type=Path, required=True)
    args = parser.parse_args(argv)
    if args.command == "go-tools":
        kept = keep_go_tools(args.cache)
        with args.github_output.open("a", encoding="utf-8") as output:
            output.write(f"found={str(kept > 0).lower()}\n")
        print(f"REPOSITORY_CACHE_GO_TOOLS kept={kept}")
        return 0
    if args.command == "start":
        start(args.cache, args.stamp)
        print("REPOSITORY_CACHE_START: extracted copies dropped")
        return 0
    if not args.stamp.is_file():
        print("::warning::REPOSITORY_CACHE_PRUNE_SKIPPED: the run's start stamp is missing")
        return 0
    kept, removed, kept_bytes, removed_bytes = prune(args.cache, args.stamp)
    if not kept:
        print("::warning::REPOSITORY_CACHE_PRUNE_SKIPPED: the run read no archive, so nothing was removed")
        return 0
    print(
        f"REPOSITORY_CACHE_PRUNE kept={kept} kept_mib={kept_bytes // MIB} "
        f"removed={removed} removed_mib={removed_bytes // MIB}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
