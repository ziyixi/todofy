#!/usr/bin/env python3
"""Keeps stock AppKit/SwiftUI controls out of the Mac app's interface (rule MAC-CONTROLS).

The app draws its own controls (Sources/TasksApp/Views/Kit): stock pickers, menus, toggles, date pickers, forms,
context menus, alerts, popovers, sheets, bezelled button styles, text fields outside the kit, steppers, sliders,
lists, spinners and the split-view inspector look like a different, older app. This check counts them per file
and pattern and compares the counts with tasks/mac/native_controls_baseline.json, which freezes the uses from before
the rule: a count may fall (the check says so), never rise, and a file or pattern the ledger does not list has none.
The kit folder is exempt (it wraps the system text engine in its own chrome), and so is TasksApp.swift, whose
commands are the menu bar's.

Run from the repository root (Bazel runs it as //tasks/mac:native_controls_test):

    python3 tasks/mac/scripts/check_native_controls.py [--write-baseline]

--write-baseline records lower counts after a fix; it refuses to record a rise.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

SOURCES = "tasks/mac/Sources/TasksApp"
BASELINE = "tasks/mac/native_controls_baseline.json"
EXEMPT = ("tasks/mac/Sources/TasksApp/Views/Kit/", "tasks/mac/Sources/TasksApp/App/TasksApp.swift")
PATTERNS = {
    "Picker": r"\bPicker\s*\(",
    "Menu": r"\bMenu\s*[({]",
    "Toggle": r"\bToggle\s*\(",
    "DatePicker": r"\bDatePicker\s*\(",
    "Form": r"\bForm\s*\{",
    "contextMenu": r"\.contextMenu\b",
    "confirmationDialog": r"\.confirmationDialog\(",
    "alert": r"\.alert\(",
    "popover": r"\.popover\(",
    "sheet": r"\.sheet\(",
    "pickerStyle": r"\.pickerStyle\(",
    "toggleStyle": r"\.toggleStyle\(",
    "menuStyle": r"\.menuStyle\(",
    "systemButtonStyle": r"\.buttonStyle\(\.(?:bordered|borderedProminent|link|borderless)\)",
    "TextField": r"\b(?:TextField|SecureField)\s*\(",
    "Stepper": r"\bStepper\s*\(",
    "Slider": r"\bSlider\s*\(",
    "List": r"\bList\s*[({]",
    "ProgressView": r"\bProgressView\s*\(",
    "inspector": r"\.inspector\(",
    "NavigationSplitView": r"\bNavigationSplitView\b",
    # Sizes the system's own controls; the kit's take no control size.
    "controlSize": r"\.controlSize\(",
}
COMPILED = {name: re.compile(pattern) for name, pattern in PATTERNS.items()}
COMMENT = re.compile(r"//.*$")


def count(text: str) -> dict[str, int]:
    """Uses of each stock control in one Swift file, comments ignored."""
    found: dict[str, int] = {}
    for line in text.splitlines():
        code = COMMENT.sub("", line)
        for name, pattern in COMPILED.items():
            hits = len(pattern.findall(code))
            if hits:
                found[name] = found.get(name, 0) + hits
    return found


def scan(root: Path) -> dict[str, dict[str, int]]:
    """Counts per repository-relative file, only files that use a stock control."""
    result: dict[str, dict[str, int]] = {}
    for path in sorted((root / SOURCES).rglob("*.swift")):
        name = path.relative_to(root).as_posix()
        if name.startswith(EXEMPT[0]) or name == EXEMPT[1]:
            continue
        found = count(path.read_text(encoding="utf-8"))
        if found:
            result[name] = dict(sorted(found.items()))
    return result


def compare(current: dict[str, dict[str, int]], baseline: dict[str, dict[str, int]]) -> tuple[list[str], list[str]]:
    """Rises (failures) and falls (notes) of the current counts against the ledger."""
    rises: list[str] = []
    falls: list[str] = []
    for name in sorted(set(current) | set(baseline)):
        now = current.get(name, {})
        before = baseline.get(name, {})
        for control in sorted(set(now) | set(before)):
            a, b = before.get(control, 0), now.get(control, 0)
            if b > a:
                rises.append(f"{name}: {control} {a} -> {b}")
            elif b < a:
                falls.append(f"{name}: {control} {a} -> {b}")
    return rises, falls


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", type=Path, default=Path.cwd())
    parser.add_argument("--write-baseline", action="store_true")
    args = parser.parse_args(argv)
    root: Path = args.root
    ledger = root / BASELINE
    baseline = json.loads(ledger.read_text(encoding="utf-8")) if ledger.exists() else {}
    current = scan(root)
    rises, falls = compare(current, baseline)
    if rises:
        print(
            "rule MAC-CONTROLS: stock controls were added to the Mac app's interface. Use the kit in "
            "tasks/mac/Sources/TasksApp/Views/Kit (KitSelect, KitMenuPanel, KitSwitch, KitTextField, "
            "Overlays.confirm, ...) instead:"
        )
        for line in rises:
            print(f"  {line}")
        return 1
    if args.write_baseline:
        ledger.write_text(json.dumps(current, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        print(f"wrote {BASELINE}")
        return 0
    if falls:
        print("rule MAC-CONTROLS: fewer stock controls than the ledger records (record them with --write-baseline):")
        for line in falls:
            print(f"  {line}")
    total = sum(sum(found.values()) for found in current.values())
    print(f"rule MAC-CONTROLS: {total} stock control uses left in {len(current)} files, none new")
    return 0


if __name__ == "__main__":
    sys.exit(main())
