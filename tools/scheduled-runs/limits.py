"""What a scheduled run may use of its session's connections (docs/scheduled-runs.md, "What a run may use").

`runs.py begin` writes it into the user settings of the run's own container, which Claude Code reads again while the
session runs. A deny rule always wins over an allow rule, so "of this connection only these three tools" cannot be
written as rules. The rules therefore hide connections the run has no use for, and a hook refuses every connector tool
that is not the run's, also of a connection that nobody listed here.

Standard library only.
"""

from __future__ import annotations

import json
import os
import time
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

# The project's own connections: every run records, reports and waits with them.
PROJECT = ("hearthbot", "claude-code-remote", "memory")
# Refused to every run: what reaches the owner's computer, outlives the run, reads a connection without calling one of
# its tools (the hook sees only those), or changes these limits.
NEVER = (
    "mcp__hearthbot__connect_device",
    "mcp__hearthbot__start_remote_control",
    "mcp__claude-code-remote__create_trigger",
    "mcp__claude-code-remote__update_trigger",
    "mcp__claude-code-remote__create_environment",
    "mcp__claude-code-remote__update_environment",
    "mcp__claude-code-remote__switch_environment",
    "ReadMcpResourceTool",
    "ReadMcpResourceDirTool",
    "Edit(~/.claude/settings.json)",
)
# Hidden whole from a run that lists none of their tools, so that it does not try them.
HIDDEN = (
    "Gmail",
    "Google_*",
    "Notion",
    "Personal_Cloud",
    "claude-in-chrome",
    "ops",
    "ops-owner",
    "remote-devices",
)
REFUSAL = "RUN_TOOL_REFUSED: this scheduled run goes without this tool (docs/scheduled-runs.md)"
# Claude Code takes up a changed settings file about a second later.
SETTLE_SECONDS = 3
# What reading, changing or writing a settings file raises when the file is not one of Claude Code's.
UNUSABLE = (OSError, ValueError, TypeError, AttributeError)

# The tools a run may use, by connection.
Connections = Mapping[str, Sequence[str]]
Settings = dict[str, Any]


def rules(connections: Connections) -> tuple[list[str], Settings]:
    """The deny rules and the PreToolUse hook of a run with these tools."""
    deny = [*NEVER, *(f"mcp__{name}" for name in HIDDEN if name not in connections)]
    # A JavaScript pattern. Each connection's name runs to its `__` and each tool's to the end, so `ops` never stands
    # for `ops-owner`. The command is the same for every tool, so no part of a tool's name reaches the shell.
    own = [f"{name}__" for name in PROJECT]
    own += [f"{name}__(?:{'|'.join(tools)})$" for name, tools in connections.items()]
    command = f"echo '{REFUSAL}' >&2; exit 2"
    return deny, {"matcher": f"^mcp__(?!{'|'.join(own)})", "hooks": [{"type": "command", "command": command}]}


def limited(settings: Settings, connections: Connections) -> Settings:
    """The settings with the run's limits: what they held stays, and nothing comes twice."""
    deny, hook = rules(connections)
    permissions, hooks = settings.get("permissions", {}), settings.get("hooks", {})
    denied, before = permissions.get("deny", []), hooks.get("PreToolUse", [])
    return settings | {
        "permissions": permissions | {"deny": denied + [rule for rule in deny if rule not in denied]},
        "hooks": hooks | {"PreToolUse": before if hook in before else [*before, hook]},
    }


def apply(connections: Connections) -> bool:
    """Set the limits for the rest of this session. False outside a cloud session: that settings file is a person's."""
    if os.environ.get("CLAUDE_CODE_REMOTE") != "true":
        return False
    path = _path()
    settings = limited(_read(path), connections)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(settings, indent=2) + "\n", encoding="utf-8")
    time.sleep(SETTLE_SECONDS)
    return True


def in_force(connections: Connections) -> bool:
    """Whether the settings still hold the run's limits."""
    try:
        settings = _read(_path())
        return settings == limited(settings, connections)
    except UNUSABLE:
        return False


def _path() -> Path:
    return Path.home() / ".claude" / "settings.json"


def _read(path: Path) -> Settings:
    try:
        settings: Settings = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    return settings
