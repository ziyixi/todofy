"""Checks on the repository's Markdown, which is not an input of the whole-repository audit.

//.github/scripts:docs_test stages //:repository_doc_files (every package's doc_audit_files) together with the
declared sources the documents name (migrations, workflow variables), then runs these cases. audit_test discovers
only test*.py, so it never loads this module. The cases moved here from the audit, which no longer sees Markdown:

- DocMigrationReferences: test_doc_references' migration-name check, on Markdown.
- DocDevCommands: test_wrangler_configs.LocalDev's `wrangler dev` check, on Markdown (todofy/docs/dev-notes.md).
- RollbackNote: the docs/history.md committed-config rollback note (was test_wrangler_configs.Workflow).
- InfraDocPrivacy: test_infra_config.Boundary's account-ID and email scan, on infra's Markdown.
- PrivateName: test_private_release_workflow's private-name scan (word and substring), on all Markdown. The scan and
  shown() live in private_name_scan.py, which contracts/private-name-v1's cases test.
- RuleCitations: AGENTS.md cites every rule of tools/rules/rules.toml and only those (test_rules_registry).
- DocLinks, AgentIndex: rule DOCS (doc_links.py): living Markdown's links, anchors, code fences and repository paths
  written as code, and the root AGENTS.md index of every agent's instructions with a CLAUDE.md beside each AGENTS.md.

A privacy finding names its file, line and rule only, never the text that matched, because CI logs are public.
Every failure message passes its paths (and any document text it shows) through shown(), so a file named after the
private application does not spell it in a log either.
Without Bazel, from the repository root:

    python3 -m unittest discover -s .github/scripts -p docs_audit.py
"""

import re
import unittest
from collections.abc import Callable, Iterable

from doc_links import (
    CLAUDE_TEXT,
    agent_index_problems,
    anchors,
    fence_problems,
    git_ignored,
    link_problems,
    markdown_problems,
    path_problems,
)
from private_name_scan import PRIVATE_NAME_RULES, PRIVATE_SUBSTRING, PRIVATE_TERM, shown
from private_name_scan import findings as scan
from test_doc_references import REPO, stale_references, tracked_files
from test_infra_config import ACCOUNT_ID, EMAIL
from test_rules_registry import AGENTS, REGISTRY, citation_problems, load
from test_wrangler_configs import TOGGLES, assert_dev_commands_pin_their_origin, dev_commands
from workflow_sources import effective_ci

AGENTS_MAX_BYTES = 24_000
MIGRATION = re.compile(r"(?:[\w.-]+/)*migrations/\d{4}_[A-Za-z0-9_]+\.sql")


def markdown_files() -> list[str]:
    return [path for path in tracked_files() if path.endswith(".md")]


def read_file(path: str) -> str:
    return (REPO / path).read_text(errors="replace")


def findings(paths: Iterable[str], rules: dict[str, re.Pattern], read: Callable[[str], str] = read_file) -> list[str]:
    """`path:line: rule` for each line that matches a rule (private_name_scan.findings), reading tracked files."""
    return scan(paths, rules, read)


def missing(required: Iterable[str], documents: Iterable[str]) -> list[str]:
    """The required documents the scan did not see, as printable paths (never the whole document list)."""
    return sorted(shown(path) for path in set(required) - set(documents))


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


# The retired generators' required GitHub variables, still set in production: a revert of the committed-config layout
# needs them (docs/history.md, "Committed-config rollback"), and nothing may read them now.
LEGACY_VARIABLES = {
    "CLOUDFLARE_ACCOUNT_ID",
    "MAIL_HERO_PUBLIC_HOST",
    "MAIL_HERO_D1_DATABASE_ID",
    "MAIL_HERO_D1_DATABASE_NAME",
    "MAIL_HERO_R2_BUCKET_NAME",
    "MAIL_HERO_BACKUP_BUCKET_NAME",
    "MAIL_HERO_ACCESS_ISSUER",
    "MAIL_HERO_ACCESS_AUDIENCE",
    "MAIL_HERO_WEBHOOK_ALLOWED_HOSTS",
    "MAIL_HERO_INGEST_DAILY_MESSAGE_LIMIT",
    "MAIL_HERO_INGEST_DAILY_BYTE_LIMIT",
    "TODOFY_PUBLIC_HOST",
    "TODOFY_D1_DATABASE_ID",
    "TODOFY_HOOKS_HOSTS",
    "TODOFY_ACCESS_ISSUER",
    "TODOFY_ACCESS_AUDIENCE",
    "DASHBOARD_PUBLIC_HOST",
    "DASHBOARD_ACCESS_ISSUER",
    "DASHBOARD_ACCESS_AUDIENCE",
}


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


class DocLinks(unittest.TestCase):
    """Rule DOCS: fix the link, heading or fence each failure names (tools/rules/rules.toml)."""

    def test_every_living_document_links_to_what_exists(self) -> None:
        files = tracked_files()
        self.assertEqual(missing(["AGENTS.md", "docs/README.md"], files), [])
        problems = markdown_problems(files, read_file, ignored=git_ignored(REPO))
        self.assertFalse(problems, "\n".join(problems))

    def test_a_link_must_name_a_file_and_a_heading_it_has(self) -> None:
        texts = {
            "docs/a.md": '# Top\n\n## Two words\n\n## Two words\n<a id="kept"></a>\n',
            "docs/b.md": (
                "[ok](a.md#two-words-1) [ok](a.md#kept) [ok](../tools/) [ok](#b) [ok](a.md#L3) "
                "[url](https://example.com/x.md#nope) [private](../private/HANDOFF.md)\n"
                "# B\n[gone](gone.md) [bad](a.md#three) ![img](pic.png)\n"
                "```sh\n[inside](skipped.md)\n```\n[out](../../outside.md)\n[ref]: missing.md\n"
            ),
        }
        known = {"docs/a.md", "docs/b.md", "tools", "tools/x.py"}
        self.assertEqual(
            link_problems("docs/b.md", texts["docs/b.md"], known.__contains__, texts.__getitem__),
            [
                "docs/b.md:3: the link gone.md names no file or directory of the repository",
                "docs/b.md:3: the link a.md#three names no heading of docs/a.md",
                "docs/b.md:3: the link pic.png names no file or directory of the repository",
                "docs/b.md:7: the link ../../outside.md names no file or directory of the repository",
                "docs/b.md:8: the link missing.md names no file or directory of the repository",
            ],
        )

    def test_a_path_written_as_code_must_name_what_is_tracked(self) -> None:
        known = {"tools", "tools/rules", "tools/rules/rules.toml", "docs", "docs/a.md", "app", "app/worker", "app/w.ts"}
        text = (
            "`tools/rules/rules.toml` `tools/rules/` `tools/rules/rules.toml:12` `docs/a.md#L3` `worker/w.ts`\n"
            "`tools/gone.py` `docs/old.md:4` `tools/rules/gone/`\n"
            "`tools/*.py` `handoff/<slug>.md` `python3 tools/gone.py` `other/gone.md` `w.ts` `private/x.md`\n"
            "`tools/../docs/gone.md` `docs/ignored.env` ``tools/gone.md``\n"
            "\n"
            "At `4ed50919`, the record was\n"
            "`docs/gone.md`.\n"
            "```sh\ncat tools/gone.md `tools/gone.md`\n```\n"
            "`docs/x/gone.md`\n"
        )
        tops = {"tools", "docs", "app", "handoff", "other", "private"}

        def problems(document: str) -> list[str]:
            return path_problems(document, text, known.__contains__, tops, lambda path: path.endswith(".env"))

        self.assertEqual(
            problems("app/README.md"),
            [
                "app/README.md:2: `tools/gone.py` names no file or directory of the repository",
                "app/README.md:2: `docs/old.md:4` names no file or directory of the repository",
                "app/README.md:2: `tools/rules/gone/` names no file or directory of the repository",
                "app/README.md:3: `other/gone.md` names no file or directory of the repository",
                "app/README.md:11: `docs/x/gone.md` names no file or directory of the repository",
            ],
        )
        # A path from the document's own directory or one above it counts.
        known.add("app/docs/x/gone.md")
        found = problems("app/docs/README.md")
        self.assertEqual(
            found[-1], "app/docs/README.md:3: `other/gone.md` names no file or directory of the repository"
        )
        # The records of the past and the branches' working notes are not checked.
        self.assertEqual(problems("docs/history.md"), [])
        self.assertEqual(problems("handoff/some-branch.md"), [])
        # Nor is a mounted checkout's Markdown, whose documents name the parent's files.
        texts = {"docs/b.md": "`tools/gone.py`\n"}
        self.assertEqual(markdown_problems(["docs/b.md", "tools/x.py"], texts.__getitem__, mounted=True), [])
        self.assertEqual(
            markdown_problems(["docs/b.md", "tools/x.py"], texts.__getitem__),
            ["docs/b.md:1: `tools/gone.py` names no file or directory of the repository"],
        )

    def test_anchors_follow_github(self) -> None:
        text = (
            "# Proto `IDL` and *runtimes*\n## HTTP APIs\n## 生产配置与发布\n## Wire: JSON (v1)\n```\n# not one\n```\n"
        )
        self.assertEqual(
            anchors(text),
            {"proto-idl-and-runtimes", "http-apis", "生产配置与发布", "wire-json-v1"},
        )

    def test_a_fence_joined_to_text_or_left_open_is_reported(self) -> None:
        joined = "settings. ```ts\nconst a = 1;\n```\n\n## Hidden\n\n```python\nx = 1\n```\n"
        self.assertEqual(
            fence_problems("proto/README.md", joined),
            ["proto/README.md:1: a code fence joined to text; start it on its own line"],
        )
        self.assertEqual(
            fence_problems("docs/x.md", "text\n\n````md\n```\nstill code\n"),
            ["docs/x.md:3: this code fence is never closed"],
        )
        self.assertEqual(fence_problems("docs/x.md", "Use `a```b` inline.\n```sh\nls\n```\n"), [])

    def test_a_private_path_is_masked(self) -> None:
        name = f"docs/{PRIVATE_TERM}.md"
        found = link_problems(name, "[x](gone.md)\n", set().__contains__, str)
        self.assertEqual(found, ["docs/***.md:1: the link gone.md names no file or directory of the repository"])


class AgentIndex(unittest.TestCase):
    """Rule DOCS: link the instructions from the root AGENTS.md index; copy CLAUDE.md beside each AGENTS.md."""

    def assert_fits(self, data: bytes) -> None:
        self.assertLessEqual(
            len(data),
            AGENTS_MAX_BYTES,
            "DOCS: shorten the root AGENTS.md and link to the detailed instructions in their owning guides",
        )

    def test_root_instruction_size(self) -> None:
        self.assert_fits((REPO / AGENTS).read_bytes())

    def test_root_instruction_budget_counts_utf8_bytes(self) -> None:
        boundary = ("规则" * 3_999 + "abcde" + "\n").encode("utf-8")
        self.assertEqual(len(boundary), 24_000)
        self.assert_fits(boundary)
        with self.assertRaisesRegex(AssertionError, "DOCS"):
            self.assert_fits(boundary + b"x")

    def test_agents_indexes_every_agent_instruction(self) -> None:
        problems = agent_index_problems(tracked_files(), read_file)
        self.assertFalse(problems, "\n".join(problems))

    def test_the_index_and_the_claude_imports_are_checked(self) -> None:
        texts = {
            "AGENTS.md": "| a | [AGENTS](a/AGENTS.md) |\n| c | [README](c/README.md) |\n",
            "CLAUDE.md": CLAUDE_TEXT,
            "a/AGENTS.md": "rules",
            "a/CLAUDE.md": CLAUDE_TEXT + "Also always do X.\n",
            "a/app.toml": "",
            "b/AGENTS.md": "rules",
            "b/app.toml": "",
            "c/README.md": "readme",
            "c/app.toml": "",
            "d/README.md": "readme",
            "d/app.toml": "",
            "e/CLAUDE.md": CLAUDE_TEXT,
        }
        self.assertEqual(
            agent_index_problems(sorted(texts), texts.__getitem__),
            [
                "AGENTS.md does not link b/AGENTS.md in its index",
                "AGENTS.md does not link d/README.md, the instructions of an app without AGENTS.md",
                "a/CLAUDE.md must only import its AGENTS.md (doc_links.CLAUDE_TEXT); move rules there",
                "b/AGENTS.md has no CLAUDE.md beside it (copy another CLAUDE.md unchanged)",
                "e/CLAUDE.md has no AGENTS.md beside it; write the rules in an AGENTS.md",
            ],
        )


if __name__ == "__main__":
    unittest.main()
