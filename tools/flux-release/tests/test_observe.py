"""observe.py and compare.py: a release counts only once the status API reports its own Pod running."""

import json
import re
import tempfile
import unittest
from dataclasses import replace
from pathlib import Path

from compare import PAUSE_SECONDS, compare, never_released
from evidence import write_evidence
from observe import observe
from release_identity import UNITS
from synthetic import DIGEST, OLD, SOURCE, Answers, node, status, target, workload
from transport import ReleaseFailure
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb

ROOT = Path(__file__).absolute().parents[3]
GRACE = re.compile(r"terminationGracePeriodSeconds: (\d+)")
ARTIFACT = "sha256:" + "d" * 64


class Observe(unittest.TestCase):
    def test_it_waits_for_the_new_pod(self):
        answers = Answers(node(workload(source=OLD)), node(replace(workload(), process_state="starting")), node())
        observe(status(answers), target(), timeout=60)
        self.assertEqual(answers.calls, 3)

    def test_the_old_release_never_passes(self):
        with self.assertRaisesRegex(ReleaseFailure, "^RELEASE_OBSERVATION_TIMEOUT$"):
            observe(status(Answers(node(workload(source=OLD)))), target(), timeout=60)

    def test_a_pod_that_keeps_ending_fails_the_release_early(self):
        ends = node(replace(workload(), process_state="stopped"))
        starts = node(replace(workload(), process_state="starting"))
        with self.assertRaisesRegex(ReleaseFailure, "^RELEASE_DOES_NOT_START$"):
            observe(status(Answers(starts, ends, starts, ends)), target(), timeout=3000)
        # One end and then a slow start is a release on its way, and so is the Pod before it that ends.
        observe(status(Answers(ends, *[starts] * 200, node())), target(), timeout=3000)
        before = node(replace(workload(source=OLD), process_state="stopped"))
        observe(status(Answers(*[before] * 200, node())), target(), timeout=3000)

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
                        "workload_key": "books-convert",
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
        self.assertEqual(compare(status(Answers(node()))), ([], []))
        others = [workload(unit) for unit in UNITS if unit != "books-convert"]
        starting = replace(workload(), process_state="starting")
        for answer in (node(*others), node(*others, starting)):
            self.assertEqual(compare(status(Answers(answer)), timeout=120), (["books-convert"], []))

    def test_a_service_being_replaced_gets_its_time(self):
        others = [workload(unit) for unit in UNITS if unit != "newsletter"]
        stopping = node(*others, replace(workload("newsletter"), process_state="starting"))
        answers = Answers(stopping, stopping, node())
        self.assertEqual(compare(status(answers)), ([], []))
        self.assertEqual(answers.calls, 3)

    def test_no_service_may_stop_longer_than_it_is_waited_for(self):
        manifests = [path.read_text() for unit in UNITS for path in (ROOT / "platform/k3s" / unit).glob("*.yaml")]
        longest = max(int(found) for text in manifests for found in GRACE.findall(text))
        others = [workload(unit) for unit in UNITS if unit != "codex-gateway"]
        stopping = node(*others, replace(workload("codex-gateway"), process_state="starting"))
        answers = Answers(*[stopping] * (longest // PAUSE_SECONDS), node())
        self.assertEqual(compare(status(answers)), ([], []))

    def test_a_new_service_before_its_first_release_is_not_waited_for(self):
        records = {unit: {"kind": "vps", "source": "a" * 40} for unit in UNITS}
        self.assertEqual(never_released({"units": records}), set())
        waiting = {"state": "none", "unverified": {"source": "a" * 40, "state": "failure"}}
        self.assertEqual(never_released({"units": records | {"books-convert": waiting}}), {"books-convert"})
        del records["books-convert"]
        new = never_released({"units": records})
        self.assertEqual(new, {"books-convert"})

        others = [workload(unit) for unit in UNITS if unit != "books-convert"]
        missing = replace(workload(), process_state="missing", release=pb.ReleaseStatus(state="missing"))
        for answer in (node(*others), node(*others, missing)):
            answers = Answers(answer)
            self.assertEqual(compare(status(answers), new), ([], ["books-convert"]))
            self.assertEqual(answers.calls, 1)
        # Once its Pod is on its way it gets the time of any other, and a service on record is waited for as ever.
        starting = node(*others, replace(workload(), process_state="starting"))
        self.assertEqual(compare(status(Answers(starting, node())), new), ([], []))
        self.assertEqual(compare(status(Answers(starting)), new, timeout=120), (["books-convert"], []))
        self.assertEqual(compare(status(Answers(node(*others, missing))), timeout=120), (["books-convert"], []))


if __name__ == "__main__":
    unittest.main()
