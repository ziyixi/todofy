"""Raw clock columns are read only where the config allows: python3 check_clock_reads.py <clock_reads.json>

A research consumer that compares a filing's raw acceptance instant (`accepted_at`) with a decision reads the filing
before it is public (contract research-clock-v1: public = max(accepted_at, 06:00 New York on filing_date)). This scan
finds every read of a raw clock name in a package's Python source (a name, attribute, keyword argument or string
constant spelled like one of `names`) and requires it to sit in a function the config registers (one that turns the
raw clock into the contract's clock and runs the contract's cases) or in the config's baseline of older reads.

Ratchet. `baseline` maps `path::function` to the number of reads it may still hold. A new read anywhere else, or more
reads than the baseline allows, fails: compute the public instant with a registered function instead, or register a
new function together with a test that runs the contract's cases. Fewer reads than the baseline passes and says so;
lower it with `--write-baseline` so the gain is kept. A stale entry does not fail, so two branches that each remove a
read merge green. A registered function that reads no raw clock any more fails (drop it from `registered`), and so
does a source directory without Python files (the test's data must hold the sources it scans).

Bazel: `clock_reads_test` in defs.bzl runs this on a package's config and sources, in this repository or the private
one.

Config (JSON, beside the package): {"contract": ..., "names": [...], "sources": [dirs relative to the config],
"registered": ["path::function", ...], "baseline": {"path::function": count}}; paths are relative to the config's
directory and `function` is the dotted chain of enclosing classes and functions, or `<module>`.
Standard library only.
"""

from __future__ import annotations

import argparse
import ast
import json
import sys
from collections import Counter
from pathlib import Path


def reads(source: str, names: frozenset[str]) -> Counter:
    """Reads of `names` per enclosing `function` chain (`<module>` at top level)."""
    found: Counter = Counter()

    class Visitor(ast.NodeVisitor):
        def __init__(self) -> None:
            self.scope: list[str] = []

        def scoped(self, node: ast.AST, name: str) -> None:
            self.scope.append(name)
            self.generic_visit(node)
            self.scope.pop()

        def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
            self.scoped(node, node.name)

        def visit_AsyncFunctionDef(self, node: ast.AsyncFunctionDef) -> None:
            self.scoped(node, node.name)

        def visit_ClassDef(self, node: ast.ClassDef) -> None:
            self.scoped(node, node.name)

        def hit(self) -> None:
            found[".".join(self.scope) or "<module>"] += 1

        def visit_Name(self, node: ast.Name) -> None:
            if node.id in names:
                self.hit()

        def visit_Attribute(self, node: ast.Attribute) -> None:
            if node.attr in names:
                self.hit()
            self.generic_visit(node)

        def visit_keyword(self, node: ast.keyword) -> None:
            if node.arg in names:
                self.hit()
            self.generic_visit(node)

        def visit_Constant(self, node: ast.Constant) -> None:
            if isinstance(node.value, str) and node.value in names:
                self.hit()

    Visitor().visit(ast.parse(source))
    return found


def scan(config_path: Path) -> tuple[dict, Counter]:
    config = json.loads(config_path.read_text(encoding="utf-8"))
    root = config_path.parent
    names = frozenset(config["names"])
    counts: Counter = Counter()
    for directory in config["sources"]:
        paths = sorted((root / directory).rglob("*.py"))
        if not paths:
            raise SystemExit(f"{config_path}: no Python files under {directory}")
        for path in paths:
            relative = path.relative_to(root).as_posix()
            for function, count in reads(
                path.read_text(encoding="utf-8"), names
            ).items():
                counts[f"{relative}::{function}"] += count
    return config, counts


def check(config: dict, counts: Counter) -> tuple[list[str], list[str]]:
    """Failures (new or extra reads) and gains (baseline entries with fewer reads now)."""
    registered = set(config["registered"])
    baseline = config["baseline"]
    failures, gains = [], []
    for site in sorted(registered - set(counts)):
        failures.append(
            f"{site}: registered but reads none of {sorted(config['names'])}; drop it from registered"
        )
    for site, count in sorted(counts.items()):
        if site in registered:
            continue
        allowed = baseline.get(site, 0)
        if count > allowed:
            failures.append(
                f"{site}: {count} reads of {sorted(config['names'])}, {allowed} allowed"
            )
    for site, allowed in sorted(baseline.items()):
        if counts.get(site, 0) < allowed:
            gains.append(f"{site}: {counts.get(site, 0)} reads, baseline {allowed}")
    return failures, gains


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("config", type=Path)
    parser.add_argument(
        "--write-baseline",
        action="store_true",
        help="rewrite the baseline with today's reads",
    )
    args = parser.parse_args(argv)
    config, counts = scan(args.config)
    if args.write_baseline:
        registered = set(config["registered"])
        config["baseline"] = {
            site: count
            for site, count in sorted(counts.items())
            if site not in registered
        }
        args.config.write_text(json.dumps(config, indent=2) + "\n", encoding="utf-8")
        print(f"{args.config}: baseline holds {len(config['baseline'])} sites")
        return 0
    failures, gains = check(config, counts)
    for line in gains:
        print(f"lower the baseline (--write-baseline): {line}")
    for line in failures:
        print(f"refused: {line}", file=sys.stderr)
    if failures:
        print(
            f"Raw clock columns may be read only in registered functions ({config['contract']}); compute the public "
            "instant with one of them.",
            file=sys.stderr,
        )
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
