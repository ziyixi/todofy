"""The Worker binding checks (ops_bindings.py) against contracts/worker-bindings-v1, on every world its Lean file
exports.

Each case is a set of Worker configs, public (this repository's: ops_entrypoint_findings with home_only_findings) or
private (a private checkout's: private_findings with surface_findings), and the configs the rule flags. The checks
must flag exactly those: a finding names its config's path first. The private cases carry their own public surface,
private callers and private source, which stand in for the module's constants while they run; whether the real ones
keep the contract's premises is test_wrangler_configs.py's to check. Not named test_*.py: the repository audit suite
(bazel_test.py) discovers those without the built cases; //.github/scripts:worker_bindings_contract_test runs this
one.
"""

from __future__ import annotations

import json
import os
import unittest
from pathlib import Path
from unittest import mock

import ops_bindings

DATA = json.loads(Path(os.environ["WORKER_BINDINGS_CASES"]).read_text(encoding="utf-8"))
CASES = DATA["cases"]


def flagged(configs: dict[str, dict], findings: list[str]) -> tuple[list[str], list[str]]:
    """The configs the findings name, in the cases' order, and any finding that names none of them."""
    named = [path for path in configs if any(f.startswith((f"{path} ", f"{path}:")) for f in findings)]
    stray = [f for f in findings if not any(f.startswith((f"{path} ", f"{path}:")) for path in configs)]
    return named, stray


def public_findings(case: dict) -> list[str]:
    configs = case["configs"]
    return ops_bindings.ops_entrypoint_findings(configs, case["personal_mcp"]) + ops_bindings.home_only_findings(
        configs, case["home"]
    )


def private_findings(case: dict) -> list[str]:
    surface = DATA["surface"]
    public = ops_bindings.PublicSurface(
        workers=frozenset(surface["workers"]),
        buckets=frozenset(surface["buckets"]),
        backup_pairs=frozenset(tuple(pair) for pair in surface["backup_pairs"]),
    )
    policy = DATA["policy"]
    with (
        mock.patch.object(ops_bindings, "PRIVATE_INFERENCE_APPS", tuple(policy["inference"])),
        mock.patch.object(ops_bindings, "PRIVATE_SOURCE", policy["source"]),
    ):
        return ops_bindings.private_findings(case["configs"]) + ops_bindings.surface_findings(case["configs"], public)


class WorkerBindingsContract(unittest.TestCase):
    def test_cases_are_there(self) -> None:
        self.assertEqual(DATA["contract"], "worker-bindings-v1")
        sides = {case["side"] for case in CASES}
        self.assertEqual(sides, {"public", "private"})
        self.assertGreater(len(CASES), 400)

    def test_the_constants_are_the_contracts(self) -> None:
        constants = DATA["constants"]
        self.assertEqual(ops_bindings.HOME_WORKER, constants["home"])
        self.assertEqual(ops_bindings.HOME_STATE, constants["home_state"])
        self.assertEqual(ops_bindings.PLAIN_KEYS, frozenset(constants["plain_keys"]))
        self.assertEqual(ops_bindings.BINDING_KEYS, frozenset(constants["binding_keys"]))

    def test_the_checks_flag_exactly_the_configs_the_rule_flags(self) -> None:
        wrong = []
        for case in CASES:
            findings = public_findings(case) if case["side"] == "public" else private_findings(case)
            named, stray = flagged(case["configs"], findings)
            if named != case["flagged"] or stray:
                wrong.append((case["id"], case["flagged"], named, stray))
        self.assertEqual(wrong, [], "the binding checks disagree with the contract on these worlds")


if __name__ == "__main__":
    unittest.main()
