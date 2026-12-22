"""Every file that builds the private application's name is registered with contracts/private-name-v1:
python3 -m unittest discover -s .github/scripts

Public code never spells the name; a scanner or a test builds it from pieces ("ab" + "c"). Each such file must be one
of the contract's implementations (whose test runs the Lean cases at its registered level), a synthetic input that only
writes the name into test data, or a waiver in exceptions.toml, which only shrinks. So a new scanner cannot bring its
own idea of "names it" without the contract's cases, and the registry cannot name code that is gone.

Standard library only.
"""

from __future__ import annotations

import ast
import functools
import json
import re
import tomllib
import unittest

from test_doc_references import REPO, tracked_files

CONTRACT = REPO / "contracts/private-name-v1"
# Built from pieces like the files this finds, so this file is one of them (a registered synthetic input).
NAME = "quan" + "t"
CODE_SUFFIXES = (".py", ".ts", ".tsx", ".mts", ".mjs", ".js", ".cjs")
JS_PIECES = re.compile(r"""(['"`])([A-Za-z]*)\1\s*\+\s*(['"`])([A-Za-z]*)\3""")
# The number of waivers today. Lower it when a waiver goes; it never rises.
MAX_WAIVERS = 2
LEVELS = ("word", "substring")


def pieces(node: ast.expr) -> list[str] | None:
    """The string constants a `+` chain joins, or None when any part is not a string constant."""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return [node.value]
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left, right = pieces(node.left), pieces(node.right)
        return None if left is None or right is None else left + right
    return None


def builds_name(path: str, text: str) -> bool:
    """Whether the file joins string pieces into text holding the name, in any case."""
    if path.endswith(".py"):
        try:
            tree = ast.parse(text)
        except SyntaxError:
            return False
        for node in ast.walk(tree):
            if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
                joined = pieces(node)
                if joined is not None and NAME in "".join(joined).lower():
                    return True
        return False
    return any(NAME in (match[2] + match[4]).lower() for match in JS_PIECES.finditer(text))


@functools.cache
def builders() -> frozenset[str]:
    found = set()
    for path in tracked_files():
        if path.endswith(CODE_SUFFIXES) and not path.startswith("private/"):
            source = REPO / path
            if source.is_file() and builds_name(path, source.read_text(errors="replace")):
                found.add(path)
    return frozenset(found)


class PrivateNameGuards(unittest.TestCase):
    def setUp(self) -> None:
        registry = json.loads((CONTRACT / "implementations.json").read_text())
        self.implementations = registry["implementations"]
        self.synthetic = {entry["path"]: entry["why"] for entry in registry["synthetic_inputs"]}
        self.waivers = {
            entry["path"]: entry["why"]
            for entry in tomllib.loads((CONTRACT / "exceptions.toml").read_text()).get("waiver", [])
        }

    def test_the_check_finds_pieces_and_nothing_else(self) -> None:
        self.assertTrue(builds_name("a.py", 'TERM = "' + NAME[:2] + '" + "' + NAME[2:].upper() + '"\n'))
        self.assertTrue(builds_name("a.ts", "const term = '" + NAME[:3] + "' + '" + NAME[3:] + "';\n"))
        self.assertFalse(builds_name("a.py", 'REPO = "todofy" + "-private"\nPART = "' + NAME[:3] + '" + "x"\n'))
        self.assertFalse(builds_name("a.py", "def broken(:\n"))

    def test_every_file_that_builds_the_name_is_registered(self) -> None:
        sources = {entry["source"] for entry in self.implementations}
        unregistered = sorted(builders() - sources - set(self.synthetic) - set(self.waivers))
        self.assertEqual(unregistered, [], "register these with contracts/private-name-v1 (implementations.json)")

    def test_no_entry_names_code_that_is_gone(self) -> None:
        found = builders()
        stale = sorted(path for path in [*self.synthetic, *self.waivers] if path not in found)
        self.assertEqual(stale, [], "these entries no longer build the name: delete them")

    def test_waivers_only_shrink(self) -> None:
        self.assertLessEqual(len(self.waivers), MAX_WAIVERS, "a new scanner runs the cases instead of a waiver")
        self.assertTrue(all(why.strip() for why in [*self.waivers.values(), *self.synthetic.values()]))

    def test_each_implementation_runs_the_cases_at_its_level(self) -> None:
        build = (CONTRACT / "BUILD.bazel").read_text()
        for entry in self.implementations:
            with self.subTest(implementation=entry["id"]):
                self.assertIn(entry["kind"], ("scan", "mask"))
                if entry["kind"] == "scan":
                    self.assertIn(entry["level"], LEVELS)
                else:
                    self.assertNotIn("level", entry, "a mask always leaves no occurrence at all")
                source = REPO / entry["source"]
                self.assertRegex(source.read_text(), rf"\bdef {entry['function']}\b")
                test = REPO / entry["test"]
                text = test.read_text()
                self.assertIn("cases.load(", text)
                self.assertIn(f'REGISTRY["{entry["id"]}"]', text)
                package = test.parent.relative_to(REPO).as_posix()
                self.assertIn("//contracts/private-name-v1:cases", (test.parent / "BUILD.bazel").read_text())
                self.assertIn(f'"//{package}:', build, "the contract's implementations list the test")


if __name__ == "__main__":
    unittest.main()
