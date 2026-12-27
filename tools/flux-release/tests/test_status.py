"""status.py and transport.py: which answers of the status API count as a running release."""

import asyncio
import unittest
from dataclasses import replace

import httpx
from status import running
from synthetic import NOW, OLD, Answers, node, status, target, workload
from transport import ReleaseFailure, TransientFailure, Transport
from ziyixi_proto.rpc_status import RpcError, status_body
from ziyixi_proto.wire_json import to_wire

CREDENTIALS = {"PLATFORM_ACCESS_CLIENT_ID": "synthetic.access", "PLATFORM_ACCESS_CLIENT_SECRET": "a" * 64}
HOST = "platform-runtime.example.test"


class Running(unittest.TestCase):
    def test_a_release_runs_only_with_its_own_commit_image_and_request(self):
        self.assertTrue(running(node(), target(), NOW))
        for change in ({"source_sha": OLD}, {"image_digest": "sha256:" + "e" * 64}, {"request_id": "other"}):
            with self.subTest(change=change):
                self.assertFalse(running(node(), replace(target(), **change), NOW))
        self.assertFalse(running(node(workload("newsletter")), target(), NOW))

    def test_a_stale_forged_or_unfinished_observation_never_passes(self):
        item = workload()
        release = item.release
        for changed in (
            replace(item, observed_at="2026-12-20T23:55:00Z"),
            replace(item, process_state="starting"),
            replace(item, admission_state="frozen"),
            replace(item, health_state="unknown"),
            replace(item, release=None),
            replace(item, release=replace(release, state="degraded")),
            replace(item, release=replace(release, actual=None)),
            replace(item, release=replace(release, actual=replace(release.actual, source_sha=OLD))),
            replace(item, release=replace(release, actual=replace(release.actual, generation=2))),
            replace(item, release=replace(release, observed_generation=None)),
        ):
            with self.subTest(status=changed):
                self.assertFalse(running(node(changed), target(), NOW))
        self.assertFalse(running(node(item, item), target(), NOW))
        self.assertFalse(running(replace(node(), observed_at="2026-12-20T23:55:00Z"), target(), NOW))

    def test_what_a_service_reports_about_its_own_work_is_not_about_its_release(self):
        login = replace(workload("codex-gateway"), health_state="degraded")
        self.assertTrue(running(node(login), target("codex-gateway"), NOW))
        unknown = replace(workload("newsletter"), health_state="degraded", unknown_count=1)
        self.assertTrue(running(node(unknown), target("newsletter"), NOW))
        for item, unit in (
            (replace(unknown, unknown_count=0), "newsletter"),
            (replace(unknown, health_state="unhealthy"), "newsletter"),
            (replace(workload(), health_state="degraded"), "books-convert"),
        ):
            with self.subTest(unit=unit, health=item.health_state):
                self.assertFalse(running(node(item), target(unit), NOW))

    def test_a_restarting_api_is_asked_again_until_the_deadline(self):
        answers = Answers(TransientFailure("DEPLOYMENT_TRANSPORT_UNAVAILABLE"), node())
        self.assertEqual(status(answers).node(60), node())
        self.assertEqual(answers.calls, 2)
        with self.assertRaisesRegex(ReleaseFailure, "^RELEASE_OBSERVATION_TIMEOUT$"):
            status(Answers(TransientFailure("DEPLOYMENT_TRANSPORT_UNAVAILABLE"))).node(60)


class TransportPolicy(unittest.TestCase):
    def read(self, handler, timeout=30):
        transport = Transport(HOST, CREDENTIALS, transport=httpx.MockTransport(handler))
        return transport.node(timeout)

    def test_the_read_goes_to_the_fixed_origin_with_the_access_identity_alone(self):
        requests = []

        def handler(request):
            requests.append(request)
            return httpx.Response(200, json=to_wire(node()))

        self.assertEqual(self.read(handler), node())
        (request,) = requests
        self.assertEqual((request.method, str(request.url)), ("GET", f"https://{HOST}/api/v1/nodeStatus"))
        self.assertEqual(request.headers["cf-access-client-id"], CREDENTIALS["PLATFORM_ACCESS_CLIENT_ID"])
        self.assertNotIn("authorization", request.headers)

    def test_only_a_named_receipt_with_a_consistent_digest_is_accepted(self):
        payload = {"name": "deliveries/unit-one", "state": "ready", "manifest_digest": "sha256:" + "3" * 64}
        paths = []

        def handler(request):
            paths.append((request.method, request.url.path))
            return httpx.Response(200, json=payload)

        transport = Transport(HOST, CREDENTIALS, transport=httpx.MockTransport(handler))
        with self.assertRaises(ReleaseFailure):
            transport.delivery("../unit")
        self.assertEqual(transport.delivery("unit-one").manifest_digest, payload["manifest_digest"])
        self.assertEqual(paths, [("GET", "/api/v1/deliveries/unit-one")])
        payload["state"] = "locked"
        self.assertEqual(transport.delivery("unit-one").state, "locked")
        with self.assertRaises(ReleaseFailure):
            transport.delivery("different")
        payload["state"] = "pending"
        with self.assertRaises(ReleaseFailure):
            transport.delivery("unit-one")
        del payload["manifest_digest"]
        self.assertIsNone(transport.delivery("unit-one").manifest_digest)
        payload["state"] = "ready"
        with self.assertRaises(ReleaseFailure):
            transport.delivery("unit-one")

    def test_unsafe_answers_leave_only_a_code(self):
        refused = RpcError("UNAVAILABLE", "UNAVAILABLE", "Later.", domain="platform.ziyixi.science")
        for response, kind, code in (
            (
                httpx.Response(302, headers={"Location": "https://other.example.test"}),
                ReleaseFailure,
                "UPSTREAM_REDIRECT_REFUSED",
            ),
            (httpx.Response(200, content=b'{"a":1,"a":2}'), ReleaseFailure, "DEPLOYMENT_RESPONSE_INVALID"),
            (httpx.Response(200, content=b"x" * 32769), ReleaseFailure, "UPSTREAM_RESPONSE_TOO_LARGE"),
            (httpx.Response(400, json={"error": "synthetic-private"}), ReleaseFailure, "DEPLOYMENT_API_REJECTED"),
            (httpx.Response(403, json=status_body(refused)), ReleaseFailure, "UNAVAILABLE"),
            (httpx.Response(503, json=status_body(refused)), TransientFailure, "DEPLOYMENT_DEPENDENCY_UNAVAILABLE"),
        ):
            with self.subTest(code=code), self.assertRaisesRegex(kind, f"^{code}$"):
                self.read(lambda _, response=response: response)

    def test_missing_or_malformed_credentials_are_refused(self):
        for credentials in (
            {},
            {**CREDENTIALS, "EXTRA": "x"},
            {**CREDENTIALS, "PLATFORM_ACCESS_CLIENT_SECRET": "synthetic\ninvalid"},
        ):
            with self.assertRaisesRegex(ReleaseFailure, "DEPLOYMENT_CREDENTIALS_MISSING_OR_INVALID"):
                Transport(HOST, credentials)

    def test_the_whole_read_has_one_deadline(self):
        class SlowStream(httpx.AsyncByteStream):
            async def __aiter__(self):
                await asyncio.sleep(0.02)
                yield b"{}"

        with self.assertRaises(TransientFailure):
            self.read(lambda _: httpx.Response(200, stream=SlowStream()), timeout=0.001)


if __name__ == "__main__":
    unittest.main()
