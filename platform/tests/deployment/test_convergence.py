"""The controller converges toward the declared intent: it continues stopped releases and restarts leftover work."""

import unittest
from dataclasses import replace
from datetime import timedelta
from pathlib import Path
from unittest.mock import patch

from personal_cloud.deployment import intent
from personal_cloud.deployment.intent import Intent
from ziyixi_proto.platform.runtime.v1 import runtime_service_pb as api

from .fixtures import IDENTITY, Fixture

INTENT = Intent(
    retry_seconds=300,
    rollback_after=1,
    drain_wait_seconds=600,
    drain_stale_seconds=300,
    drain_restart=("codex-gateway", "newsletter"),
    rollout_poll_seconds=120,
    host_converge=True,
)
DECLARED = Path(__file__).resolve().parents[2] / "intent.toml"


class DeclaredIntent(unittest.TestCase):
    def test_the_declared_file_is_the_intent_the_image_bakes(self):
        self.assertEqual(intent.parse(DECLARED.read_text()), INTENT)

    def test_host_converges_switch_off_only_by_declaration(self):
        text = DECLARED.read_text()
        self.assertFalse(intent.parse(text.replace("enabled = true", "enabled = false", 1)).host_converge)
        without = text[: text.index("[host_converge]")]
        with self.assertRaisesRegex(ValueError, "^invalid_intent$"):
            intent.parse(without)

    def test_anything_but_the_exact_shape_is_refused(self):
        text = DECLARED.read_text()
        for change in (
            ("version = 1", "version = 2"),
            ("version = 1", "version = true"),
            ("retry_seconds = 300", "retry_seconds = 30"),
            ("retry_seconds = 300", "retry_seconds = 300.0"),
            ("retry_seconds = 300", "retry_seconds = 300\nextra = 1"),
            ("rollback_after = 1", "rollback_after = 0"),
            ("rollback_after = 1", "rollback_after = 11"),
            ("rollback_after = 1", "rollback_after = true"),
            ("rollback_after = 1\n", ""),
            ("wait_seconds = 600", "wait_seconds = 300"),
            ("stale_seconds = 300", "stale_seconds = true"),
            ('restart = ["codex-gateway", "newsletter"]', "restart = []"),
            ('restart = ["codex-gateway", "newsletter"]', 'restart = ["newsletter", "newsletter"]'),
            ('restart = ["codex-gateway", "newsletter"]', 'restart = ["platform-runtime"]'),
            ("[drain]", "[drain]\nforce = true"),
            ("[release]", "[unknown]\n[release]"),
            ("poll_seconds = 120", "poll_seconds = 10"),
            ("poll_seconds = 120", 'poll_seconds = "120"'),
            ("[rollout]", "[pull]"),
            ("[rollout]", "[rollout]\nurl = 'https://example.invalid'"),
            ("version = 1", "version = "),
            ("enabled = true", "enabled = 1"),
            ("enabled = true", 'enabled = "true"'),
            ("enabled = true\n", ""),
            ("[host_converge]", "[host]"),
            ("enabled = true", "enabled = true\nwait_seconds = 60"),
        ):
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, "^invalid_intent$"):
                intent.parse(text.replace(*change, 1))


class Convergence(Fixture, unittest.TestCase):
    def setUp(self):
        # The ledger's clock follows the test's, so the declared waits are measured from the record's own updates.
        self.clock = patch(
            "personal_cloud.deployment.store.now",
            side_effect=lambda: self.at.isoformat(timespec="seconds").replace("+00:00", "Z"),
        )
        self.clock.start()
        self.addCleanup(self.clock.stop)
        self.initialize()
        self.controller = self.make_controller(intent=INTENT)

    def phase(self) -> tuple[str, str]:
        record = self.store.get(IDENTITY)
        return record.phase, record.checkpoint

    def test_a_held_release_continues_by_itself_after_the_declared_retry_time(self):
        self.create()
        self.kube.fail = True
        self.controller.step()
        held = self.store.get(IDENTITY)
        self.assertEqual((held.phase, held.error_code), ("held", "UNAVAILABLE"))
        self.at += timedelta(seconds=INTENT.retry_seconds)
        self.assertFalse(self.controller.step())
        self.assertEqual(self.store.get(IDENTITY), held)
        self.at += timedelta(seconds=1)
        self.assertTrue(self.controller.step())
        continued = self.store.get(IDENTITY)
        self.assertEqual(
            (continued.phase, continued.checkpoint, continued.error_code), ("accepted", held.checkpoint, "")
        )
        # The controller's continuation is an ordinary one: its identity is spent on that etag alone.
        identity = str(intent_continuation(held))
        self.assertEqual(
            self.controller.resume(
                api.ResumeReleaseRequest(name="releases/" + IDENTITY, request_id=identity, etag=held.etag)
            ).etag,
            continued.etag,
        )
        self.kube.fail = False
        self.until("done")
        self.assertEqual(self.store.get(IDENTITY).phase, "ready")
        # A ready release is never continued again.
        self.at += timedelta(days=1)
        self.assertFalse(self.controller.step())

    def test_a_failed_release_continues_too_and_stopping_halts_it(self):
        self.create()
        with patch.object(self.controller, "_step", side_effect=RuntimeError("synthetic")):
            self.controller.step()
        self.assertEqual(self.store.get(IDENTITY).phase, "failed")
        self.at += timedelta(seconds=INTENT.retry_seconds + 1)
        self.controller.stop.set()
        self.assertFalse(self.controller.step())
        self.assertEqual(self.store.get(IDENTITY).phase, "failed")
        self.controller.stop.clear()
        self.assertTrue(self.controller.step())
        self.assertEqual(self.store.get(IDENTITY).phase, "accepted")

    def test_without_an_intent_nothing_continues_or_restarts(self):
        self.controller = self.make_controller()
        self.create()
        self.until("drain")
        self.admission.busy = True
        self.at += timedelta(seconds=601)
        self.assertFalse(self.controller.step())
        self.assertEqual(self.phase(), ("held", "drain"))
        self.at += timedelta(days=1)
        self.assertFalse(self.controller.step())
        self.assertEqual(self.phase(), ("held", "drain"))
        self.assertFalse(any(event[0] == "restart" for event in self.events))

    def test_leftover_activity_restarts_the_declared_deployments_and_the_drain_goes_on(self):
        self.create()
        self.until("drain")
        self.admission.busy = True
        self.assertFalse(self.controller.step())
        self.at += timedelta(seconds=INTENT.drain_stale_seconds - 1)
        self.assertFalse(self.controller.step())
        self.assertFalse(any(event[0] == "restart" for event in self.events))
        self.at += timedelta(seconds=1)
        self.assertFalse(self.controller.step())
        stamp = self.at.isoformat().replace("+00:00", "Z")
        self.assertEqual(
            [event for event in self.events if event[0] == "restart"],
            [("restart", "codex-gateway", stamp), ("restart", "newsletter", stamp)],
        )
        # While the new Pod starts, Newsletter does not answer; the drain waits instead of stopping.
        self.admission.unavailable = True
        self.at += timedelta(seconds=30)
        self.assertFalse(self.controller.step())
        self.assertEqual(self.phase(), ("draining", "drain"))
        # Its startup settles the leftover activity; the release goes on to freeze and finishes.
        self.admission.unavailable, self.admission.busy = False, False
        self.until("done")
        self.assertEqual(self.store.get(IDENTITY).phase, "ready")
        self.assertEqual(sum(event[0] == "restart" for event in self.events), 2)

    def test_a_remedy_runs_at_most_once_per_drain_wait_and_again_after_a_continuation(self):
        self.create()
        self.until("drain")
        self.admission.busy = True
        self.controller.step()
        self.at += timedelta(seconds=INTENT.drain_stale_seconds)
        self.controller.step()
        self.assertEqual(sum(event[0] == "restart" for event in self.events), 2)
        # Still leftover: no second restart within the drain wait, and the release stops at its end.
        self.at += timedelta(seconds=INTENT.drain_stale_seconds)
        self.assertFalse(self.controller.step())
        self.assertEqual(sum(event[0] == "restart" for event in self.events), 2)
        self.at += timedelta(seconds=1)
        self.assertFalse(self.controller.step())
        self.assertEqual(self.phase(), ("held", "drain"))
        # It continues by itself, and the remedy runs again once the leftover has stayed for the declared time.
        self.at += timedelta(seconds=INTENT.retry_seconds + 1)
        self.assertTrue(self.controller.step())
        self.assertFalse(self.controller.step())
        self.at += timedelta(seconds=INTENT.drain_stale_seconds)
        self.assertFalse(self.controller.step())
        self.assertEqual(sum(event[0] == "restart" for event in self.events), 4)

    def test_running_work_is_waited_for_and_never_restarted(self):
        self.create()
        self.until("drain")
        self.admission.busy, self.admission.editions = True, 1
        for _ in range(3):
            self.at += timedelta(seconds=INTENT.drain_stale_seconds)
            self.controller.step()
        self.assertEqual(self.phase(), ("held", "drain"))
        self.at += timedelta(seconds=INTENT.retry_seconds + 1)
        self.assertTrue(self.controller.step())
        self.admission.busy, self.admission.editions = False, 0
        self.until("done")
        self.assertFalse(any(event[0] == "restart" for event in self.events))

    def test_an_unanswered_newsletter_without_a_restart_still_stops_the_release(self):
        self.create()
        self.until("drain")
        self.admission.unavailable = True
        self.assertFalse(self.controller.step())
        self.assertEqual(replace(self.store.get(IDENTITY)).error_code, "UNAVAILABLE")


def intent_continuation(record):
    """The continuation identity the controller gives its own resume of `record`."""
    import uuid

    from personal_cloud.deployment.controller import CONTINUATION

    return uuid.uuid5(CONTINUATION, record.identity + ":" + record.etag)
