"""Checks the shared Undo plan and batch eligibility against the lifecycle contracts.

The Lean contract (`contracts/task-lifecycle-v2/TaskLifecycle.lean`) exports the shared batch/undo plan
under `undo_plan`. Version 3 adds selection cases. The web client (`tasks/web/src/parity.test.ts`) and Mac client
(`tasks/mac/Tests/TasksKitTests/ParityFixtureTests.swift`) read `tasks/parity/fixtures/undo-plan.json`,
so keeping this fixture byte-identical to the Lean export keeps Lean, web and Mac in lockstep.

Run via Bazel (`//tasks/parity:undo_plan_sync_test`) or refresh the fixture after building cases:

    bazel run //tasks/parity:undo_plan_sync_test -- --write --fixture "$PWD/tasks/parity/fixtures/undo-plan.json"
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import cast

DEFAULT_CASES = Path("contracts/task-lifecycle-v2/cases.json")
DEFAULT_SELECTION = Path("contracts/task-lifecycle-v3/cases.json")
DEFAULT_FIXTURE = Path("tasks/parity/fixtures/undo-plan.json")


def render_undo_plan(cases_path: Path, selection_path: Path) -> str:
    """Extracts and formats the `undo_plan` object from `cases.json`."""
    payload = cast(dict[str, object], json.loads(cases_path.read_text(encoding="utf-8")))
    if payload.get("contract") != "task-lifecycle-v2":
        raise ValueError(f"{cases_path}: unexpected contract {payload.get('contract')!r}")
    undo_plan = payload.get("undo_plan")
    if not isinstance(undo_plan, dict):
        raise TypeError(f"{cases_path}: missing `undo_plan` object")
    for key in ("batch_actions", "single_cases", "batch_cases"):
        entries = undo_plan.get(key)
        if not isinstance(entries, list) or not entries:
            raise ValueError(f"{cases_path}: `undo_plan.{key}` must be a non-empty list")
    additions = json.loads(selection_path.read_text(encoding="utf-8"))
    if additions.get("contract") != "task-lifecycle-v3" or not additions.get("selection"):
        raise ValueError(f"{selection_path}: missing selection cases")
    undo_plan["selection_cases"] = additions["selection"]
    return json.dumps(undo_plan, indent=2) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--cases", type=Path, default=DEFAULT_CASES)
    parser.add_argument("--selection", type=Path, default=DEFAULT_SELECTION)
    parser.add_argument("--fixture", type=Path, default=DEFAULT_FIXTURE)
    parser.add_argument("--write", action="store_true")
    args = parser.parse_args(argv)

    expected = render_undo_plan(args.cases, args.selection)
    if args.write:
        args.fixture.write_text(expected, encoding="utf-8")
        return 0
    if not args.fixture.is_file():
        print(f"missing {args.fixture}; run with --write to generate it from {args.cases}", file=sys.stderr)
        return 1
    actual = args.fixture.read_text(encoding="utf-8")
    if actual != expected:
        print(
            f"{args.fixture} is out of date with {args.cases}.\n"
            "Regenerate with:\n"
            "  bazel run //tasks/parity:undo_plan_sync_test -- --write "
            '--fixture "$PWD/tasks/parity/fixtures/undo-plan.json"',
            file=sys.stderr,
        )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
