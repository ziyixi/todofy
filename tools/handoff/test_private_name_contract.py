"""handoff_check.py against contracts/private-name-v1, on every case its Lean file exports.

R8 must flag a handoff line, and a file name, exactly when the case's `word` answer says (the private deny-list scan's
level); `shown`, whose text reaches the public Actions log, must leave no occurrence at all and leave text without the
name as it was. Each check finds its registry entry in implementations.json by id, so the registry's levels are the
ones tested. The name is handoff_check's own constant, written into synthetic texts only.
"""

from __future__ import annotations

import os
import unittest

import handoff_check
import private_name_cases as cases

CASES = cases.load(os.environ["PRIVATE_NAME_CASES"])
REGISTRY = {entry["id"]: entry for entry in cases.registry(os.environ["PRIVATE_NAME_REGISTRY"])}
NAME = handoff_check._PRIVATE_TERM
NAME_RULE = "names the private application"
FILE_RULE = "file name names the private application"


def flagged(text: str) -> bool:
    """Whether R8 flags a line of a public handoff file."""
    document = handoff_check.Document("handoff/notes.md", text.encode())
    return any(NAME_RULE in finding.message and finding.line for finding in handoff_check.privacy(document))


def file_flagged(text: str) -> bool:
    """Whether R8 flags the text as a file name."""
    document = handoff_check.Document(text, b"")
    return any(finding.message.startswith(FILE_RULE) for finding in handoff_check.privacy(document))


class PrivateNameContract(unittest.TestCase):
    def test_cases_are_there(self) -> None:
        self.assertGreater(len(CASES), 1000)
        self.assertTrue(any(case.word for case in CASES) and any(not case.substring for case in CASES))

    def test_r8_flags_the_name_at_its_registered_level(self) -> None:
        level = REGISTRY["handoff-check"]["level"]
        wrong = [case.id for case in CASES if flagged(cases.render(case, NAME)) != case.flags(level)]
        self.assertEqual(wrong, [], "R8 disagrees with the contract on these cases")

    def test_r8_flags_file_names_at_the_same_level(self) -> None:
        level = REGISTRY["handoff-check"]["level"]
        texts = [(case, cases.render(case, NAME)) for case in CASES]
        wrong = [case.id for case, text in texts if "\n" not in text and file_flagged(text) != case.flags(level)]
        self.assertEqual(wrong, [], "the file-name rule disagrees with the contract on these cases")

    def test_shown_leaves_no_occurrence(self) -> None:
        self.assertEqual(REGISTRY["handoff-mask"]["kind"], "mask")
        wrong = []
        for case in CASES:
            text = cases.render(case, NAME)
            problem = cases.mask_problem(case, NAME, text, handoff_check.shown(text))
            if problem:
                wrong.append((case.id, problem))
        self.assertEqual(wrong, [], "shown breaks the mask contract on these cases")


if __name__ == "__main__":
    unittest.main()
