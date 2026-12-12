#!/usr/bin/env python3
"""Keeps the Mac app's click targets as large as what lights up (rule MAC-HIT-AREA).

A row that highlights under the pointer has to answer a click anywhere on that highlight, not only on its text.
SwiftUI hit-tests drawn pixels: padding, spacers and clear fills outside a view's content shape take no clicks,
so a hover fill drawn around a button whose label is only its text looks clickable and is not. This check reads the
Swift sources line by line and holds every modifier chain (a view and the modifiers that follow it at the same
indentation) to four rules:

1. No `.buttonStyle(.plain)` or `PlainButtonStyle()`: use `.kitBare`, which makes the whole label the target.
2. A chain with `.onHover` is a button (`.buttonStyle(...)`, whose kit style fills the label), a button style's
   label with `.contentShape(`, or has `.contentShape(` and answers clicks itself (`.onTapGesture`). Views/Kit
   draws the styles and is exempt. A hover that only reveals buttons says so with `// hit-area: <why>`.
3. A chain with `.onTapGesture` has `.contentShape(`, so its padding and spacers take the tap too.
4. Every `ButtonStyle` body gives its label a `.contentShape(`.

`// hit-area: <why>` on a chain (or at the end of the flagged line) records a deliberate exception.

Run from the repository root (Bazel runs it as //tasks/mac:hit_areas_test):

    python3 tasks/mac/scripts/check_hit_areas.py
"""

from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

SOURCES = "tasks/mac/Sources/TasksApp"
KIT = "tasks/mac/Sources/TasksApp/Views/Kit/"
MARK = "hit-area:"
PLAIN = re.compile(r"\.buttonStyle\(\.plain\)|PlainButtonStyle\(\)")
STYLE = re.compile(r"\bstruct\s+(\w+)\s*:\s*ButtonStyle\b")
BODY = re.compile(r"\bconfiguration\.label\b")
COMMENT = re.compile(r"//.*$")


def indent(line: str) -> int:
    return len(line) - len(line.lstrip(" "))


def code(line: str) -> str:
    return COMMENT.sub("", line).strip()


def chain(lines: list[str], at: int) -> list[str]:
    """The lines of the modifier chain `lines[at]` belongs to, at the chain's own indentation (closure bodies, which
    are deeper, are left out), with their comments kept for the exception mark."""
    line = lines[at]
    if not code(line).startswith("."):
        return [line]
    level = indent(line)
    found = [line]
    for j in range(at - 1, -1, -1):
        text = lines[j]
        if not text.strip():
            continue
        if indent(text) > level or text.strip().startswith("//"):
            if text.strip().startswith("//") and indent(text) == level:
                found.append(text)
            continue
        if indent(text) < level:
            # The view the modifiers hang under (`configuration.label` with its modifiers indented below it).
            if not code(text).startswith((".", "}", ")")):
                found.append(text)
            break
        found.append(text)
        stripped = code(text)
        if not (stripped.startswith((".", "}", ")"))):
            break
    for k in range(at + 1, len(lines)):
        text = lines[k]
        if not text.strip() or indent(text) > level:
            continue
        if indent(text) < level:
            break
        stripped = code(text)
        if stripped.startswith("//"):
            found.append(text)
            continue
        if not (stripped.startswith((".", "}", ")"))):
            break
        found.append(text)
    return found


def has(lines: list[str], needle: str) -> bool:
    return any(needle in code(line) for line in lines)


def marked(lines: list[str]) -> bool:
    return any(MARK in line for line in lines)


TYPE = re.compile(r"\n(?:private\s+)?(?:struct|enum|extension|final class|class)\s")


def type_body(text: str, start: int) -> str:
    """The source from `start` to the next type declaration."""
    rest = text[start:]
    end = TYPE.search(rest)
    return rest[: end.start()] if end else rest


def style_problems(name: str, text: str) -> list[str]:
    """Rule 4: each ButtonStyle's body (or the private view it hands the configuration to) shapes its label."""
    problems: list[str] = []
    for match in STYLE.finditer(text):
        body = type_body(text, text.index("\n", match.end()))
        helper = re.search(r"\b(?!makeBody)(\w+Body)\(configuration:", body)
        found = re.search(rf"struct\s+{helper.group(1)}\b", text) if helper else None
        if found:
            body = type_body(text, found.end())
        if BODY.search(body) and ".contentShape(" not in body:
            line = text[: match.start()].count("\n") + 1
            problems.append(f"{name}:{line}: {match.group(1)} gives its label no .contentShape(...)")
    return problems


def line_problems(name: str, lines: list[str], index: int, kit: bool) -> list[str]:
    """Rules 1 to 3 for one line."""
    problems: list[str] = []
    line = lines[index]
    source = code(line)
    where = f"{name}:{index + 1}"
    if PLAIN.search(source) and MARK not in line:
        problems.append(f"{where}: .buttonStyle(.plain) leaves the label's padding and spacers dead; use .kitBare")
    if ".onHover" in source and not kit:
        links = chain(lines, index)
        button = has(links, ".buttonStyle(") or (has(links, "configuration.label") and has(links, ".contentShape("))
        taps = has(links, ".contentShape(") and has(links, ".onTapGesture")
        if not (marked(links) or button or taps):
            problems.append(
                f"{where}: this view lights up on hover but does not take clicks on all of it; give the chain "
                ".contentShape(...) and .onTapGesture, or draw the hover inside the button's label (a style), or "
                "mark a hover that only reveals buttons with // hit-area: <why>"
            )
    if ".onTapGesture" in source:
        links = chain(lines, index)
        if not marked(links) and not has(links, ".contentShape("):
            problems.append(f"{where}: .onTapGesture without .contentShape(...) takes taps only on drawn pixels")
    return problems


def check_file(name: str, text: str) -> list[str]:
    lines = text.splitlines()
    kit = name.startswith(KIT)
    problems: list[str] = []
    for index in range(len(lines)):
        problems += line_problems(name, lines, index, kit)
    return problems + style_problems(name, text)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", type=Path, default=Path.cwd())
    args = parser.parse_args(argv)
    root: Path = args.root
    problems: list[str] = []
    files = sorted((root / SOURCES).rglob("*.swift"))
    for path in files:
        name = path.relative_to(root).as_posix()
        problems += check_file(name, path.read_text(encoding="utf-8"))
    if problems:
        print("rule MAC-HIT-AREA: click targets smaller than what lights up:")
        for line in problems:
            print(f"  {line}")
        return 1
    print(f"rule MAC-HIT-AREA: {len(files)} files, every highlighted view takes clicks on all of it")
    return 0


if __name__ == "__main__":
    sys.exit(main())
