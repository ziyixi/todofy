"""Synthetic daemon HTTP only: durable retry/resume identity and independent actual-image evidence."""

import asyncio
import json
import sys
import tempfile
import unittest
from dataclasses import replace
from datetime import datetime
from pathlib import Path

import httpx
from ziyixi_proto.platform.runtime.v1 import runtime_pb as pb
from ziyixi_proto.platform.runtime.v1 import runtime_service_pb as service
from ziyixi_proto.rpc_status import RpcError, status_body
from ziyixi_proto.wire_json import to_wire

sys.path.insert(0, str(Path(__file__).absolute().parents[1]))
from deploy import BINDINGS, Deployment, deployed_source, verified_snapshot
from release_identity import reconcile_id, release_id, resume_id, verified_images
from transport import ReleaseFailure, TransientFailure, Transport, request_parts

TOOL = Path(__file__).absolute().parents[1]

SHA = "a" * 40
IDENTITY = release_id(SHA)
NAME = "releases/" + IDENTITY
TIME = "2026-10-03T00:00:00Z"
NOW = datetime.fromisoformat(TIME)
DIGESTS = {"newsletter": "sha256:" + "b" * 64, "platform-runtime": "sha256:" + "c" * 64}
TARGETS = tuple(
    pb.ReleaseTarget(workload_key=key, source_sha=SHA, image_digest=digest, request_id=IDENTITY)
    for key, digest in sorted(DIGESTS.items())
)
CREDENTIALS = {
    "PLATFORM_ACCESS_CLIENT_ID": "synthetic.access",
    "PLATFORM_ACCESS_CLIENT_SECRET": "a" * 64,
    "PLATFORM_DEPLOY_TOKEN": "b" * 64,
}


def release(phase="ready", *, error_code=None):
    return pb.Release(
        name=NAME,
        request_id=IDENTITY,
        targets=TARGETS,
        phase=phase,
        etag="revision-3",
        create_time=TIME,
        update_time=TIME,
        error_code=error_code,
    )


def node(targets=TARGETS):
    workloads = []
    for target in targets:
        evidence = replace(target, generation=3)
        workloads.append(
            pb.WorkloadStatus(
                name="workloads/" + target.workload_key,
                workload_key=target.workload_key,
                process_state="running",
                admission_state="accepting",
                health_state="healthy",
                observed_at=TIME,
                release=pb.ReleaseStatus(
                    state="ready",
                    desired=evidence,
                    actual=evidence,
                    observed_at=TIME,
                    observed_generation=3,
                ),
            )
        )
    return pb.NodeStatus(
        name="nodeStatus",
        node_key="vps",
        state="ready",
        observed_at=TIME,
        workloads=tuple(workloads),
        current_release=pb.ReleaseSummary(
            name=NAME,
            request_id=IDENTITY,
            phase="ready",
            etag="revision-3",
            update_time=TIME,
        ),
    )


class ConcurrentReleaseTest(unittest.TestCase):
    def setUp(self):
        gateway = release_id(SHA, standalone="codex-gateway")
        other = release_id(SHA, standalone="kv-store")
        self.targets = (replace(TARGETS[0], workload_key="codex-gateway", request_id=gateway),)
        self.name = "releases/" + gateway
        snapshot = node(self.targets)
        self.summary = replace(snapshot.current_release, name="releases/" + other, request_id=other)
        self.snapshot = replace(snapshot, current_release=self.summary)

    def test_ready_gateway_survives_a_later_ready_store_summary(self):
        self.assertTrue(verified_snapshot(self.snapshot, self.targets, self.name, NOW))

    def test_gateway_requires_a_ready_summary(self):
        for phase in ("applying", "failed", "held", None):
            with self.subTest(phase=phase):
                summary = replace(self.summary, phase=phase) if phase else None
                snapshot = replace(self.snapshot, current_release=summary)
                self.assertFalse(verified_snapshot(snapshot, self.targets, self.name, NOW))

    def test_later_summary_cannot_substitute_for_gateway_evidence(self):
        item = self.snapshot.workloads[0]
        for change in ({"image_digest": DIGESTS["platform-runtime"]}, {"request_id": IDENTITY}, {"generation": 2}):
            with self.subTest(change=change):
                status = replace(item.release, actual=replace(item.release.actual, **change))
                snapshot = replace(self.snapshot, workloads=(replace(item, release=status),))
                self.assertFalse(verified_snapshot(snapshot, self.targets, self.name, NOW))

    def test_paired_release_still_requires_its_own_summary(self):
        for change in ({"name": self.summary.name}, {"request_id": self.summary.request_id}):
            with self.subTest(change=change):
                snapshot = replace(node(), current_release=replace(node().current_release, **change))
                self.assertFalse(verified_snapshot(snapshot, TARGETS, NAME, NOW))


class Clock:
    def __init__(self):
        self.time = 0

    def monotonic(self):
        return self.time

    def sleep(self, seconds):
        self.time += seconds


class ActionDeployment(unittest.TestCase):
    def test_gateway_only_release_uses_a_distinct_identity_and_accepts_other_workloads(
        self,
    ):
        gateway_id = release_id(SHA, gateway_only=True)
        self.assertNotEqual(gateway_id, IDENTITY)
        target = replace(TARGETS[0], workload_key="codex-gateway", request_id=gateway_id)
        status = replace(
            node().workloads[0],
            name="workloads/codex-gateway",
            workload_key="codex-gateway",
            admission_state="unsupported",
            release=replace(
                node().workloads[0].release,
                desired=replace(target, generation=3),
                actual=replace(target, generation=3),
            ),
        )
        response = replace(
            release(),
            name="releases/" + gateway_id,
            request_id=gateway_id,
            targets=(target,),
        )
        snapshot = replace(
            node(),
            workloads=(status, *node().workloads),
            current_release=replace(node().current_release, name=response.name, request_id=gateway_id),
        )
        requests = []
        held = False

        def handler(request):
            nonlocal held
            requests.append(request)
            if request.method == "POST" and request.url.path.endswith(":resume"):
                held = False
            result = replace(response, phase="held", error_code="RELEASE_HELD") if held else response
            return httpx.Response(
                200,
                json=to_wire(snapshot if request.url.path.endswith("nodeStatus") else result),
            )

        client = self.client(handler)
        self.assertEqual(client.execute(SHA, {"codex-gateway": target.image_digest}), response)
        body = json.loads(requests[0].content)
        self.assertEqual(body["targets"], [to_wire(target)])
        self.assertTrue(verified_snapshot(snapshot, (target,), response.name, NOW))
        self.assertTrue(verified_snapshot(replace(snapshot, state="unknown"), (target,), response.name, NOW))
        # A degraded gateway reports its login, which says nothing about the release.
        login = replace(snapshot, workloads=(replace(status, health_state="degraded"), *node().workloads))
        self.assertTrue(verified_snapshot(login, (target,), response.name, NOW))
        unhealthy = replace(snapshot, workloads=(replace(status, health_state="unhealthy"), *node().workloads))
        self.assertFalse(verified_snapshot(unhealthy, (target,), response.name, NOW))
        forged = replace(
            status,
            release=replace(
                status.release,
                actual=replace(target, image_digest="sha256:" + "f" * 64, generation=3),
            ),
        )
        self.assertFalse(
            verified_snapshot(
                replace(snapshot, workloads=(forged, *node().workloads)),
                (target,),
                response.name,
                NOW,
            )
        )
        held = True
        self.assertEqual(client.execute(SHA, resume=True, gateway_only=True), response)
        resume = next(
            request for request in requests if request.method == "POST" and request.url.path.endswith(":resume")
        )
        self.assertEqual(
            json.loads(resume.content),
            {
                "request_id": resume_id(response.name, response.etag),
                "etag": response.etag,
            },
        )

    def client(self, handler, *, clock=None):
        transport = Transport(
            "platform-runtime.example.test",
            CREDENTIALS,
            transport=httpx.MockTransport(handler),
        )
        self.addCleanup(transport.close)
        clock = clock or Clock()
        return Deployment(transport, monotonic=clock.monotonic, sleep=clock.sleep, now=lambda: NOW)

    def test_reconcile_attempt_keeps_stable_uuid_and_distinguishes_a_rerun(self):
        selected = reconcile_id("example/cloud", "1234", "1")
        self.assertEqual(selected, reconcile_id("example/cloud", "1234", "1"))
        self.assertNotEqual(selected, reconcile_id("example/cloud", "1234", "2"))
        self.assertNotEqual(selected, reconcile_id("example/other", "1234", "1"))
        self.assertRegex(
            selected,
            r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
        )
        for invalid in (
            ("../cloud", "1234", "1"),
            ("example/cloud", "0", "1"),
            ("example/cloud", "1234", "-1"),
        ):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                reconcile_id(*invalid)

    def test_push_uses_generated_body_and_requires_real_runtime_observation(self):
        requests = []

        def handler(request):
            requests.append(request)
            self.assertEqual(request.url.scheme, "https")
            self.assertEqual(request.url.host, "platform-runtime.example.test")
            self.assertEqual(
                request.headers["authorization"],
                "Bearer " + CREDENTIALS["PLATFORM_DEPLOY_TOKEN"],
            )
            if request.method == "POST":
                self.assertEqual(
                    dict(request.url.params),
                    {"release_id": IDENTITY, "request_id": IDENTITY},
                )
                self.assertEqual(
                    json.loads(request.content),
                    {"targets": [to_wire(target) for target in TARGETS]},
                )
                return httpx.Response(200, json=to_wire(release("accepted")))
            if request.url.path.endswith("nodeStatus"):
                return httpx.Response(200, json=to_wire(node()))
            return httpx.Response(200, json=to_wire(release()))

        self.assertEqual(self.client(handler).execute(SHA, DIGESTS).phase, "ready")
        self.assertEqual([request.method for request in requests], ["POST", "GET", "GET"])

    def test_an_expected_current_release_names_the_deployed_source_only_when_asked(self):
        current = "d" * 40
        deployed = node()
        deployed = replace(
            deployed,
            workloads=tuple(
                replace(item, release=replace(item.release, desired=replace(item.release.desired, source_sha=current)))
                for item in deployed.workloads
            ),
        )
        posts = []

        def handler(request):
            if request.method == "POST":
                posts.append(dict(request.url.params))
                return httpx.Response(200, json=to_wire(release("accepted")))
            if request.url.path.endswith("nodeStatus"):
                return httpx.Response(200, json=to_wire(deployed if len(posts) == 0 else node()))
            return httpx.Response(200, json=to_wire(release()))

        self.assertEqual(self.client(handler).execute(SHA, DIGESTS, expect_current=True).phase, "ready")
        self.assertEqual(posts[0]["expected_source_sha"], current)
        self.client(handler).execute(SHA, DIGESTS)
        self.assertNotIn("expected_source_sha", posts[1])
        # Nothing deployed yet, workloads on different sources or one missing: no base to name.
        keys = set(DIGESTS)
        self.assertEqual(deployed_source(deployed, keys), current)
        self.assertIsNone(deployed_source(deployed, keys | {"codex-gateway"}))
        mixed = replace(deployed, workloads=(deployed.workloads[0], node().workloads[1]))
        self.assertIsNone(deployed_source(mixed, keys))
        bare = replace(deployed, workloads=tuple(replace(item, release=None) for item in deployed.workloads))
        self.assertIsNone(deployed_source(bare, keys))

    def test_a_changed_base_fails_with_the_daemons_fixed_reason(self):
        def handler(request):
            if request.method == "POST":
                error = RpcError(
                    "ABORTED", "RELEASE_BASE_CHANGED", "Read the release.", domain="platform.ziyixi.science"
                )
                return httpx.Response(409, json=status_body(error))
            return httpx.Response(200, json=to_wire(node()))

        with self.assertRaisesRegex(ReleaseFailure, "RELEASE_BASE_CHANGED"):
            self.client(handler).execute(SHA, DIGESTS, expect_current=True)

    def test_response_loss_retries_the_identical_frozen_request_and_never_resumes_held(
        self,
    ):
        requests = []

        def handler(request):
            requests.append(request)
            if len(requests) == 1:
                raise httpx.ReadTimeout("synthetic response lost", request=request)
            return httpx.Response(200, json=to_wire(release("held", error_code="DRAIN_UNKNOWN")))

        # The daemon continues a stopped release by itself: the client observes it for the whole budget, and reports
        # the code it is still stopped with at the end, never resuming it itself.
        with self.assertRaisesRegex(ReleaseFailure, "^DRAIN_UNKNOWN$"):
            self.client(handler).execute(SHA, DIGESTS)
        self.assertEqual(requests[0].url, requests[1].url)
        self.assertEqual(requests[0].content, requests[1].content)
        self.assertTrue(all(request.method == "GET" for request in requests[2:]))
        self.assertTrue(all(not request.url.path.endswith(":resume") for request in requests))

    def test_a_release_the_daemon_continues_by_itself_is_observed_until_ready(self):
        requests = []

        def handler(request):
            requests.append(request)
            if request.url.path.endswith("nodeStatus"):
                return httpx.Response(200, json=to_wire(node()))
            stopped = len(requests) <= 20
            return httpx.Response(
                200, json=to_wire(release("held", error_code="RELEASE_HELD") if stopped else release())
            )

        self.assertEqual(self.client(handler).execute(SHA, DIGESTS), release())
        self.assertTrue(all(not request.url.path.endswith(":resume") for request in requests))

    def test_a_release_the_daemon_sent_back_fails_at_once_and_is_never_resumed(self):
        request = resume_id(NAME, "previous")
        previous = tuple(replace(target, source_sha="d" * 40, request_id=request) for target in TARGETS)
        back = replace(release("applying"), targets=previous, error_code="RELEASE_ROLLED_BACK")
        for digests in (DIGESTS, None):
            requests = []

            def handler(request, requests=requests):
                requests.append(request)
                if request.url.path.endswith("nodeStatus"):
                    return httpx.Response(200, json=to_wire(node()))
                return httpx.Response(200, json=to_wire(back))

            with (
                self.subTest(create=digests is not None),
                self.assertRaisesRegex(ReleaseFailure, "^RELEASE_ROLLED_BACK$"),
            ):
                self.client(handler).execute(SHA, digests, resume=digests is None)
            self.assertTrue(all(not request.url.path.endswith(":resume") for request in requests))
            self.assertLessEqual(len([request for request in requests if request.method == "POST"]), 1)

    def test_a_create_waits_while_an_earlier_release_holds_the_slot(self):
        requests = []

        def handler(request):
            requests.append(request)
            if request.url.path.endswith("nodeStatus"):
                return httpx.Response(200, json=to_wire(node()))
            if request.method == "POST" and len(requests) <= 3:
                return httpx.Response(
                    409,
                    json={
                        "error": {
                            "code": 9,
                            "message": "synthetic",
                            "status": "FAILED_PRECONDITION",
                            "details": [
                                {
                                    "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                                    "reason": "RELEASE_HELD",
                                    "domain": "platform.ziyixi.science",
                                }
                            ],
                        }
                    },
                )
            return httpx.Response(200, json=to_wire(release()))

        self.assertEqual(self.client(handler).execute(SHA, DIGESTS), release())
        creates = [request for request in requests if request.method == "POST"]
        self.assertEqual(len(creates), 4)
        self.assertEqual({request.content for request in creates}, {creates[0].content})

    def test_a_create_refused_for_another_reason_is_not_retried(self):
        requests = []

        def handler(request):
            requests.append(request)
            return httpx.Response(
                409,
                json={
                    "error": {
                        "code": 10,
                        "message": "synthetic",
                        "status": "ABORTED",
                        "details": [
                            {
                                "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                                "reason": "RELEASE_CONFLICT",
                                "domain": "platform.ziyixi.science",
                            }
                        ],
                    }
                },
            )

        with self.assertRaisesRegex(ReleaseFailure, "^RELEASE_CONFLICT$"):
            self.client(handler).execute(SHA, DIGESTS)
        self.assertEqual(len(requests), 1)

    def test_explicit_resume_uses_current_etag_stable_attempt_and_the_same_release(
        self,
    ):
        requests = []

        def handler(request):
            requests.append(request)
            if len(requests) == 1:
                return httpx.Response(200, json=to_wire(release("held")))
            if request.method == "POST":
                self.assertEqual(request.url.path, "/api/v1/" + NAME + ":resume")
                self.assertEqual(
                    json.loads(request.content),
                    {"request_id": resume_id(NAME, "revision-3"), "etag": "revision-3"},
                )
                self.assertFalse(request.url.query)
                return httpx.Response(200, json=to_wire(release()))
            return httpx.Response(200, json=to_wire(node()))

        self.assertEqual(self.client(handler).execute(SHA, resume=True).name, NAME)
        self.assertEqual([request.method for request in requests], ["GET", "POST", "GET"])
        self.assertNotEqual(resume_id(NAME, "revision-3"), resume_id(NAME, "revision-4"))

    def test_resume_uses_original_targets_even_if_the_same_source_was_rebuilt(self):
        rebuilt = replace(TARGETS[0], image_digest="sha256:" + "d" * 64)
        for observed, succeeds in (
            (node(), True),
            (
                replace(
                    node(),
                    workloads=(
                        replace(
                            node().workloads[0],
                            release=replace(
                                node().workloads[0].release,
                                actual=replace(rebuilt, generation=3),
                            ),
                        ),
                        node().workloads[1],
                    ),
                ),
                False,
            ),
        ):
            requests = []

            def handler(request, requests=requests, observed=observed):
                requests.append(request)
                if request.url.path.endswith("nodeStatus"):
                    return httpx.Response(200, json=to_wire(observed))
                return httpx.Response(
                    200,
                    json=to_wire(release("held" if len(requests) == 1 else "ready")),
                )

            with self.subTest(succeeds=succeeds):
                client = self.client(handler)
                if succeeds:
                    result = client.execute(SHA, resume=True, timeout=30)
                    self.assertEqual(result.targets, TARGETS)
                else:
                    with self.assertRaisesRegex(ReleaseFailure, "RELEASE_OBSERVATION_TIMEOUT"):
                        client.execute(SHA, resume=True, timeout=30)
                self.assertEqual(requests[0].method, "GET")
                posts = [request for request in requests if request.method == "POST"]
                self.assertEqual(len(posts), 1)
                self.assertTrue(posts[0].url.path.endswith(":resume"))
                self.assertNotIn("targets", json.loads(posts[0].content))

    def test_resume_refuses_forged_frozen_targets_before_sending_a_mutation(self):
        wrong_id = resume_id(NAME, "other-revision")
        changes = (
            replace(release("held"), name="releases/" + wrong_id),
            replace(release("held"), request_id=wrong_id),
            replace(release("held"), targets=(TARGETS[0], TARGETS[0])),
            replace(
                release("held"),
                targets=(replace(TARGETS[0], workload_key="other"), TARGETS[1]),
            ),
            replace(
                release("held"),
                targets=(replace(TARGETS[0], source_sha="d" * 40), TARGETS[1]),
            ),
            replace(
                release("held"),
                targets=(replace(TARGETS[0], request_id=wrong_id), TARGETS[1]),
            ),
            replace(release("held"), targets=(replace(TARGETS[0], generation=3), TARGETS[1])),
        )
        for response in changes:
            requests = []

            def handler(request, requests=requests, response=response):
                requests.append(request)
                return httpx.Response(200, json=to_wire(response))

            with (
                self.subTest(response=response),
                self.assertRaisesRegex(ReleaseFailure, "RELEASE_ACKNOWLEDGEMENT_INVALID"),
            ):
                self.client(handler).execute(SHA, resume=True)
            self.assertEqual([request.method for request in requests], ["GET"])

        malformed = to_wire(release("held"))
        malformed["targets"][0]["image_digest"] = "ghcr.io/other/image:latest"
        with self.assertRaisesRegex(ReleaseFailure, "DEPLOYMENT_RESPONSE_INVALID"):
            self.client(lambda _: httpx.Response(200, json=malformed)).execute(SHA, resume=True)

    def test_resume_refuses_new_image_input_and_never_creates_missing_release(self):
        requests = []

        def handler(request):
            requests.append(request)
            return httpx.Response(
                404,
                json=status_body(
                    RpcError(
                        "NOT_FOUND",
                        "RELEASE_NOT_FOUND",
                        "Missing release.",
                        domain="platform.ziyixi.science",
                    )
                ),
            )

        client = self.client(handler)
        with self.assertRaisesRegex(ReleaseFailure, "INVALID_DEPLOYMENT_IMAGES"):
            client.execute(SHA, DIGESTS, resume=True)
        self.assertEqual(requests, [])
        with self.assertRaisesRegex(ReleaseFailure, "RELEASE_NOT_FOUND"):
            client.execute(SHA, resume=True)
        self.assertEqual([request.method for request in requests], ["GET"])

    def test_resume_never_adopts_replacement_targets_from_later_receipts(self):
        requests = []
        changed = replace(
            release(),
            targets=(
                replace(TARGETS[0], image_digest="sha256:" + "d" * 64),
                TARGETS[1],
            ),
        )

        def handler(request):
            requests.append(request)
            return httpx.Response(200, json=to_wire(release("held") if len(requests) == 1 else changed))

        with self.assertRaisesRegex(ReleaseFailure, "RELEASE_ACKNOWLEDGEMENT_INVALID"):
            self.client(handler).execute(SHA, resume=True)
        self.assertEqual([request.method for request in requests], ["GET", "POST"])

    def test_self_restart_beyond_three_transient_requests_still_verifies(self):
        clock, failures = Clock(), {"release": 6, "node": 4}

        def handler(request):
            if request.method == "POST":
                return httpx.Response(200, json=to_wire(release("accepted")))
            key = "node" if request.url.path.endswith("nodeStatus") else "release"
            if failures[key]:
                failures[key] -= 1
                return httpx.Response(503, content=b"synthetic-private-restart")
            return httpx.Response(200, json=to_wire(node() if key == "node" else release()))

        result = self.client(handler, clock=clock).execute(SHA, DIGESTS)
        self.assertEqual(result.phase, "ready")
        self.assertEqual(failures, {"release": 0, "node": 0})
        self.assertGreater(clock.time, 30)

    def test_create_and_resume_replay_identical_requests_through_response_losses(self):
        for resume in (False, True):
            with self.subTest(resume=resume):
                posts, clock = [], Clock()

                def handler(request, posts=posts):
                    if request.method == "POST":
                        posts.append(request)
                        if len(posts) <= 6:
                            raise httpx.ReadTimeout("synthetic response loss", request=request)
                        return httpx.Response(200, json=to_wire(release("accepted")))
                    if request.url.path.endswith("nodeStatus"):
                        return httpx.Response(200, json=to_wire(node()))
                    return httpx.Response(200, json=to_wire(release("ready" if posts else "held")))

                self.assertEqual(
                    self.client(handler, clock=clock).execute(SHA, None if resume else DIGESTS, resume=resume).phase,
                    "ready",
                )
                self.assertEqual(len(posts), 7)
                self.assertTrue(all(request.url == posts[0].url for request in posts))
                self.assertTrue(all(request.content == posts[0].content for request in posts))
                self.assertEqual(posts[0].url.path.endswith(":resume"), resume)

    def test_total_deadline_includes_create_and_never_sleeps_beyond_budget(self):
        clock, requests = Clock(), []

        def handler(request):
            requests.append(request)
            return httpx.Response(503, content=b"synthetic-private-restart")

        with self.assertRaisesRegex(ReleaseFailure, "RELEASE_OBSERVATION_TIMEOUT"):
            self.client(handler, clock=clock).execute(SHA, DIGESTS, timeout=30)
        self.assertEqual(clock.time, 30)
        self.assertEqual(len(requests), 6)
        self.assertTrue(all(request.content == requests[0].content for request in requests))

    def test_newsletter_unknown_business_is_separate_from_verified_deployment(self):
        good = node()
        newsletter = next(item for item in good.workloads if item.workload_key == "newsletter")
        changed = replace(newsletter, health_state="degraded", unknown_count=1)
        observed = replace(
            good,
            state="degraded",
            workloads=tuple(changed if item.workload_key == "newsletter" else item for item in good.workloads),
        )
        self.assertTrue(verified_snapshot(observed, TARGETS, NAME, NOW))
        for invalid in (
            replace(changed, unknown_count=0),
            replace(changed, unknown_count=None),
            replace(changed, health_state="unhealthy"),
        ):
            with self.subTest(status=invalid):
                rejected = replace(
                    observed,
                    workloads=tuple(invalid if item.workload_key == "newsletter" else item for item in good.workloads),
                )
                self.assertFalse(verified_snapshot(rejected, TARGETS, NAME, NOW))

        def handler(request):
            return httpx.Response(
                200,
                json=to_wire(observed if request.url.path.endswith("nodeStatus") else release()),
            )

        deployment = self.client(handler)
        self.assertEqual(deployment.execute(SHA, DIGESTS).phase, "ready")
        self.assertEqual(
            deployment.business_state["newsletter"],
            {"health_state": "degraded", "unknown_count": 1},
        )

    def test_stale_or_forged_actual_provenance_and_unknown_generations_never_pass(self):
        good = node()
        self.assertTrue(verified_snapshot(good, TARGETS, NAME, NOW))
        item = good.workloads[0]
        changes = [
            replace(item, observed_at="2026-10-02T23:55:00Z"),
            replace(item, admission_state="frozen"),
            replace(item, health_state="unknown"),
            replace(item, release=replace(item.release, actual=None)),
            replace(
                item,
                release=replace(
                    item.release,
                    actual=replace(item.release.actual, source_sha="d" * 40),
                ),
            ),
            replace(
                item,
                release=replace(
                    item.release,
                    actual=replace(item.release.actual, image_digest="sha256:" + "e" * 64),
                ),
            ),
            replace(item, release=replace(item.release, observed_generation=None)),
            replace(
                item,
                release=replace(item.release, actual=replace(item.release.actual, generation=2)),
            ),
        ]
        for invalid in changes:
            with self.subTest(status=invalid):
                self.assertFalse(
                    verified_snapshot(
                        replace(good, workloads=(invalid, good.workloads[1])),
                        TARGETS,
                        NAME,
                        NOW,
                    )
                )
        self.assertFalse(verified_snapshot(replace(good, current_release=None), TARGETS, NAME, NOW))

    def test_ready_ack_without_verified_actual_times_out_and_mismatched_ack_fails(self):
        def handler(request):
            if request.url.path.endswith("nodeStatus"):
                return httpx.Response(200, json=to_wire(replace(node(), state="unknown")))
            return httpx.Response(200, json=to_wire(release()))

        with self.assertRaisesRegex(ReleaseFailure, "RELEASE_OBSERVATION_TIMEOUT"):
            self.client(handler).execute(SHA, DIGESTS, timeout=30)
        changed = replace(release(), targets=(replace(TARGETS[0], source_sha="d" * 40), TARGETS[1]))
        with self.assertRaisesRegex(ReleaseFailure, "RELEASE_ACKNOWLEDGEMENT_INVALID"):
            self.client(lambda _: httpx.Response(200, json=to_wire(changed))).execute(SHA, DIGESTS)


def refused(reason, status=400, code=9):
    return httpx.Response(
        status,
        json={
            "error": {
                "code": code,
                "message": "synthetic",
                "status": "FAILED_PRECONDITION",
                "details": [
                    {
                        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                        "reason": reason,
                        "domain": "platform.ziyixi.science",
                    }
                ],
            }
        },
    )


class HostConvergeHold(unittest.TestCase):
    """While a host converge attempt holds releases the daemon refuses new creates and resumes with
    HOST_CONVERGE_IN_PROGRESS: the client waits and asks again within its budget, as for RELEASE_HELD."""

    def client(self, handler, clock):
        return ActionDeployment.client(self, handler, clock=clock)

    def test_a_create_waits_for_the_hold_and_sends_the_same_body(self):
        clock, requests = Clock(), []

        def handler(request):
            requests.append(request)
            if request.url.path.endswith("nodeStatus"):
                return httpx.Response(200, json=to_wire(node()))
            if request.method == "POST" and len([x for x in requests if x.method == "POST"]) <= 3:
                return refused("HOST_CONVERGE_IN_PROGRESS")
            return httpx.Response(200, json=to_wire(release()))

        self.assertEqual(self.client(handler, clock).execute(SHA, DIGESTS), release())
        creates = [request for request in requests if request.method == "POST"]
        self.assertEqual(len(creates), 4)
        self.assertEqual({request.content for request in creates}, {creates[0].content})
        self.assertGreaterEqual(clock.time, 3 * 30)

    def test_a_hold_that_outlasts_the_budget_fails_with_its_code(self):
        def handler(request):
            if request.url.path.endswith("nodeStatus"):
                return httpx.Response(200, json=to_wire(node()))
            return refused("HOST_CONVERGE_IN_PROGRESS")

        clock = Clock()
        with self.assertRaisesRegex(ReleaseFailure, "^HOST_CONVERGE_IN_PROGRESS$"):
            self.client(handler, clock).execute(SHA, DIGESTS, timeout=300)
        self.assertLessEqual(clock.time, 300)

    def test_an_explicit_resume_waits_for_the_hold_reads_the_release_again_and_resumes(self):
        clock, requests, state = Clock(), [], {"refusals": 2, "resumed": False}

        def handler(request):
            requests.append(request)
            if request.url.path.endswith("nodeStatus"):
                return httpx.Response(200, json=to_wire(node()))
            if request.method == "POST":
                if state["refusals"]:
                    state["refusals"] -= 1
                    return refused("HOST_CONVERGE_IN_PROGRESS")
                state["resumed"] = True
                return httpx.Response(200, json=to_wire(release()))
            return httpx.Response(200, json=to_wire(release() if state["resumed"] else release("held")))

        self.assertEqual(self.client(handler, clock).execute(SHA, resume=True).phase, "ready")
        methods = [x.method for x in requests if not x.url.path.endswith("nodeStatus")]
        # Read, refused, read again after the pause, refused, read, resumed.
        self.assertEqual(methods, ["GET", "POST", "GET", "POST", "GET", "POST"])
        resumes = [json.loads(x.content) for x in requests if x.method == "POST"]
        self.assertEqual(resumes, [{"request_id": resume_id(NAME, "revision-3"), "etag": "revision-3"}] * 3)
        self.assertEqual(clock.time, 2 * 30)

    def test_an_unimplemented_method_is_an_answer_not_a_dependency_to_wait_for(self):
        transport = Transport(
            "platform-runtime.example.test",
            CREDENTIALS,
            transport=httpx.MockTransport(lambda _: refused("METHOD_NOT_ALLOWED", 501, 12)),
        )
        with self.assertRaisesRegex(ReleaseFailure, "^METHOD_NOT_ALLOWED$") as caught:
            transport.call(BINDINGS["GetRelease"], service.GetReleaseRequest(name=NAME))
        self.assertNotIsInstance(caught.exception, TransientFailure)


class TransportPolicy(unittest.TestCase):
    def call(self, response):
        transport = Transport(
            "platform-runtime.example.test",
            CREDENTIALS,
            transport=httpx.MockTransport(lambda _: response),
        )
        self.addCleanup(transport.close)
        return transport.call(BINDINGS["GetRelease"], service.GetReleaseRequest(name=NAME))

    def test_redirect_duplicate_json_oversize_and_private_upstream_errors_fail_safely(
        self,
    ):
        for response, code in (
            (
                httpx.Response(302, headers={"Location": "https://other.example.test"}),
                "UPSTREAM_REDIRECT_REFUSED",
            ),
            (
                httpx.Response(200, content=b'{"phase":"ready","phase":"held"}'),
                "DEPLOYMENT_RESPONSE_INVALID",
            ),
            (httpx.Response(200, content=b"x" * 32769), "UPSTREAM_RESPONSE_TOO_LARGE"),
            (
                httpx.Response(400, json={"error": "synthetic-private-detail"}),
                "DEPLOYMENT_API_REJECTED",
            ),
        ):
            with self.subTest(code=code), self.assertRaisesRegex(ReleaseFailure, code):
                self.call(response)
        error = RpcError(
            "ABORTED",
            "ETAG_MISMATCH",
            "Read the current operation.",
            domain="platform.ziyixi.science",
        )
        with self.assertRaisesRegex(ReleaseFailure, "ETAG_MISMATCH"):
            self.call(httpx.Response(409, json=status_body(error)))

    def test_credentials_and_generated_route_type_are_explicit(self):
        for credentials in (
            {},
            {**CREDENTIALS, "PLATFORM_DEPLOY_TOKEN": "short"},
            {**CREDENTIALS, "PLATFORM_ACCESS_CLIENT_SECRET": "synthetic\ninvalid"},
        ):
            with self.assertRaisesRegex(ReleaseFailure, "DEPLOYMENT_CREDENTIALS_MISSING_OR_INVALID"):
                Transport("platform-runtime.example.test", credentials)
        with self.assertRaisesRegex(ReleaseFailure, "INVALID_TYPED_REQUEST"):
            request_parts(
                BINDINGS["GetRelease"],
                service.GetWorkloadRequest(name="workloads/newsletter"),
            )

    def test_whole_request_deadline_bounds_a_slow_response_stream(self):
        class SlowStream(httpx.AsyncByteStream):
            async def __aiter__(self):
                await asyncio.sleep(0.02)
                yield b"{}"

        transport = Transport(
            "platform-runtime.example.test",
            CREDENTIALS,
            transport=httpx.MockTransport(lambda _: httpx.Response(200, stream=SlowStream())),
        )
        self.addCleanup(transport.close)
        with self.assertRaises(TransientFailure):
            transport.call(
                BINDINGS["GetRelease"],
                service.GetReleaseRequest(name=NAME),
                timeout=0.001,
            )

    def test_public_profile_rejects_other_owner_tags_partial_digests_and_unstable_source(
        self,
    ):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        (root / "config").mkdir()
        (root / "config/cloud.toml").write_text("""version=1
zone="example.test"
repository="example/personal-cloud"
access_issuer="https://example.cloudflareaccess.com"
workers_dev_subdomain="example"
platform_hostname="fleet.example.test"
[vps]
platform_runtime_host="platform-runtime.example.test"
k3s_api_host="k3s-api.example.test"
namespace="personal-cloud"
state_root="/srv/personal-cloud"
observer_node_key="vps"
expected_daemons=["k3s","ssh","cloudflared_platform"]
""")
        images = {
            service: "ghcr.io/example/personal-cloud-" + service + "@" + DIGESTS[key]
            for service, key in (
                ("newsletter", "newsletter"),
                ("platform", "platform-runtime"),
            )
        }
        self.assertEqual(verified_images(root, SHA, images)[1], DIGESTS)
        for invalid in (
            images["newsletter"].replace("example/", "other/"),
            "ghcr.io/example/todofy-newsletter:latest",
            images["newsletter"][:-1],
        ):
            with self.subTest(image=invalid), self.assertRaises(ValueError):
                verified_images(root, SHA, {**images, "newsletter": invalid})
        for sha in ("main", "a" * 39, SHA.upper()):
            with self.assertRaises(ValueError):
                verified_images(root, sha, images)


if __name__ == "__main__":
    unittest.main()
