"""Checks on the repository's Markdown, which is not an input of the whole-repository audit.

//.github/scripts:docs_test stages //:repository_doc_files (every package's doc_audit_files) together with the
declared sources the documents name (migrations, workflow variables), then runs these cases. audit_test discovers
only test*.py, so it never loads this module. The cases moved here from the audit, which no longer sees Markdown:

- DocMigrationReferences: test_doc_references' migration-name check, on Markdown.
- DocDevCommands: test_wrangler_configs.LocalDev's `wrangler dev` check, on Markdown (todofy/docs/dev-notes.md).
- RollbackNote: the docs/history.md committed-config rollback note (was test_wrangler_configs.Workflow).
- InfraDocPrivacy: test_infra_config.Boundary's account-ID and email scan, on infra's Markdown.
- PrivateName: test_private_release_workflow's private-name scan (word and substring), on all Markdown.
- RuleCitations: AGENTS.md cites every rule of tools/rules/rules.toml and only those (test_rules_registry).

A privacy finding names its file, line and rule only, never the text that matched, because CI logs are public.
Every failure message passes its paths (and any document text it shows) through shown(), so a file named after the
private application does not spell it in a log either.
Without Bazel, from the repository root:

    python3 -m unittest discover -s .github/scripts -p docs_audit.py
"""

import re
import unittest
from collections.abc import Callable, Iterable

from test_doc_references import REPO, stale_references, tracked_files
from test_infra_config import ACCOUNT_ID, EMAIL
from test_rules_registry import AGENTS, REGISTRY, citation_problems, load
from test_wrangler_configs import LEGACY_VARIABLES, TOGGLES, assert_dev_commands_pin_their_origin, dev_commands
from workflow_sources import effective_ci

# The private application's name, built like test_private_release_workflow.py so that no public file spells it.
PRIVATE_TERM = "quan" + "t"
PRIVATE_WORD = re.compile(rf"(?<![A-Za-z0-9_]){PRIVATE_TERM}(?![A-Za-z0-9_])", re.IGNORECASE)
PRIVATE_SUBSTRING = re.compile(PRIVATE_TERM, re.IGNORECASE)
MIGRATION = re.compile(r"(?:[\w.-]+/)*migrations/\d{4}_[A-Za-z0-9_]+\.sql")


def markdown_files() -> list[str]:
    return [path for path in tracked_files() if path.endswith(".md")]


def read_file(path: str) -> str:
    return (REPO / path).read_text(errors="replace")


def shown(path: str) -> str:
    """A path safe to print: a file named after the private application does not spell it in logs."""
    return PRIVATE_SUBSTRING.sub("***", path)


def missing(required: Iterable[str], documents: Iterable[str]) -> list[str]:
    """The required documents the scan did not see, as printable paths (never the whole document list)."""
    return sorted(shown(path) for path in set(required) - set(documents))


def findings(paths: Iterable[str], rules: dict[str, re.Pattern], read: Callable[[str], str] = read_file) -> list[str]:
    """`path:line: rule` for each line that matches a rule (the first that matches), never the matched text."""
    found = []
    for path in paths:
        for number, line in enumerate(read(path).splitlines(), 1):
            for rule, pattern in rules.items():
                if pattern.search(line):
                    found.append(f"{shown(path)}:{number}: {rule}")
                    break
    return found


PRIVATE_NAME_RULES = {
    "private application name (word)": PRIVATE_WORD,
    "private application name (substring)": PRIVATE_SUBSTRING,
}
INFRA_PRIVACY_RULES = {"32-hex account or zone ID": ACCOUNT_ID, "email address": EMAIL}


class DocMigrationReferences(unittest.TestCase):
    def test_every_migration_named_in_markdown_exists(self) -> None:
        files = tracked_files()
        documents = [path for path in files if path.endswith(".md")]
        migrations = [path for path in files if MIGRATION.fullmatch(path)]
        self.assertTrue(migrations)
        stale = stale_references(documents + migrations)
        self.assertEqual([shown(found) for found in stale if found.split(":", 1)[0].endswith(".md")], [])


class DocDevCommands(unittest.TestCase):
    def test_every_documented_dev_command_pins_its_origin(self) -> None:
        commands = dev_commands(markdown_files())
        # The documented entry point is found (the scan still sees it).
        self.assertEqual(missing(["todofy/docs/dev-notes.md"], [path for path, _ in commands]), [])
        assert_dev_commands_pin_their_origin(self, [(shown(path), shown(command)) for path, command in commands])


class RollbackNote(unittest.TestCase):
    def test_the_rollback_note_names_every_legacy_variable_and_ci_reads_none(self) -> None:
        history = (REPO / "docs/history.md").read_text()
        section = history.split("## Committed-config rollback", 1)[1].split("\n#", 1)[0]
        self.assertEqual(set(re.findall(r"`([A-Z][A-Z0-9_]+)`", section)) & LEGACY_VARIABLES, LEGACY_VARIABLES)
        self.assertFalse(LEGACY_VARIABLES & set(re.findall(r"\b(?:vars|env)\.([A-Z0-9_]+)", effective_ci())))
        self.assertFalse(LEGACY_VARIABLES & TOGGLES)


class InfraDocPrivacy(unittest.TestCase):
    def test_no_account_ids_or_emails_in_infra_docs(self) -> None:
        documents = [path for path in markdown_files() if path.startswith("infra/")]
        self.assertEqual(missing(["infra/README.md"], documents), [])
        self.assertEqual(findings(documents, INFRA_PRIVACY_RULES), [])

    def test_the_infra_scan_never_prints_what_it_found(self) -> None:
        secret_id, address = "0123456789abcdef" * 2, "someone@example.com"
        texts = {"infra/README.md": f"id {secret_id}\nmail {address}\nfine\n"}
        found = findings(texts, INFRA_PRIVACY_RULES, texts.__getitem__)
        self.assertEqual(
            found,
            ["infra/README.md:1: 32-hex account or zone ID", "infra/README.md:2: email address"],
        )
        for message in found:
            self.assertNotIn(secret_id, message)
            self.assertNotIn(address, message)


class PrivateName(unittest.TestCase):
    def test_no_markdown_names_the_private_application(self) -> None:
        documents = markdown_files()
        # Every kind of document is in scope: the root, handoff notes, docs/, app docs, .github and tools.
        required = ["AGENTS.md", "HANDOFF.md", "README.md", "docs/ci-cd.md", "tools/bazel/ci/README.md"]
        self.assertEqual(missing([*required, "todofy/docs/dev-notes.md"], documents), [])
        self.assertEqual(findings(documents, PRIVATE_NAME_RULES), [])

    def test_the_scan_finds_the_word_and_a_substring_and_never_prints_them(self) -> None:
        word, inside = PRIVATE_TERM.title(), PRIVATE_TERM.upper() + "ISH"
        texts = {
            "docs/probe.md": f"clean\nthe {word} app\n",
            "tools/probe/README.md": f"a {inside} note\n",
            f"handoff/{PRIVATE_TERM}-notes.md": f"`{PRIVATE_TERM}_job` ran\n",
            "docs/clean.md": "nothing private\n",
        }
        found = findings(texts, PRIVATE_NAME_RULES, texts.__getitem__)
        self.assertEqual(
            found,
            [
                "docs/probe.md:2: private application name (word)",
                "tools/probe/README.md:1: private application name (substring)",
                "handoff/***-notes.md:1: private application name (substring)",
            ],
        )
        for message in found:
            self.assertNotRegex(message, PRIVATE_SUBSTRING)

    def test_a_missing_document_is_reported_alone_and_masked(self) -> None:
        documents = ["AGENTS.md", f"docs/{PRIVATE_TERM}.md", "README.md"]
        reported = missing(["AGENTS.md", f"tools/{PRIVATE_TERM.upper()}/README.md", "docs/gone.md"], documents)
        # Only the missing paths, never the documents that were found, and none spells the private name.
        self.assertEqual(reported, ["docs/gone.md", "tools/***/README.md"])


class RuleCitations(unittest.TestCase):
    def test_agents_cites_every_rule_and_only_registered_ones(self) -> None:
        rules = load((REPO / REGISTRY).read_text(encoding="utf-8"))
        problems = citation_problems(rules, (REPO / AGENTS).read_text(encoding="utf-8"))
        self.assertFalse(problems, "\n".join(problems))


if __name__ == "__main__":
    unittest.main()
