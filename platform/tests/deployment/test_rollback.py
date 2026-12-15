"""A release that keeps stopping while its images are installed, applied or verified goes back to the previous ones."""

import dataclasses
import unittest
from datetime import timedelta
from typing import Any
from unittest.mock import patch

from personal_cloud.deployment.controller import Controller
from personal_cloud.deployment.intent import Intent
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb
from ziyixi_proto.platform.runtime.v1 import runtime_service_pb as api
from ziyixi_proto.rpc_status import RpcError

from .fixtures import IDENTITY, REQUEST, SHA, TARGETS, Fixture

INTENT = Intent(
    retry_seconds=300,
    rollback_after=1,
    drain_wait_seconds=600,
    drain_stale_seconds=300,
    drain_restart=("codex-gateway", "newsletter"),
    rollout_poll_seconds=120,
)
PREVIOUS_SHA = "d" * 40
PREVIOUS_REQUEST = "5b0e1c43-9d4f-4a8e-8f43-2f3a3c7d5e61"
PREVIOUS_IDENTITY = "7c2d9a10-1b3e-4f5a-9c6d-8e7f6a5b4c3d"
PREVIOUS = tuple(
    pb.ReleaseTarget(
        workload_key=target.workload_key,
        source_sha=PREVIOUS_SHA,
        image_digest="sha256:" + ("9" if target.workload_key == "newsletter" else "8") * 64,
        request_id=PREVIOUS_REQUEST,
    )
    for target in TARGETS
)
WAIT = timedelta(seconds=601)
RETRY = timedelta(seconds=INTENT.retry_seconds + 1)


class Rollback(Fixture, unittest.TestCase):
    def setUp(self):
        self.clock = patch(
            "personal_cloud.deployment.store.now",
            side_effect=lambda: self.at.isoformat(timespec="seconds").replace("+00:00", "Z"),
        )
        self.clock.start()
        self.addCleanup(self.clock.stop)
        self.initialize()
        # What the cluster runs, and the daemon process that runs the steps (its source and creation identity).
        self.serving = PREVIOUS
        self.daemon = (PREVIOUS_SHA, PREVIOUS_REQUEST)
        self.reads.snapshot = self.serving_snapshot
        self.controller = self.daemon_controller()

    def daemon_controller(self) -> Controller:
        controller = self.make_controller(intent=INTENT, source_sha=lambda: self.daemon[0])
        controller.process_request_id = self.daemon[1]
        return controller

    def replace_daemon(self, sha: str, request: str) -> None:
        """The daemon's Deployment was applied: a new process with that build takes over the steps."""
        self.daemon = (sha, request)
        self.controller = self.daemon_controller()

    def serving_snapshot(self) -> pb.NodeStatus:
        """The fixture's node, running `self.serving` whatever a release asked for."""
        node = self.snapshot()
        actual = {target.workload_key: target for target in self.serving}
        workloads = tuple(
            dataclasses.replace(
                value,
                release=dataclasses.replace(
                    value.release,
                    desired=actual[value.workload_key],
                    actual=dataclasses.replace(actual[value.workload_key], generation=self.generation),
                ),
            )
            for value in node.workloads
        )
        return dataclasses.replace(node, workloads=workloads)

    def release(self, identity: str = IDENTITY, **changes: Any) -> pb.Release:
        targets = changes.pop("targets", TARGETS)
        request = api.CreateReleaseRequest(
            release_id=identity,
            request_id=changes.pop("request_id", REQUEST),
            release=pb.Release(targets=targets),
        )
        return self.controller.create(request)

    def run_to(self, identity: str, checkpoint: str) -> None:
        for _ in range(25):
            if self.store.get(identity).checkpoint == checkpoint:
                return
            self.assertTrue(self.controller.step(), self.store.get(identity))
        self.fail("Checkpoint did not converge")

    def previous_ready(self) -> None:
        self.release(PREVIOUS_IDENTITY, targets=PREVIOUS, request_id=PREVIOUS_REQUEST)
        self.run_to(PREVIOUS_IDENTITY, "done")
        self.assertEqual(self.store.get(PREVIOUS_IDENTITY).phase, "ready")

    def stopped_at_verify(self) -> None:
        """The new release installs its daemon, applies its images and never verifies: they do not come up."""
        self.release()
        self.run_to(IDENTITY, "install_self")
        self.assertFalse(self.controller.step())
        self.replace_daemon(SHA, REQUEST)
        self.run_to(IDENTITY, "verify")
        self.assertFalse(self.controller.step())
        self.at += WAIT
        self.assertFalse(self.controller.step())
        self.assertEqual(self.phase(), ("held", "verify"))

    def phase(self, identity: str = IDENTITY) -> tuple[str, str]:
        record = self.store.get(identity)
        return record.phase, record.checkpoint

    def test_a_release_that_stops_again_goes_back_and_ends_ready_on_the_previous_images(self):
        self.previous_ready()
        self.stopped_at_verify()
        # The first stop continues as before.
        self.at += RETRY
        self.assertTrue(self.controller.step())
        self.assertEqual(self.phase(), ("accepted", "verify"))
        self.assertFalse(self.controller.step())
        self.at += WAIT
        self.assertFalse(self.controller.step())
        self.assertEqual(self.phase(), ("held", "verify"))
        # After `rollback_after` continuations it goes back instead of continuing again.
        self.at += RETRY
        self.assertTrue(self.controller.step())
        record = self.store.get(IDENTITY)
        self.assertTrue(record.rolled_back)
        self.assertEqual((record.phase, record.checkpoint, record.error_code), ("applying", "install_self", ""))
        self.assertEqual(record.gate_key, "release-" + SHA)
        self.assertEqual(self.controller.release(record).targets, PREVIOUS)
        # It keeps its creation identity; each target keeps the one it was released with.
        self.assertEqual(self.controller.release(record).request_id, REQUEST)
        self.assertEqual(self.controller.release(record).error_code, "RELEASE_ROLLED_BACK")
        # The new daemon installs the previous one, which finishes the release with the previous images.
        self.events.clear()
        self.assertFalse(self.controller.step())
        [installed] = [event[3] for event in self.events if event[:3] == ("apply", "Deployment", "platform-runtime")]
        self.assertIn("8" * 64, str(installed))
        self.replace_daemon(PREVIOUS_SHA, PREVIOUS_REQUEST)
        self.run_to(IDENTITY, "done")
        record = self.store.get(IDENTITY)
        self.assertEqual(record.phase, "ready")
        applied = [event[3] for event in self.events if event[:3] == ("apply", "Deployment", "newsletter")]
        self.assertTrue(applied)
        self.assertIn("9" * 64, str(applied[-1]))
        self.assertIn("release-" + SHA, str(applied[-1]))
        self.assertIn(("admission", "resume"), self.events)
        self.assertEqual(self.resource_state[("CronJob", "newsletter-daily")]["spec"]["suspend"], False)
        accepted = self.store.accepted_targets({"newsletter", "platform-runtime"})
        self.assertEqual(
            {(item["source_sha"], item["image_digest"]) for item in accepted},
            {(target.source_sha, target.image_digest) for target in PREVIOUS},
        )
        self.assertEqual(self.controller.summary().error_code, "RELEASE_ROLLED_BACK")
        # A create of the same commit answers with the release as it stands; it is not released again.
        self.assertEqual(self.release().error_code, "RELEASE_ROLLED_BACK")
        self.at += timedelta(days=1)
        self.assertFalse(self.controller.step())
        self.assertEqual(self.store.get(IDENTITY), record)

    def test_a_release_that_went_back_and_stops_again_continues_and_never_goes_back_twice(self):
        self.previous_ready()
        self.stopped_at_verify()
        for _ in range(2):
            self.at += RETRY
            self.assertTrue(self.controller.step())
            if self.store.get(IDENTITY).rolled_back:
                break
            self.assertFalse(self.controller.step())
            self.at += WAIT
            self.assertFalse(self.controller.step())
        record = self.store.get(IDENTITY)
        self.assertTrue(record.rolled_back)
        # The previous daemon never comes up either: the release stops at install_self and keeps continuing there.
        self.assertFalse(self.controller.step())
        self.at += WAIT
        self.assertFalse(self.controller.step())
        self.assertEqual(self.phase(), ("held", "install_self"))
        for _ in range(2):
            self.at += RETRY
            self.assertTrue(self.controller.step())
            self.assertEqual(self.phase(), ("accepted", "install_self"))
            self.at += WAIT
            self.assertFalse(self.controller.step())
            self.assertEqual(self.phase(), ("held", "install_self"))
        self.assertEqual(self.controller.release(self.store.get(IDENTITY)).targets, PREVIOUS)

    def test_a_first_release_or_a_stop_while_draining_only_continues(self):
        # No previous ready release: nothing to go back to.
        self.serving = TARGETS
        self.daemon = (SHA, REQUEST)
        self.controller = self.daemon_controller()
        self.release()
        self.run_to(IDENTITY, "verify")
        self.serving = PREVIOUS
        for _ in range(3):
            self.assertFalse(self.controller.step())
            self.at += WAIT
            self.assertFalse(self.controller.step())
            self.assertEqual(self.phase(), ("held", "verify"))
            self.at += RETRY
            self.assertTrue(self.controller.step())
            self.assertFalse(self.store.get(IDENTITY).rolled_back)

    def test_running_work_while_draining_is_waited_for_and_never_sent_back(self):
        self.previous_ready()
        self.release()
        self.run_to(IDENTITY, "drain")
        self.admission.busy, self.admission.editions = True, 1
        for _ in range(3):
            self.at += WAIT
            self.assertFalse(self.controller.step())
            self.assertEqual(self.phase(), ("held", "drain"))
            self.at += RETRY
            self.assertTrue(self.controller.step())
            self.assertFalse(self.store.get(IDENTITY).rolled_back)
        self.admission.busy, self.admission.editions = False, 0
        self.run_to(IDENTITY, "install_self")
        self.assertFalse(self.store.get(IDENTITY).rolled_back)

    def test_the_store_sends_a_stopped_release_back_once_from_its_current_revision(self):
        self.previous_ready()
        self.stopped_at_verify()
        record = self.store.get(IDENTITY)
        with self.assertRaises(RpcError) as stale:
            self.store.roll_back(IDENTITY, "stale", "", "install_self")
        self.assertEqual(stale.exception.reason, "ETAG_MISMATCH")
        self.store.roll_back(IDENTITY, record.etag, "release-" + SHA, "install_self")
        self.store.checkpoint(IDENTITY, "failed", "install_self", error_code="RELEASE_HELD")
        again = self.store.get(IDENTITY)
        with self.assertRaises(RpcError) as twice:
            self.store.roll_back(IDENTITY, again.etag, "", "install_self")
        self.assertEqual((twice.exception.code, twice.exception.reason), ("FAILED_PRECONDITION", "RELEASE_NOT_HELD"))
        self.assertEqual(self.store.get(IDENTITY), again)

    def test_the_store_refuses_a_release_with_nothing_earlier_to_go_back_to(self):
        # The first release: no workload has a ready release yet.
        self.serving = TARGETS
        self.daemon = (SHA, REQUEST)
        self.controller = self.daemon_controller()
        self.release()
        self.run_to(IDENTITY, "verify")
        self.store.checkpoint(IDENTITY, "held", "verify", error_code="RELEASE_HELD")
        record = self.store.get(IDENTITY)
        with self.assertRaises(RpcError) as nothing:
            self.store.roll_back(IDENTITY, record.etag, "", "install_self")
        self.assertEqual(nothing.exception.reason, "RELEASE_NOT_HELD")
        self.assertEqual(self.store.get(IDENTITY), record)


if __name__ == "__main__":
    unittest.main()
