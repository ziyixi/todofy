#!/usr/bin/env python3
"""Keeps the browser's own controls out of the web interfaces (rule UI-KIT).

Every web interface draws its controls with the component kit (@ziyixi/ui-kit for React, @ziyixi/ui-dom builders for
plain TypeScript): the browser's select box, date and time pickers, check boxes, radio buttons and its confirm /
alert / prompt windows look different in every browser and nothing like the kit (packages/ui-kit/components.toml lists
what replaces each). This check counts them per file and kind in the interfaces' TypeScript and HTML and compares the
counts with tools/web-controls/web_controls_baseline.json, which freezes the uses from before the rule: a count may
fall (the check says so), never rise, and a file or kind the ledger does not list has none. The kit's own packages and
its documentation site are exempt (they wrap the native elements in drawn chrome), and so are tests.

It also keeps the kit's registry honest about the Mac app: every Mac name in packages/ui-kit/components.toml must be
declared in a Swift source, so the site never points at a Mac control that does not exist.

Run from the repository root (Bazel runs it as //tools/web-controls:check with a manifest of the sources):

    python3 tools/web-controls/check_web_controls.py [--write-baseline]

--write-baseline records lower counts after a fix; it refuses to record a rise (it only writes a missing ledger
whole, which opened the rule).
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import tomllib
from pathlib import Path

BASELINE = "tools/web-controls/web_controls_baseline.json"
REGISTRY = "packages/ui-kit/components.toml"
EXTENSIONS = (".ts", ".tsx", ".mts", ".html")
# The kit, its documentation site, the website (its own static checks), the private checkout and tooling.
EXEMPT_PREFIXES = (
    "packages/ui-kit/",
    "packages/ui-dom/",
    "ui/",
    "website/",
    "private/",
    "tools/",
    ".github/",
)
TEST_PARTS = re.compile(r"(^|/)(test|tests|e2e|__tests__|fixtures)/|\.(test|spec)\.m?tsx?$|\.d\.ts$")
INPUT_TYPE = r"""(?:\btype\s*=\s*\{?\s*|\btype\s*:\s*|\.type\s*=\s*)['"](KINDS)['"]"""
PATTERNS = {
    "select": r"""<select\b|\b(?:el|h|createElement)\(\s*['"]select['"]""",
    "date-input": INPUT_TYPE.replace("KINDS", "date|datetime-local|time|month|week"),
    "checkbox": INPUT_TYPE.replace("KINDS", "checkbox"),
    "radio": INPUT_TYPE.replace("KINDS", "radio"),
    "browser-dialog": r"""\bwindow\.(?:confirm|alert|prompt)\s*\(""",
}
COMPILED = {name: re.compile(pattern) for name, pattern in PATTERNS.items()}
# Comments do not count: block comments (JSX's `{/* */}` too) and line comments, not the `//` of a URL.
COMMENTS = re.compile(r"/\*.*?\*/|(?<![:'\"\w])//[^\n]*", re.DOTALL)
SWIFT_DECLARATION = r"\b(?:struct|class|enum|func|var|let|protocol|actor|typealias)\s+{name}\b"


def count(text: str) -> dict[str, int]:
    """Uses of each browser control in one source file, comments ignored."""
    code = COMMENTS.sub("", text)
    found: dict[str, int] = {}
    for name, pattern in COMPILED.items():
        hits = len(pattern.findall(code))
        if hits:
            found[name] = hits
    return found


def counted(name: str) -> bool:
    """Whether a repository-relative path is an interface source this rule counts."""
    return name.endswith(EXTENSIONS) and not name.startswith(EXEMPT_PREFIXES) and not TEST_PARTS.search(name)


def scan(root: Path, files: list[str]) -> dict[str, dict[str, int]]:
    """Counts per repository-relative file, only files that use a browser control."""
    result: dict[str, dict[str, int]] = {}
    for name in sorted(files):
        if not counted(name):
            continue
        found = count((root / name).read_text(encoding="utf-8"))
        if found:
            result[name] = dict(sorted(found.items()))
    return result


def missing_mac_names(registry: str, swift_sources: list[str]) -> list[str]:
    """`component id: name` for every Mac name in the registry that no Swift source declares."""
    missing: list[str] = []
    for component in tomllib.loads(registry).get("component", []):
        for mac in component.get("mac", []):
            declared = re.compile(SWIFT_DECLARATION.format(name=re.escape(mac)))
            if not any(declared.search(source) for source in swift_sources):
                missing.append(f"{component['id']}: {mac}")
    return missing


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


def repository_files(root: Path, manifest: Path | None) -> list[str]:
    """The repository's files: Bazel's source manifest, else what git tracks."""
    if manifest is not None:
        return list(json.loads(manifest.read_text(encoding="utf-8")))
    listing = subprocess.run(["git", "ls-files", "-z"], cwd=root, check=True, capture_output=True, text=True)
    return [name for name in listing.stdout.split("\0") if name]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--root", type=Path, default=None)
    parser.add_argument("--manifest", type=Path, help="JSON list of repository-relative files (Bazel)")
    parser.add_argument("--baseline", type=Path, default=None, help="ledger path (defaults to BASELINE under --root)")
    parser.add_argument(
        "--root-from-baseline",
        action="store_true",
        help="use the baseline file's directory as the repository root (for external Bazel repositories)",
    )
    parser.add_argument(
        "--skip-mac-registry",
        action="store_true",
        help="skip the Mac UI registry check (for repositories without the Mac app)",
    )
    parser.add_argument("--write-baseline", action="store_true")
    args = parser.parse_args(argv)
    if args.root_from_baseline:
        if args.baseline is None:
            parser.error("--root-from-baseline requires --baseline")
        root = args.baseline.parent
        ledger = args.baseline
    else:
        root = args.root if args.root is not None else Path.cwd()
        ledger = args.baseline if args.baseline is not None else root / BASELINE
    files = repository_files(root, args.manifest)
    if not args.skip_mac_registry:
        swift = [(root / name).read_text(encoding="utf-8") for name in files if name.endswith(".swift")]
        missing = missing_mac_names((root / REGISTRY).read_text(encoding="utf-8"), swift)
        if missing:
            print(f"rule UI-KIT: {REGISTRY} names Mac controls that no Swift source declares:")
            for line in missing:
                print(f"  {line}")
            return 1
    baseline = json.loads(ledger.read_text(encoding="utf-8")) if ledger.exists() else {}
    current = scan(root, files)
    if args.write_baseline and not ledger.exists():
        # Opening the rule: the first ledger freezes what is there.
        ledger.write_text(json.dumps(current, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        print(f"wrote {ledger}")
        return 0
    rises, falls = compare(current, baseline)
    if rises:
        print(
            "rule UI-KIT: browser controls were added to a web interface. Draw them with the kit instead "
            "(@ziyixi/ui-kit Select, Checkbox or Switch, Segmented for a radio group, useKit().confirm; @ziyixi/ui-dom "
            "for plain TypeScript; packages/ui-kit/components.toml lists them). A control the kit lacks, such as a "
            "date picker, joins the kit first:"
        )
        for line in rises:
            print(f"  {line}")
        return 1
    if args.write_baseline:
        ledger.write_text(json.dumps(current, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        print(f"wrote {ledger}")
        return 0
    if falls:
        print("rule UI-KIT: fewer browser controls than the ledger records (record them with --write-baseline):")
        for line in falls:
            print(f"  {line}")
    total = sum(sum(found.values()) for found in current.values())
    print(f"rule UI-KIT: {total} browser control uses left in {len(current)} files, none new")
    return 0


if __name__ == "__main__":
    sys.exit(main())
