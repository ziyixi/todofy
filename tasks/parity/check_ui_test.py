"""check_ui.py on a small synthetic repository: the lock, the one-client notes, elements and todos."""

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # the checker sits beside this test

import check_ui

MANIFEST = """
[[screen]]
id = "menu"
title = "Menu"
web = ["tasks/web/src/Menu.tsx"]
mac = ["tasks/mac/Sources/TasksApp/Menu.swift"]

[[screen.element]]
id = "items"
title = "Items"

[[screen.element]]
id = "captions"
title = "Captions"
todo = "web"
why = "not yet"

[[screen]]
id = "list"
title = "List"
web = ["tasks/web/src/List.tsx"]
mac = ["tasks/mac/Sources/TasksApp/List.swift"]

[only]
web = []
mac = []

[shared]
web = ["tasks/web/src/App.tsx"]
mac = []
"""


class CheckUiTest(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(tempfile.mkdtemp())
        self.write("tasks/parity/ui.toml", MANIFEST)
        self.write("tasks/web/src/Menu.tsx", "// ui: menu/items\nexport const menu = 1;\n")
        self.write("tasks/web/src/App.tsx", "export const app = 1;\n")
        self.write("tasks/web/src/List.tsx", "export const list = 1;\n")
        self.write("tasks/mac/Sources/TasksApp/List.swift", "let list = 1\n")
        self.write("tasks/mac/Sources/TasksApp/Menu.swift", "// ui: menu/items\n// ui: menu/captions\nlet menu = 1\n")
        self.assertEqual(self.check(baseline=True), [])
        self.assertEqual(self.check(write=True), [])

    def write(self, path: str, text: str) -> None:
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")

    def check(self, **options: object) -> list[str]:
        with contextlib.redirect_stdout(io.StringIO()):
            return check_ui.check(self.root, **options)  # type: ignore[arg-type]

    def test_a_recorded_tree_passes_and_whitespace_is_no_change(self) -> None:
        self.assertEqual(self.check(), [])
        self.write("tasks/web/src/Menu.tsx", "// ui: menu/items\nexport  const menu =  1;\n\n")
        self.assertEqual(self.check(), [])

    def test_one_client_alone_fails_until_the_other_follows_or_why_is_recorded(self) -> None:
        self.write("tasks/web/src/Menu.tsx", "// ui: menu/items\nexport const menu = 2;\n")
        problems = self.check()
        self.assertEqual(len(problems), 1)
        self.assertIn("the web side changed but the Mac side did not", problems[0])
        self.assertIn("Menu.swift", problems[0])
        self.assertTrue(self.check(write=True))
        self.assertEqual(self.check(write=True, screens_named=["menu"], why="a web-only hover"), [])
        lock = json.loads((self.root / check_ui.LOCK).read_text(encoding="utf-8"))
        self.assertEqual(lock["menu"]["one_sided"], "web: a web-only hover")
        self.assertEqual(self.check(), [])

    def test_one_sided_screens_with_different_reasons_are_recorded_one_at_a_time(self) -> None:
        self.write("tasks/web/src/Menu.tsx", "// ui: menu/items\nexport const menu = 2;\n")
        self.write("tasks/mac/Sources/TasksApp/List.swift", "let list = 2\n")
        left = self.check(write=True, screens_named=["menu"], why="a web-only hover")
        self.assertEqual(len(left), 1)
        self.assertIn("list: the Mac side changed", left[0])
        self.assertEqual(self.check(write=True, screens_named=["list"], why="a Mac-only shortcut hint"), [])
        lock = json.loads((self.root / check_ui.LOCK).read_text(encoding="utf-8"))
        self.assertEqual(lock["menu"]["one_sided"], "web: a web-only hover")
        self.assertEqual(lock["list"]["one_sided"], "mac: a Mac-only shortcut hint")
        self.assertEqual(self.check(), [])

    def test_both_clients_changed_are_recorded_together(self) -> None:
        self.write("tasks/web/src/Menu.tsx", "// ui: menu/items\nexport const menu = 2;\n")
        self.write("tasks/mac/Sources/TasksApp/Menu.swift", "// ui: menu/items\n// ui: menu/captions\nlet menu = 2\n")
        self.assertIn("both clients changed", self.check()[0])
        self.assertEqual(self.check(write=True), [])
        self.assertEqual(self.check(), [])

    def test_a_file_outside_the_manifest_fails(self) -> None:
        self.write("tasks/web/src/Stray.tsx", "export const stray = 1;\n")
        self.assertTrue(any("Stray.tsx" in problem for problem in self.check()))

    def test_shared_holds_only_what_draws_nothing(self) -> None:
        # [shared] is not fingerprinted, so a view there would change unseen: it belongs to a screen or [only].
        self.write("tasks/web/src/App.tsx", 'export const app = <div className="frame" />;\n')
        self.assertTrue(any("App.tsx: in [shared] but draws" in p for p in self.check()))
        self.write("tasks/web/src/App.tsx", "export const app = 1;\n")
        kit = "tasks/mac/Sources/TasksApp/Kit.swift"
        web = '[shared]\nweb = ["tasks/web/src/App.tsx"]\n'
        self.write("tasks/parity/ui.toml", MANIFEST.replace(web + "mac = []", web + f'mac = ["{kit}"]'))
        self.write(kit, "struct KitButton: View { var body: some View { EmptyView() } }\n")
        self.assertTrue(any("Kit.swift: in [shared] but draws" in p for p in self.check()))
        self.write(kit, "enum Kit { static let gap = 8 }\n")
        self.assertFalse(any("in [shared] but draws" in p for p in self.check()))

    def test_elements_need_markers_and_todos_only_shrink(self) -> None:
        self.write("tasks/mac/Sources/TasksApp/Menu.swift", "// ui: menu/captions\nlet menu = 1\n")
        self.assertTrue(any("menu/items: no `ui: menu/items` comment in the Mac client" in p for p in self.check()))
        self.write("tasks/mac/Sources/TasksApp/Menu.swift", "// ui: menu/items\n// ui: menu/captions\n// ui: menu/x\n")
        self.assertTrue(any("`ui: menu/x` is not an element" in p for p in self.check()))
        # The web catches up with a todo: the finished todo passes (the list is a ceiling).
        self.write("tasks/mac/Sources/TasksApp/Menu.swift", "// ui: menu/items\n// ui: menu/captions\nlet menu = 1\n")
        self.write("tasks/web/src/Menu.tsx", "// ui: menu/items\n// ui: menu/captions\nexport const menu = 1;\n")
        manifest = MANIFEST.replace('todo = "web"\nwhy = "not yet"\n', "")
        self.write("tasks/parity/ui.toml", manifest)
        problems = self.check()
        self.assertFalse(any("todo" in problem for problem in problems), problems)
        # A new todo fails.
        self.write(
            "tasks/parity/ui.toml", manifest.replace('title = "Items"', 'title = "Items"\ntodo = "mac"\nwhy = "x"')
        )
        self.write("tasks/mac/Sources/TasksApp/Menu.swift", "// ui: menu/captions\nlet menu = 1\n")
        self.assertTrue(any("menu/items:mac: a new todo" in p for p in self.check()))


if __name__ == "__main__":
    unittest.main()
