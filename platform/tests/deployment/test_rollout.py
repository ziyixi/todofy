"""The controller pulls the VPS releases Deploy signs on the deploy-state ledger (rollout.json)."""

import json
import unittest
from datetime import timedelta
from typing import Any
from unittest.mock import patch

import httpx
from personal_cloud.deployment import rollout
from personal_cloud.deployment.intent import Intent
from personal_cloud.deployment.rollout import Authorized, Ledger, RolloutUnavailable
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb
from ziyixi_proto.platform.runtime.v1 import runtime_service_pb as api

from .fixtures import IDENTITY, REQUEST, SHA, Fixture

TOKEN = "t" * 32
INTENT = Intent(
    retry_seconds=300,
    rollback_after=1,
    drain_wait_seconds=600,
    drain_stale_seconds=300,
    drain_restart=("codex-gateway", "newsletter"),
    rollout_poll_seconds=120,
)
NEWER = "4f1d2c3b-5a69-4788-9a0b-1c2d3e4f5a6b"
TARGETS = {"newsletter": "sha256:" + "b" * 64, "platform-runtime": "sha256:" + "c" * 64}
# A pulled release's request identity is its release identity; the fixture's daemon reports this one as deployed.
PULLED = REQUEST
# The same vector is in tools/deploy-state/tests/test_rollout.py: the signer and this check must agree byte for byte.
VECTOR = {
    "release_id": IDENTITY,
    "source_sha": SHA,
    "targets": TARGETS,
    "issued_at": "2026-10-02T12:00:00Z",
    "run": "42",
}
VECTOR_MAC = "81a71b292b39389092d5b5f28dfced755b5717f4ce367e17ace1b68359b4465b"


def signed(unit: str = "runtime", **changes: object) -> dict:
    entry = {**VECTOR, **changes}
    return {**entry, "mac": rollout.signature(TOKEN, unit, entry)}


def document(**releases: dict) -> bytes:
    return json.dumps({"format": rollout.FORMAT, "releases": releases}).encode()


class Signature(unittest.TestCase):
    def test_the_signature_is_the_shared_vector(self):
        self.assertEqual(rollout.signature(TOKEN, "runtime", VECTOR), VECTOR_MAC)
        # The entry's own mac never enters its message.
        self.assertEqual(rollout.signature(TOKEN, "runtime", {**VECTOR, "mac": "0" * 64}), VECTOR_MAC)

    def test_only_entries_signed_with_the_deploy_credential_are_authorized(self):
        entries, refused = rollout.parse(document(runtime=signed()), TOKEN)
        self.assertEqual(
            entries,
            (
                Authorized(
                    "runtime",
                    IDENTITY,
                    SHA,
                    (("newsletter", "sha256:" + "b" * 64), ("platform-runtime", "sha256:" + "c" * 64)),
                    "2026-10-02T12:00:00Z",
                ),
            ),
        )
        self.assertEqual(refused, 0)
        tampered = {**signed(), "source_sha": "d" * 40}
        for name, entry in (
            ("another key", {**VECTOR, "mac": rollout.signature("u" * 32, "runtime", VECTOR)}),
            ("changed after signing", tampered),
            ("another unit's signature", {**VECTOR, "mac": rollout.signature(TOKEN, "kv-store", VECTOR)}),
            ("unsigned", dict(VECTOR)),
            ("extra field", {**signed(), "force": True}),
            ("another unit's workloads", signed(targets={"kv-store": "sha256:" + "b" * 64})),
            ("tag instead of digest", signed(targets={"newsletter": "latest", "platform-runtime": "latest"})),
            ("short source", signed(source_sha="a" * 12)),
            ("not a UUID4", signed(release_id="releases/1")),
            ("local time", signed(issued_at="2026-10-02 12:00")),
            ("numeric run", {**signed(), "run": 42}),
        ):
            with self.subTest(name):
                self.assertEqual(rollout.parse(document(runtime=entry), TOKEN), ((), 1))

    def test_a_refused_entry_or_another_units_leaves_the_others_and_entries_come_oldest_first(self):
        gateway = signed(
            "codex-gateway",
            release_id=NEWER,
            targets={"codex-gateway": "sha256:" + "d" * 64},
            issued_at="2026-10-02T11:00:00Z",
        )
        # The ledger may still name a unit that moved to Flux; it is neither read nor counted as refused.
        moved = {"kv-store": signed("kv-store", targets={"kv-store": "sha256:" + "e" * 64})}
        entries, refused = rollout.parse(document(runtime=signed(), **{"codex-gateway": gateway}, **moved), TOKEN)
        self.assertEqual([entry.unit for entry in entries], ["codex-gateway", "runtime"])
        self.assertEqual(refused, 0)
        entries, refused = rollout.parse(document(runtime=signed(), **{"codex-gateway": dict(VECTOR)}), TOKEN)
        self.assertEqual(([entry.unit for entry in entries], refused), (["runtime"], 1))

    def test_a_document_of_another_shape_is_not_read(self):
        for text in (
            b"not json",
            b"\xff",
            json.dumps([]).encode(),
            json.dumps({"format": "vps-rollout-v2", "releases": {}}).encode(),
            json.dumps({"format": rollout.FORMAT, "releases": []}).encode(),
            json.dumps({"format": rollout.FORMAT, "releases": {}, "extra": 1}).encode(),
        ):
            with self.subTest(text=text), self.assertRaises(RolloutUnavailable):
                rollout.parse(text, TOKEN)


class Reading(unittest.TestCase):
    def ledger(self, handler) -> Ledger:
        ledger = Ledger("example/project", TOKEN, client=httpx.Client(transport=httpx.MockTransport(handler)))
        self.addCleanup(ledger.close)
        return ledger

    def test_it_reads_the_deploy_state_branch_without_credentials(self):
        seen = []

        def handler(request: httpx.Request) -> httpx.Response:
            seen.append(request)
            return httpx.Response(200, content=document(runtime=signed()))

        entries, refused = self.ledger(handler).read()
        self.assertEqual(([entry.release_id for entry in entries], refused), ([IDENTITY], 0))
        self.assertEqual(
            str(seen[0].url), "https://raw.githubusercontent.com/example/project/deploy-state/rollout.json"
        )
        self.assertNotIn("authorization", seen[0].headers)

    def test_nothing_is_authorized_before_deploy_first_writes_the_file(self):
        self.assertEqual(self.ledger(lambda request: httpx.Response(404)).read(), ((), 0))

    def test_an_unreadable_or_oversized_ledger_is_unavailable(self):
        def broken(request: httpx.Request) -> httpx.Response:
            raise httpx.ConnectError("synthetic")

        for handler in (
            lambda request: httpx.Response(500),
            lambda request: httpx.Response(302, headers={"location": "https://example.invalid/"}),
            lambda request: httpx.Response(200, content=b" " * (rollout.MAX_BYTES + 1)),
            broken,
        ):
            with self.subTest(handler=handler), self.assertRaises(RolloutUnavailable):
                self.ledger(handler).read()


class FakeLedger:
    def __init__(self, *entries: dict, fail: bool = False) -> None:
        self.text = document(**{entry.pop("unit", "runtime"): entry for entry in map(dict, entries)})
        self.fail = fail
        self.reads = 0
        self.closed = False
        # The controller's step lock: a read under it would hold up every call for as long as the network takes.
        self.lock: Any = None
        self.read_under_lock = False

    def read(self) -> tuple[tuple[Authorized, ...], int]:
        self.reads += 1
        self.read_under_lock |= self.lock is not None and self.lock.locked()
        if self.fail:
            raise RolloutUnavailable
        return rollout.parse(self.text, TOKEN)

    def close(self) -> None:
        self.closed = True


class Pull(Fixture, unittest.TestCase):
    def setUp(self):
        self.clock = patch(
            "personal_cloud.deployment.store.now",
            side_effect=lambda: self.at.isoformat(timespec="seconds").replace("+00:00", "Z"),
        )
        self.clock.start()
        self.addCleanup(self.clock.stop)
        self.initialize()

    def pull(self, ledger: FakeLedger) -> None:
        self.controller = self.make_controller(intent=INTENT, ledger=ledger)

    def request(self) -> api.CreateReleaseRequest:
        targets = tuple(
            pb.ReleaseTarget(workload_key=key, source_sha=SHA, image_digest=digest, request_id=PULLED)
            for key, digest in sorted(TARGETS.items())
        )
        return api.CreateReleaseRequest(release_id=PULLED, request_id=PULLED, release=pb.Release(targets=targets))

    def test_a_signed_entry_becomes_the_release_deploy_would_create_and_it_converges(self):
        ledger = FakeLedger(signed(release_id=PULLED))
        self.pull(ledger)
        ledger.lock = self.controller.step_lock
        self.assertTrue(self.controller.step())
        self.assertFalse(ledger.read_under_lock)
        created = self.store.get(PULLED)
        self.assertEqual((created.phase, self.controller.pull_error), ("accepted", None))
        # Deploy's own CreateRelease with the same entry is the same release, not a conflict.
        self.assertEqual(self.controller.create(self.request()).name, "releases/" + PULLED)
        self.assertEqual(self.store.get(PULLED).body, created.body)
        for _ in range(25):
            if self.store.get(PULLED).phase == "ready":
                break
            self.controller.step()
        self.assertEqual(self.store.get(PULLED).phase, "ready")
        # A release already in the store, deployed or written back later, changes nothing.
        self.at += timedelta(days=1)
        self.assertFalse(self.controller.step())
        self.assertEqual(ledger.reads, 2)
        self.controller.close()
        self.assertTrue(ledger.closed)

    def test_an_entry_deploy_already_sent_changes_nothing(self):
        self.pull(FakeLedger(signed(release_id=PULLED)))
        self.controller.create(self.request())
        self.until_ready()
        self.at += timedelta(seconds=INTENT.rollout_poll_seconds)
        self.assertFalse(self.controller.step())
        self.assertEqual(self.store.latest().identity, PULLED)

    def test_it_reads_at_most_once_per_poll_and_never_while_a_release_is_unfinished(self):
        ledger = FakeLedger()
        self.pull(ledger)
        self.assertFalse(self.controller.step())
        self.at += timedelta(seconds=INTENT.rollout_poll_seconds - 1)
        self.assertFalse(self.controller.step())
        self.assertEqual(ledger.reads, 1)
        self.at += timedelta(seconds=1)
        self.assertFalse(self.controller.step())
        self.assertEqual(ledger.reads, 2)
        # Deploy's call created a release that is now held: the ledger waits for it.
        self.controller.create(self.request())
        self.kube.fail = True
        self.controller.step()
        self.assertEqual(self.store.get(PULLED).phase, "held")
        ledger.text = document(runtime=signed(release_id=NEWER, source_sha="d" * 40))
        self.at += timedelta(seconds=INTENT.rollout_poll_seconds)
        self.assertFalse(self.controller.step())
        self.assertEqual(ledger.reads, 2)

    def test_a_newer_entry_follows_once_the_previous_release_is_ready(self):
        ledger = FakeLedger(signed(release_id=PULLED))
        self.pull(ledger)
        self.assertTrue(self.controller.step())
        self.until_ready()
        ledger.text = document(runtime=signed(release_id=NEWER, source_sha="d" * 40, issued_at="2026-10-02T13:00:00Z"))
        self.at += timedelta(seconds=INTENT.rollout_poll_seconds)
        self.assertTrue(self.controller.step())
        self.assertEqual(self.store.get(NEWER).phase, "accepted")

    def test_an_unreadable_unsigned_or_unrunnable_ledger_creates_nothing_and_says_why(self):
        self.pull(FakeLedger(fail=True))
        self.assertFalse(self.controller.step())
        self.assertEqual(self.controller.pull_error, "ROLLOUT_UNAVAILABLE")
        self.pull(FakeLedger(dict(VECTOR)))
        self.assertFalse(self.controller.step())
        self.assertEqual(self.controller.pull_error, "ROLLOUT_UNSIGNED")
        # This fixture's daemon runs no Codex gateway.
        gateway = signed("codex-gateway", targets={"codex-gateway": "sha256:" + "d" * 64})
        self.pull(FakeLedger({**gateway, "unit": "codex-gateway"}))
        self.assertFalse(self.controller.step())
        self.assertEqual(self.controller.pull_error, "ROLLOUT_REFUSED")
        self.assertIsNone(self.store.latest())

    def test_without_an_intent_or_a_ledger_nothing_is_pulled(self):
        ledger = FakeLedger(signed(release_id=PULLED))
        self.controller = self.make_controller(ledger=ledger)
        self.assertFalse(self.controller.step())
        self.controller = self.make_controller(intent=INTENT)
        self.assertFalse(self.controller.step())
        self.assertEqual(ledger.reads, 0)
        self.assertIsNone(self.store.latest())

    def until_ready(self) -> None:
        for _ in range(25):
            if self.store.get(PULLED).phase == "ready":
                return
            self.controller.step()
        self.fail("The release did not converge")
