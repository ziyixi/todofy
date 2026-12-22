"""check_surfaces.py on a small synthetic repository: markers, one-client surfaces, todos and measured scenes."""

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # the checker sits beside this test

import check_surfaces

SCENE = {
    "width": 340,
    "height": 150,
    "title": "Delete task?",
    "fields": [["text", "Reason"]],
    "buttons": {"secondary": 1, "danger": 1},
}
SPEC = {
    "tolerance": 12,
    "kinds": {"text": "", "item": "", "button.secondary": "", "button.danger": "", "button.icon": ""},
    "surfaces": [
        {"id": "confirm", "title": "Delete?", "scene": SCENE},
        {"id": "row.menu", "title": "A row's menu"},
        {"id": "menubar", "title": "The menu bar", "only": "mac", "why": "the Mac's own"},
    ],
}
WEB = """export function Row() {
  return (
    // surface: confirm, row.menu
    <Dialog title="x" />
  );
}
"""
MAC = """func open() {
    // surface: confirm
    Overlays.shared.confirm("Delete task?", action: "Delete") {}
    // surface: row.menu
    overlays.show("menu", at: rect) {}
}
func bar() {
    // surface: menubar
    overlays.show("bar", at: rect) {}
}
"""


class CheckSurfacesTest(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(tempfile.mkdtemp())
        self.spec(SPEC)
        self.write("tasks/web/src/Row.tsx", WEB)
        self.write("tasks/web/src/components/Dialog.tsx", "export const Dialog = () => <dialog />;\n")
        self.write("tasks/mac/Sources/TasksApp/Row.swift", MAC)
        self.write("tasks/mac/Sources/TasksApp/Views/Kit/Overlay.swift", 'overlays.show("kit", at: rect) {}\n')
        self.write("packages/planning-ui/src/Empty.tsx", "export const empty = 1;\n")
        self.assertEqual(self.check(write_baseline=True), [])

    def write(self, path: str, text: str) -> None:
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")

    def spec(self, spec: dict[str, object]) -> None:
        self.write(check_surfaces.SPEC, json.dumps(spec))

    def check(self, write_baseline: bool = False) -> list[str]:
        with contextlib.redirect_stdout(io.StringIO()):
            return check_surfaces.check(self.root, write_baseline)

    def test_a_marked_tree_passes_and_frames_need_no_marker(self) -> None:
        self.assertEqual(self.check(), [])
        baseline = json.loads((self.root / check_surfaces.BASELINE).read_text(encoding="utf-8"))
        self.assertEqual(baseline, ["row.menu:scene"])

    def test_an_opening_without_a_marker_fails(self) -> None:
        self.write("tasks/web/src/New.tsx", "export const New = () => (\n  <Popover.Root>\n  </Popover.Root>\n);\n")
        problems = self.check()
        self.assertEqual(len(problems), 1)
        self.assertIn("tasks/web/src/New.tsx:2: opens a dialog", problems[0])

    def test_a_marker_must_name_a_listed_surface(self) -> None:
        self.write("tasks/web/src/New.tsx", "// surface: unknown\nexport const n = <Dialog />;\n")
        self.assertTrue(any("`surface: unknown` is not a surface" in p for p in self.check()))

    def test_a_surface_opens_in_both_clients_unless_it_says_otherwise(self) -> None:
        self.write("tasks/web/src/Row.tsx", WEB.replace("confirm, row.menu", "confirm"))
        self.assertTrue(any("row.menu: no opening marked" in p and "web client" in p for p in self.check()))
        self.write("tasks/web/src/Bar.tsx", "// surface: menubar\nexport const b = <Dialog />;\n")
        self.assertTrue(any("menubar: the web client opens it" in p for p in self.check()))

    def test_todos_only_shrink(self) -> None:
        spec = json.loads(json.dumps(SPEC))
        spec["surfaces"][1]["scene"] = SCENE
        self.spec(spec)
        self.assertEqual(self.check(), [])  # a finished todo passes: the list is a ceiling
        spec["surfaces"][0].update({"todo": "web", "why": "not yet"})
        self.spec(spec)
        self.write("tasks/web/src/Row.tsx", WEB.replace("confirm, row.menu", "row.menu"))
        self.assertTrue(any("confirm:web: a new todo" in p for p in self.check()))

    def test_reports_are_compared_with_the_scene(self) -> None:
        reports = self.root / "reports"
        reports.mkdir()
        report = {
            "id": "confirm",
            "title": "Delete task?",
            "width": 344,
            "height": 147,
            "controls": [
                {"kind": "text", "label": "Reason"},
                {"kind": "button.plain", "label": ""},
                {"kind": "button.secondary", "label": ""},
                {"kind": "button.danger", "label": ""},
            ],
        }
        (reports / "1440x900-confirm.surface.json").write_text(json.dumps(report), encoding="utf-8")
        (reports / "pages.json").write_text('{"today": 900}', encoding="utf-8")
        self.assertEqual(check_surfaces.check_reports(self.root, reports), [])
        report.update({"width": 380, "title": "Delete?", "controls": [{"kind": "button.icon", "label": ""}]})
        (reports / "1440x900-confirm.surface.json").write_text(json.dumps(report), encoding="utf-8")
        problems = check_surfaces.check_reports(self.root, reports)
        self.assertIn("confirm: width 380, the spec says 340 (± 12)", problems)
        self.assertIn("confirm: title 'Delete?', the spec says 'Delete task?'", problems)
        self.assertIn("confirm: missing text 'Reason'", problems)
        self.assertIn("confirm: buttons {'icon': 1}, the spec says {'danger': 1, 'secondary': 1}", problems)
        (reports / "1440x900-confirm.surface.json").unlink()
        self.assertIn("no confirm.surface.json", check_surfaces.check_reports(self.root, reports)[0])

    def test_a_blank_page_picture_fails(self) -> None:
        pages = self.root / "pages.json"
        self.assertIn("no pages.json", check_surfaces.picture_problems(self.root)[0])
        pages.write_text("{}", encoding="utf-8")
        self.assertEqual(check_surfaces.picture_problems(self.root), ["pages.json lists no page"])
        pages.write_text('{"today": 1, "inbox": 640}', encoding="utf-8")
        self.assertEqual(
            check_surfaces.picture_problems(self.root),
            ["today: its picture is blank (1 colours, a page has at least 16)"],
        )


if __name__ == "__main__":
    unittest.main()
