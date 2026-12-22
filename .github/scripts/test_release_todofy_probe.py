"""Todofy's probe after a release (release-todofy) tries a request that got no answer again, like one that got a wrong
answer."""

import os
import subprocess
import tempfile
import unittest
from pathlib import Path

from workflow_sources import ROOT, workflow_data

STEP = "Check that the gateway reaches todofy-core"
# Answers the n-th request with the n-th word of ANSWERS; 000 is curl's own timeout (exit 28).
CURL = """#!/bin/bash
echo x >> "$CALLS"
read -ra answers <<< "$ANSWERS"
answer="${answers[$(wc -l < "$CALLS") - 1]}"
printf %s "$answer"
[ "$answer" != 000 ] || exit 28
"""


class ProbeTest(unittest.TestCase):
    def probe(self, answers: str) -> tuple[int, str, str]:
        steps = workflow_data(ROOT / ".github/actions/release-todofy/action.yml")["runs"]["steps"]
        step = next(step for step in steps if step.get("name") == STEP)
        self.assertEqual(step["shell"], "bash -e {0}")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name, text in (("curl", CURL), ("sleep", "#!/bin/bash\n")):
                (root / name).write_text(text)
                (root / name).chmod(0o755)
            env = os.environ | {
                "PATH": f"{root}{os.pathsep}{os.environ['PATH']}",
                "HOOKS_HOST": "hooks.example.invalid",
                "CALLS": f"{root}/calls",
                "ANSWERS": answers,
            }
            result = subprocess.run(
                ["bash", "-e", "-c", step["run"]], env=env, capture_output=True, text=True, check=False
            )
        return result.returncode, result.stdout, result.stderr

    def test_a_request_without_an_answer_is_tried_again(self) -> None:
        self.assertEqual(self.probe("000 503 401"), (0, "todofy-core answered 401 (attempt 3).\n", ""))
        self.assertEqual(
            self.probe("503 503 503 503 000"), (1, "", "The gateway did not reach todofy-core (last status 000).\n")
        )


if __name__ == "__main__":
    unittest.main()
