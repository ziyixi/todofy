"""Checks tasks/parity/features.toml against both clients' code (tasks/AGENTS.md "Web and Mac stay in step").

This is rule TASKS-PARITY of tools/rules/rules.toml.

Every feature's clients carry a `feature: <id>` comment and call each of its rpcs; a one-sided feature says why; a todo
is listed in todo_baseline.json, which only shrinks; every TasksUiService and MailService method belongs to a feature
or to [unused]. Run from the repository root (Bazel runs it as //tasks/parity:check_features_test):

    python3 tasks/parity/check_features.py [--write-baseline]

--write-baseline drops the todos that are done from the list; it never adds one (a new todo still fails).
"""

import argparse
import json
import re
import sys
import tomllib
from collections.abc import Iterable
from pathlib import Path
from typing import cast

CLIENTS = ("web", "mac")
SOURCES: dict[str, list[tuple[str, tuple[str, ...]]]] = {
    "web": [("tasks/web/src", (".ts", ".tsx", ".css")), ("packages/planning-ui/src", (".ts", ".tsx", ".css"))],
    "mac": [("tasks/mac/Sources", (".swift",))],
}
PROTOS = ("proto/tasks/ui/v1/tasks_ui_service.proto", "proto/todofy/mail/v1/mail_service.proto")
MANIFEST = "tasks/parity/features.toml"
BASELINE = "tasks/parity/todo_baseline.json"
MARKER = re.compile(r"feature: ([a-z0-9][a-z0-9.-]*)")
FEATURE_ID = re.compile(r"^[a-z0-9]+(?:[.-][a-z0-9]+)*$")
RPC = re.compile(r"^\s*rpc (\w+)\(", re.MULTILINE)
KEYS = {"id", "title", "rpcs", "only", "todo", "why"}


def client_files(root: Path, client: str) -> list[Path]:
    files: list[Path] = []
    for directory, suffixes in SOURCES[client]:
        files += [
            path
            for path in sorted((root / directory).rglob("*"))
            if path.suffix in suffixes
            and path.is_file()
            and ".test." not in path.name
            and "test" not in path.relative_to(root).parts
        ]
    return files


def scan(files: Iterable[Path]) -> tuple[dict[str, list[str]], str]:
    """Each marker's files, and all the code as one text for the method calls."""
    markers: dict[str, list[str]] = {}
    texts = []
    for path in files:
        text = path.read_text(encoding="utf-8")
        texts.append(text)
        for found in MARKER.findall(text):
            markers.setdefault(found, []).append(str(path))
    return markers, "\n".join(texts)


def calls(code: str, rpc: str) -> bool:
    """Whether the code calls the method by its generated client name (`.listTasks(` in both languages)."""
    return re.search(r"\." + rpc[0].lower() + rpc[1:] + r"\(", code) is not None


def check_entry(feature: dict[str, object], problems: list[str]) -> set[str]:
    """The entry's own shape; answers the clients that must have it."""
    fid = str(feature.get("id", ""))
    if not FEATURE_ID.match(fid):
        problems.append(f"{MANIFEST}: invalid id {fid!r}")
    unknown = set(feature) - KEYS
    if unknown:
        problems.append(f"{fid}: unknown keys {sorted(unknown)}")
    if not str(feature.get("title", "")).strip():
        problems.append(f"{fid}: no title")
    only, todo = feature.get("only"), feature.get("todo")
    for key, value in (("only", only), ("todo", todo)):
        if value is not None and value not in CLIENTS:
            problems.append(f"{fid}: {key} must be one of {CLIENTS}")
    if (only or todo) and not str(feature.get("why", "")).strip():
        problems.append(f"{fid}: only/todo needs a why")
    if not (only or todo) and "why" in feature:
        problems.append(f"{fid}: why without only or todo")
    if only and todo:
        problems.append(f"{fid}: only and todo together")
    return {str(only)} if only else set(CLIENTS)


def check(root: Path, write_baseline: bool = False) -> list[str]:
    manifest = tomllib.loads((root / MANIFEST).read_text(encoding="utf-8"))
    features: list[dict[str, object]] = manifest.get("feature", [])
    problems: list[str] = []
    scanned = {client: scan(client_files(root, client)) for client in CLIENTS}
    methods = {rpc for proto in PROTOS for rpc in RPC.findall((root / proto).read_text(encoding="utf-8"))}
    ids = [str(feature.get("id", "")) for feature in features]
    for duplicate in sorted({fid for fid in ids if ids.count(fid) > 1}):
        problems.append(f"{MANIFEST}: {duplicate} listed twice")
    covered: set[str] = set()
    todos: list[str] = []
    for feature in features:
        fid = str(feature.get("id", ""))
        clients = check_entry(feature, problems)
        todo = feature.get("todo")
        rpcs = [str(rpc) for rpc in cast(list[object], feature.get("rpcs", []))]
        covered.update(rpcs)
        for rpc in sorted(set(rpcs) - methods):
            problems.append(f"{fid}: {rpc} is not a TasksUiService or MailService method")
        if todo:
            todos.append(f"{fid}:{todo}")
        for client in CLIENTS:
            markers, code = scanned[client]
            if client in clients and client != todo:
                if fid not in markers:
                    problems.append(f"{fid}: no `feature: {fid}` comment in the {client} client")
                problems += [f"{fid}: the {client} client never calls {rpc}" for rpc in rpcs if not calls(code, rpc)]
            elif fid in markers:
                problems.append(f"{fid}: the {client} client marks it, but the manifest says it is not there")
    unused = [str(rpc) for rpc in manifest.get("unused", {}).get("rpcs", [])]
    for rpc in sorted(set(unused) - methods):
        problems.append(f"[unused]: {rpc} is not a method")
    for rpc in sorted(set(unused) & covered):
        problems.append(f"[unused]: {rpc} is used by a feature")
    for rpc in sorted(methods - covered - set(unused)):
        problems.append(f"{rpc}: no feature calls it; add it to a feature's rpcs or to [unused]")
    for client in CLIENTS:
        for marker, where in sorted(scanned[client][0].items()):
            if marker not in ids:
                problems.append(f"{where[0]}: `feature: {marker}` is not in {MANIFEST}")
    baseline_path = root / BASELINE
    baseline = set(json.loads(baseline_path.read_text(encoding="utf-8")))
    if write_baseline:
        baseline &= set(todos)
        baseline_path.write_text(json.dumps(sorted(baseline), indent=2) + "\n", encoding="utf-8")
    for todo in sorted(set(todos) - baseline):
        problems.append(f"{todo}: a new todo; port the feature instead (the todo list only shrinks)")
    for done in sorted(baseline - set(todos)):
        problems.append(f"{done}: no longer a todo; run with --write-baseline to record it")
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", type=Path, default=Path.cwd())
    parser.add_argument("--write-baseline", action="store_true")
    args = parser.parse_args(argv)
    problems = check(args.root, write_baseline=args.write_baseline)
    for problem in problems:
        print(problem, file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
