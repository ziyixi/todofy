"""The budget gate: the Router's budget.json meets model-budget-v1's account premise, proved by Lean on every check.

    budget_gate.py LEAN BUDGET_JSON      (bazel test //model-router:budget_gate_test)

1. budget_facts.py turns budget.json into Lean data, appended to Gate.lean's rules.
2. `lean --run` prints the findings in plain words.
3. check_lean.py compiles the same file with `budget_holds` appended (`BudgetGate.gateAll configs = true`, by
   `decide`: the base budget and every month's own), with warnings as errors, and audits every theorem's axioms.

The test that runs it belongs to the Router (contracts/ names no application), so the Router's own check holds every
cap change to the total. Standard library only.
"""

import os
import pathlib
import subprocess
import sys
import tempfile

import budget_facts
import check_lean

GATE = pathlib.Path(__file__).parent / "Gate.lean"
ARGS = "Contracts.BudgetFacts.configs"
REPORT = f"\ndef main : IO UInt32 := Contracts.BudgetGate.report {ARGS}\n"
THEOREM = f"""
namespace Contracts.BudgetGate

/-- In the base budget and every month's own, the declared bounds add up to at most the total, and every caller can be
admitted. -/
theorem budget_holds : gateAll {ARGS} = true := by decide

end Contracts.BudgetGate
"""


def main(argv: list[str]) -> int:
    lean, budget = argv
    try:
        source = GATE.read_text() + budget_facts.facts_source(pathlib.Path(budget))
    except budget_facts.FactsError as error:
        print(f"budget_facts.py: {error}", file=sys.stderr)
        return 1
    with tempfile.TemporaryDirectory(dir=os.environ.get("TEST_TMPDIR")) as tmp:
        report = pathlib.Path(tmp, "Report.lean")
        report.write_text(source + REPORT)
        done = subprocess.run([lean, "--run", str(report)], capture_output=True, text=True, check=False)
        if done.returncode != 0:
            print(
                "budget.json does not meet model-budget-v1's premise (contracts/model-budget-v1/README.md):\n"
                + done.stdout
                + done.stderr,
                file=sys.stderr,
            )
            return 1
        gate = pathlib.Path(tmp, "Gate.lean")
        gate.write_text(source + THEOREM)
        problems = check_lean.check(lean, gate, check_lean.DEFAULT_AXIOMS)
    for problem in problems:
        print(problem, file=sys.stderr)
    if problems:
        return 1
    print("the budget gate holds: the callers' bounds fit the total")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
