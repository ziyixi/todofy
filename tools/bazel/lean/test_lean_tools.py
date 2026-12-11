"""The Lean contract check refuses what Lean would trust unchecked, and the exporter stamps its cases."""

from __future__ import annotations

import hashlib
import os
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import check_lean
import export_cases

PROVED = """
/-! A doc comment that says axiom, sorry and native_decide. -/
namespace Outer
theorem one : 1 + 1 = 2 := rfl
namespace Inner
theorem two (a b : Nat) : a + b = b + a := Nat.add_comm a b
end Inner
section
theorem three : True := trivial
end
end Outer
theorem top : 2 = 2 := rfl
"""


class ScanTest(unittest.TestCase):
    def test_theorem_names_follow_namespaces(self) -> None:
        self.assertEqual(
            check_lean.theorem_names(PROVED),
            ["Outer.one", "Outer.Inner.two", "Outer.three", "top"],
        )

    def test_comments_do_not_count(self) -> None:
        self.assertEqual(check_lean.forbidden(PROVED), [])

    def test_forbidden_declarations(self) -> None:
        cases = {
            "axiom trust : False": "axiom",
            "private axiom trust : False": "axiom",
            "@[implemented_by fast] def slow := 1": "implemented_by",
            '@[extern "c_fn"] opaque fn : Nat → Nat': "extern",
            "unsafe def raw := 1": "unsafe",
            "set_option debug.skipKernelTC true": "debug option",
        }
        for source, kind in cases.items():
            with self.subTest(source=source):
                self.assertEqual(check_lean.forbidden(source), [kind])

    def test_parse_axioms(self) -> None:
        output = "'A.b' depends on axioms: [propext, Quot.sound]\n'c' does not depend on any axioms\n"
        self.assertEqual(check_lean.parse_axioms(output), {"A.b": ["propext", "Quot.sound"], "c": []})
        with self.assertRaises(ValueError):
            check_lean.parse_axioms("file.lean:1:0: warning: declaration uses 'sorry'\n")


class StampTest(unittest.TestCase):
    def test_statement_follows_contract(self) -> None:
        stamped = export_cases.stamp({"start": "x", "contract": "c-v1", "cases": []}, b"source")
        self.assertEqual(list(stamped), ["contract", "statement", "start", "cases"])
        self.assertEqual(stamped["statement"], hashlib.sha256(b"source").hexdigest())

    def test_refuses_unnamed_or_prestamped(self) -> None:
        refused: list[dict[str, object]] = [
            {"cases": []},
            {"contract": "c", "cases": {}},
            {"contract": "c", "cases": [], "statement": "s"},
        ]
        for data in refused:
            with self.subTest(data=data), self.assertRaises(ValueError):
                export_cases.stamp(data, b"")


@unittest.skipUnless(os.environ.get("LEAN"), "needs the Lean toolchain (LEAN)")
class LeanTest(unittest.TestCase):
    def check(self, body: str, axioms: tuple[str, ...] = check_lean.DEFAULT_AXIOMS) -> list[str]:
        with tempfile.TemporaryDirectory(dir=os.environ.get("TEST_TMPDIR")) as tmp:
            source = Path(tmp, "Contract.lean")
            source.write_text(textwrap.dedent(body), encoding="utf-8")
            return check_lean.check(os.environ["LEAN"], source, axioms)

    def test_proved_file_passes(self) -> None:
        self.assertEqual(self.check(PROVED), [])

    def test_sorry_fails(self) -> None:
        problems = self.check("theorem gap : 1 = 2 := by sorry\n")
        self.assertEqual(len(problems), 1)
        self.assertIn("sorry", problems[0])

    def test_native_decide_fails_the_axiom_audit(self) -> None:
        problems = self.check("theorem fast : 10 < 20 := by native_decide\n")
        self.assertEqual(len(problems), 1)
        self.assertIn("native_decide", problems[0])  # Lean names one axiom per use

    def test_allowed_axioms_are_exact(self) -> None:
        body = "theorem ext (f g : Nat → Nat) (h : ∀ x, f x = g x) : f = g := funext h\n"
        self.assertEqual(self.check(body), [])
        self.assertEqual(self.check(body, ("propext",)), ["ext: depends on Quot.sound"])

    def test_no_theorems_fails(self) -> None:
        self.assertEqual(self.check("def x := 1\n"), ["Contract.lean: no theorems"])


if __name__ == "__main__":
    unittest.main()
