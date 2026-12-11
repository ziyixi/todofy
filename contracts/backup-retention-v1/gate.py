"""The platform gate: today's declarations meet backup-retention-v1's premises, proved by Lean on every check.

    gate.py LEAN      (bazel test //contracts/backup-retention-v1:gate_test)

1. facts.py turns every app.toml, Storage's `BACKUP_ROLLING_RETENTION`, implementations.json and exceptions.toml into
   Lean data, appended to Gate.lean's rules.
2. `lean --run` prints the findings in plain words: each gap must be waived and each waiver still needed.
3. check_lean.py compiles the same file with `platform_holds` appended (`Platform.gate ... = true`, by `decide`), with
   warnings as errors, and audits every theorem's axioms.

Runs from the test's runfiles, where the declarations are data. Standard library only.
"""

import os
import pathlib
import subprocess
import sys
import tempfile

import check_lean
import facts

HERE = pathlib.Path("contracts/backup-retention-v1")
REPORT = "\ndef main : IO UInt32 := Contracts.Platform.report Contracts.Facts.apps Contracts.Facts.impls " + (
    "Contracts.Facts.waivers\n"
)
THEOREM = """
namespace Contracts.Gate

/-- Every finding is waived and every waiver is still needed. -/
theorem platform_holds : Platform.gate Facts.apps Facts.impls Facts.waivers = true := by decide

end Contracts.Gate
"""


def main() -> int:
    lean = sys.argv[1]
    try:
        source = (HERE / "Gate.lean").read_text() + facts.facts_source(pathlib.Path("."))
    except facts.FactsError as error:
        print(f"facts.py: {error}", file=sys.stderr)
        return 1
    with tempfile.TemporaryDirectory(dir=os.environ.get("TEST_TMPDIR")) as tmp:
        report = pathlib.Path(tmp, "Report.lean")
        report.write_text(source + REPORT)
        done = subprocess.run([lean, "--run", str(report)], capture_output=True, text=True, check=False)
        if done.returncode != 0:
            print(
                "The platform does not meet backup-retention-v1's premises (contracts/backup-retention-v1/README.md):\n"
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
    print("the gate holds: every finding is waived and every waiver is still needed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
