"""Check a Lean contract: it compiles with warnings as errors, and every theorem rests only on allowed axioms.

usage: check_lean.py <lean> <source.lean> [--axiom NAME ...]

Lean's kernel checks every proof, so a file that compiles is proved, except where it was told to trust something:
`sorry` (a warning, made an error here), a declared `axiom`, `native_decide` (the axiom `Lean.ofReduceBool`), or
code that runs differently from what was proved (`implemented_by`, `extern`, `unsafe`). The check refuses those
declarations in the source, then appends `#print axioms` for every theorem and fails on any axiom outside the allowed
list (by default Lean's three standard ones). Standard library only.

This is rule LEAN-CONTRACT of tools/rules/rules.toml (what it means, its waivers, how to fix a failure).
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

DEFAULT_AXIOMS = ("propext", "Quot.sound", "Classical.choice")

# Declarations that make Lean trust something it did not check, or run code other than what was proved.
FORBIDDEN = {
    "axiom": re.compile(r"^\s*(?:@\[[^\]]*\]\s*)?(?:private\s+|protected\s+)?axiom\b", re.MULTILINE),
    "implemented_by": re.compile(r"\bimplemented_by\b"),
    "extern": re.compile(r"@\[\s*extern\b"),
    "unsafe": re.compile(r"^\s*(?:@\[[^\]]*\]\s*)?(?:private\s+|protected\s+)?unsafe\b", re.MULTILINE),
    "debug option": re.compile(r"\bset_option\s+debug\."),
}
COMMENT = re.compile(r"/-.*?-/|--[^\n]*", re.DOTALL)
SCOPE = re.compile(r"^\s*(namespace|section|end)\b[ \t]*([A-Za-z_][\w.]*)?", re.MULTILINE)
THEOREM = re.compile(r"^\s*(?:@\[[^\]]*\]\s*)?(?:private\s+|protected\s+)?(?:theorem|lemma)\s+([A-Za-z_][\w.']*)")
AXIOMS = re.compile(r"^'([^']+)' (?:depends on axioms: \[([^\]]*)\]|does not depend on any axioms)$")


def strip_comments(text: str) -> str:
    """The source without comments (doc comments included), so prose cannot trip the scans."""
    return COMMENT.sub(lambda match: "\n" * match.group(0).count("\n"), text)


def forbidden(text: str) -> list[str]:
    """The kinds of forbidden declaration that appear in the source."""
    code = strip_comments(text)
    return [kind for kind, pattern in FORBIDDEN.items() if pattern.search(code)]


def theorem_names(text: str) -> list[str]:
    """Fully qualified names of the source's theorems, following `namespace`, `section` and `end`."""
    scopes: list[tuple[str, str]] = []
    names: list[str] = []
    for line in strip_comments(text).splitlines():
        scope = SCOPE.match(line)
        if scope:
            keyword, name = scope.group(1), scope.group(2) or ""
            if keyword == "end":
                if scopes:
                    scopes.pop()
            else:
                scopes.append((keyword, name))
            continue
        theorem = THEOREM.match(line)
        if theorem:
            prefix = [name for keyword, name in scopes if keyword == "namespace" and name]
            names.append(".".join([*prefix, theorem.group(1)]))
    return names


def parse_axioms(output: str) -> dict[str, list[str]]:
    """`#print axioms` answers by theorem; any other output line is an error."""
    found: dict[str, list[str]] = {}
    for line in output.splitlines():
        if not line.strip():
            continue
        match = AXIOMS.match(line.strip())
        if not match:
            raise ValueError(f"unexpected Lean output: {line}")
        found[match.group(1)] = [name.strip() for name in (match.group(2) or "").split(",") if name.strip()]
    return found


def check(lean: str, source: Path, allowed: tuple[str, ...]) -> list[str]:
    """Problems with the contract; empty when it compiles and every theorem rests on allowed axioms."""
    text = source.read_text(encoding="utf-8")
    problems = [f"{source.name}: forbidden declaration ({kind})" for kind in forbidden(text)]
    names = theorem_names(text)
    if not names:
        problems.append(f"{source.name}: no theorems")
    if problems:
        return problems
    prints = "".join(f"\n#print axioms {name}" for name in names)
    with tempfile.TemporaryDirectory(dir=os.environ.get("TEST_TMPDIR")) as tmp:
        checked = Path(tmp, source.name)
        checked.write_text(text + "\n" + prints + "\n", encoding="utf-8")
        result = subprocess.run(
            [lean, "-DwarningAsError=true", str(checked)], capture_output=True, text=True, check=False
        )
    if result.returncode != 0:
        return [f"{source.name}: Lean failed\n{result.stdout}{result.stderr}"]
    try:
        found = parse_axioms(result.stdout)
    except ValueError as error:
        return [f"{source.name}: {error}"]
    for name in names:
        if name not in found:
            problems.append(f"{name}: no axiom report (is the theorem name right?)")
            continue
        extra = sorted(set(found[name]) - set(allowed))
        if extra:
            problems.append(f"{name}: depends on {', '.join(extra)}")
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("lean")
    parser.add_argument("source", type=Path)
    parser.add_argument("--axiom", action="append", dest="axioms", help="an allowed axiom (repeat)")
    args = parser.parse_args(argv)
    allowed = tuple(args.axioms) if args.axioms else DEFAULT_AXIOMS
    problems = check(args.lean, args.source, allowed)
    for problem in problems:
        print(problem, file=sys.stderr)
    if problems:
        print("rule LEAN-CONTRACT (tools/rules/rules.toml)", file=sys.stderr)
    else:
        print(f"{args.source.name}: {len(theorem_names(args.source.read_text(encoding='utf-8')))} theorems checked")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
