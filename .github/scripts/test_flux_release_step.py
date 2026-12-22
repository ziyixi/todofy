"""The step of .github/actions/deploy-flux that refuses an unmarked deletion renders each service from the file that
declares it to Flux. Standard library and the locked PyYAML (workflow_sources.workflow_data) only."""

import subprocess
import unittest
from pathlib import Path

from workflow_sources import workflow_data

REPO = Path(__file__).absolute().parents[2]
# The VPS services Flux releases, which tools/cloud-release/deployments.py reads from the same files.
UNITS = sorted(path.parent.name for path in (REPO / "platform/k3s").glob("*/release.properties"))


class RemovalStep(unittest.TestCase):
    def test_each_service_is_rendered_from_the_file_that_declares_it(self):
        steps = workflow_data(REPO / ".github/actions/deploy-flux/action.yml")["runs"]["steps"]
        (script,) = (step["run"] for step in steps if step.get("name", "").startswith("Refuse to delete an object"))
        choice = [line.strip() for line in script.splitlines() if "declared=" in line]
        self.assertIn('--kustomization-file "$declared"', script)
        self.assertTrue(UNITS)
        for unit in UNITS:
            with self.subTest(unit=unit):
                chosen = subprocess.run(
                    ["bash", "-euc", "\n".join([f"UNIT={unit}", *choice, 'printf %s "$declared"'])],
                    cwd=REPO,
                    capture_output=True,
                    text=True,
                    check=True,
                ).stdout
                self.assertIn(f"\nkind: Kustomization\nmetadata:\n  name: {unit}\n", (REPO / chosen).read_text())


if __name__ == "__main__":
    unittest.main()
