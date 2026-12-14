#!/usr/bin/env python3
"""Keeps the Mac app from setting a view's starting state in onAppear (rule MAC-APPEAR-STATE).

SwiftUI runs a child's onAppear before its parent's when the child sits inside an `if`, and kit fields such as
KitNumberField cache the text they draw. A parent that set a `@State` in its own onAppear handed the child the value
too late, and the child kept the old one: a start-ahead of 7 days reopened as "7 weeks". A view's starting state is
set as the view is made (`_name = State(initialValue: ...)` in its init) or derived in body, never assigned in
`.onAppear { ... }`.

The check reads each Swift file under the app's sources, collects the names declared `@State`, and flags any
assignment to one of them (`=`, `+=`, `.toggle()`, `.append(` and the like, also to a member or subscript) inside an
`.onAppear { ... }` closure. `// appear-state: <why>` on the `.onAppear` line, the line above it or inside the closure
records a deliberate exception, such as an animation that has to start after the first draw.

Run from the repository root (Bazel runs it as //tasks/mac:appear_state_test):

    python3 tasks/mac/scripts/check_appear_state.py
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

SOURCES = "tasks/mac/Sources"
MARK = "appear-state:"
STATE = re.compile(r"@State\s+(?:(?:private|fileprivate|internal)\s+)?var\s+(\w+)")
APPEAR = re.compile(r"\.onAppear\s*\{")
STRING = re.compile(r'"(?:\\.|[^"\\\n])*"')
COMMENT = re.compile(r"//[^\n]*")
WRITES = (
    r"(?:\.\w+|\[[^\]\n]*\])*\s*(?:[-+*/]?=(?!=))",
    r"(?:\.\w+)*\.(?:toggle|append|insert|remove\w*|sort|formUnion|subtract)\(",
)


def blank(text: str) -> str:
    """The source with string contents and comments blanked out, keeping every offset and newline."""
    text = STRING.sub(lambda m: '"' + " " * (len(m.group(0)) - 2) + '"', text)
    return COMMENT.sub(lambda m: " " * len(m.group(0)), text)


def closure(code: str, start: int) -> int:
    """The offset just past the brace that closes the one at `start`."""
    depth = 0
    for at in range(start, len(code)):
        if code[at] == "{":
            depth += 1
        elif code[at] == "}":
            depth -= 1
            if depth == 0:
                return at + 1
    return len(code)


def writes(names: set[str]) -> re.Pattern[str]:
    alternatives = "|".join(sorted(re.escape(name) for name in names))
    return re.compile(rf"(?<![\w.$])(?:self\.)?({alternatives})(?:{'|'.join(WRITES)})")


def check_file(name: str, text: str) -> list[str]:
    names = set(STATE.findall(blank(text)))
    if not names:
        return []
    code = blank(text)
    lines = text.splitlines()
    pattern = writes(names)
    problems: list[str] = []
    for match in APPEAR.finditer(code):
        brace = match.end() - 1
        end = closure(code, brace)
        first = code.count("\n", 0, match.start())
        last = code.count("\n", 0, end)
        marked = any(MARK in lines[i] for i in range(max(0, first - 1), min(len(lines), last + 1)))
        if marked:
            continue
        for found in pattern.finditer(code, brace + 1, end - 1):
            line = code.count("\n", 0, found.start()) + 1
            problems.append(
                f"{name}:{line}: onAppear sets @State {found.group(1)}; set it in init "
                f"(_{found.group(1)} = State(initialValue: ...)) or derive it in body"
            )
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", type=Path, default=Path.cwd())
    parser.add_argument("files", nargs="*", type=Path, help="check these files instead of the app's sources")
    args = parser.parse_args(argv)
    root: Path = args.root
    files = [path.resolve() for path in args.files] or sorted((root / SOURCES).rglob("*.swift"))
    problems: list[str] = []
    for path in files:
        try:
            name = path.relative_to(root.resolve()).as_posix()
        except ValueError:
            name = path.as_posix()
        problems += check_file(name, path.read_text(encoding="utf-8"))
    if problems:
        print("rule MAC-APPEAR-STATE: starting state set in onAppear, after children took their first value:")
        for line in problems:
            print(f"  {line}")
        return 1
    print(f"rule MAC-APPEAR-STATE: {len(files)} files, no view sets its starting @State in onAppear")
    return 0


if __name__ == "__main__":
    sys.exit(main())
