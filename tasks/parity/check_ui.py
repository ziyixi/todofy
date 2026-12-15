"""Keeps the two Tasks clients' screens in step (tasks/AGENTS.md "Web and Mac stay in step").

This is rule TASKS-UI-PARITY of tools/rules/rules.toml.

tasks/parity/ui.toml lists the screens both clients draw and, for each, the files that draw it in the web app (with
packages/planning-ui) and in the Mac app. ui_lock.json holds a fingerprint of each side of each screen. A change to a
screen therefore lands in both clients in the same change: when one side's files changed and the other's did not, the
check fails until the other client follows, or until the lock records why the change belongs to one client. Every
source file of both clients belongs to a screen, or to [only] or [shared] in ui.toml, so a new screen cannot slip by.
What every screen shares is fingerprinted too: the app shell (screen `shell`: window, sidebar frame, dialog frame,
notices) and the controls (screen `kit`: packages/ui-kit beside the Mac's Views/Kit). [shared] keeps only data, state
and helpers, which draw nothing.

Each screen also lists its elements (a field, a line of text, a button, a badge): both clients mark the code that
draws one with a comment `ui: <screen>/<element>`. An element is in both clients unless it says `only` (with why) or
`todo` (a client that does not draw it yet, with why); ui_todo_baseline.json lists today's todos and only shrinks.

The fingerprint ignores whitespace, so a formatter's reflow is no change. Run from the repository root (Bazel runs it
as //tasks/parity:check_ui_test):

    python3 tasks/parity/check_ui.py                          # check
    python3 tasks/parity/check_ui.py --write-lock             # record screens whose two sides both changed
    python3 tasks/parity/check_ui.py --write-lock --screen <id> --why '<reason>'
                                                              # record a change made to one client only, and why
    python3 tasks/parity/check_ui.py --write-baseline         # after a client caught up with an element
"""

import argparse
import hashlib
import json
import re
import sys
import tomllib
from pathlib import Path, PurePosixPath

CLIENTS = ("web", "mac")
NAMES = {"web": "web", "mac": "Mac"}
# The web side includes the component library (packages/ui-kit), whose controls the Mac app's kit (Views/Kit) draws
# again: ui.toml pairs the two as the screen `kit`, so a control changed in one library alone fails as any screen does.
SOURCES: dict[str, list[tuple[str, tuple[str, ...]]]] = {
    "web": [
        ("tasks/web/src", (".ts", ".tsx", ".css")),
        ("packages/planning-ui/src", (".ts", ".tsx", ".css")),
        ("packages/ui-kit/src", (".ts", ".tsx", ".css")),
    ],
    "mac": [("tasks/mac/Sources/TasksApp", (".swift",))],
}
MANIFEST = "tasks/parity/ui.toml"
LOCK = "tasks/parity/ui_lock.json"
BASELINE = "tasks/parity/ui_todo_baseline.json"
SCREEN_ID = re.compile(r"^[a-z0-9]+(?:[.-][a-z0-9]+)*$")
MARKER = re.compile(r"\bui: ([a-z0-9][a-z0-9.-]*/[a-z0-9][a-z0-9.-]*)")
KEYS = {"id", "title", "web", "mac", "element"}
ELEMENT_KEYS = {"id", "title", "only", "todo", "why"}
WRITE = "python3 tasks/parity/check_ui.py --write-lock"
# [shared] draws nothing: a SwiftUI view, or web markup with a class or a stylesheet, belongs to a screen or [only].
DRAWS = {"mac": re.compile(r"\bsome View\b|:\s*View\b"), "web": re.compile(r"\bclassName=")}


def client_files(root: Path, client: str) -> list[str]:
    files: list[str] = []
    for directory, suffixes in SOURCES[client]:
        files += [
            path.relative_to(root).as_posix()
            for path in sorted((root / directory).rglob("*"))
            if path.suffix in suffixes and path.is_file() and ".test." not in path.name
        ]
    return files


def matches(patterns: list[str], files: list[str]) -> list[str]:
    """The files a pattern names; `*` stays within one directory."""
    return sorted({file for pattern in patterns for file in files if PurePosixPath(file).full_match(pattern)})


def fingerprint(root: Path, files: list[str]) -> str:
    """The files' contents with whitespace runs folded, so line breaks and indentation do not count."""
    digest = hashlib.sha256()
    for file in files:
        text = (root / file).read_text(encoding="utf-8")
        digest.update(file.encode() + b"\0" + " ".join(text.split()).encode() + b"\0")
    return digest.hexdigest()[:16]


def read(root: Path) -> tuple[list[dict[str, object]], dict[str, dict[str, list[str]]], dict[str, dict[str, str]]]:
    manifest = tomllib.loads((root / MANIFEST).read_text(encoding="utf-8"))
    lock_path = root / LOCK
    lock = json.loads(lock_path.read_text(encoding="utf-8")) if lock_path.exists() else {}
    groups = {name: manifest.get(name, {}) for name in ("only", "shared")}
    return manifest.get("screen", []), groups, lock


def drawing(root: Path, client: str, files: list[str]) -> list[str]:
    """The [shared] files that draw: [shared] is not fingerprinted, so it holds only data, state and helpers."""
    return [
        f"{file}: in [shared] but draws (a view, markup or a stylesheet); put it in a screen of {MANIFEST} or [only]"
        for file in files
        if file.endswith(".css") or DRAWS[client].search((root / file).read_text(encoding="utf-8"))
    ]


def placement(
    client: str, sides: dict[str, dict[str, list[str]]], groups: dict[str, dict[str, list[str]]], files: list[str]
) -> list[str]:
    """Every source file of one client in exactly one place: a screen, [only] or [shared]."""
    problems: list[str] = []
    places: dict[str, list[str]] = {}
    for sid, side in sides.items():
        for file in side[client]:
            places.setdefault(file, []).append(sid)
    for group in ("only", "shared"):
        patterns = [str(item) for item in groups[group].get(client, [])]
        for file in matches(patterns, files):
            # [shared] takes what no screen and no [only] entry names, so its globs can be broad.
            if group == "only" or file not in places:
                places.setdefault(file, []).append(f"[{group}]")
        for pattern in patterns:
            if not matches([pattern], files):
                problems.append(f"[{group}] {client}: {pattern} matches no source file")
    for file in files:
        where = places.get(file, [])
        if not where:
            problems.append(f"{file}: not in a screen of {MANIFEST}, nor in [only] or [shared]")
        elif len(where) > 1:
            problems.append(f"{file}: listed in {', '.join(where)}; a file belongs to one place")
    return problems


def coverage(
    screens: list[dict[str, object]], groups: dict[str, dict[str, list[str]]], files: dict[str, list[str]]
) -> tuple[dict[str, dict[str, list[str]]], list[str]]:
    """Each screen's files per client, and the problems: unknown keys, empty sides, files that belong nowhere."""
    problems: list[str] = []
    sides: dict[str, dict[str, list[str]]] = {}
    ids = [str(screen.get("id", "")) for screen in screens]
    for duplicate in sorted({sid for sid in ids if ids.count(sid) > 1}):
        problems.append(f"{MANIFEST}: {duplicate} listed twice")
    for screen in screens:
        sid = str(screen.get("id", ""))
        if not SCREEN_ID.match(sid):
            problems.append(f"{MANIFEST}: invalid screen id {sid!r}")
        if unknown := set(screen) - KEYS:
            problems.append(f"{sid}: unknown keys {sorted(unknown)}")
        if not str(screen.get("title", "")).strip():
            problems.append(f"{sid}: no title")
        sides[sid] = {}
        for client in CLIENTS:
            patterns = [str(item) for item in listed(screen, client)]
            found = matches(patterns, files[client])
            for pattern in patterns:
                if not matches([pattern], files[client]):
                    problems.append(f"{sid}: {pattern} matches no {NAMES[client]} source file")
            if not found:
                problems.append(f"{sid}: no {NAMES[client]} files; a screen is drawn by both clients")
            sides[sid][client] = found
    for client in CLIENTS:
        problems += placement(client, sides, groups, files[client])
    return sides, problems


def shared_files(
    groups: dict[str, dict[str, list[str]]], sides: dict[str, dict[str, list[str]]], client: str, files: list[str]
) -> list[str]:
    """The files [shared] takes for one client: those its globs match that no screen and no [only] entry names."""
    named = {file for side in sides.values() for file in side[client]}
    named |= set(matches([str(item) for item in groups["only"].get(client, [])], files))
    shared = matches([str(item) for item in groups["shared"].get(client, [])], files)
    return [file for file in shared if file not in named]


def listed(table: dict[str, object], key: str) -> list[object]:
    """A TOML array under `key`, or an empty list when the key is missing or holds something else."""
    value = table.get(key, [])
    return value if isinstance(value, list) else []


def markers(root: Path, files: list[str]) -> dict[str, list[str]]:
    found: dict[str, list[str]] = {}
    for file in files:
        for marker in MARKER.findall((root / file).read_text(encoding="utf-8")):
            found.setdefault(marker, []).append(file)
    return found


def element_problems(
    screens: list[dict[str, object]], marked: dict[str, dict[str, list[str]]]
) -> tuple[list[str], list[str]]:
    """Each element against both clients' `ui:` markers; answers the problems and today's todos."""
    problems: list[str] = []
    todos: list[str] = []
    known: set[str] = set()
    for screen in screens:
        sid = str(screen.get("id", ""))
        for element in (item for item in listed(screen, "element") if isinstance(item, dict)):
            eid = f"{sid}/{element.get('id', '')}"
            if eid in known:
                problems.append(f"{eid}: listed twice")
            known.add(eid)
            if not SCREEN_ID.match(str(element.get("id", ""))):
                problems.append(f"{eid}: invalid element id")
            if unknown := set(element) - ELEMENT_KEYS:
                problems.append(f"{eid}: unknown keys {sorted(unknown)}")
            if not str(element.get("title", "")).strip():
                problems.append(f"{eid}: no title")
            only, todo = element.get("only"), element.get("todo")
            for key, value in (("only", only), ("todo", todo)):
                if value is not None and value not in CLIENTS:
                    problems.append(f"{eid}: {key} must be one of {CLIENTS}")
            if (only or todo) and not str(element.get("why", "")).strip():
                problems.append(f"{eid}: only/todo needs a why")
            if only and todo:
                problems.append(f"{eid}: only and todo together")
            if todo:
                todos.append(f"{eid}:{todo}")
            for client in CLIENTS:
                has = eid in marked[client]
                wanted = (not only or only == client) and todo != client
                if wanted and not has:
                    problems.append(f"{eid}: no `ui: {eid}` comment in the {NAMES[client]} client")
                elif has and not wanted:
                    why = "a todo there" if todo == client else "not drawn there"
                    problems.append(f"{eid}: the {NAMES[client]} client marks it, but ui.toml says it is {why}")
    for client in CLIENTS:
        for marker, where in sorted(marked[client].items()):
            if marker not in known:
                problems.append(f"{where[0]}: `ui: {marker}` is not an element in {MANIFEST}")
    return problems, todos


def todo_problems(root: Path, todos: list[str], write: bool) -> list[str]:
    """New todos fail; finished ones pass (the list is a ceiling) and wait for --write-baseline."""
    path = root / BASELINE
    if write:
        path.write_text(json.dumps(sorted(todos), indent=2) + "\n", encoding="utf-8")
        return []
    baseline = set(json.loads(path.read_text(encoding="utf-8"))) if path.exists() else set()
    for done in sorted(baseline - set(todos)):
        print(f"{done}: done; lower the list with python3 tasks/parity/check_ui.py --write-baseline")
    return [
        f"{todo}: a new todo; draw the element in that client too (the todo list only shrinks)"
        for todo in sorted(set(todos) - baseline)
    ]


def compare(
    root: Path, sides: dict[str, dict[str, list[str]]], lock: dict[str, dict[str, str]]
) -> tuple[dict[str, dict[str, str]], dict[str, list[str]]]:
    """The current fingerprints, and which clients changed for each screen since the lock."""
    current = {sid: {client: fingerprint(root, side[client]) for client in CLIENTS} for sid, side in sides.items()}
    changed = {
        sid: [client for client in CLIENTS if lock.get(sid, {}).get(client) != prints[client]]
        for sid, prints in current.items()
    }
    return current, changed


def problems_for(
    sid: str, moved: list[str], sides: dict[str, dict[str, list[str]]], lock: dict[str, dict[str, str]]
) -> list[str]:
    if not moved:
        return []
    if sid not in lock:
        return [f"{sid}: a new screen; record it with {WRITE}"]
    if len(moved) == len(CLIENTS):
        return [f"{sid}: both clients changed; record it with {WRITE}"]
    client = moved[0]
    other = CLIENTS[1 - CLIENTS.index(client)]
    files = ", ".join(sides[sid][other][:3]) + (" …" if len(sides[sid][other]) > 3 else "")
    message = (
        f"{sid}: the {NAMES[client]} side changed but the {NAMES[other]} side did not. Make the same change in "
        f"{files}; or, if it belongs to the {NAMES[client]} only, record why: {WRITE} --screen {sid} --why '<reason>'"
    )
    return [message]


def check(
    root: Path, write: bool = False, screens_named: list[str] | None = None, why: str = "", baseline: bool = False
) -> list[str]:
    screens, groups, lock = read(root)
    files = {client: client_files(root, client) for client in CLIENTS}
    sides, problems = coverage(screens, groups, files)
    for client in CLIENTS:
        problems += drawing(root, client, shared_files(groups, sides, client, files[client]))
    found, todos = element_problems(screens, {client: markers(root, files[client]) for client in CLIENTS})
    problems += found
    problems += todo_problems(root, todos, baseline)
    if baseline:
        return problems
    current, changed = compare(root, sides, lock)
    for stale in sorted(set(lock) - set(current)):
        problems.append(f"{LOCK}: {stale} is not a screen; record the lock again with {WRITE}")
    named = set(screens_named or [])
    for unknown in sorted(named - set(current)):
        problems.append(f"--screen {unknown}: no such screen")
    if not write:
        for sid, moved in changed.items():
            problems += problems_for(sid, moved, sides, lock)
        return problems
    if problems:
        return problems
    if named and not why.strip():
        return ["--screen needs --why: say why the change belongs to one client"]
    refused: list[str] = []
    record: dict[str, dict[str, str]] = {}
    for sid, prints in current.items():
        moved = changed[sid]
        entry = dict(prints)
        if len(moved) == 1 and sid in lock:
            if sid not in named:
                refused += problems_for(sid, moved, sides, lock)
                record[sid] = lock[sid]
                continue
            entry["one_sided"] = f"{moved[0]}: {why.strip()}"
        elif not moved and "one_sided" in lock.get(sid, {}):
            entry["one_sided"] = lock[sid]["one_sided"]
        record[sid] = entry
    lines = [f"  {json.dumps(sid)}: {json.dumps(record[sid], ensure_ascii=False)}" for sid in sorted(record)]
    # A blank line between screens, so two branches that change different screens merge without a conflict.
    (root / LOCK).write_text("{\n" + ",\n\n".join(lines) + "\n}\n", encoding="utf-8")
    # A one-sided screen that was not named keeps its old entry, so screens with different reasons are recorded one
    # call at a time; the run still fails until each has its reason.
    return refused


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", type=Path, default=Path.cwd())
    parser.add_argument("--write-lock", action="store_true")
    parser.add_argument("--screen", action="append", default=[], help="a screen changed in one client on purpose")
    parser.add_argument("--why", default="", help="why that change belongs to one client")
    parser.add_argument("--write-baseline", action="store_true", help="record today's element todos")
    args = parser.parse_args(argv)
    problems = check(
        args.root, write=args.write_lock, screens_named=args.screen, why=args.why, baseline=args.write_baseline
    )
    for problem in problems:
        print(problem, file=sys.stderr)
    if problems:
        print("rule TASKS-UI-PARITY: see tools/rules/rules.toml", file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
