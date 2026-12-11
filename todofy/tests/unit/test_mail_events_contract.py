"""core/vocab.py's owner actions against contracts/mail-events-v1: for every state, error code and canary flag Lean
exports, ``allowed_actions`` must offer exactly the actions it lists, in that order, and the ledger's states, finished
states, attention states and actions must be the contract's. A code the contract calls ``other`` stands for every code
but ``mail_needs_review``: each is checked."""

import json
from pathlib import Path

from todofy.core.vocab import ALWAYS_ATTENTION_STATES, TERMINAL_STATES, Code, EventState, Reconcile, allowed_actions


def contract() -> Path:
    """The contract's directory: in the runfiles (the test's cwd), where Bazel builds cases.json, or in a checkout.
    Never through the resolved source file: the cases are built, not committed."""
    for root in (Path.cwd(), Path(__file__).parents[3]):
        if (root / "contracts/mail-events-v1/cases.json").is_file():
            return root / "contracts/mail-events-v1"
    raise FileNotFoundError("contracts/mail-events-v1/cases.json: build //contracts/mail-events-v1:cases")


CASES = json.loads((contract() / "cases.json").read_text())


def codes(name: str) -> list[str]:
    if name != "other":
        return [name]
    return [code.value for code in Code if code != Code.MAIL_NEEDS_REVIEW]


def test_states_are_the_contracts() -> None:
    assert CASES["contract"] == "mail-events-v1"
    assert sorted(CASES["states"]) == sorted(state.value for state in EventState)
    assert sorted(CASES["terminal"]) == sorted(state.value for state in TERMINAL_STATES)
    assert sorted(CASES["attention"]) == sorted(state.value for state in ALWAYS_ATTENTION_STATES)
    assert sorted(CASES["moves"]) == sorted(action.value for action in (Reconcile.RETRY_SUMMARY, Reconcile.DISMISS))


def test_offers_exactly_the_contracts_actions() -> None:
    wrong = []
    for case in CASES["cases"]:
        for code in codes(case["code"]):
            offered = [action.value for action in allowed_actions(case["state"], code, canary=case["canary"])]
            if offered != case["actions"]:
                wrong.append(f"{case['state']} {code!r} canary={case['canary']}: {offered} != {case['actions']}")
    assert wrong == []
    assert len(CASES["cases"]) == len(CASES["states"]) * 3 * 2
