#!/usr/bin/env python3
"""Synthetic cases for check_appear_state.py (rule MAC-APPEAR-STATE), including the start-ahead field that reopened
7 days as "7 weeks"."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from check_appear_state import check_file

OLD_START_AHEAD = """
struct StartAheadField: View {
    @Binding var days: Int
    @State private var weeks = false
    var body: some View {
        HStack {
            KitNumberField(value: Binding(get: { weeks ? days / 7 : days }, set: { days = $0 }))
        }
        .onAppear { weeks = days > 0 && days % 7 == 0 }
    }
}
"""


class AppearStateTest(unittest.TestCase):
    def test_flags_the_old_start_ahead_field(self) -> None:
        problems = check_file("Old.swift", OLD_START_AHEAD)
        self.assertEqual(len(problems), 1)
        self.assertIn("Old.swift:9: onAppear sets @State weeks", problems[0])

    def test_flags_members_mutations_and_self(self) -> None:
        source = """
struct Panel: View {
    @State private var draft = Draft()
    @State var rows: [Int] = []
    @State private var open = false
    var body: some View {
        Text("x").onAppear {
            draft.title = "a"
            self.rows.append(1)
            open.toggle()
        }
    }
}
"""
        found = check_file("Panel.swift", source)
        self.assertEqual([line.split(" sets @State ")[1].split(";")[0] for line in found], ["draft", "rows", "open"])

    def test_passes_init_state_reads_and_other_wrappers(self) -> None:
        source = """
struct Field: View {
    @State private var text: String
    @FocusState private var focused: Bool
    @Binding var value: Int
    init(value: Binding<Int>) {
        _value = value
        _text = State(initialValue: "\\(value.wrappedValue)")
    }
    var body: some View {
        TextField("", text: $text)
            .onAppear {
                focused = true
                value = 3
                if text == "x" { print(text) }
                let copy = text
                _ = copy
            }
    }
}
"""
        self.assertEqual(check_file("Field.swift", source), [])

    def test_honours_the_exception_mark(self) -> None:
        source = """
struct Pulse: View {
    @State private var phase = false
    var body: some View {
        Circle()
            // appear-state: the animation starts after the first draw
            .onAppear { phase = true }
    }
}
"""
        self.assertEqual(check_file("Pulse.swift", source), [])

    def test_ignores_strings_and_comments(self) -> None:
        source = """
struct Note: View {
    @State private var shown = false
    var body: some View {
        Text("x").onAppear {
            print("shown = true")
            // shown = true
        }
    }
}
"""
        self.assertEqual(check_file("Note.swift", source), [])


if __name__ == "__main__":
    unittest.main()
