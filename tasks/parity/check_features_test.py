#!/usr/bin/env python3
"""Synthetic cases for check_features.py (rule TASKS-PARITY): --write-baseline only drops todos that are done."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from check_features import BASELINE, MANIFEST, check

FEATURES = """
[[feature]]
id = "lists"
title = "Lists"
rpcs = ["ListTasks"]

[[feature]]
id = "snooze"
title = "Snooze"
rpcs = ["SnoozeTask"]
todo = "mac"
why = "not ported yet"

[[feature]]
id = "focus"
title = "Focus"
rpcs = ["StartFocus"]
todo = "mac"
why = "not ported yet"
"""

FILES = {
    MANIFEST: FEATURES,
    "proto/tasks/ui/v1/tasks_ui_service.proto": (
        "service TasksUiService {\n  rpc ListTasks(A) returns (B);\n  rpc SnoozeTask(A) returns (B);\n"
        "  rpc StartFocus(A) returns (B);\n}\n"
    ),
    "proto/todofy/mail/v1/mail_service.proto": "service MailService {}\n",
    "tasks/web/src/app.ts": (
        "// feature: lists\nclient.listTasks(a);\n// feature: snooze\nclient.snoozeTask(a);\n"
        "// feature: focus\nclient.startFocus(a);\n"
    ),
    "packages/planning-ui/src/index.ts": "export {};\n",
    "tasks/mac/Sources/App.swift": "// feature: lists\nclient.listTasks(a)\n",
}


class WriteBaselineTest(unittest.TestCase):
    def run_check(self, listed: list[str], write: bool) -> tuple[list[str], list[str]]:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name, text in {**FILES, BASELINE: json.dumps(listed)}.items():
                (root / name).parent.mkdir(parents=True, exist_ok=True)
                (root / name).write_text(text, encoding="utf-8")
            problems = check(root, write_baseline=write)
            return problems, json.loads((root / BASELINE).read_text(encoding="utf-8"))

    def test_the_check_names_a_new_and_a_done_todo(self) -> None:
        problems, listed = self.run_check(["focus:mac", "lists:mac"], write=False)
        self.assertEqual(
            problems,
            [
                "snooze:mac: a new todo; port the feature instead (the todo list only shrinks)",
                "lists:mac: no longer a todo; run with --write-baseline to record it",
            ],
        )
        self.assertEqual(listed, ["focus:mac", "lists:mac"])

    def test_write_baseline_drops_done_todos_and_never_adds_one(self) -> None:
        problems, listed = self.run_check(["focus:mac", "lists:mac"], write=True)
        self.assertEqual(listed, ["focus:mac"])
        self.assertEqual(problems, ["snooze:mac: a new todo; port the feature instead (the todo list only shrinks)"])


if __name__ == "__main__":
    unittest.main()
