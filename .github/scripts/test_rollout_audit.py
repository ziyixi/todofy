"""Both repositories share the detector. This one has no exceptions."""

import unittest
from pathlib import Path

from rollout_audit import MANAGER, bare_restarts, findings
from test_workflow_lint import tracked

REPO = Path(__file__).absolute().parents[2]


class RolloutAuditTest(unittest.TestCase):
    def test_literal_commands(self) -> None:
        for command in (
            '["rollout", "restart", target]',
            '(client,\n "rollout",\n "restart",\n target)',
            '["rollout", "restart", first], ["rollout", "status", second, "' + MANAGER + '"]',
        ):
            with self.subTest(command=command):
                self.assertEqual(bare_restarts(command, ".py"), 1)
        self.assertEqual(bare_restarts(f'["rollout", "restart", target, "{MANAGER}"]', ".py"), 0)

    def test_shell_commands_are_checked_individually(self) -> None:
        self.assertEqual(bare_restarts('  - run: "kubectl rollout restart x"', ".yml"), 1)
        valid = f"kubectl {MANAGER} rollout restart deployment/worker"
        for suffix in (".sh", ".yml"):
            self.assertEqual(bare_restarts(valid, suffix), 0)
            self.assertEqual(bare_restarts("kubectl rollout \\\n restart deployment/worker", suffix), 1)
            self.assertEqual(bare_restarts(f"run: kubectl rollout restart x && {valid}", suffix), 1)
            self.assertEqual(bare_restarts(f"kubectl rollout restart x # {MANAGER}", suffix), 1)

    def test_public_commands(self) -> None:
        paths = (Path(p) for p in tracked("*.py", "*.sh", "*.yml", "*.yaml") if p.parts[0] != "private")
        self.assertEqual(findings(REPO, paths), {})


if __name__ == "__main__":
    unittest.main()
