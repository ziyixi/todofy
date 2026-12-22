"""Keeps the two Tasks clients' dialogs, popups and menus in step (rule TASKS-UI-PARITY, tasks/parity/README.md).

tasks/parity/fixtures/surfaces.json lists every surface the clients open: a dialog, a popup or a menu. Every place in
either client's source that opens one carries a comment `surface: <id>` (several ids separated by ", " when one
opening serves several) on its line or the lines just above, so a new dialog cannot slip by unlisted. Each surface is
opened in both clients unless it says `only` (with why) or `todo` (the client that does not open it yet, with why).

A surface with a `scene` is pictured in both clients against the same synthetic data and measured: its size, its
title, every control that is not a button by kind and label, and its buttons by kind. The Mac app writes one
`<id>.surface.json` report per scene (Sources/TasksApp/Views/Kit/SurfaceAudit.swift, run by the Tasks Mac app
workflow) and --reports compares them with the scenes; the web's browser test test/browser/surfaces.spec.ts makes the
same comparison in the page. A surface without a scene, and a client todo, is listed in surfaces_todo_baseline.json,
which only shrinks. The Mac app also pictures its pages, and --reports fails when a page's picture shows nothing.

Run from the repository root (Bazel runs the first as //tasks/parity:check_surfaces_test):

    python3 tasks/parity/check_surfaces.py                    # every opening marked, every surface in both clients
    python3 tasks/parity/check_surfaces.py --write-baseline   # after a surface gained its scene or its other client
    python3 tasks/parity/check_surfaces.py --reports <dir>    # the Mac app's measured scenes against the spec
"""

import argparse
import json
import re
import sys
from collections import Counter
from pathlib import Path

CLIENTS = ("web", "mac")
NAMES = {"web": "web", "mac": "Mac"}
SPEC = "tasks/parity/fixtures/surfaces.json"
BASELINE = "tasks/parity/surfaces_todo_baseline.json"
SOURCES: dict[str, list[tuple[str, str]]] = {
    "web": [("tasks/web/src", ".tsx"), ("packages/planning-ui/src", ".tsx")],
    "mac": [("tasks/mac/Sources/TasksApp", ".swift")],
}
# The frames themselves, which open whatever their callers hand them: the web's host Dialog and ConfirmCard, the Mac
# kit (its overlay layer, menus and selects) and the Mac's preview scenes. A select is a control of the surface it sits
# on, not a surface: the web's Select and Combobox roots and the Mac's KitSelect are compared as `select` fields.
FRAMES = {
    "web": ("tasks/web/src/components/Dialog.tsx", "tasks/web/src/components/ConfirmCard.tsx"),
    "mac": ("tasks/mac/Sources/TasksApp/Views/Kit/", "tasks/mac/Sources/TasksApp/App/PreviewSnapshots.swift"),
}
OPENERS = {
    "web": re.compile(
        r"<(?:Dialog|KitDialog|ConfirmCard|dialog|MenuButton)\b"
        r"|<(?:Menu|ContextMenu|Popover)\.(?:Root|SubmenuRoot)\b"
        r"|\brole=\"(?:dialog|alertdialog|menu)\""
    ),
    "mac": re.compile(
        r"\b(?:overlays|Overlays\.shared)\.(?:show|push|open|replace|confirm|present)\("
        r"|\bKitModal\(|\bTaskEditorSheet\("
    ),
}
MARKER = re.compile(r"\bsurface: ([a-z0-9][a-z0-9.-]*(?:, [a-z0-9][a-z0-9.-]*)*)")
# How far above an opening its marker may sit: a JSX comment before the element, or a Swift comment before the call.
LOOKBACK = 8
SURFACE_ID = re.compile(r"^[a-z0-9]+(?:[.-][a-z0-9]+)*$")
KEYS = {"id", "title", "scene", "only", "todo", "why"}
SCENE_KEYS = {"about", "title", "width", "height", "fields", "buttons"}
BASELINE_COMMAND = "python3 tasks/parity/check_surfaces.py --write-baseline"
# How many colours the page's area has in each page's picture, written by the Mac's snapshot run. An empty area has one;
# a page's text alone has dozens.
PAGE_PICTURES = "pages.json"
PAGE_COLOURS = 16


def client_files(root: Path, client: str) -> list[str]:
    files: list[str] = []
    for directory, suffix in SOURCES[client]:
        for path in sorted((root / directory).rglob(f"*{suffix}")):
            name = path.relative_to(root).as_posix()
            if path.is_file() and ".test." not in path.name and not name.startswith(FRAMES[client]):
                files.append(name)
    return files


def openings(root: Path, client: str, files: list[str]) -> tuple[dict[str, list[str]], list[str]]:
    """Each surface id with the places that open it, and the openings that carry no marker."""
    opened: dict[str, list[str]] = {}
    unmarked: list[str] = []
    for file in files:
        lines = (root / file).read_text(encoding="utf-8").splitlines()
        for number, line in enumerate(lines, start=1):
            if not OPENERS[client].search(line):
                continue
            ids: list[str] = []
            for above in reversed(lines[max(0, number - 1 - LOOKBACK) : number]):
                if found := MARKER.search(above):
                    ids = found.group(1).split(", ")
                    break
            if not ids:
                unmarked.append(f"{file}:{number}")
            for sid in ids:
                opened.setdefault(sid, []).append(f"{file}:{number}")
    return opened, unmarked


def read_spec(root: Path) -> dict[str, object]:
    return json.loads((root / SPEC).read_text(encoding="utf-8"))


def surfaces_of(spec: dict[str, object]) -> list[dict[str, object]]:
    surfaces = spec.get("surfaces", [])
    return [item for item in surfaces if isinstance(item, dict)] if isinstance(surfaces, list) else []


def scene_problems(sid: str, scene: object, kinds: set[str]) -> list[str]:
    if not isinstance(scene, dict):
        return [f"{sid}: scene must be an object"]
    problems = [f"{sid}: scene has unknown keys {sorted(unknown)}"] if (unknown := set(scene) - SCENE_KEYS) else []
    for key in ("width", "height"):
        if not isinstance(scene.get(key), int):
            problems.append(f"{sid}: scene needs a whole-number {key}")
    fields = scene.get("fields", [])
    for field in fields if isinstance(fields, list) else [None]:
        if not (
            isinstance(field, list) and len(field) == 2 and field[0] in kinds and not field[0].startswith("button")
        ):
            problems.append(f"{sid}: a field must be [kind, label] with a kind that is not a button: {field}")
    buttons = scene.get("buttons", {})
    for kind in buttons if isinstance(buttons, dict) else [None]:
        if f"button.{kind}" not in kinds:
            problems.append(f"{sid}: unknown button kind {kind}")
    return problems


def spec_problems(spec: dict[str, object], opened: dict[str, dict[str, list[str]]]) -> tuple[list[str], list[str]]:
    """Each surface against both clients' markers; answers the problems and today's todos."""
    problems: list[str] = []
    todos: list[str] = []
    raw_kinds = spec.get("kinds")
    kinds = set(raw_kinds) if isinstance(raw_kinds, dict) else set()
    known: set[str] = set()
    for surface in surfaces_of(spec):
        sid = str(surface.get("id", ""))
        if sid in known:
            problems.append(f"{sid}: listed twice")
        known.add(sid)
        if not SURFACE_ID.match(sid):
            problems.append(f"{sid!r}: invalid surface id")
        if unknown := set(surface) - KEYS:
            problems.append(f"{sid}: unknown keys {sorted(unknown)}")
        if not str(surface.get("title", "")).strip():
            problems.append(f"{sid}: no title")
        only, todo = surface.get("only"), surface.get("todo")
        for key, value in (("only", only), ("todo", todo)):
            if value is not None and value not in CLIENTS:
                problems.append(f"{sid}: {key} must be one of {CLIENTS}")
        if (only or todo) and not str(surface.get("why", "")).strip():
            problems.append(f"{sid}: only/todo needs a why")
        if only and todo:
            problems.append(f"{sid}: only and todo together")
        if "scene" in surface:
            problems += scene_problems(sid, surface["scene"], kinds)
        elif not only:
            todos.append(f"{sid}:scene")
        if todo:
            todos.append(f"{sid}:{todo}")
        for client in CLIENTS:
            has = sid in opened[client]
            wanted = (not only or only == client) and todo != client
            if wanted and not has:
                problems.append(f"{sid}: no opening marked `surface: {sid}` in the {NAMES[client]} client")
            elif has and not wanted:
                why = "a todo there" if todo == client else "not opened there"
                place = opened[client][sid][0]
                problems.append(f"{sid}: the {NAMES[client]} client opens it ({place}), but {SPEC} says it is {why}")
    for client in CLIENTS:
        for sid, where in sorted(opened[client].items()):
            if sid not in known:
                problems.append(f"{where[0]}: `surface: {sid}` is not a surface in {SPEC}")
    return problems, todos


def todo_problems(root: Path, todos: list[str], write: bool) -> list[str]:
    """New todos fail; finished ones pass (the list is a ceiling) and wait for --write-baseline."""
    path = root / BASELINE
    if write:
        path.write_text(json.dumps(sorted(todos), indent=2) + "\n", encoding="utf-8")
        return []
    baseline = set(json.loads(path.read_text(encoding="utf-8"))) if path.exists() else set()
    for done in sorted(baseline - set(todos)):
        print(f"{done}: done; lower the list with {BASELINE_COMMAND}")
    return [
        f"{todo}: a new todo; picture the surface in both clients, or open it in the other one (the list only shrinks)"
        for todo in sorted(set(todos) - baseline)
    ]


def check(root: Path, write_baseline: bool = False) -> list[str]:
    spec = read_spec(root)
    opened: dict[str, dict[str, list[str]]] = {}
    problems: list[str] = []
    for client in CLIENTS:
        opened[client], unmarked = openings(root, client, client_files(root, client))
        problems += [
            f"{where}: opens a dialog, popup or menu without a `surface: <id>` comment naming it in {SPEC}"
            for where in unmarked
        ]
    found, todos = spec_problems(spec, opened)
    return problems + found + todo_problems(root, todos, write_baseline)


def dicts_of(value: object) -> list[dict[str, object]]:
    """A JSON list's objects (anything else counts as none)."""
    return [item for item in value if isinstance(item, dict)] if isinstance(value, list) else []


def pairs_of(value: object) -> list[tuple[str, str]]:
    """A JSON list's [kind, label] pairs."""
    if not isinstance(value, list):
        return []
    return [(str(pair[0]), str(pair[1])) for pair in value if isinstance(pair, list) and len(pair) == 2]


def counts_of(value: object) -> dict[str, int]:
    """A JSON object of counts."""
    return {str(key): int(str(count)) for key, count in value.items()} if isinstance(value, dict) else {}


def compare(sid: str, scene: dict[str, object], report: dict[str, object], tolerance: int) -> list[str]:
    """One measured scene against the spec: the same rules as compareSurface in tasks/web/test/browser/surfaces.ts."""
    problems: list[str] = []
    for key in ("width", "height"):
        want, got = scene[key], report.get(key)
        if not isinstance(got, (int, float)) or abs(got - int(str(want))) > tolerance:
            problems.append(f"{sid}: {key} {got}, the spec says {want} (± {tolerance})")
    if "title" in scene and report.get("title") != scene["title"]:
        problems.append(f"{sid}: title {report.get('title')!r}, the spec says {scene['title']!r}")
    controls = dicts_of(report.get("controls"))
    got_fields = Counter(
        (str(item.get("kind")), str(item.get("label", "")))
        for item in controls
        if not str(item.get("kind")).startswith("button")
    )
    want_fields = Counter(pairs_of(scene.get("fields")))
    for (kind, label), count in sorted((want_fields - got_fields).items()):
        problems.append(f"{sid}: missing {kind} {label!r}" + (f" × {count}" if count > 1 else ""))
    for (kind, label), count in sorted((got_fields - want_fields).items()):
        problems.append(f"{sid}: an extra {kind} {label!r}" + (f" × {count}" if count > 1 else ""))
    got_buttons = Counter(
        str(item.get("kind")).removeprefix("button.")
        for item in controls
        if str(item.get("kind")).startswith("button.") and item.get("kind") != "button.plain"
    )
    want_buttons = Counter(counts_of(scene.get("buttons")))
    if got_buttons != want_buttons:
        problems.append(
            f"{sid}: buttons {dict(sorted(got_buttons.items()))}, the spec says {dict(sorted(want_buttons.items()))}"
        )
    return problems


def picture_problems(directory: Path) -> list[str]:
    """Pages whose picture shows nothing. The app counts the colours of each page's area (PreviewSnapshots.swift)."""
    path = directory / PAGE_PICTURES
    if not path.is_file():
        return [f"no {PAGE_PICTURES} in {directory}; the snapshot run writes how many colours each page's picture has"]
    colours = counts_of(json.loads(path.read_text(encoding="utf-8")))
    if not colours:
        return [f"{PAGE_PICTURES} lists no page"]
    return [
        f"{page}: its picture is blank ({count} colours, a page has at least {PAGE_COLOURS})"
        for page, count in sorted(colours.items())
        if count < PAGE_COLOURS
    ]


def check_reports(root: Path, directory: Path) -> list[str]:
    spec = read_spec(root)
    tolerance = int(str(spec.get("tolerance", 0)))
    reports: dict[str, dict[str, object]] = {}
    for path in sorted(directory.glob("*.surface.json")):
        report = json.loads(path.read_text(encoding="utf-8"))
        reports[str(report.get("id"))] = report
    problems = picture_problems(directory)
    for surface in surfaces_of(spec):
        sid, scene = str(surface.get("id")), surface.get("scene")
        if not isinstance(scene, dict):
            continue
        if sid not in reports:
            problems.append(f"{sid}: no {sid}.surface.json in {directory}; the preview scenes must picture it")
            continue
        problems += compare(sid, scene, reports[sid], tolerance)
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", type=Path, default=Path.cwd())
    parser.add_argument("--write-baseline", action="store_true", help="record today's todos")
    parser.add_argument("--reports", type=Path, help="a directory of the Mac app's <id>.surface.json reports")
    args = parser.parse_args(argv)
    if args.reports:
        problems = check_reports(args.root, args.reports)
    else:
        problems = check(args.root, write_baseline=args.write_baseline)
    for problem in problems:
        print(problem, file=sys.stderr)
    if problems:
        print("rule TASKS-UI-PARITY: see tools/rules/rules.toml and tasks/parity/README.md#surfaces", file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
