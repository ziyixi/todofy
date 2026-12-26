"""The coding sessions' project settings deny the account connectors' tools that a repository session never needs.

A Claude Code session rooted at this repository reads untrusted repository content, so `.claude/settings.json` denies
the owner's operations connection whole, the personal connector whole, the operations round's tools (all but a fix run's
`ops_fix_list` and `ops_fix_report`) and the mail and drive tools that send or share. Each is denied under both names a
connector's tool can carry: the cloud session's and the local CLI's `claude_ai_` form. The Claude project's scheduled
runs get their limits from tools/scheduled-runs/limits.py instead.
"""

import json
import unittest
from pathlib import Path

ROOT = Path(__file__).absolute().parents[2]
SETTINGS = ROOT / ".claude/settings.json"

WHOLE_SERVERS = ("ops-owner", "Personal_Cloud")
TOOLS = {
    "ops": (
        "ops_overview",
        "ops_items_list",
        "ops_item_get",
    ),
    "Gmail": ("send_message", "forward", "reply"),
    "Google_Drive": ("share_file",),
}
FIX_RUN_TOOLS = ("ops_fix_list", "ops_fix_report")
PREFIXES = ("mcp__", "mcp__claude_ai_")


def _rules(key: str) -> list[str]:
    settings = json.loads(SETTINGS.read_text())
    permissions = settings.get("permissions", {})
    rules = permissions.get(key, [])
    if not isinstance(rules, list) or not all(isinstance(rule, str) for rule in rules):
        raise AssertionError(f"permissions.{key} is not a list of strings")
    return rules


def _denied(deny: list[str], tool: str) -> bool:
    """Whether a deny rule covers `tool` (mcp__<server>__<name>): the exact name, its server, or the server's `__*`."""
    server = tool.rsplit("__", 1)[0]
    return tool in deny or server in deny or f"{server}__*" in deny


class ClaudeSettings(unittest.TestCase):
    def test_the_settings_deny_the_connectors_a_repository_session_never_uses(self) -> None:
        deny = _rules("deny")
        for prefix in PREFIXES:
            for server in WHOLE_SERVERS:
                with self.subTest(server=prefix + server):
                    self.assertIn(prefix + server, deny)
                    self.assertIn(f"{prefix}{server}__*", deny)
            for server, tools in TOOLS.items():
                for tool in tools:
                    with self.subTest(tool=f"{prefix}{server}__{tool}"):
                        self.assertTrue(_denied(deny, f"{prefix}{server}__{tool}"))

    def test_both_connector_spellings_cover_the_same_tools(self) -> None:
        local, hosted = PREFIXES
        deny = _rules("deny")
        self.assertEqual(
            {name.removeprefix(local) for name in deny if name.startswith(local) and not name.startswith(hosted)},
            {name.removeprefix(hosted) for name in deny if name.startswith(hosted)},
        )

    def test_a_fix_run_keeps_its_two_tools(self) -> None:
        deny = _rules("deny")
        for prefix in PREFIXES:
            for tool in FIX_RUN_TOOLS:
                with self.subTest(tool=prefix + tool):
                    self.assertFalse(_denied(deny, f"{prefix}ops__{tool}"))

    def test_the_settings_allow_nothing_and_set_no_mode_or_server(self) -> None:
        settings = json.loads(SETTINGS.read_text())
        self.assertEqual(set(settings), {"$schema", "permissions"})
        self.assertEqual(set(settings["permissions"]), {"deny"})
        self.assertEqual(len(_rules("deny")), len(set(_rules("deny"))))


if __name__ == "__main__":
    unittest.main()
