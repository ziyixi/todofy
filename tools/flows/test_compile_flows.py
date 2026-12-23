"""Checks for the checked-in definition format."""

import tempfile
import unittest
from pathlib import Path

import yaml
from compile_flows import definition


class DefinitionTest(unittest.TestCase):
    def source(self, text: str) -> dict[str, object]:
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder, "news.yaml")
            file.write_text(text, encoding="utf-8")
            return definition(file)

    def test_source_dates_and_boolean_values(self):
        text = "flow: news\ntitle: 变化\nstart:\n  from: 2026-12-25T00:00:00Z\n  active: true\n"
        self.assertEqual(
            self.source(text),
            {
                "id": "news",
                "text": text,
                "parsed": {"flow": "news", "title": "变化", "start": {"from": "2026-12-25T00:00:00Z", "active": True}},
            },
        )

    def test_refuses_nested_duplicates(self):
        with self.assertRaisesRegex(ValueError, "duplicate"):
            self.source("flow: news\nsteps:\n- id: one\n  with:\n    title: A\n    title: B\n")

    def test_matches_the_file_name(self):
        for source in ["flow: other\n", "[]\n", ""]:
            with self.subTest(source=source), self.assertRaises(ValueError):
                self.source(source)

    def test_unsafe_tags_are_not_constructors(self):
        with self.assertRaises(yaml.YAMLError):
            self.source("flow: news\nx: !!python/tuple [a,b]\n")
