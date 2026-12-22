"""Shared code stays shared: python3 -m unittest discover -s .github/scripts

This is rule SHARED-CODE of tools/rules/rules.toml (what it means, its ledger, how to fix a failure).

Root AGENTS.md: when a second app needs the same code it moves to packages/ (runtime) or tools/ (tests, build, deploy);
a third copy is refused. Two checks hold that line.

Copy ratchet. Every app of the service catalog and every directory under packages/, tools/ and proto/ is an owner.
The TypeScript, JavaScript and Python files of each owner are read as tokens with comments removed. A run of
WINDOW tokens that also occurs, token for token, in a different owner is a copied stretch; each owner's count is the
number of its lines inside such stretches, kept apart for sources and tests. shared_code_baseline.json holds the
counts as they stand. With "enforce" true, an owner whose count rises more than SLACK lines above its baseline fails:
move the code to a package (or a tools/ target for tests) rather than copy it. The slack lets an edit inside a stretch
that is already copied, or an incidental match, pass without touching the baseline; a copied function is longer, and
the count can never creep past baseline plus slack. Past the slack there is no exception, not even for an incidental
match: AGENTS.md never lets a ledger writer pass a new problem and the ledger never records a rise, so the stretch
moves to shared code. A change that removes copies runs
`python3 .github/scripts/test_shared_code.py --write-baseline` so the gain is kept. It only lowers the ledger: each
owner keeps the smaller of its baseline and today's count, an owner at zero leaves, and an owner without an entry
never joins (it stays held at 0 + SLACK), so a rise within the slack is never recorded. Only a missing ledger, or one
written for another window, takes today's counts whole. While "enforce" is false the check only reports.

Layering. BUILD and .bzl labels follow the same boundary as imports (test_app_isolation.py covers the imports): an app
names no other app's targets, shared code under packages/, proto/ and contracts/ names no app, and the website names
no shared package but proto/. tools/ and the repository root may be named by everyone. The few existing exceptions are
listed in LAYERING_EXCEPTIONS with their reason; an exception that no longer occurs must be removed.

Standard library only (Python 3.11+ for tomllib, which the service catalog loader needs).
"""

from __future__ import annotations

import argparse
import ast
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
import zlib
from collections import Counter, defaultdict
from pathlib import Path, PurePosixPath

try:
    import tomllib  # noqa: F401  (the catalog loader needs it)
except ModuleNotFoundError:
    if os.environ.get("GITHUB_ACTIONS") == "true":
        raise
    raise unittest.SkipTest(
        f"test_shared_code needs Python 3.11+ (tomllib), this is {sys.version.split()[0]}: "
        "uv run --locked --only-group ci python -m unittest discover -s .github/scripts"
    ) from None

REPO = Path(__file__).absolute().parents[2]
sys.path.insert(0, str(REPO / "tools" / "service-catalog"))
from catalog import load_catalog  # noqa: E402  # importable once the line above extends sys.path

BASELINE = Path(__file__).with_name("shared_code_baseline.json")
APPS = frozenset(load_catalog(REPO).apps)
SHARED = frozenset({"packages", "proto", "contracts"})
# The website's own boundary (docs/architecture.md, Website): of the shared code it uses only proto/.
SHARED_FOR = {"website": frozenset({"proto"})}

# Copy ratchet --------------------------------------------------------------------------------------------------------

WINDOW = 70
# Lines an owner's count may rise above its baseline before the ratchet fails (see the module docstring).
SLACK = 20
KINDS = ("source", "test")
# One window in SAMPLE is remembered (chosen by its hash, so the choice is the same in every copy). A copied stretch
# of WINDOW tokens or more still has a sampled window every few tokens; this keeps the table a quarter of the size.
# A token's number is a hash of its text, never its place in a shared vocabulary, so which windows are sampled does not
# depend on which other files exist or the order they are read in (otherwise an unrelated change moves the counts).
SAMPLE = 4
SUFFIXES = frozenset({".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go"})
TEST_DIRS = frozenset({"test", "tests", "__tests__", "testdata"})
TEST_NAME = re.compile(r"\.(?:test|spec)\.|^test_|_test\.(?:py|go)$")
# Copied on purpose and checked as copies elsewhere: contract fixtures and the vendored schemas in contracts/.
SKIP_DIRS = frozenset({"node_modules", "fixtures"})
TOKEN = re.compile(
    r"""[A-Za-z_$][A-Za-z0-9_$]*|\d[\d_.xXa-fA-F]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\S"""
)
JS_COMMENT = re.compile(r"//[^\n]*|/\*.*?\*/", re.DOTALL)
PY_COMMENT = re.compile(r"#[^\n]*")
MOD = (1 << 61) - 1
BASE = 1_000_003


def tracked_files() -> list[PurePosixPath]:
    """Committed and new (not ignored) files, so generated code and node_modules are never read."""
    out = subprocess.run(
        ["git", "-C", str(REPO), "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        check=True,
        capture_output=True,
    ).stdout.decode()
    return [PurePosixPath(name) for name in out.split("\0") if name and (REPO / name).is_file()]


def owner_of(path: PurePosixPath) -> str | None:
    parts = path.parts
    if parts[0] in APPS:
        return parts[0]
    if parts[0] == "proto":
        return "proto"
    if parts[0] in ("packages", "tools") and len(parts) > 2:
        return f"{parts[0]}/{parts[1]}"
    return None


def kind_of(path: PurePosixPath) -> str:
    if TEST_DIRS.intersection(path.parts[:-1]) or TEST_NAME.search(path.name):
        return "test"
    return "source"


class Source:
    __slots__ = ("kind", "owner", "path", "sampled", "text")

    def __init__(self, path: PurePosixPath, owner: str, kind: str, text: str, sampled: list[tuple[int, int]]):
        self.path, self.owner, self.kind, self.text, self.sampled = path, owner, kind, text, sampled

    def token_lines(self) -> list[int]:
        """The line of each token. Only a file with a copied stretch needs them, so they are not kept."""
        lines = []
        line, last = 1, 0
        for match in TOKEN.finditer(self.text):
            line += self.text.count("\n", last, match.start())
            last = match.start()
            lines.append(line)
        return lines


class TokenNumbers(dict[str, int]):
    def __missing__(self, word: str) -> int:
        number = self[word] = zlib.crc32(word.encode("utf-8"))
        return number


def sampled_windows(tokens: list[int]) -> list[tuple[int, int]]:
    """(first token, hash) of every sampled window of WINDOW tokens, by a hash that rolls over them."""
    if len(tokens) < WINDOW:
        return []
    value = 0
    for token in tokens[:WINDOW]:
        value = (value * BASE + token) % MOD
    sampled = [(0, value)] if value % SAMPLE == 0 else []
    power = pow(BASE, WINDOW, MOD)
    for start, (left, joined) in enumerate(zip(tokens, tokens[WINDOW:], strict=False), 1):
        value = (value * BASE + joined - left * power) % MOD
        if value % SAMPLE == 0:
            sampled.append((start, value))
    return sampled


def read_sources(files: list[PurePosixPath], root: Path) -> list[Source]:
    numbers = TokenNumbers()
    sources = []
    for path in files:
        if path.suffix not in SUFFIXES or SKIP_DIRS.intersection(path.parts):
            continue
        owner = owner_of(path)
        if owner is None:
            continue
        text = (root / path).read_text(encoding="utf-8", errors="replace")
        comment = PY_COMMENT if path.suffix == ".py" else JS_COMMENT
        text = comment.sub(lambda m: "\n" * m.group(0).count("\n"), text)
        sampled = sampled_windows([numbers[word] for word in TOKEN.findall(text)])
        sources.append(Source(path, owner, kind_of(path), text, sampled))
    return sources


def measure(
    files: list[PurePosixPath], root: Path = REPO
) -> tuple[dict[str, Counter], dict[tuple[str, str], int], dict[str, Counter]]:
    """(lines in copied stretches per kind and owner, lines per owner pair, lines per file and partner owner)."""
    sources = read_sources(files, root)
    first: dict[int, str] = {}
    shared = "\0shared"
    for source in sources:
        for _, value in source.sampled:
            seen = first.get(value)
            if seen is None:
                first[value] = source.owner
            elif seen != source.owner and seen != shared:
                first[value] = shared
    partners: dict[int, set[str]] = {value: set() for value, seen in first.items() if seen == shared}
    del first
    for source in sources:
        for _, value in source.sampled:
            if value in partners:
                partners[value].add(source.owner)
    counts: dict[str, Counter] = {"source": Counter(), "test": Counter()}
    pairs: Counter = Counter()
    by_file: dict[str, Counter] = defaultdict(Counter)
    for source in sources:
        marked: set[int] = set()
        with_partner: dict[str, set[int]] = defaultdict(set)
        copied = [(start, partners[value]) for start, value in source.sampled if value in partners]
        lines = source.token_lines() if copied else []
        for start, owners in copied:
            span = set(lines[start : start + WINDOW])
            marked |= span
            for other in owners - {source.owner}:
                with_partner[other] |= span
        if marked:
            counts[source.kind][source.owner] += len(marked)
            for other, span in with_partner.items():
                pairs[tuple(sorted((source.owner, other)))] += len(span)
                by_file[str(source.path)][other] += len(span)
    return counts, dict(pairs), by_file


def read_baseline(path: Path = BASELINE) -> dict:
    data = json.loads(path.read_text(encoding="utf-8"))
    if set(data) != {"enforce", "window_tokens", "lines"} or not isinstance(data["enforce"], bool):
        raise ValueError(f"{path.name} needs exactly enforce, window_tokens and lines")
    if data["window_tokens"] != WINDOW or set(data["lines"]) != set(KINDS):
        raise ValueError(f"{path.name} was written for another window or kinds; rewrite it with --write-baseline")
    for kind, owners in data["lines"].items():
        if not all(isinstance(n, int) and n > 0 for n in owners.values()) or list(owners) != sorted(owners):
            raise ValueError(f"{path.name} lines.{kind} holds sorted owners with positive counts")
    return data


def lowered(counts: dict[str, Counter], lines: dict[str, dict[str, int]]) -> dict[str, dict[str, int]]:
    """The baseline's lines with each owner lowered to today's count: none rises, an owner at zero leaves, and an owner
    without an entry never joins (it stays held at 0 + SLACK)."""
    return {
        kind: {
            owner: min(frozen, counts[kind].get(owner, 0))
            for owner, frozen in sorted(lines[kind].items())
            if counts[kind].get(owner, 0) > 0
        }
        for kind in KINDS
    }


def write_baseline(counts: dict[str, Counter], path: Path = BASELINE) -> None:
    """Keep the gain of removed copies; the ledger only falls. A missing ledger, or one written for another window or
    kinds, holds nothing to compare with: today's counts start it (a missing one starts with enforce false)."""
    stored = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    if stored.get("window_tokens") == WINDOW and set(stored.get("lines", {})) == set(KINDS):
        baseline = read_baseline(path)
        enforce, lines = baseline["enforce"], lowered(counts, baseline["lines"])
    else:
        enforce = stored.get("enforce") is True
        lines = {kind: dict(sorted(counts[kind].items())) for kind in KINDS}
    data = {"enforce": enforce, "window_tokens": WINDOW, "lines": lines}
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def report(counts: dict[str, Counter], pairs: dict, baseline: dict) -> list[str]:
    lines = []
    for kind in ("source", "test"):
        before, now = sum(baseline["lines"][kind].values()), sum(counts[kind].values())
        lines.append(f"{kind}: {now} lines in copied stretches (baseline {before})")
    lines.append(
        "largest owner pairs: "
        + ", ".join(f"{a}+{b} {n}" for (a, b), n in sorted(pairs.items(), key=lambda item: (-item[1], item[0]))[:8])
    )
    return lines


def over_baseline(counts: dict[str, Counter], baseline: dict) -> list[tuple[str, str, int, int]]:
    rises = []
    for kind in ("source", "test"):
        allowed = baseline["lines"][kind]
        for owner, now in sorted(counts[kind].items()):
            if now > allowed.get(owner, 0) + SLACK:
                rises.append((kind, owner, allowed.get(owner, 0), now))
    return rises


# Layering -----------------------------------------------------------------------------------------------------------

LABEL_PREFIX = re.compile(r"@?//([A-Za-z0-9_.+=,@~/-]*)")
VISIBILITY_SUFFIXES = (":__pkg__", ":__subpackages__")
EXPANSION = re.compile(r"\$\((?:rootpaths?|locations?|execpaths?|rlocationpaths?)\s+(@?//[^)\s]+)\)")
# (file, target package) -> reason. Keep the reason specific; remove an entry once the edge is gone.
LAYERING_EXCEPTIONS = {
    ("platform/BUILD.bazel", "newsletter/src/newsletter"): (
        "VPS bootstrap reads the environment names the Newsletter settings module accepts, to filter its private Secret"
    ),
    ("proto/tools/BUILD.bazel", "todofy/api"): (
        "the schema golden test compares proto's generated schemas with Todofy's committed summary and "
        "recommendation schemas"
    ),
}


def labels(text: str) -> list[str]:
    """Every workspace label written as a string in a BUILD or .bzl file, including $(location ...) expansions."""
    found = []
    for node in ast.walk(ast.parse(text)):
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            value = node.value
            if value.startswith(("//", "@//")):
                found.append(value)
            found.extend(EXPANSION.findall(value))
    return found


def target_package(label: str) -> str | None:
    match = LABEL_PREFIX.match(label)
    # Visibility grants (//visibility:*, :__pkg__, :__subpackages__) let another package in; they are no dependency.
    if not match or label.startswith(("//visibility:", "@//visibility:")) or label.endswith(VISIBILITY_SUFFIXES):
        return None
    return match.group(1)


def layering_problems(files: list[PurePosixPath], root: Path = REPO) -> tuple[list[str], set[tuple[str, str]]]:
    problems, used = [], set()
    for path in files:
        if path.name not in ("BUILD.bazel", "BUILD") and path.suffix != ".bzl":
            continue
        top = path.parts[0] if len(path.parts) > 1 else ""
        if top not in APPS and top not in SHARED:
            continue
        for label in labels((root / path).read_text(encoding="utf-8")):
            package = target_package(label)
            if package is None:
                continue
            target = package.split("/")[0]
            if top in APPS:
                allowed = SHARED_FOR.get(top, SHARED)
                bad = (target in APPS and target != top) or (target in SHARED and target not in allowed)
            else:
                bad = target in APPS
            if not bad:
                continue
            key = (str(path), package)
            if key in LAYERING_EXCEPTIONS:
                used.add(key)
            else:
                problems.append(f"{path}: {label}")
    return sorted(set(problems)), used


# Tests --------------------------------------------------------------------------------------------------------------


class SharedCodeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.files = tracked_files()

    def test_copies_do_not_grow(self):
        baseline = read_baseline()
        counts, pairs, by_file = measure(self.files)
        print("\n" + "\n".join(f"shared code: {line}" for line in report(counts, pairs, baseline)), file=sys.stderr)
        rises = over_baseline(counts, baseline)
        details = []
        for kind, owner, before, now in rises:
            files = sorted(
                (
                    (path, partners)
                    for path, partners in by_file.items()
                    if owner_of(PurePosixPath(path)) == owner and kind_of(PurePosixPath(path)) == kind
                ),
                key=lambda item: -sum(item[1].values()),
            )[:5]
            where = "; ".join(
                f"{path} (with {', '.join(other for other, _ in partners.most_common(3))})" for path, partners in files
            )
            details.append(f"{owner} {kind}: {before} -> {now} lines in copies; most in {where}")
        if not baseline["enforce"]:
            if details:
                print("shared code (report only): " + " | ".join(details), file=sys.stderr)
            return
        self.assertFalse(
            details,
            "Code copied between apps grew. Move it to packages/ (runtime) or a tools/ target (tests) instead of "
            "copying it. Past the slack there is no exception, not even for an incidental match: AGENTS.md never "
            "lets a ledger writer pass a new problem, and `--write-baseline` only lowers counts (it never raises "
            "one or adds an owner): " + " | ".join(details),
        )

    def test_baseline_names_only_owners(self):
        baseline = read_baseline()
        known = (
            set(APPS)
            | {"proto"}
            | {
                f"{p.parts[0]}/{p.parts[1]}"
                for p in self.files
                if p.parts[0] in ("packages", "tools") and len(p.parts) > 2
            }
        )
        stale = sorted(o for kind in baseline["lines"].values() for o in kind if o not in known)
        self.assertFalse(stale, f"{BASELINE.name} names owners that no longer exist: {stale}")

    def test_build_labels_follow_layers(self):
        problems, used = layering_problems(self.files)
        self.assertFalse(
            problems,
            "BUILD labels cross the app boundary (apps name only their own targets, packages/, proto/, contracts/, "
            "tools/ and the root; shared code names no app): " + "; ".join(problems),
        )
        unused = sorted(set(LAYERING_EXCEPTIONS) - used)
        self.assertFalse(unused, f"Remove the layering exceptions that no longer occur: {unused}")

    def test_counts_a_planted_copy(self):
        body = "\n".join(f"export function f{i}(a, b) {{\n  return a + b * {i};\n}}" for i in range(12))
        files = {
            "mailsort/worker/src/a.ts": "// original\n" + body,
            "watch/worker/src/b.ts": "/* copied\n   here */\n" + body.replace(";\n}", "; }"),
            "watch/worker/test/b.test.ts": body,
            "links/worker/src/c.ts": body.replace("a + b", "b - a"),
        }
        with tempfile.TemporaryDirectory() as tmp:
            for name, text in files.items():
                (Path(tmp) / name).parent.mkdir(parents=True, exist_ok=True)
                (Path(tmp) / name).write_text(text)
            counts, pairs, by_file = measure([PurePosixPath(name) for name in files], Path(tmp))
        # One window in SAMPLE is sampled, so a stretch's first or last few tokens may fall outside every sampled
        # window.
        self.assertIn(counts["source"]["mailsort"], range(body.count("\n") - 1, body.count("\n") + 2))
        self.assertGreater(counts["source"]["watch"], 0)
        self.assertGreater(counts["test"]["watch"], 0)
        self.assertNotIn("links", counts["source"])
        self.assertEqual(set(pairs), {("mailsort", "watch")})
        self.assertEqual(set(by_file["mailsort/worker/src/a.ts"]), {"watch"})

    def test_counts_do_not_depend_on_other_files_or_order(self):
        body = "\n".join(f"export function g{i}(x, y) {{\n  return x * y - {i};\n}}" for i in range(12))
        files = {
            "mailsort/worker/src/a.ts": body,
            "watch/worker/src/b.ts": body,
            "links/worker/src/unrelated.ts": "\n".join(f"const z{i} = [{i}, 'w{i}', q{i}];" for i in range(60)),
        }
        with tempfile.TemporaryDirectory() as tmp:
            for name, text in files.items():
                (Path(tmp) / name).parent.mkdir(parents=True, exist_ok=True)
                (Path(tmp) / name).write_text(text)
            pair = [PurePosixPath("mailsort/worker/src/a.ts"), PurePosixPath("watch/worker/src/b.ts")]
            alone = measure(pair, Path(tmp))
            first = measure([PurePosixPath("links/worker/src/unrelated.ts"), *reversed(pair)], Path(tmp))
        self.assertEqual(alone, first)

    def test_a_rise_within_the_slack_passes(self):
        baseline = {"enforce": True, "window_tokens": WINDOW, "lines": {"source": {"watch": 100}, "test": {}}}
        within = {"source": Counter({"watch": 100 + SLACK}), "test": Counter()}
        beyond = {"source": Counter({"watch": 101 + SLACK, "links": SLACK + 1}), "test": Counter({"recall": SLACK})}
        self.assertEqual(over_baseline(within, baseline), [])
        self.assertEqual(
            over_baseline(beyond, baseline), [("source", "links", 0, SLACK + 1), ("source", "watch", 100, 101 + SLACK)]
        )

    def test_write_baseline_only_lowers(self):
        # The fix command after removing copies keeps each fall, but a rise within the slack and an owner without an
        # entry stay unrecorded: they remain held at baseline + SLACK and 0 + SLACK.
        frozen = {"source": {"dashboard": 162, "links": 164, "watch": 393}, "test": {"tasks": 159, "watch": 728}}
        today = {
            "source": Counter({"dashboard": 166, "links": 150, "ui": 12, "watch": 393}),
            "test": Counter({"tasks": 167, "ui": 12}),
        }
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / BASELINE.name
            path.write_text(json.dumps({"enforce": True, "window_tokens": WINDOW, "lines": frozen}))
            write_baseline(today, path)
            written = path.read_text(encoding="utf-8")
            data = read_baseline(path)
        self.assertEqual(
            data["lines"], {"source": {"dashboard": 162, "links": 150, "watch": 393}, "test": {"tasks": 159}}
        )
        self.assertTrue(data["enforce"])
        self.assertEqual(written, json.dumps(data, indent=2, ensure_ascii=False) + "\n")
        self.assertEqual(over_baseline(today, data), [])

    def test_a_new_ledger_or_window_takes_todays_counts(self):
        today = {"source": Counter({"watch": 30, "links": 25}), "test": Counter()}
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / BASELINE.name
            write_baseline(today, path)
            first = read_baseline(path)
            other = {"enforce": True, "window_tokens": WINDOW + 10, "lines": {"source": {"watch": 5}, "test": {}}}
            path.write_text(json.dumps(other))
            write_baseline(today, path)
            second = read_baseline(path)
        self.assertEqual(
            first,
            {"enforce": False, "window_tokens": WINDOW, "lines": {"source": {"links": 25, "watch": 30}, "test": {}}},
        )
        self.assertEqual(second, {**first, "enforce": True})

    def test_layering_flags_crossing_labels(self):
        files = {
            "mailsort/BUILD.bazel": (
                'js_library(name = "a", deps = ["//packages/edge-auth", "//tools/bazel:x", "//:node_modules/y", '
                '"//watch/worker:lib"], visibility = ["//watch:__pkg__"])\n'
                'genrule(name = "g", cmd = "cat $(location //recall:x) > $@", outs = ["o"])'
            ),
            "packages/kit/BUILD.bazel": 'filegroup(name = "k", srcs = ["//mailsort:a", "//proto:schemas"])',
            "website/BUILD.bazel": 'filegroup(name = "w", srcs = ["//packages/ui-tokens", "//proto:schemas"])',
            "tools/x/BUILD.bazel": 'filegroup(name = "t", srcs = ["//mailsort:a"])',
        }
        with tempfile.TemporaryDirectory() as tmp:
            for name, text in files.items():
                (Path(tmp) / name).parent.mkdir(parents=True, exist_ok=True)
                (Path(tmp) / name).write_text(text)
            problems, used = layering_problems([PurePosixPath(name) for name in files], Path(tmp))
        self.assertEqual(
            problems,
            [
                "mailsort/BUILD.bazel: //recall:x",
                "mailsort/BUILD.bazel: //watch/worker:lib",
                "packages/kit/BUILD.bazel: //mailsort:a",
                "website/BUILD.bazel: //packages/ui-tokens",
            ],
        )
        self.assertEqual(used, set())


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument(
        "--write-baseline", action="store_true", help="lower the baseline to today's counts (never raise or add one)"
    )
    args = parser.parse_args()
    counts, pairs, _ = measure(tracked_files())
    if args.write_baseline:
        write_baseline(counts)
    for line in report(counts, pairs, read_baseline()):
        print(line)


if __name__ == "__main__":
    main()
