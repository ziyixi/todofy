"""The rules registry stays true: python3 -m unittest discover -s .github/scripts

tools/rules/rules.toml lists every repository rule a machine checks (rule RULES): its id, the files that define it, the
checks that enforce it, the ledgers that freeze old findings and the fix. This test holds it to the repository:

- the file holds at most `max_rules` entries (only the owner raises the cap), and nothing else at its top level;
- each entry has the fields, a unique upper-case id and repository paths that exist;
- at least one of a rule's checks names it as `rule <ID>` (in its failure message, or its docstring for a unittest
  module, whose name the failure prints), so a failure leads back to the entry;
- every ledger file of the repository (a `*_baseline.json` or an `eslint-suppressions.json`) belongs to a rule, and
  every registered ledger pattern matches a file;
- AGENTS.md cites every rule as `[规则 ID]`, cites only registered ids and links the registry (docs_audit.py's
  RuleCitations runs that part in docs_test, because Markdown stays out of this audit's inputs).

Standard library only.
"""

from __future__ import annotations

import fnmatch
import re
import subprocess
import tomllib
import unittest
from collections.abc import Callable
from pathlib import Path
from typing import ClassVar

REPO = Path(__file__).absolute().parents[2]
REGISTRY = "tools/rules/rules.toml"
AGENTS = "AGENTS.md"
FIELDS = {"id", "rule", "config", "check", "ledger", "fix"}
TOP_LEVEL = {"max_rules", "rule"}
REQUIRED = {"id", "rule", "check", "fix"}
ID = re.compile(r"[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*")
CITATION = re.compile(r"\[规则 ([^\]]*)\]")
# Files that freeze old findings for a ratchet; a fixture holding such a file for a test is not one.
LEDGER = re.compile(r"(?:^|/)(?:[a-z0-9_]+_baseline\.json|eslint-suppressions\.json)$")
NOT_LEDGERS = ("/fixtures/", "/testdata/", "/test-fixtures/")


def tracked(root: Path = REPO) -> list[str]:
    """Every tracked path, outside the private checkout."""
    out = subprocess.run(["git", "ls-files", "-z"], cwd=root, check=True, capture_output=True).stdout
    return [path for path in out.decode().split("\0") if path and not path.startswith("private/")]


def load(text: str) -> list[dict]:
    return tomllib.loads(text).get("rule", [])


def cap_problems(data: dict) -> list[str]:
    """A missing or broken `max_rules`, more entries than it allows, and unknown top-level keys."""
    problems = [f"unknown top-level key {key!r}" for key in sorted(set(data) - TOP_LEVEL)]
    cap = data.get("max_rules")
    if not isinstance(cap, int) or isinstance(cap, bool) or cap < 1:
        return [*problems, "max_rules is a positive whole number at the top of the file"]
    if (count := len(data.get("rule", []))) > cap:
        problems.append(
            f"{count} rules registered, over max_rules = {cap}: remove a stale rule or merge two in the same change "
            "(only the owner raises the cap)"
        )
    return problems


def spells(text: str, rule_id: str) -> bool:
    """Whether `text` names the rule as `rule <ID>` (`rule SIZE`, not `rule SIZES` nor a bare HANDOFF.md)."""
    return re.search(rf"\brule {re.escape(rule_id)}(?![A-Za-z0-9_-])", text) is not None


def entry_problems(rules: list[dict], exists: Callable[[str], bool]) -> list[str]:
    """Field, id and path problems of the entries; `exists(path)` says whether a repository path exists."""
    problems: list[str] = []
    seen: set[str] = set()
    for index, rule in enumerate(rules):
        name = rule.get("id", f"entry {index + 1}")
        if unknown := sorted(set(rule) - FIELDS):
            problems.append(f"{name}: unknown fields {unknown}")
        if missing := sorted(REQUIRED - set(rule)):
            problems.append(f"{name}: missing fields {missing}")
            continue
        if not isinstance(name, str) or not ID.fullmatch(name):
            problems.append(f"{name}: an id is upper-case words joined by hyphens")
        elif name in seen:
            problems.append(f"{name}: registered twice")
        seen.add(str(name))
        if not isinstance(rule["rule"], str) or not rule["rule"].strip() or "\n" in rule["rule"]:
            problems.append(f"{name}: `rule` is one line")
        if not isinstance(rule["fix"], str) or not rule["fix"].strip():
            problems.append(f"{name}: `fix` says what to run or do")
        for field in ("config", "check", "ledger"):
            paths = rule.get(field, [])
            if not isinstance(paths, list) or not all(isinstance(path, str) for path in paths):
                problems.append(f"{name}: `{field}` is a list of repository paths")
                continue
            if field == "check" and not paths:
                problems.append(f"{name}: a registered rule has a check")
            if field != "ledger":
                problems.extend(f"{name}: {field} {path} does not exist" for path in paths if not exists(path))
    return problems


def check_problems(rules: list[dict], read: Callable[[str], str]) -> list[str]:
    """Rules none of whose checks spells the id; `read(path)` returns a check's text."""
    return [
        f"{rule['id']}: no check names `rule {rule['id']}` (say it in the failure message of one of {rule['check']})"
        for rule in rules
        if rule.get("check") and not any(spells(read(path), rule["id"]) for path in rule["check"])
    ]


def ledger_problems(rules: list[dict], files: list[str]) -> list[str]:
    """Ledger files no rule registers, and registered patterns that match no file."""
    patterns = [pattern for rule in rules for pattern in rule.get("ledger", [])]

    def matches(path: str, pattern: str) -> bool:
        # `**/x` also matches a top-level x.
        return fnmatch.fnmatchcase(path, pattern) or (
            pattern.startswith("**/") and fnmatch.fnmatchcase(path, pattern[3:])
        )

    ledgers = [path for path in files if LEDGER.search(path) and not any(part in f"/{path}" for part in NOT_LEDGERS)]
    problems = [
        f"{path}: a ledger file no rule registers; add it to its rule's `ledger` in {REGISTRY}"
        for path in ledgers
        if not any(matches(path, pattern) for pattern in patterns)
    ]
    problems.extend(
        f"ledger {pattern} matches no tracked file"
        for pattern in dict.fromkeys(patterns)
        if not any(matches(path, pattern) for path in files)
    )
    return problems


def citation_problems(rules: list[dict], agents: str) -> list[str]:
    """Registered ids AGENTS.md never cites, citations of ids that are not registered, and a missing registry link."""
    ids = {rule.get("id") for rule in rules}
    cited = [match.group(1) for match in CITATION.finditer(agents)]
    problems = [
        f"AGENTS.md cites [规则 {name}], which {REGISTRY} does not register" for name in cited if name not in ids
    ]
    problems.extend(
        f"AGENTS.md never cites [规则 {name}]" for name in sorted(str(name) for name in ids) if name not in cited
    )
    if f"]({REGISTRY})" not in agents:
        problems.append(f"AGENTS.md does not link {REGISTRY}")
    return problems


class RulesRegistryTest(unittest.TestCase):
    """Failures here are rule RULES: fix the entry, the check or the citation they name."""

    data: ClassVar[dict]
    rules: ClassVar[list[dict]]
    files: ClassVar[list[str]]

    @classmethod
    def setUpClass(cls) -> None:
        cls.data = tomllib.loads((REPO / REGISTRY).read_text(encoding="utf-8"))
        cls.rules = cls.data.get("rule", [])
        cls.files = tracked()

    def test_the_registry_stays_under_its_cap(self) -> None:
        problems = cap_problems(self.data)
        self.assertFalse(problems, "\n".join(problems))

    def test_each_entry_is_complete_and_names_paths_that_exist(self) -> None:
        self.assertTrue(self.rules, f"{REGISTRY} registers no rule")
        problems = entry_problems(self.rules, lambda path: (REPO / path).is_file())
        self.assertFalse(problems, "\n".join(problems))

    def test_a_check_names_its_rule(self) -> None:
        problems = check_problems(self.rules, lambda path: (REPO / path).read_text(encoding="utf-8"))
        self.assertFalse(problems, "\n".join(problems))

    def test_every_ledger_belongs_to_a_rule(self) -> None:
        problems = ledger_problems(self.rules, self.files)
        self.assertFalse(problems, "\n".join(problems))


SAMPLE = [
    {"id": "SIZE", "rule": "small", "check": ["a.py"], "ledger": ["**/eslint-suppressions.json"], "fix": "split"},
    {"id": "PY-STYLE", "rule": "ruff", "check": ["b.py"], "ledger": ["x/py_baseline.json"], "fix": "ruff"},
]


class RegistryLogicTest(unittest.TestCase):
    def test_the_cap_holds_and_nothing_else_sits_at_the_top(self) -> None:
        two = [{"id": "A"}, {"id": "B"}]
        self.assertEqual(cap_problems({"max_rules": 2, "rule": two}), [])
        self.assertEqual(
            cap_problems({"max_rules": 1, "rule": two, "owner": "me"}),
            [
                "unknown top-level key 'owner'",
                (
                    "2 rules registered, over max_rules = 1: remove a stale rule or merge two in the same change "
                    "(only the owner raises the cap)"
                ),
            ],
        )
        for bad in ({"rule": two}, {"max_rules": "30"}, {"max_rules": 0}, {"max_rules": True}):
            self.assertEqual(cap_problems(bad), ["max_rules is a positive whole number at the top of the file"])

    def test_entries_need_their_fields_a_good_id_and_real_paths(self) -> None:
        rules: list[dict] = [
            {"id": "SIZE", "rule": "small", "check": ["a.py"], "fix": "split", "owner": "me"},
            {"id": "size", "rule": "two\nlines", "check": [], "fix": " "},
            {"id": "SIZE", "rule": "again", "check": ["gone.py"], "config": "c.toml", "fix": "x"},
            {"rule": "no id"},
        ]
        self.assertEqual(
            entry_problems(rules, {"a.py"}.__contains__),
            [
                "SIZE: unknown fields ['owner']",
                "size: an id is upper-case words joined by hyphens",
                "size: `rule` is one line",
                "size: `fix` says what to run or do",
                "size: a registered rule has a check",
                "SIZE: registered twice",
                "SIZE: `config` is a list of repository paths",
                "SIZE: check gone.py does not exist",
                "entry 4: missing fields ['check', 'fix', 'id']",
            ],
        )

    def test_a_check_must_name_the_rule(self) -> None:
        texts = {"a.py": "SIZE_LIMIT is a rule SIZES", "b.py": "see rule PY-STYLE in tools/rules/rules.toml"}
        self.assertEqual(
            check_problems(SAMPLE, texts.__getitem__),
            ["SIZE: no check names `rule SIZE` (say it in the failure message of one of ['a.py'])"],
        )

    def test_every_ledger_is_registered_and_every_pattern_used(self) -> None:
        files = [
            "eslint-suppressions.json",
            "tasks/web/eslint-suppressions.json",
            "tools/css/stylelint_baseline.json",
            "website/tests/fixtures/old_baseline.json",
            "website/tests/fixtures/baseline-empty.json",
        ]
        self.assertEqual(
            ledger_problems(SAMPLE, files),
            [
                (
                    "tools/css/stylelint_baseline.json: a ledger file no rule registers; add it to its rule's "
                    "`ledger` in tools/rules/rules.toml"
                ),
                "ledger x/py_baseline.json matches no tracked file",
            ],
        )

    def test_agents_cites_each_rule_once_at_least_and_nothing_else(self) -> None:
        agents = (
            "Rules: [rules](tools/rules/rules.toml). Small [规则 SIZE], tidy [规则 TIDY]; [AGENTS](x.md) is a link."
        )
        self.assertEqual(
            citation_problems(SAMPLE, agents),
            [
                "AGENTS.md cites [规则 TIDY], which tools/rules/rules.toml does not register",
                "AGENTS.md never cites [规则 PY-STYLE]",
            ],
        )
        self.assertEqual(citation_problems([], "nothing"), ["AGENTS.md does not link tools/rules/rules.toml"])


if __name__ == "__main__":
    unittest.main()
