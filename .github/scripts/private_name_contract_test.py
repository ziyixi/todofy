"""The documentation audit's private-name scan (private_name_scan.py, which docs_audit.py uses) against
contracts/private-name-v1, on every case its Lean file exports.

The scan must flag a Markdown line exactly when the case's `substring` answer says, and its `shown`, which
masks the paths it prints to the public log, must leave no occurrence and leave text without the name as it was. Each
check finds its registry entry in implementations.json by id. The name is the scan's own constant, written into
synthetic texts only. Not named test_*.py: the repository audit suite (bazel_test.py) discovers those without the
built cases; //.github/scripts:private_name_contract_test runs this one.
"""

from __future__ import annotations

import os
import unittest

import private_name_cases as cases
import private_name_scan

CASES = cases.load(os.environ["PRIVATE_NAME_CASES"])
REGISTRY = {entry["id"]: entry for entry in cases.registry(os.environ["PRIVATE_NAME_REGISTRY"])}
NAME = private_name_scan.PRIVATE_TERM


def flagged(text: str) -> bool:
    """Whether the documentation scan flags a synthetic Markdown file holding the text."""
    texts = {"docs/probe.md": text}
    return bool(private_name_scan.findings(texts, private_name_scan.PRIVATE_NAME_RULES, texts.__getitem__))


class PrivateNameContract(unittest.TestCase):
    def test_cases_are_there(self) -> None:
        self.assertGreater(len(CASES), 1000)

    def test_the_scan_flags_the_name_at_its_registered_level(self) -> None:
        level = REGISTRY["docs-audit"]["level"]
        wrong = [case.id for case in CASES if flagged(cases.render(case, NAME)) != case.flags(level)]
        self.assertEqual(wrong, [], "the documentation scan disagrees with the contract on these cases")

    def test_shown_leaves_no_occurrence(self) -> None:
        self.assertEqual(REGISTRY["docs-audit-mask"]["kind"], "mask")
        wrong = []
        for case in CASES:
            text = cases.render(case, NAME)
            problem = cases.mask_problem(case, NAME, text, private_name_scan.shown(text))
            if problem:
                wrong.append((case.id, problem))
        self.assertEqual(wrong, [], "shown breaks the mask contract on these cases")


if __name__ == "__main__":
    unittest.main()
