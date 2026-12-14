"""Workflows, composite actions and shell scripts pass their linters: python3 -m unittest discover -s .github/scripts

This is rule WORKFLOW of tools/rules/rules.toml (what it means, its ledger, how to fix a failure).

actionlint (settings in .github/actionlint.yaml) checks every workflow, and runs ShellCheck on each `run:` script.
ShellCheck also checks every `run:` script of the composite actions in .github/actions (each `${{ }}` expression blanked
first, as actionlint does) and every tracked *.sh file. Any finding of either fails: fix it, or silence a deliberate
pattern with a `# shellcheck disable=SCxxxx # why` line above it.

zizmor (settings in .github/zizmor.yml; offline, pedantic persona) audits .github for security problems. The findings
that predate this test are frozen in workflow_lint_baseline.json per file and audit: a count that rises fails, one that
falls passes and says so; `python3 .github/scripts/test_workflow_lint.py --write-baseline` records the counts that fell
after a fix (it only lowers: a count never rises and a new file or audit never joins).

The tools come from ACTIONLINT, SHELLCHECK and ZIZMOR (Bazel's locked binaries in //.github/scripts:audit_test) or
PATH. Outside Bazel a missing tool skips its test; under Bazel it fails. Needs PyYAML.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import unittest
from collections import Counter
from pathlib import Path, PurePosixPath

import yaml

REPO = Path(__file__).absolute().parents[2]
BASELINE = Path(__file__).with_name("workflow_lint_baseline.json")
EXPRESSION = re.compile(r"\$\{\{.*?\}\}", re.DOTALL)
# Shells whose scripts ShellCheck reads; a composite step with another shell (pwsh, python) is not a shell script.
SHELLS = {"bash": "bash", "sh": "sh"}


def tool(name: str) -> str | None:
    """The tool's absolute path from its environment variable (a Bazel rootpath under Bazel) or PATH."""
    found = os.environ.get(name.upper())
    if found and not Path(found).is_absolute() and "TEST_SRCDIR" in os.environ:
        # A Bazel rootpath, relative to the runfiles' workspace (the audit has moved to its staged copy since).
        found = str(Path(os.environ["TEST_SRCDIR"]) / os.environ["TEST_WORKSPACE"] / found)
    found = found or shutil.which(name)
    return str(Path(found).absolute()) if found else None


def tracked(*patterns: str, root: Path = REPO) -> list[PurePosixPath]:
    out = subprocess.run(
        ["git", "-C", str(root), "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", *patterns],
        check=True,
        capture_output=True,
    ).stdout.decode()
    return sorted(PurePosixPath(name) for name in out.split("\0") if name and (root / name).is_file())


def shell_scripts(root: Path = REPO) -> list[PurePosixPath]:
    # private/ is the private repository's checkout; its own checks cover it.
    return [path for path in tracked("*.sh", root=root) if path.parts[0] != "private"]


def composite_scripts(root: Path = REPO) -> list[tuple[str, str, str]]:
    """(where, shell, script) for each shell `run:` step of a composite action, expressions blanked."""
    scripts = []
    for path in tracked(".github/actions/*/action.yml", ".github/actions/*/action.yaml", root=root):
        action = yaml.safe_load((root / path).read_text(encoding="utf-8"))
        for index, step in enumerate(action.get("runs", {}).get("steps", [])):
            if "run" not in step:
                continue
            shell = SHELLS.get(str(step.get("shell", "")).split()[0] if step.get("shell") else "")
            if shell is None:
                continue
            where = f"{path} step {index + 1}" + (f" ({step['name']})" if "name" in step else "")
            scripts.append((where, shell, EXPRESSION.sub(lambda match: "_" * len(match.group(0)), step["run"])))
    return scripts


def actionlint_findings(actionlint: str, shellcheck: str | None, root: Path = REPO) -> list[str]:
    result = subprocess.run(
        [actionlint, "-no-color", "-format", "{{json .}}", *([f"-shellcheck={shellcheck}"] if shellcheck else [])],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode not in (0, 1) or not result.stdout.strip():
        raise RuntimeError(f"actionlint failed: {result.stderr.strip() or result.stdout.strip()}")
    return [
        f"{row['filepath']}:{row['line']}:{row['column']}: {row['message']} [{row['kind']}]"
        for row in json.loads(result.stdout)
    ]


def shellcheck_findings(shellcheck: str, root: Path = REPO) -> list[str]:
    found = []
    for where, shell, script in composite_scripts(root):
        result = subprocess.run(
            [shellcheck, f"--shell={shell}", "--format=json1", "-"],
            input=script,
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode not in (0, 1):
            raise RuntimeError(f"shellcheck failed on {where}: {result.stderr.strip()}")
        found += [
            f"{where}, line {row['line']}: SC{row['code']} {row['message']}"
            for row in json.loads(result.stdout)["comments"]
        ]
    files = [str(path) for path in shell_scripts(root)]
    if files:
        result = subprocess.run(
            [shellcheck, "--format=json1", *files], cwd=root, capture_output=True, text=True, check=False
        )
        if result.returncode not in (0, 1):
            raise RuntimeError(f"shellcheck failed: {result.stderr.strip()}")
        found += [
            f"{row['file']}:{row['line']}: SC{row['code']} {row['message']}"
            for row in json.loads(result.stdout)["comments"]
        ]
    return found


def zizmor_findings(zizmor: str, root: Path = REPO) -> Counter[tuple[str, str]]:
    """zizmor's findings per (file, audit), by each finding's primary location."""
    result = subprocess.run(
        [
            zizmor,
            "--offline",
            "--no-progress",
            "--persona=pedantic",
            "--config=.github/zizmor.yml",
            "--format=json",
            ".github",
        ],
        cwd=root,
        capture_output=True,
        text=True,
        env={**os.environ, "NO_COLOR": "1"},
        check=False,
    )
    # zizmor exits 10 + the highest severity when it finds something, and 0 when it finds nothing.
    if result.returncode not in (0, 11, 12, 13, 14):
        raise RuntimeError(f"zizmor failed ({result.returncode}): {result.stderr.strip()[-2000:]}")
    counts: Counter[tuple[str, str]] = Counter()
    for finding in json.loads(result.stdout):
        # A finding may mark several spots primary (the step and its expression); the first names its file.
        primary = next(where for where in finding["locations"] if where["symbolic"]["kind"] == "Primary")
        counts[(primary["symbolic"]["key"]["Local"]["verbatim_path"], finding["ident"])] += 1
    return counts


def read_baseline() -> Counter[tuple[str, str]]:
    data = json.loads(BASELINE.read_text(encoding="utf-8"))
    return Counter({(path, audit): count for path, audits in data.items() for audit, count in audits.items()})


def pruned(counts: Counter[tuple[str, str]], baseline: Counter[tuple[str, str]]) -> Counter[tuple[str, str]]:
    """The baseline with every count lowered to today's: nothing rises and nothing new joins."""
    return Counter({key: min(count, counts[key]) for key, count in baseline.items() if counts[key] > 0})


def write_baseline(counts: Counter[tuple[str, str]]) -> None:
    data: dict[str, dict[str, int]] = {}
    for (path, audit), count in sorted(counts.items()):
        data.setdefault(path, {})[audit] = count
    BASELINE.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def risen(counts: Counter[tuple[str, str]], baseline: Counter[tuple[str, str]]) -> tuple[list[str], list[str]]:
    """Counts above the baseline (fail) and below it (pass, say so)."""
    up = [
        f"{path} {audit}: {baseline[(path, audit)]} -> {count}"
        for (path, audit), count in sorted(counts.items())
        if count > baseline[(path, audit)]
    ]
    down = [
        f"{path} {audit}: {count} -> {counts[(path, audit)]}"
        for (path, audit), count in sorted(baseline.items())
        if counts[(path, audit)] < count
    ]
    return up, down


class WorkflowLintTest(unittest.TestCase):
    def need(self, name: str) -> str:
        found = tool(name)
        if found is None:
            if "TEST_SRCDIR" in os.environ:
                self.fail(f"no {name} under Bazel: audit_test must set {name.upper()}")
            self.skipTest(f"no {name} (set {name.upper()} or put it on PATH)")
        return found

    def test_actionlint_finds_nothing(self):
        found = actionlint_findings(self.need("actionlint"), self.need("shellcheck"))
        self.assertFalse(found, "actionlint (fix each, or see .github/actionlint.yaml):\n" + "\n".join(found))

    def test_shellcheck_finds_nothing_in_actions_and_scripts(self):
        found = shellcheck_findings(self.need("shellcheck"))
        self.assertFalse(found, "ShellCheck (fix each, or `# shellcheck disable=SCxxxx # why`):\n" + "\n".join(found))

    def test_no_zizmor_count_rises(self):
        up, down = risen(zizmor_findings(self.need("zizmor")), read_baseline())
        if down:
            print(
                "\nworkflow lint: counts fell, record them with "
                "`python3 .github/scripts/test_workflow_lint.py --write-baseline`: " + "; ".join(down),
                file=sys.stderr,
            )
        self.assertFalse(
            up, "new zizmor findings (`zizmor --persona=pedantic .github` explains each): " + "; ".join(up)
        )


class HelpersTest(unittest.TestCase):
    def test_only_a_rise_fails(self):
        baseline = Counter({("a.yml", "excessive-permissions"): 2, ("b.yml", "secrets-inherit"): 1})
        up, down = risen(Counter({("a.yml", "excessive-permissions"): 1, ("c.yml", "template-injection"): 1}), baseline)
        self.assertEqual(up, ["c.yml template-injection: 0 -> 1"])
        self.assertEqual(down, ["a.yml excessive-permissions: 2 -> 1", "b.yml secrets-inherit: 1 -> 0"])

    def test_pruning_only_lowers(self):
        baseline = Counter({("a.yml", "excessive-permissions"): 2, ("b.yml", "secrets-inherit"): 1})
        today = Counter({("a.yml", "excessive-permissions"): 3, ("c.yml", "template-injection"): 1})
        self.assertEqual(pruned(today, baseline), Counter({("a.yml", "excessive-permissions"): 2}))

    def test_expressions_are_blanked_to_their_own_length(self):
        script = 'cd ".release-source/${{ inputs.app }}" && echo ${{ github.sha }}'
        blanked = EXPRESSION.sub(lambda match: "_" * len(match.group(0)), script)
        self.assertEqual(len(blanked), len(script))
        self.assertNotIn("${{", blanked)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument(
        "--write-baseline", action="store_true", help="lower zizmor's frozen counts to today's (never raise or add one)"
    )
    args = parser.parse_args()
    zizmor = tool("zizmor")
    if zizmor is None:
        raise SystemExit("no zizmor (set ZIZMOR or put it on PATH)")
    counts = zizmor_findings(zizmor)
    if args.write_baseline:
        write_baseline(pruned(counts, read_baseline()))
    print(f"zizmor: {sum(counts.values())} findings in {len({path for path, _ in counts})} files")


if __name__ == "__main__":
    main()
