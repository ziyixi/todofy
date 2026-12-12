"""Run the root-lock Ruff executable in the application's declared source tree.

Under a test (RUFF_BASELINE set), findings are counted per file and rule and compared with the frozen counts of the
file's own repository (by default .github/scripts/python_lint_baseline.json, kept by test_python_lint.py; the private
checkout keeps its own): a count above its frozen one fails, anything else passes. A `format` test counts each file Ruff
would reformat as one `format` finding: the main repository freezes none, the private checkout freezes the files of
code it may not change yet.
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
formatting = sys.argv[3] == "format"
result = subprocess.run(
    [str(executable), *sys.argv[3:], "--no-cache", "--output-format", "json", *([] if formatting else ["--exit-zero"])],
    cwd=project.parent,
    check=False,
    capture_output=True,
    text=True,
)
# `ruff format --check` exits 1 when it would reformat a file (and lists it); anything else is an error.
if result.returncode not in ((0, 1) if formatting else (0,)):
    raise SystemExit(f"ruff {sys.argv[3]} failed: {result.stderr.strip()}")
found: Counter[tuple[str, str]] = Counter()
for row in json.loads(result.stdout or "[]"):
    # Not resolved: the runfiles entries are links into the source tree.
    _repository, *parts = Path(os.path.abspath(row["filename"])).relative_to(runfiles).parts
    path = "/".join(parts)
    found[(path, "format" if formatting else row["code"] or "syntax-error")] += 1
risen = sorted((path, code, count) for (path, code), count in found.items() if count > frozen[(path, code)])
for path, code, count in risen:
    print(f"{path}: {code} {count} (frozen {frozen[(path, code)]})", file=sys.stderr)
if risen and formatting:
    raise SystemExit(
        "Ruff would reformat these files: run `ruff format <file>` (rule PY-STYLE in tools/rules/rules.toml)."
    )
if risen:
    raise SystemExit(
        "New Ruff findings: fix them (`ruff check <file>` shows each one); the frozen counts in "
        f"{Path(baseline).name} only cover code that predates a rule (rule PY-STYLE, and "
        "rule SIZE for C901/PLR0915/PLR0917, in tools/rules/rules.toml)."
    )
print(f"ruff {sys.argv[3]}: {sum(found.values())} findings, none above the frozen counts")
