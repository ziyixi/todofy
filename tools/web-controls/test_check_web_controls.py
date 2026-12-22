"""Unit tests of the UI-KIT scanner: what counts, what is exempt, the ledger and the registry's Mac names."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

import check_web_controls as check


class CountTest(unittest.TestCase):
    def test_counts_each_browser_control(self) -> None:
        source = """
        <select value={x}><option>a</option></select>
        <input type="date" /> <input type={'datetime-local'} />
        <input type="checkbox" checked />
        el('input', { type: 'radio', name: 'tier' });
        h('select', {}, options);
        input.type = 'time';
        if (window.confirm('Delete?')) remove();
        """
        self.assertEqual(
            check.count(source),
            {"browser-dialog": 1, "checkbox": 1, "date-input": 3, "radio": 1, "select": 2},
        )

    def test_comments_and_kit_calls_do_not_count(self) -> None:
        source = """
        // A <select> used to live here; window.confirm('x') too.
        /* <input type="checkbox"> */
        {/* <select> */}
        const yes = await confirm({ title: 'Delete?' });
        const url = 'https://example.test/select';
        <Select value={x} options={options} />
        <Checkbox checked />
        """
        self.assertEqual(check.count(source), {})

    def test_only_interface_sources_count(self) -> None:
        self.assertTrue(check.counted("tasks/web/src/components/TaskRow.tsx"))
        self.assertTrue(check.counted("storage/web/src/views/keys.ts"))
        for name in (
            "packages/ui-kit/src/Select.tsx",
            "packages/ui-dom/src/components.ts",
            "ui/web/src/docs/choice.tsx",
            "website/src/page.ts",
            "private/app/web/src/x.tsx",
            "tools/ui-check/run.mjs",
            "tasks/web/src/components/TaskRow.test.tsx",
            "tasks/web/test/rows.tsx",
            "tasks/web/e2e/phone-layout.spec.ts",
            "tasks/web/src/README.md",
        ):
            self.assertFalse(check.counted(name), name)


class LedgerTest(unittest.TestCase):
    def test_rises_fail_and_falls_are_noted(self) -> None:
        baseline = {"a.tsx": {"select": 2}, "b.ts": {"checkbox": 1}}
        current = {"a.tsx": {"select": 1, "radio": 1}, "c.tsx": {"date-input": 1}}
        rises, falls = check.compare(current, baseline)
        self.assertEqual(rises, ["a.tsx: radio 0 -> 1", "c.tsx: date-input 0 -> 1"])
        self.assertEqual(falls, ["a.tsx: select 2 -> 1", "b.ts: checkbox 1 -> 0"])

    def test_main_refuses_a_rise_and_records_a_fall(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "packages/ui-kit").mkdir(parents=True)
            (root / check.REGISTRY).write_text('[[component]]\nid = "select"\nmac = ["KitSelect"]\n')
            (root / "Kit.swift").write_text("struct KitSelect: View {}\n")
            (root / "tools/web-controls").mkdir(parents=True)
            ledger = root / check.BASELINE
            ledger.write_text(json.dumps({"app/web/src/a.tsx": {"select": 1}}))
            (root / "app/web/src").mkdir(parents=True)
            page = root / "app/web/src/a.tsx"
            manifest = root / "manifest.json"
            manifest.write_text(json.dumps(["Kit.swift", "app/web/src/a.tsx"]))
            args = ["--root", tmp, "--manifest", str(manifest)]

            page.write_text("<select /> <select />")
            self.assertEqual(check.main(args), 1)
            self.assertEqual(check.main([*args, "--write-baseline"]), 1)

            page.write_text("<Select options={o} />")
            self.assertEqual(check.main(args), 0)
            self.assertEqual(check.main([*args, "--write-baseline"]), 0)
            self.assertEqual(json.loads(ledger.read_text()), {})

    def test_custom_baseline_and_skip_mac_registry(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ledger = root / "web_controls_baseline.json"
            (root / "app/web/src").mkdir(parents=True)
            page = root / "app/web/src/a.tsx"
            page.write_text("<select />")
            manifest = root / "manifest.json"
            manifest.write_text(json.dumps(["app/web/src/a.tsx"]))
            args = [
                "--manifest",
                str(manifest),
                "--baseline",
                str(ledger),
                "--root-from-baseline",
                "--skip-mac-registry",
            ]
            self.assertEqual(check.main([*args, "--write-baseline"]), 0)
            self.assertEqual(json.loads(ledger.read_text()), {"app/web/src/a.tsx": {"select": 1}})
            self.assertEqual(check.main(args), 0)
            page.write_text("<select /> <select />")
            self.assertEqual(check.main(args), 1)


class MacNamesTest(unittest.TestCase):
    def test_every_mac_name_needs_a_swift_declaration(self) -> None:
        registry = '[[component]]\nid = "menu"\nmac = ["KitMenuPanel", "KitMenuRow"]\n'
        sources = ["struct KitMenuPanel<Content: View>: View {}", "// KitMenuRow is planned"]
        self.assertEqual(check.missing_mac_names(registry, sources), ["menu: KitMenuRow"])
        self.assertEqual(check.missing_mac_names(registry, [*sources, "func KitMenuRow() {}"]), [])


if __name__ == "__main__":
    unittest.main()
