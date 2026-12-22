"""observe.py and compare.py: a release counts only once the status API reports its own Pod running."""

import json
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path

from compare import unsettled
from evidence import write_evidence
from observe import observe
from release_identity import UNITS
from synthetic import DIGEST, OLD, SOURCE, Answers, node, status, target, workload
from transport import ReleaseFailure

ARTIFACT = "sha256:" + "d" * 64


class Observe(unittest.TestCase):
    def test_it_waits_for_the_new_pod(self):
        answers = Answers(node(workload(source=OLD)), node(replace(workload(), process_state="starting")), node())
        observe(status(answers), target(), timeout=60)
        self.assertEqual(answers.calls, 3)

    def test_the_old_release_never_passes(self):
        with self.assertRaisesRegex(ReleaseFailure, "^RELEASE_OBSERVATION_TIMEOUT$"):
            observe(status(Answers(node(workload(source=OLD)))), target(), timeout=60)

    def test_the_receipt_names_the_release_and_the_artifact(self):
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / "evidence.json"
        release = target()
        write_evidence(path, release, ARTIFACT)
        self.assertEqual(
            json.loads(path.read_text()),
            {
                "source_sha": SOURCE,
                "release": "releases/" + release.request_id,
                "etag": ARTIFACT,
                "phase": "ready",
                "targets": [
                    {
                        "workload_key": "kv-store",
                        "image_digest": DIGEST,
                        "source_sha": SOURCE,
                        "request_id": release.request_id,
                    }
                ],
            },
        )
        with self.assertRaisesRegex(ReleaseFailure, "^RELEASE_EVIDENCE_WRITE_FAILED$"):
            write_evidence(path, release, ARTIFACT)


class Compare(unittest.TestCase):
    def test_every_service_must_run_its_own_release(self):
        self.assertEqual(unsettled(status(Answers(node()))), [])
        others = [workload(unit) for unit in UNITS if unit != "kv-store"]
        starting = replace(workload(), process_state="starting")
        for answer in (node(*others), node(*others, starting)):
            self.assertEqual(unsettled(status(Answers(answer)), timeout=120), ["kv-store"])

    def test_a_service_being_replaced_gets_its_time(self):
        others = [workload(unit) for unit in UNITS if unit != "newsletter"]
        stopping = node(*others, replace(workload("newsletter"), process_state="starting"))
        answers = Answers(stopping, stopping, node())
        self.assertEqual(unsettled(status(answers)), [])
        self.assertEqual(answers.calls, 3)


if __name__ == "__main__":
    unittest.main()
