"""Run the root-lock Ruff executable in the application's declared source tree.

Under a `check` test (RUFF_BASELINE set), findings are counted per file and rule and compared with the frozen counts of
the file's own repository (by default .github/scripts/python_lint_baseline.json, kept by test_python_lint.py; the
private checkout keeps its own): a count above its frozen one fails, anything else passes.
"""

import json
import os
import subprocess
import sys
from collections import Counter
from pathlib import Path

executable = Path(sys.argv[1]).absolute()
project = Path(sys.argv[2]).absolute()
if workspace := os.environ.get("BUILD_WORKSPACE_DIRECTORY"):
    project = Path(workspace) / sys.argv[2]
baseline = os.environ.get("RUFF_BASELINE")
if baseline is None:
    subprocess.run([str(executable), *sys.argv[3:], "--no-cache"], cwd=project.parent, check=True)
    raise SystemExit(0)

# The test's working directory is the main repository's directory in the runfiles tree, beside every other
# repository's; the frozen counts use paths from the root of the repository that holds the file.
runfiles = Path.cwd().parent
frozen = Counter(
    {
        (path, code): count
        for path, rules in json.loads(Path(baseline).read_text(encoding="utf-8")).items()
        for code, count in rules.items()
    }
)
result = subprocess.run(
    [str(executable), *sys.argv[3:], "--no-cache", "--exit-zero", "--output-format", "json"],
    cwd=project.parent,
    check=True,
    capture_output=True,
    text=True,
)
found: Counter[tuple[str, str]] = Counter()
for row in json.loads(result.stdout):
    # Not resolved: the runfiles entries are links into the source tree.
    _repository, *parts = Path(os.path.abspath(row["filename"])).relative_to(runfiles).parts
    path = "/".join(parts)
    found[(path, row["code"] or "syntax-error")] += 1
risen = sorted((path, code, count) for (path, code), count in found.items() if count > frozen[(path, code)])
for path, code, count in risen:
    print(f"{path}: {code} {count} (frozen {frozen[(path, code)]})", file=sys.stderr)
if risen:
    raise SystemExit(
        "New Ruff findings: fix them (`ruff check <file>` shows each one); the frozen counts in "
        f"{Path(baseline).name} only cover code that predates a rule (rule PY-STYLE, and "
        "rule SIZE for C901/PLR0915/PLR0917, in tools/rules/rules.toml)."
    )
print(f"ruff check: {sum(found.values())} findings, none above the frozen counts")
