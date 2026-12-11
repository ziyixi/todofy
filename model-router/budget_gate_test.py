"""The budget gate on this Router's budget.json: the callers' bounds fit the owner's total (contracts/model-budget-v1).

budget_gate_test.py LEAN BUDGET_JSON      (bazel test //model-router:budget_gate_test)
"""

import sys

import budget_gate

if __name__ == "__main__":
    sys.exit(budget_gate.main(sys.argv[1:]))
