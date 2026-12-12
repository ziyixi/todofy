"""Check a Lean contract: it compiles with warnings as errors, and every theorem rests only on allowed axioms.

usage: check_lean.py <lean> <source.lean> [--axiom NAME ...]

Lean's kernel checks every proof, so a file that compiles is proved, except where it was told to trust something:
`sorry` (a warning, made an error here), a declared `axiom`, `native_decide` (the axiom `Lean.ofReduceBool`), or
code that runs differently from or outside what was proved (`implemented_by`, `extern`, `unsafe`, `partial`,
`initialize`, `@[init]`). The check refuses those declarations in the source, then appends `#print axioms` for every
theorem and fails on any axiom outside the allowed list (by default Lean's three standard ones). Standard library only.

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
_ATTRS = r"(?:@\[[^\]]*\]\s*)*"
_VIS = r"(?:private\s+|protected\s+)?"

# Declarations that make Lean trust something it did not check, or run code other than what was proved.
FORBIDDEN = {
    "axiom": re.compile(rf"^\s*{_ATTRS}{_VIS}axiom\b", re.MULTILINE),
    "implemented_by": re.compile(r"\bimplemented_by\b"),
    "extern": re.compile(r"@\[\s*extern\b"),
    "unsafe": re.compile(rf"^\s*{_ATTRS}{_VIS}unsafe\b", re.MULTILINE),
    "partial": re.compile(rf"^\s*{_ATTRS}{_VIS}partial\b", re.MULTILINE),
    "initialize": re.compile(rf"^\s*{_ATTRS}{_VIS}(?:builtin_)?initialize\b", re.MULTILINE),
    "init attr": re.compile(r"@\[\s*(?:builtin_)?init\b"),
    "debug option": re.compile(r"\bset_option\s+debug\."),
}
SCOPE = re.compile(r"^\s*(namespace|section|end)\b[ \t]*([A-Za-z_][\w.]*)?", re.MULTILINE)
THEOREM = re.compile(rf"^\s*{_ATTRS}{_VIS}(?:theorem|lemma)\s+([A-Za-z_][\w.']*)")
AXIOMS = re.compile(r"^'([^']+)' (?:depends on axioms: \[([^\]]*)\]|does not depend on any axioms)$")


def _skip_string(text: str, i: int, out: list[str]) -> int:
    """Copy a double-quoted string literal starting at `i` verbatim; returns index after closing quote."""
    out.append(text[i])
    i += 1
    n = len(text)
    while i < n:
        ch = text[i]
        out.append(ch)
        if ch == "\\" and i + 1 < n:
            out.append(text[i + 1])
            i += 2
            continue
        i += 1
        if ch == '"':
            break
    return i


def _skip_block_comment(text: str, i: int, out: list[str]) -> int:
    """Skip a possibly nested `/- ... -/` block comment starting at `i`, preserving newlines."""
    depth = 1
    i += 2
    n = len(text)
    while i < n and depth > 0:
        if text[i : i + 2] == "/-":
            depth += 1
            i += 2
        elif text[i : i + 2] == "-/":
            depth -= 1
            i += 2
        else:
            if text[i] == "\n":
                out.append("\n")
            i += 1
    return i


def strip_comments(text: str) -> str:
    """The source without comments (doc and nested block comments included), leaving string literals intact."""
    out: list[str] = []
    i, n = 0, len(text)
    while i < n:
        two = text[i : i + 2]
        if text[i] == '"':
            i = _skip_string(text, i, out)
        elif two == "--":
            end = text.find("\n", i)
            i = n if end == -1 else end
        elif two == "/-":
            i = _skip_block_comment(text, i, out)
        else:
            out.append(text[i])
            i += 1
    return "".join(out)


def forbidden(text: str) -> list[str]:
    """The kinds of forbidden declaration that appear in the source."""
    code = strip_comments(text)
    return [kind for kind, pattern in FORBIDDEN.items() if pattern.search(code)]


def declared(text: str, pattern: re.Pattern[str]) -> list[tuple[str, ...]]:
    """Fully qualified names matching `pattern` (plus extra groups), following `namespace`/`section`/`end`."""
    scopes: list[tuple[str, str]] = []
    found: list[tuple[str, ...]] = []
    for line in strip_comments(text).splitlines():
        scope = SCOPE.match(line)
        if scope:
            keyword, name = scope.group(1), scope.group(2) or ""
            if keyword == "end":
                count = len(name.split(".")) if name else 1
                del scopes[max(0, len(scopes) - count) :]
            elif keyword == "namespace" and name:
                scopes.extend(("namespace", part) for part in name.split("."))
            else:
                scopes.append((keyword, name))
            continue
        match = pattern.match(line)
        if match:
            prefix = [part for kind, part in scopes if kind == "namespace" and part]
            fqn = ".".join([*prefix, match.group(1)])
            found.append((fqn, *match.groups()[1:]))
    return found


def theorem_names(text: str) -> list[str]:
    """Fully qualified names of the source's theorems, following `namespace`, `section` and `end`."""
    return [entry[0] for entry in declared(text, THEOREM)]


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
