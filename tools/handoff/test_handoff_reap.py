"""Unit tests for handoff_reap.py: Area filtering, machine probe evaluation, and deletion of satisfied notes."""

from __future__ import annotations

import http.client
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import handoff_check
import handoff_reap

ROOT = """# Handoff

Static root for synthetic tests.
"""


def _follow_up(area: str, check: str, updated: str = "2026-12-10") -> str:
    return (
        "# Synthetic follow-up\n\n"
        f"Updated: {updated}\n"
        f"Area: {area}\n"
        f"Check: {check}\n\n"
        "## Remaining\n\n"
        "- Wait for the probe.\n"
    )


class HandoffReapTest(unittest.TestCase):
    def test_a_cut_response_never_confirms_a_probe(self):
        with mock.patch.object(handoff_reap.urllib.request, "urlopen") as fetch:
            response = fetch.return_value.__enter__.return_value
            response.status = 200
            response.read.side_effect = http.client.IncompleteRead(b"{")
            self.assertEqual(handoff_reap._default_fetch_url("https://example.invalid"), (0, ""))

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name)
        (self.repo / "HANDOFF.md").write_text(ROOT, encoding="utf-8")
        (self.repo / "handoff").mkdir()
        (self.repo / "handoff/BUILD.bazel").write_text("# synthetic\n", encoding="utf-8")

    def _write(self, rel: str, text: str) -> None:
        path = self.repo / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")

    def test_list_filters_by_area(self) -> None:
        self._write("handoff/kv-check.md", _follow_up("kv-store, storage", "owner: check kv"))
        self._write("handoff/ci-check.md", _follow_up("ci", "actions: ci.yml since=2026-12-10"))
        out = io.StringIO()
        status = handoff_reap.main(["--repo", str(self.repo), "--list", "--area", "storage"], out=out)
        self.assertEqual(status, 0)
        lines = out.getvalue().splitlines()
        self.assertEqual(len(lines), 2)
        self.assertIn("handoff/kv-check.md", lines[1])
        self.assertNotIn("ci-check.md", out.getvalue())

    def test_evaluate_actions_probe_and_fail_closed(self) -> None:
        self._write(
            "handoff/ci-run.md",
            _follow_up("ci", "actions: ci.yml since=2026-12-11 branch=main event=schedule"),
        )
        [item] = handoff_reap.load_handoffs(self.repo)

        def gh_ok(_args: list[str]) -> tuple[int, str, str]:
            runs = [
                {"createdAt": "2026-12-10T10:00:00Z", "event": "schedule", "conclusion": "success"},
                {"createdAt": "2026-12-12T04:00:00Z", "event": "schedule", "conclusion": "success"},
            ]
            return 0, json.dumps(runs), ""

        res = handoff_reap.evaluate(item, self.repo, run_gh=gh_ok)
        self.assertEqual(res.state, "satisfied")
        self.assertIn("2026-12-12", res.detail)

        def gh_old(_args: list[str]) -> tuple[int, str, str]:
            runs = [{"createdAt": "2026-12-12T04:00:00Z", "event": "push", "conclusion": "success"}]
            return 0, json.dumps(runs), ""

        self.assertEqual(handoff_reap.evaluate(item, self.repo, run_gh=gh_old).state, "pending")

        def gh_err(_args: list[str]) -> tuple[int, str, str]:
            return 1, "", "rate limited"

        self.assertEqual(handoff_reap.evaluate(item, self.repo, run_gh=gh_err).state, "error")

    def test_evaluate_healthz_and_file_absent(self) -> None:
        self._write("handoff/hz.md", _follow_up("dashboard", "healthz: https://example.org/healthz expect=status=ok"))
        self._write("handoff/gone.md", _follow_up("platform", "file-absent: legacy/old.txt"))
        items = {Path(item.path).stem: item for item in handoff_reap.load_handoffs(self.repo)}

        res_ok = handoff_reap.evaluate(items["hz"], self.repo, fetch_url=lambda _u: (200, '{"status":"ok"}'))
        self.assertEqual(res_ok.state, "satisfied")
        res_bad = handoff_reap.evaluate(items["hz"], self.repo, fetch_url=lambda _u: (200, '{"status":"degraded"}'))
        self.assertEqual(res_bad.state, "pending")
        res_err = handoff_reap.evaluate(items["hz"], self.repo, fetch_url=lambda _u: (0, ""))
        self.assertEqual(res_err.state, "error")

        self.assertEqual(handoff_reap.evaluate(items["gone"], self.repo).state, "satisfied")
        self._write("legacy/old.txt", "still here\n")
        self.assertEqual(handoff_reap.evaluate(items["gone"], self.repo).state, "pending")

    def test_apply_deletes_only_satisfied_notes_and_passes_handoff_check(self) -> None:
        self._write("handoff/done-probe.md", _follow_up("platform", "file-absent: legacy/removed.txt"))
        self._write("handoff/owner-item.md", _follow_up("ops", "owner: manual console check"))
        self._write("handoff/pending-probe.md", _follow_up("platform", "file-absent: legacy/kept.txt"))
        self._write("legacy/kept.txt", "present\n")

        out = io.StringIO()
        status = handoff_reap.main(
            ["--repo", str(self.repo), "--apply"],
            out=out,
        )
        self.assertEqual(status, 0)
        self.assertFalse((self.repo / "handoff/done-probe.md").exists())
        self.assertIn("satisfied\thandoff/done-probe.md\tlegacy/removed.txt is absent", out.getvalue())
        self.assertIn("deleted=1", out.getvalue())
        self.assertTrue((self.repo / "handoff/owner-item.md").exists())
        self.assertTrue((self.repo / "handoff/pending-probe.md").exists())

        # Resulting repository tree must pass handoff_check with zero findings.
        root, handoffs, entries = handoff_check.from_repo(self.repo)
        self.assertEqual(handoff_check.check(root, handoffs, handoff_entries=entries), [])


if __name__ == "__main__":
    unittest.main()
