"""Runner slots of branch runs: only a crowded account shares them, and never main."""

from __future__ import annotations

import contextlib
import io
import json
import os
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

import branch_slots

BRANCH = {"GITHUB_EVENT_NAME": "push", "GITHUB_REF": "refs/heads/x", "GITHUB_REPOSITORY": "o/r"}


def listing(*statuses: str) -> dict:
    """Runs of a branch by status; `main:<status>` is one of main's."""
    pairs = [status.rpartition(":") for status in statuses]
    return {"workflow_runs": [{"status": status, "head_branch": branch or "x"} for branch, _, status in pairs]}


class BranchSlotsTests(unittest.TestCase):
    def test_a_branch_push_shares_slots_only_while_the_account_is_crowded(self):
        full = ["queued", "in_progress"] * (branch_slots.CROWDED_RUNS // 2)
        for name, statuses, expected in (
            ("crowded", [*full, "completed"], (True, "crowded=true runs=10")),
            # A branch run whose jobs all wait for a slot is still load; a whole run of main that waits has no job yet.
            ("waiting for slots", ["pending"] * branch_slots.CROWDED_RUNS, (True, "crowded=true runs=10")),
            ("one short", [*full[1:], "completed", "main:pending", "waiting"], (False, "crowded=false runs=9")),
            ("idle", [], (False, "crowded=false runs=0")),
        ):
            with self.subTest(name):
                reads = []

                def get(path, reads=reads, statuses=statuses):
                    reads.append(path)
                    return listing(*statuses)

                self.assertEqual(branch_slots.decide(BRANCH, get), expected)
                self.assertEqual(reads, ["/repos/o/r/actions/runs?per_page=100"])

    def test_main_and_dispatches_never_share_and_a_failed_read_shares_nothing(self):
        def unread(path):
            raise AssertionError(path)

        for changed in ({"GITHUB_REF": "refs/heads/main"}, {"GITHUB_EVENT_NAME": "workflow_dispatch"}):
            with self.subTest(changed):
                self.assertEqual(branch_slots.decide(BRANCH | changed, unread), (False, "none reason=NOT_BRANCH_PUSH"))
        for error in (urllib.error.URLError("down"), TimeoutError(), KeyError("workflow_runs")):
            with self.subTest(type(error).__name__):
                get = mock.Mock(side_effect=error)
                self.assertEqual(branch_slots.decide(BRANCH, get), (False, "none reason=LOOKUP_FAILED"))

    def test_the_slots_of_a_use(self):
        every = {f"branch-runner-{index}" for index in range(branch_slots.SLOTS)}
        starts = set()
        for number in range(branch_slots.SLOTS):
            for use in branch_slots.USES:
                # A run's jobs of one use never wait for each other before every slot is taken.
                self.assertEqual(set(branch_slots.slots(number, use)), every)
                self.assertEqual(len(branch_slots.slots(number, use)), branch_slots.SLOTS)
            starts.add(branch_slots.slots(number, "checks")[0])
            self.assertEqual(len({branch_slots.slots(number, use)[0] for use in branch_slots.USES}), 5)
        self.assertEqual(starts, every)

    def test_the_outputs(self):
        for shared in (True, False):
            with (
                self.subTest(shared=shared),
                tempfile.TemporaryDirectory() as directory,
                mock.patch.dict(os.environ, {"GITHUB_RUN_NUMBER": "12"}),
                mock.patch.object(branch_slots, "decide", return_value=(shared, "crowded=x runs=1")),
                contextlib.redirect_stdout(io.StringIO()) as printed,
            ):
                output = Path(directory) / "output"
                branch_slots.main(["checks", "private_order", "--github-output", str(output)])
                values = dict(line.split("=", 1) for line in output.read_text().splitlines())
                self.assertEqual(printed.getvalue(), "BRANCH_SLOTS crowded=x runs=1\n")
                self.assertEqual(list(values), ["checks_slots", "private_order_slots"])
                for use, value in (("checks", "checks_slots"), ("private_order", "private_order_slots")):
                    expected = json.dumps(branch_slots.slots(12, use)) if shared else ""
                    self.assertEqual(values[value], expected)


if __name__ == "__main__":
    unittest.main()
